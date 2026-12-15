import { routerHook } from "@decky/api";
import {
  afterPatch,
  createReactTreePatcher,
  findInReactTree,
  findModuleExport,
} from "@decky/ui";
import {
  cloneElement,
  isValidElement,
  type ReactElement,
  useEffect,
  useMemo,
} from "react";
import { api, updateMappingInSession, useLibrarySession } from "./api";
import {
  getHeroicGameByShortcutId,
  getSteamAppIdByShortcutId,
  installStoreBuilderPatch,
  getNativeRegistrySnapshot,
} from "./nativeSteam";
import { heroicKeyOf } from "./steam";

// Game Info builds its quick links before Navigation sees them. Keep Steam's
// URL builder, including its tracking arguments and parental controls.
export function installGameInfoStorePatch() {
  return installStoreBuilderPatch(
    findModuleExport(
      (value) =>
        typeof value?.BuildStoreAppURL === "function" &&
        typeof value?.BuildStoreAppDlcURL === "function",
    ),
  );
}

type OverviewProps = {
  overview: { appid: number };
  details: Record<string, unknown>;
  bFastRender: boolean;
};

// Steam's MobX observer installs a read-only render method on each instance.
// Supply the details before Steam constructs that instance, so subsequent
// renders and tab switches receive the same enriched props.
function HeroicOverview({
  original,
}: {
  original: ReactElement<OverviewProps>;
}) {
  const session = useLibrarySession();
  const { overview, details } = original.props;
  const steamId = getSteamAppIdByShortcutId(overview.appid);
  const summary = steamId
    ? session.metadataSummaries[String(steamId)]
    : undefined;
  const game = getHeroicGameByShortcutId(overview.appid);
  const key = game && heroicKeyOf(game);
  // Load and upgrade cached reports without mounting any visible plugin UI.
  useEffect(() => {
    if (!key || !session.settings.injectIntoNativeLibrary) return;
    let active = true;
    api
      .getGameMetadata(key, false)
      .then(({ mapping, metadata }) => {
        if (active && mapping) updateMappingInSession(mapping, metadata);
      })
      .catch(() => {
        if (active)
          void api
            .logDiagnostic("Game Info metadata request failed")
            .catch(() => {});
      });
    return () => {
      active = false;
    };
  }, [key, session.settings.injectIntoNativeLibrary]);

  const compat = summary?.deckCompat;
  const enriched = useMemo(() => {
    if (!compat) return details;
    const fields: PropertyDescriptorMap = {};
    const reports = {
      vecDeckCompatTestResults: compat,
      vecSteamOSCompatTestResults: compat.platforms?.steamOS,
      vecSteamMachineCompatTestResults: compat.platforms?.machine,
      vecSteamFrameCompatTestResults: compat.platforms?.frame,
    };
    for (const [field, report] of Object.entries(reports)) {
      const existing = details[field];
      if (!report || (Array.isArray(existing) && existing.length)) continue;
      const results = report.checks.flatMap(({ locToken, displayType }) =>
        locToken && typeof displayType === "number"
          ? [{ test_result: displayType, test_loc_token: locToken }]
          : [],
      );
      if (results.length) fields[field] = { value: results };
    }
    return Object.keys(fields).length
      ? Object.create(details, fields)
      : details;
  }, [details, compat]);
  useEffect(() => {
    const counts = ["Deck", "SteamOS", "SteamMachine", "SteamFrame"].map(
      (name) =>
        name + "=" + (enriched[`vec${name}CompatTestResults`]?.length ?? 0),
    );
    void api
      .logDiagnostic(
        `Game Info shortcut=${overview.appid} steam=${steamId} ${counts.join(" ")}`,
      )
      .catch(() => {});
  }, [overview.appid, steamId, enriched]);
  return session.settings.injectIntoNativeLibrary && enriched !== details
    ? cloneElement(original, { details: enriched })
    : original;
}

const appRoute = "/library/app/:appid";

export function installNativeAppPagePatch(): () => void {
  let reportedMissing = false;
  const reportMissing = (stage: string) => {
    if (reportedMissing) return;
    reportedMissing = true;
    void api.logDiagnostic(`Overview unavailable: ${stage}`).catch(() => {});
  };
  const patch = routerHook.addPatch(appRoute, (tree: any) => {
    const route = findInReactTree(
      tree,
      (node: any) => typeof node?.renderFunc === "function",
    );
    if (!route) {
      reportMissing("route");
      return tree;
    }
    const patchPage = createReactTreePatcher(
      [
        (root) =>
          findInReactTree(
            root,
            (node: any) => node?.props?.children?.props?.overview,
          )?.props?.children,
      ],
      (_, page) => {
        try {
          const isPanel = (node: any) => {
            const props = node?.props?.children?.props;
            return (
              node?.props?.navRef !== undefined &&
              props?.overview?.appid &&
              props.details &&
              props.bFastRender !== undefined
            );
          };
          const parent = findInReactTree(
            page,
            (node: any) =>
              Array.isArray(node?.props?.children) &&
              node.props.children.some(isPanel),
          );
          const rows = parent?.props?.children;
          if (!rows) {
            reportMissing("panel");
            return page;
          }
          if (!getNativeRegistrySnapshot().enabled) return page;
          const index = rows.findIndex(isPanel);
          const panel = rows[index];
          const original: ReactElement<OverviewProps> = panel.props.children;
          const id = original.props.overview.appid;
          if (
            !getHeroicGameByShortcutId(id) ||
            original.type === HeroicOverview
          )
            return page;
          // Preserve the focus panel, its navRef and sibling plugins' rows.
          const wrapped = (
            <HeroicOverview {...original.props} original={original} />
          );
          rows[index] = cloneElement(panel, undefined, wrapped);
          // Only adapt existing companion widgets. Steam's page, launch controls,
          // and shortcut route must continue to receive the local identity.
          const steamId = getSteamAppIdByShortcutId(id);
          if (steamId) {
            for (const [i, row] of rows.entries()) {
              if (
                !isValidElement<{
                  id?: string;
                  appId?: string | number;
                  isSteamGame?: boolean;
                }>(row)
              )
                continue;
              if (
                typeof row.type === "function" &&
                row.type.name === "ProtonMedal" &&
                !row.props.appId
              ) {
                rows[i] = cloneElement(row, { appId: String(steamId) });
              } else if (
                row.props.id === "hltb-for-deck" &&
                row.props.appId === id
              ) {
                rows[i] = cloneElement(row, {
                  appId: steamId,
                  isSteamGame: true,
                });
              }
            }
          }
        } catch {
          reportMissing("insertion");
        }
        return page;
      },
      "Heroic app overview",
    );
    afterPatch(route, "renderFunc", patchPage);
    return tree;
  });
  return () => routerHook.removePatch(appRoute, patch);
}
