import {
  openFilePicker,
  useQuickAccessVisible,
  type FileSelectionType,
} from "@decky/api";
import {
  hasNativeInstallHandoff,
  returnToRunningApp,
  runningAppId,
} from "./nativeSteam";
import { DownloadRow, showInstaller } from "./InstallDialog";
import { showUninstaller } from "./UninstallDialog";
import { showUpdater } from "./UpdateDialog";
import { refreshUpdates } from "./downloads";
import { useUpdating } from "./downloadState";
import { api, type BackupSummary } from "./api";
import {
  autoBackupCollections,
  backupCollections,
  formatBackupDate,
  listCollectionBackups,
  restoreCollections,
} from "./backupActions";
import {
  ButtonItem,
  Navigation,
  PanelSection,
  PanelSectionRow,
} from "@decky/ui";
import { Component, type ReactNode, useEffect, useState } from "react";
import {
  refreshLibrarySession,
  sessionSignal,
  setPendingGameKey,
  updateMappingInSession,
  useLibrarySession,
} from "./session";
import { Browser, defaults } from "./browser";
import { showSettings } from "./SettingsModal";
import {
  heroicKeyOf,
  openHeroicLauncher,
  type Game,
  type Host,
} from "./steam";
import { managedGames, performShortcutAction } from "./shortcuts";
import {
  duplicateShortcuts,
  enrichSyncedHeroicGames,
  isSyncRunning,
  removeDuplicateShortcut,
  removeManagedHeroicShortcuts,
  skippedInBulkSync,
  syncHeroicLibraryToSteam,
  useSyncState,
  type CancelToken,
  type DuplicateShortcut,
} from "./sync";
import { HEROIC_LIBRARY_ROUTE } from "./types";

function Library({ host }: { host: Host }) {
  const session = useLibrarySession();
  const visible = useQuickAccessVisible?.() ?? true;
  const [filters, update] = useState(defaults);
  const [selected, select] = useState<Game>();
  const game =
    selected &&
    session.games.find((g) => heroicKeyOf(g) === heroicKeyOf(selected));
  const updating = useUpdating(game ? heroicKeyOf(game) : "");
  const skipped = game && skippedInBulkSync(
    game, session.mappings[heroicKeyOf(game)], !!session.liveShortcuts[heroicKeyOf(game)],
  );
  const [busy, setBusy] = useState(!session.loaded && !isSyncRunning());
  const [message, status] = useState("");
  const [checked, check] = useState<number | null | undefined>();
  const activeSync = useSyncState();
  const syncProgress = activeSync?.progress ?? null;
  const effectiveBusy = busy || Boolean(activeSync);
  const [duplicates, setDuplicates] = useState<DuplicateShortcut[]>();
  const [confirm, setConfirm] = useState<DuplicateShortcut>();
  const [backups, setBackups] = useState<{
    directory: string;
    backups: BackupSummary[];
  }>();
  const [restoreTarget, setRestoreTarget] = useState<{
    path: string;
    label: string;
  }>();

  async function refresh() {
    setBusy(true);
    check(undefined);
    status("");
    const data = await refreshLibrarySession(host);
    select(undefined);
    update((current) => ({ ...current, page: 0 }));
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
    if (!isSyncRunning()) void refresh();
  }, []);

  async function action(mode: "find" | "create" | "play" | "page") {
    if (!game) return;
    setBusy(true);
    status("");
    try {
      const id = await performShortcutAction(host, game, mode);
      check(id);
      if (!id && (mode === "play" || mode === "page"))
        status("Shortcut missing. Check Steam before adding another.");
      if (id && mode === "play") {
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
    if (activeSync) return;
    const token: CancelToken = { cancelled: false };
    setBusy(true);
    status("");
    try {
      const res = await syncHeroicLibraryToSteam(host, mode, undefined, token);
      status(
        (token.cancelled ? "Sync cancelled: " : "Steam sync complete: ") +
          `${res.created} added, ${res.reused} linked` +
          (res.skippedSteam ? `, ${res.skippedSteam} already in Steam` : "") +
          (res.skippedCopies
            ? `, ${res.skippedCopies} duplicate Heroic ${res.skippedCopies === 1 ? "copy" : "copies"} skipped`
            : "") +
          (res.skippedExtras
            ? `, ${res.skippedExtras} non-game extra${res.skippedExtras === 1 ? "" : "s"} skipped`
            : "") +
          (res.enriched ? `, ${res.enriched} matched` : "") +
          (res.failed ? `, ${res.failed} failed` : "") +
          ". Open Steam Library → All Games / Installed.",
      );
    } catch (e) {
      status(e instanceof Error ? e.message : "Steam sync failed.");
    } finally {
      setBusy(false);
    }
  }

  async function runEnrichSynced() {
    if (activeSync) return;
    const token: CancelToken = { cancelled: false };
    setBusy(true);
    status("");
    try {
      const res = await enrichSyncedHeroicGames(host, undefined, token);
      status(
        (token.cancelled
          ? "Enrichment cancelled: "
          : "Metadata & artwork synced: ") +
          `${res.enriched}/${res.total} updated` +
          (res.failed ? ` (${res.failed} failed)` : "") +
          ".",
      );
    } catch (e) {
      status(
        e instanceof Error ? e.message : "Metadata & artwork sync failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function runCleanup(scope: "uninstalled" | "all") {
    if (activeSync) return;
    setBusy(true);
    status("");
    try {
      // Steam forgets a shortcut's collections when it is removed.
      await autoBackupCollections(host);
      const res = await removeManagedHeroicShortcuts(host, scope);
      status(
        `Removed ${res.removed} plugin-managed shortcut${res.removed === 1 ? "" : "s"}. ${res.failed ? res.failed + " skipped or failed." : "Pre-existing shortcuts were left untouched."}`,
      );
    } catch (e) {
      status(e instanceof Error ? e.message : "Cleanup failed.");
    } finally {
      setBusy(false);
    }
  }

  async function reviewDuplicates() {
    setBusy(true);
    status("");
    try {
      const snapshot = await refreshLibrarySession(host);
      if (!snapshot?.scan.complete) {
        status(
          "Steam shortcut scan incomplete. Refresh before reviewing duplicates.",
        );
        return;
      }
      setDuplicates(duplicateShortcuts(host));
    } catch {
      status("Could not check duplicate shortcuts.");
    } finally {
      setBusy(false);
    }
  }

  async function removeDuplicate(item: DuplicateShortcut) {
    setBusy(true);
    try {
      await autoBackupCollections(host);
      const removed = await removeDuplicateShortcut(host, item);
      status(
        removed
          ? "Shortcut removed. Game files were kept."
          : "Skipped. The shortcut changed, is running, or has custom launch options.",
      );
      setDuplicates(duplicateShortcuts(host));
    } catch {
      setDuplicates(undefined);
      status("Could not confirm removal. Refresh the library.");
    } finally {
      setConfirm(undefined);
      setBusy(false);
    }
  }

  async function runBackup() {
    setBusy(true);
    status("");
    try {
      status(await backupCollections(host));
    } catch {
      status("Could not save the collection backup.");
    } finally {
      setBusy(false);
    }
  }

  async function openRestore() {
    setBusy(true);
    status("");
    try {
      setBackups(await listCollectionBackups());
    } catch (e) {
      status(e instanceof Error ? e.message : "Could not list backups.");
    } finally {
      setBusy(false);
    }
  }

  async function pickBackupFile() {
    try {
      const picked = await openFilePicker(
        0 as FileSelectionType,
        backups?.directory || "/home/deck",
        true,
        true,
        undefined,
        ["json"],
      );
      if (picked?.realpath)
        setRestoreTarget({
          path: picked.realpath,
          label: picked.realpath.split("/").pop() || picked.realpath,
        });
    } catch {
      // Closing the picker rejects; nothing to do.
    }
  }

  async function runRestore(path: string) {
    setBusy(true);
    status("Restoring collections…");
    try {
      status(await restoreCollections(host, path));
    } catch {
      status("Could not restore the collection backup.");
    } finally {
      setRestoreTarget(undefined);
      setBackups(undefined);
      setBusy(false);
    }
  }

  async function openHeroic() {
    setBusy(true);
    status("");
    try {
      const opened = await openHeroicLauncher(
        host,
        session.heroicLauncherAppId,
        sessionSignal(),
      );
      status(opened.message);
    } catch (e) {
      status(e instanceof Error ? e.message : "Could not open Heroic.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleSkipSync() {
    if (!game) return;
    setBusy(true);
    status("");
    const key = heroicKeyOf(game);
    const nextSkip = !skipped;
    try {
      const res = await api.setSkipSync([key], nextSkip);
      const updated = res.mappings[key];
      if (updated) updateMappingInSession(updated, null, "sync");
      status(
        nextSkip
          ? "Skipped from future bulk Steam syncs."
          : "Allowed in bulk Steam syncs again.",
      );
    } catch {
      status("Could not update sync exclusion.");
    } finally {
      setBusy(false);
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
          const extra = [
            deck ? `Deck: ${deck}` : "",
            pdb ? `ProtonDB: ${pdb}` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          status(
            `Matched Steam #${res.mapping.steamAppId}` +
              (extra ? ` (${extra})` : "."),
          );
        } else if (res.mapping.matchSource === "ambiguous") {
          status("Multiple Steam matches found. Open Full Details to choose.");
        } else {
          status(
            "No confident Steam match found. Open Full Details to search manually.",
          );
        }
      } else if (res.offline) {
        status(
          res.error
            ? `Steam match failed: ${res.error}`
            : "Steam Store unreachable.",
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
        disabled={allowWhileBusy ? false : effectiveBusy}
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
  const runningId = visible ? runningAppId(host) : undefined;
  const runningGame =
    runningId &&
    games.find(
      (g) => g.installed && session.liveShortcuts[heroicKeyOf(g)] === runningId,
    );
  const warnings = session.warnings;
  const installedCount = games.filter((g) => g.installed).length;
  const syncedCount = games.filter(
    (g) => session.liveShortcuts[heroicKeyOf(g)],
  ).length;
  const managedCount = managedGames(session, "all").length;
  const managedUninstalledCount = managedGames(session, "uninstalled").length;

  if (backups) {
    return (
      <PanelSection title="Restore Collections">
        {restoreTarget ? (
          <>
            <PanelSectionRow>
              Restore collections from {restoreTarget.label}? Games are added
              back to their saved collections, Favorites and Hidden. Nothing is
              removed from a collection, and missing collections are created.
            </PanelSectionRow>
            {button("Cancel", () => setRestoreTarget(undefined))}
            {button("Restore", () => void runRestore(restoreTarget.path))}
          </>
        ) : (
          <>
            <PanelSectionRow>
              <div style={{ fontSize: 12, color: "#b7cddd", lineHeight: 1.45 }}>
                {backups.backups.length
                  ? "Choose a backup. Games are matched by their Heroic store copy, so restoring works after shortcuts are recreated."
                  : "No backups yet."}{" "}
                Backups are saved in {backups.directory}.
              </div>
            </PanelSectionRow>
            <div aria-live="polite">{message}</div>
            {backups.backups.map((b) => {
              const label = `${formatBackupDate(b.createdAt)}${b.automatic ? " (automatic)" : ""}`;
              return (
                <PanelSectionRow key={b.name}>
                  <ButtonItem
                    layout="below"
                    disabled={effectiveBusy}
                    description={`${b.games} ${b.games === 1 ? "game" : "games"} · ${b.collections} ${b.collections === 1 ? "collection" : "collections"}`}
                    onClick={() => setRestoreTarget({ path: b.path, label })}
                  >
                    {label}
                  </ButtonItem>
                </PanelSectionRow>
              );
            })}
            {button("Choose a file…", () => void pickBackupFile())}
            {button("Back to library", () => setBackups(undefined))}
          </>
        )}
      </PanelSection>
    );
  }

  if (duplicates) {
    return (
      <PanelSection title="Review Duplicate Shortcuts">
        {confirm ? (
          <>
            <PanelSectionRow>
              Remove the {confirm.game.store} shortcut for {confirm.game.title}?
              The {confirm.keep?.store ?? "Steam"} copy and all game files will
              stay.
            </PanelSectionRow>
            {button("Cancel", () => setConfirm(undefined))}
            {button("Confirm removal", () => void removeDuplicate(confirm))}
          </>
        ) : (
          <>
            <PanelSectionRow>
              {duplicates.length
                ? "These plugin shortcuts share a Steam AppID with another copy. Review each before removing it."
                : "No duplicate plugin shortcuts with matching Steam AppIDs."}
            </PanelSectionRow>
            <div aria-live="polite">{message}</div>
            {duplicates.map((item) => (
              <div key={item.id}>
                <PanelSectionRow>
                  {item.game.title} · {item.game.store}
                  {item.game.installed ? " (installed)" : ""}
                  <br />
                  Keep {item.keep?.store ?? "Steam"} · Steam #{item.appId}
                  {item.keep && item.keep.title !== item.game.title && (
                    <div>{item.keep.title}</div>
                  )}
                </PanelSectionRow>
                {button(`Remove ${item.game.store} shortcut`, () =>
                  setConfirm(item),
                )}
              </div>
            ))}
            {button("Back to library", () => setDuplicates(undefined))}
          </>
        )}
      </PanelSection>
    );
  }

  return (
    <PanelSection title="Heroic Integration">
      {runningId &&
        runningGame &&
        button(
          `Return to ${runningGame.title}`,
          () => {
            if (returnToRunningApp(host, runningId))
              Navigation.CloseSideMenus();
            else status("The active game changed. Check the Steam menu.");
          },
          true,
        )}
      <DownloadRow />
      {!game && (
        <>
          <PanelSectionRow>
            <div style={{ fontSize: 12, color: "#b7cddd", lineHeight: 1.45 }}>
              {installedCount} installed · {syncedCount} in Steam Library ·{" "}
              {games.length} total in Heroic
            </div>
          </PanelSectionRow>
          <PanelSectionRow>
            <div style={{ fontSize: 12, color: "#b7cddd", lineHeight: 1.45 }}>
              Bulk sync skips games in your Steam library, including Steam
              Families, and adds one Heroic copy per game. You can add other
              copies from game details.
            </div>
          </PanelSectionRow>

          {syncProgress ? (
            <>
              <PanelSectionRow>
                <div style={{ fontSize: 12, color: "#9ee2b5" }}>
                  Processing {syncProgress.done}/{syncProgress.total}
                  {syncProgress.currentTitle
                    ? ` — ${syncProgress.currentTitle}`
                    : ""}
                </div>
              </PanelSectionRow>
              {activeSync?.cancel &&
                button("Cancel Sync", () => activeSync.cancel?.(), true)}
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
              {managedCount > 0 &&
                button(
                  "Review Duplicate Shortcuts",
                  () => void reviewDuplicates(),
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

          {syncedCount > 0 && !syncProgress && (
            <>
              <PanelSectionRow>
                <div
                  style={{ fontSize: 12, color: "#b7cddd", lineHeight: 1.45 }}
                >
                  Steam keeps non-Steam collections on this device only. Back
                  them up to restore them after a reinstall or re-sync.
                  Automatic backups are kept when they change.
                </div>
              </PanelSectionRow>
              {button("Back Up Collections", () => void runBackup())}
              {button("Restore Collections…", () => void openRestore())}
            </>
          )}

          {button(
            games.length
              ? `Open Heroic Library (${installedCount}/${games.length})`
              : "Open Heroic Library",
            () => openFullLibrary(),
          )}
          {button("Settings & Diagnostics", () => showSettings(host), true)}
        </>
      )}
      {!game && games.length > 0 && (
        <Browser
          games={games}
          filters={filters}
          update={update}
          open={show}
          busy={effectiveBusy}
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
              <div>
                {game.installed
                  ? game.update
                    ? "Installed · Update available"
                    : "Installed"
                  : game.needsRepair
                    ? game.update === "plugin"
                      ? "Update incomplete. Retry the update or repair the game in Heroic."
                      : "Install incomplete. Heroic still lists it, so repair or uninstall it there."
                    : "Not installed"}
              </div>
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
                    sum?.deckCompat?.label
                      ? `Deck ${sum.deckCompat.label}`
                      : "",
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
                    {m.matchSource === "ambiguous"
                      ? "Needs manual pick"
                      : "Unmatched"}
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
                {updating ? (
                  <PanelSectionRow>Updating. Play will be available when the update finishes.</PanelSectionRow>
                ) : button("Play through Heroic", () => action("play"))}
                {button("Open Steam game page", () => action("page"))}
              </>
            )
          ) : (
            <>
              {game.needsRepair
                ? button("Open Heroic to repair", () => void openHeroic())
                : button("Install", () => showInstaller({ host, game }))}
              {session.liveShortcuts[heroicKeyOf(game)] &&
                button("Open Steam game page", () => {
                  Navigation.Navigate(
                    "/library/app/" + session.liveShortcuts[heroicKeyOf(game)],
                  );
                  Navigation.CloseSideMenus();
                })}
            </>
          )}
          {game.update === "plugin" && (game.installed || game.needsRepair)
            ? button(game.needsRepair ? "Retry update" : "Update", () => showUpdater({ host, game }))
            : game.installed && game.update === "heroic"
              ? button("Update in Heroic", () => void openHeroic())
              : null}
          {game.installed &&
            button("Uninstall", () => showUninstaller({ host, game }))}
          {button("Match Steam metadata", () => void matchSelectedInQam())}
          {button(
            skipped ? "Allow in Steam sync" : "Skip in Steam sync",
            () => void toggleSkipSync(),
          )}
          {button("Open Details & Steam Match", () => openFullLibrary(game))}
          {button("Back to library", () => show())}
        </>
      )}
      <div aria-live="polite">
        {message || (effectiveBusy ? "Checking library…" : "")}
      </div>
      {session.settings.injectIntoNativeLibrary &&
        !hasNativeInstallHandoff() && (
          <p>
            Steam’s install action is unavailable. Select a game here to install
            it.
          </p>
        )}
      {warnings.map((w) => (
        <p key={w}>{w}</p>
      ))}
      {button("Refresh local cache", async () => {
        await refresh();
        refreshUpdates();
      })}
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
    const msg =
      error instanceof Error
        ? `${error.message} ${error.stack || ""}`
        : String(error);
    void api
      .logDiagnostic(
        `QAM render error: ${msg.slice(0, 400)} ${(info?.componentStack || "").slice(0, 300)}`,
      )
      .catch(() => {});
  }
  render() {
    if (this.state.error) {
      return (
        <PanelSection title="Heroic Integration">
          <PanelSectionRow>
            <div
              style={{
                fontSize: 12,
                color: "#ffb4b4",
                overflowWrap: "anywhere",
              }}
            >
              Panel error: {this.state.error}
            </div>
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              onClick={() => this.setState({ error: null })}
            >
              Retry
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      );
    }
    return this.props.children;
  }
}

export function QuickAccess({ host }: { host: Host }) {
  return (
    <QamErrorBoundary>
      <Library host={host} />
    </QamErrorBoundary>
  );
}
