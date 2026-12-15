import { definePlugin, routerHook } from "@decky/api";
import {
  ButtonItem,
  Navigation,
  PanelSection,
  PanelSectionRow,
  ToggleField,
} from "@decky/ui";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import {
  api,
  refreshLibrarySession,
  setPendingGameKey,
  updateMappingInSession,
  updateSettingsInSession,
  updateShortcutInSession,
  useLibrarySession,
} from "./api";
import { Browser, defaults } from "./browser";
import { HeroicLibraryPage } from "./HeroicLibraryPage";
import { installInteropBridge } from "./interop";
import {
  installNativeAppPagePatch,
  installGameInfoStorePatch,
} from "./NativeGameInfo";
import {
  installNativeAppDetailsPatch,
  installNativeCollectionPatch,
  installNativeInstallWizardPatch,
  installNativeStoreLinkPatch,
  setNativeDiagnosticLogger,
  type NativeSteamHost,
} from "./nativeSteam";
import { heroicKeyOf, prepare, type Game } from "./steam";
import {
  enrichSyncedHeroicGames,
  removeManagedHeroicShortcuts,
  syncHeroicLibraryToSteam,
  type CancelToken,
  type SyncProgress,
} from "./sync";
import { HEROIC_LIBRARY_ROUTE } from "./types";

const host = window as unknown as NativeSteamHost;

function Library() {
  const session = useLibrarySession();
  const [filters, update] = useState(defaults);
  const [game, select] = useState<Game>();
  const [busy, setBusy] = useState(!session.loaded);
  const [message, status] = useState("");
  const [checked, check] = useState<number | null | undefined>();
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const cancelRef = useRef<CancelToken | null>(null);

  async function refresh() {
    setBusy(true);
    check(undefined);
    status("");
    const data = await refreshLibrarySession(host, {
      scanShortcuts: true,
      loadSettings: true,
    });
    select(undefined);
    update({ ...filters, page: 0 });
    if (!data) {
      status("Could not load the Heroic library.");
    } else if (!data.games.length) {
      status(
        "No games found. Open the Heroic Flatpak, refresh your library, then retry.",
      );
    }
    setBusy(false);
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function action(mode: "find" | "create" | "play" | "page") {
    if (!game) return;
    setBusy(true);
    status("");
    try {
      const current = (await api.library()).games.find(
        (g) => g.runner === game.runner && g.id === game.id,
      );
      if (!current?.installed)
        throw Error("Installation changed. Refresh the library.");
      const id = await prepare(host, current, mode === "create");
      check(id);
      const key = heroicKeyOf(current);
      if (id) {
        const managed = mode === "create" ? true : undefined;
        updateShortcutInSession(key, id, managed);
        void api.recordShortcutMapping(key, id, managed).catch(() => {});
      }
      if (!id && (mode === "play" || mode === "page"))
        status("Shortcut missing. Check Steam before adding another.");
      if (id && mode === "play") {
        host.SteamClient.Apps.RunGame(String(id), "", -1, 200);
        status("Launch requested through Steam.");
      } else if (id && mode === "page") {
        Navigation.Navigate("/library/app/" + id);
        Navigation.CloseSideMenus();
      }
    } catch (e) {
      check(undefined);
      status(e instanceof Error ? e.message : "Steam action unavailable.");
    } finally {
      setBusy(false);
    }
  }

  async function runSync(mode: "installed" | "all") {
    if (syncProgress) return;
    const token: CancelToken = { cancelled: false };
    cancelRef.current = token;
    setBusy(true);
    status("");
    try {
      const res = await syncHeroicLibraryToSteam(
        host,
        mode,
        (p) => setSyncProgress(p),
        token,
      );
      status(
        (token.cancelled ? "Sync cancelled: " : "Steam sync complete: ") +
          `${res.created} added, ${res.reused} linked` +
          (res.enriched ? `, ${res.enriched} matched` : "") +
          (res.failed ? `, ${res.failed} failed` : "") +
          ". Open Steam Library → All Games / Installed.",
      );
    } catch (e) {
      status(e instanceof Error ? e.message : "Steam sync failed.");
    } finally {
      cancelRef.current = null;
      setSyncProgress(null);
      setBusy(false);
    }
  }

  async function runEnrichSynced() {
    if (syncProgress) return;
    const token: CancelToken = { cancelled: false };
    cancelRef.current = token;
    setBusy(true);
    status("");
    try {
      const res = await enrichSyncedHeroicGames(
        host,
        (p) => setSyncProgress(p),
        token,
      );
      status(
        (token.cancelled ? "Enrichment cancelled: " : "Metadata & artwork synced: ") +
          `${res.enriched}/${res.total} updated` +
          (res.failed ? ` (${res.failed} failed)` : "") +
          ".",
      );
    } catch (e) {
      status(e instanceof Error ? e.message : "Metadata & artwork sync failed.");
    } finally {
      cancelRef.current = null;
      setSyncProgress(null);
      setBusy(false);
    }
  }

  async function runCleanup(scope: "uninstalled" | "all") {
    if (syncProgress) return;
    setBusy(true);
    status("");
    try {
      const res = await removeManagedHeroicShortcuts(host, scope, (p) =>
        setSyncProgress(p),
      );
      status(
        `Removed ${res.removed} plugin-managed shortcut${res.removed === 1 ? "" : "s"}. Pre-existing shortcuts were left untouched.`,
      );
    } catch (e) {
      status(e instanceof Error ? e.message : "Cleanup failed.");
    } finally {
      setSyncProgress(null);
      setBusy(false);
    }
  }

  async function toggleNativeInjection(enabled: boolean) {
    try {
      await updateSettingsInSession({ injectIntoNativeLibrary: enabled });
      status(
        enabled
          ? "Heroic games now appear inline in Steam All Games & Installed."
          : "Inline Steam Library injection paused.",
      );
    } catch {
      status("Could not save native injection setting.");
    }
  }

  async function toggleSteamPlatform(enabled: boolean) {
    try {
      await updateSettingsInSession({ treatAsSteamPlatform: enabled });
      status(
        enabled
          ? "Heroic games now report Platform: Steam with accurate installed state."
          : "Heroic games restored to standard Non-Steam platform metadata.",
      );
    } catch {
      status("Could not save platform metadata setting.");
    }
  }

  async function matchSelectedInQam() {
    if (!game) return;
    setBusy(true);
    status("Matching with Steam catalogue…");
    try {
      const key = heroicKeyOf(game);
      const res = await api.matchGame(key, false);
      if (res.mapping) {
        updateMappingInSession(res.mapping, res.metadata);
        if (res.mapping.steamAppId) {
          const deck = res.metadata?.deckCompat?.label;
          const pdb = res.metadata?.protonDb?.tier;
          const extra = [deck ? `Deck: ${deck}` : "", pdb ? `ProtonDB: ${pdb}` : ""]
            .filter(Boolean)
            .join(" · ");
          status(
            `Matched Steam #${res.mapping.steamAppId}` +
              (extra ? ` (${extra})` : "."),
          );
        } else if (res.mapping.matchSource === "ambiguous") {
          status("Multiple Steam matches found. Open Full Details to choose.");
        } else {
          status("No confident Steam match found. Open Full Details to search manually.");
        }
      } else if (res.offline) {
        status(
          res.error ? `Steam match failed: ${res.error}` : "Steam Store unreachable.",
        );
      }
    } catch (e) {
      status(e instanceof Error ? e.message : "Steam matching failed.");
    } finally {
      setBusy(false);
    }
  }

  const button = (label: string, click: () => void, allowWhileBusy = false) => (
    <PanelSectionRow>
      <ButtonItem
        layout="below"
        disabled={allowWhileBusy ? false : busy}
        onClick={click}
      >
        {label}
      </ButtonItem>
    </PanelSectionRow>
  );

  function show(next?: Game) {
    check(undefined);
    status("");
    select(next);
  }

  function openFullLibrary(preselect?: Game) {
    setPendingGameKey(preselect ? heroicKeyOf(preselect) : null);
    Navigation.Navigate(HEROIC_LIBRARY_ROUTE);
    Navigation.CloseSideMenus();
  }

  const games = session.games;
  const warnings = session.warnings;
  const installedCount = games.filter((g) => g.installed).length;
  const syncedCount = games.filter((g) => {
    const k = heroicKeyOf(g);
    return Boolean(session.liveShortcuts[k] ?? session.mappings[k]?.shortcutId);
  }).length;
  const managedCount = Object.values(session.mappings).filter(
    (m) => m.managedByPlugin && (session.liveShortcuts[m.heroicKey] ?? m.shortcutId),
  ).length;
  const managedUninstalledCount = games.filter((g) => {
    if (g.installed) return false;
    const k = heroicKeyOf(g);
    const m = session.mappings[k];
    return Boolean(m?.managedByPlugin && (session.liveShortcuts[k] ?? m.shortcutId));
  }).length;

  return (
    <PanelSection title="Heroic Integration">
      {!game && (
        <>
          <PanelSectionRow>
            <div style={{ fontSize: 12, color: "#b7cddd", lineHeight: 1.45 }}>
              {installedCount} installed · {syncedCount} in Steam Library ·{" "}
              {games.length} total in Heroic
            </div>
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Inject into Steam All Games & Installed"
              description="Shows synced Heroic games directly inline with native Steam games."
              checked={session.settings.injectIntoNativeLibrary}
              disabled={busy}
              onChange={(v) => void toggleNativeInjection(v)}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Set Platform Metadata to Steam"
              description="Marks synced Heroic games as Steam platform with accurate Installed/Uninstalled state (works with TabMaster)."
              checked={session.settings.treatAsSteamPlatform}
              disabled={busy || !session.settings.injectIntoNativeLibrary}
              onChange={(v) => void toggleSteamPlatform(v)}
            />
          </PanelSectionRow>

          <PanelSectionRow>
            <ToggleField
              label="Auto-apply Steam & Heroic artwork"
              description="Syncs vertical grid, hero banner, logo, and header art to synced shortcuts."
              checked={session.settings.autoApplyArtwork}
              disabled={busy}
              onChange={(v) => void updateSettingsInSession({ autoApplyArtwork: v })}
            />
          </PanelSectionRow>

          {syncProgress ? (
            <>
              <PanelSectionRow>
                <div style={{ fontSize: 12, color: "#9ee2b5" }}>
                  Processing {syncProgress.done}/{syncProgress.total}
                  {syncProgress.currentTitle ? ` — ${syncProgress.currentTitle}` : ""}
                </div>
              </PanelSectionRow>
              {cancelRef.current &&
                button(
                  "Cancel Sync",
                  () => {
                    if (cancelRef.current) cancelRef.current.cancelled = true;
                  },
                  true,
                )}
            </>
          ) : (
            <>
              {button(
                `Sync Installed to Steam (${installedCount})`,
                () => void runSync("installed"),
              )}
              {button(
                `Sync All Heroic Games (${games.length})`,
                () => void runSync("all"),
              )}
              {syncedCount > 0 &&
                button(
                  `Sync Metadata & Artwork (${syncedCount})`,
                  () => void runEnrichSynced(),
                )}
              {managedUninstalledCount > 0 &&
                button(
                  `Remove Uninstalled Synced (${managedUninstalledCount})`,
                  () => void runCleanup("uninstalled"),
                )}
              {managedCount > 0 &&
                button(
                  `Remove All Plugin-Synced (${managedCount})`,
                  () => void runCleanup("all"),
                )}
            </>
          )}

          {button(
            games.length
              ? `Open Heroic Library (${installedCount}/${games.length})`
              : "Open Heroic Library",
            () => openFullLibrary(),
          )}
        </>
      )}
      {!game && games.length > 0 && (
        <Browser
          games={games}
          filters={filters}
          update={update}
          open={show}
          busy={busy}
        />
      )}
      {game && (
        <>
          <PanelSectionRow>
            <div
              style={{
                background: "#192735",
                padding: 14,
                borderLeft: "3px solid #65d6ca",
                overflowWrap: "anywhere",
              }}
            >
              <small>{game.store}</small>
              <div style={{ fontSize: 19, fontWeight: 600, margin: "6px 0" }}>
                {game.title}
              </div>
              <div>{game.installed ? "Installed" : "Not installed"}</div>
              {(() => {
                const m = session.mappings[heroicKeyOf(game)];
                if (!m || m.matchSource === "unresolved") {
                  return (
                    <small style={{ display: "block", color: "#9eb8cf" }}>
                      Steam metadata: Not matched yet
                    </small>
                  );
                }
                if (m.steamAppId) {
                  const sum = session.metadataSummaries[String(m.steamAppId)];
                  const badges = [
                    `Steam #${m.steamAppId}`,
                    sum?.deckCompat?.label ? `Deck ${sum.deckCompat.label}` : "",
                    sum?.protonDb?.tier ? `ProtonDB ${sum.protonDb.tier}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <small style={{ display: "block", color: "#9ee2b5" }}>
                      {badges}
                    </small>
                  );
                }
                return (
                  <small style={{ display: "block", color: "#ffd28a" }}>
                    Steam metadata:{" "}
                    {m.matchSource === "ambiguous" ? "Needs manual pick" : "Unmatched"}
                  </small>
                );
              })()}
              <small>
                Cached {new Date(game.modified * 1000).toLocaleDateString()}
              </small>
            </div>
          </PanelSectionRow>
          {game.installed ? (
            checked === undefined ? (
              button("Find Steam shortcut", () => action("find"))
            ) : checked === null ? (
              button("Add non-Steam shortcut", () => action("create"))
            ) : (
              <>
                {button("Play through Heroic", () => action("play"))}
                {button("Open Steam game page", () => action("page"))}
              </>
            )
          ) : (
            <p>Install in Heroic, then refresh.</p>
          )}
          {button("Match Steam metadata", () => void matchSelectedInQam())}
          {button("Open Details & Steam Match", () => openFullLibrary(game))}
          {button("Back to library", () => show())}
        </>
      )}
      <div aria-live="polite">{busy ? "Checking library…" : message}</div>
      {warnings.map((w) => (
        <p key={w}>{w}</p>
      ))}
      {button("Refresh local cache", refresh)}
    </PanelSection>
  );
}

class QamErrorBoundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidCatch(error: unknown, info: { componentStack?: string }) {
    const msg = error instanceof Error ? `${error.message} ${error.stack || ""}` : String(error);
    void api
      .logDiagnostic(`QAM render error: ${msg.slice(0, 400)} ${(info?.componentStack || "").slice(0, 300)}`)
      .catch(() => {});
  }
  render() {
    if (this.state.error) {
      return (
        <PanelSection title="Heroic Integration">
          <PanelSectionRow>
            <div style={{ fontSize: 12, color: "#ffb4b4", overflowWrap: "anywhere" }}>
              Panel error: {this.state.error}
            </div>
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => this.setState({ error: null })}>
              Retry
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      );
    }
    return this.props.children;
  }
}

export default definePlugin(() => {
  setNativeDiagnosticLogger((msg) => {
    void api.logDiagnostic(msg).catch(() => {});
  });
  const safeInit = (label: string, fn: () => () => void): (() => void) => {
    try {
      return fn();
    } catch (e) {
      const detail = e instanceof Error ? `${e.message} | ${(e.stack || "").split("\n")[1] || ""}` : String(e);
      void api.logDiagnostic(`patch init skipped [${label}]: ${detail}`).catch(() => {});
      return () => {};
    }
  };

  const removeBridge = safeInit("interop", () =>
    installInteropBridge(window as unknown as Record<string, unknown>),
  );
  const removeNativeCollections = safeInit("collections", () =>
    installNativeCollectionPatch(host),
  );
  const removeInstallWizard = safeInit("installWizard", () =>
    installNativeInstallWizardPatch(host),
  );
  const removeStoreLink = safeInit("storeLink", () =>
    installNativeStoreLinkPatch(host, Navigation),
  );
  const removeAppDetails = safeInit("appDetails", () =>
    installNativeAppDetailsPatch(host),
  );
  const removeNativeAppPage = safeInit("appPage", () =>
    installNativeAppPagePatch(),
  );
  const removeGameInfoStore = safeInit("gameInfoStore", () =>
    installGameInfoStorePatch(),
  );

  if (typeof routerHook?.addRoute === "function") {
    routerHook.addRoute(HEROIC_LIBRARY_ROUTE, () => (
      <HeroicLibraryPage host={host} />
    ));
  }

  // Hydrate Heroic library + scan existing Steam shortcuts on boot so native
  // Steam All Games / Installed & Game Pages work immediately without opening QAM.
  void refreshLibrarySession(host, {
    scanShortcuts: true,
    loadSettings: true,
  });

  return {
    name: "Heroic Integration",
    icon: (
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path d="M3 3h5v7h8V3h5v18h-5v-7H8v7H3z" />
      </svg>
    ),
    content: (
      <QamErrorBoundary>
        <Library />
      </QamErrorBoundary>
    ),
    onDismount() {
      if (typeof routerHook?.removeRoute === "function") {
        routerHook.removeRoute(HEROIC_LIBRARY_ROUTE);
      }
      removeGameInfoStore();
      removeNativeAppPage();
      removeAppDetails();
      removeStoreLink();
      removeInstallWizard();
      removeNativeCollections();
      removeBridge();
      setNativeDiagnosticLogger(null);
    },
  };
});
