import { findStoreBuilder } from "./native/discovery";
import { RoutePatches, safeWrapMethod } from "./native/patch";
import { routerHook } from "@decky/api";
import { createReactTreePatcher, findInReactTree } from "@decky/ui";
import {
  cloneElement,
  isValidElement,
  type ReactElement,
  useEffect,
  useMemo,
} from "react";
import { api } from "./api";
import { updateMappingInSession, useLibrarySession } from "./session";
import {
  getHeroicGameByShortcutId,
  getSteamAppIdByShortcutId,
  installStoreBuilderPatch,
  getNativeRegistrySnapshot,
} from "./nativeSteam";
import { heroicKeyOf } from "./steam";
import { DownloadRow } from "./InstallDialog";
import { reportHook } from "./health";

// Game Info builds its quick links before Navigation sees them. Keep Steam's
// URL builder, including its tracking arguments and parental controls.
export function installGameInfoStorePatch() {
  return installStoreBuilderPatch(findStoreBuilder());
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

  // A changed details reference makes the MobX panel re-evaluate the action
  // button when Heroic finishes installing, even without a Steam download.
  const installed = game?.installed;
  const compat = summary?.deckCompat;
  const enriched = useMemo(() => {
    if (!compat) return Object.create(details);
    const fields: PropertyDescriptorMap = {};
    const reports = {
      vecDeckCompatTestResults: compat,
      vecSteamOSCompatTestResults: compat.platforms?.steamOS,
      vecSteamMachineCompatTestResults: compat.platforms?.machine,
      vecSteamFrameCompatTestResults: compat.platforms?.frame,
    };
    for (const [field, report] of Object.entries(reports)) {
      const existing = details[field];
      if (
        !Array.isArray(report?.checks) ||
        (Array.isArray(existing) && existing.length)
      )
        continue;
      const results = report.checks.flatMap((check) =>
        check?.locToken && typeof check.displayType === "number"
          ? [{ test_result: check.displayType, test_loc_token: check.locToken }]
          : [],
      );
      if (results.length) fields[field] = { value: results };
    }
    return Object.create(details, fields);
  }, [details, compat, installed]);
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
  if (!key || !session.settings.injectIntoNativeLibrary) return original;
  return (
    <>
      <DownloadRow gameKey={key} activeOnly />
      {cloneElement(original, { details: enriched })}
    </>
  );
}

const appRoute = "/library/app/:appid";

export function installNativeAppPagePatch(): () => void {
  let active = true;
  const routes = new RoutePatches();
  let reportedMissing = false;
  const reportMissing = (stage: string) => {
    if (reportedMissing) return;
    reportedMissing = true;
    reportHook(
      "appPage",
      "degraded",
      `Steam's game page changed (${stage}). Its own details are shown instead.`,
    );
    void api.logDiagnostic(`Overview unavailable: ${stage}`).catch(() => {});
  };
  const patch = routerHook.addPatch(appRoute, (tree: any) => {
    if (!active) return tree;
    try {
      const route = findInReactTree(
        tree,
        (node: any) => typeof node?.renderFunc === "function",
      );
      if (!route) {
        reportMissing("route");
        return tree;
      }
      if (routes.has(route)) return tree;
      const patchPage = createReactTreePatcher(
        [
          (root) =>
            findInReactTree(
              root,
              (node: any) => node?.props?.children?.props?.overview,
            )?.props?.children,
        ],
        (_, page) => {
          if (!active || !getNativeRegistrySnapshot().enabled) return page;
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
      const remove = safeWrapMethod(
        route,
        "renderFunc",
        (original) =>
          function (this: unknown, ...args: unknown[]) {
            const tree = original.apply(this, args);
            if (!active || !getNativeRegistrySnapshot().enabled) return tree;
            try {
              return patchPage(args, tree);
            } catch {
              reportMissing("render");
              return tree;
            }
          },
      );
      if (remove) routes.set(route, remove);
      else reportMissing("locked route");
    } catch {
      reportMissing("route patch");
    }
    return tree;
  });
  return () => {
    active = false;
    routes.clear();
    routerHook.removePatch(appRoute, patch);
  };
}
