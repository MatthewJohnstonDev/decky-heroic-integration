import { openFilePicker, type FileSelectionType } from "@decky/api";
import {
  DialogBody,
  DialogButton,
  DialogHeader,
  DropdownItem,
  Focusable,
  ModalRoot,
  showModal,
  ToggleField,
} from "@decky/ui";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api, type Diagnostics, type MatchBackupSummary } from "./api";
import {
  backupMatches,
  countMatchChoices,
  describeMatchCounts,
  formatBackupDate,
  listMatchBackups,
  restoreMatches,
} from "./backupActions";
import { hookHealth, subscribeHooks, type HookState } from "./health";
import { startRematchReview } from "./libraryMatch";
import {
  refreshLibrarySession,
  updateSettingsInSession,
  useLibrarySession,
} from "./session";
import type { Host } from "./steam";
import type { PluginSettings } from "./types";

const HOOK_NAMES: Record<string, string> = {
  interop: "Plugin interop",
  collections: "All Games and Installed",
  downloadStatus: "Download progress",
  libraryMatch: "Library matching",
  downloadsPage: "Steam Downloads page",
  installer: "Install dialog",
  installWizard: "Steam Install button",
  storeLink: "Store links",
  appDetails: "Game descriptions",
  appPage: "Game page details",
  gameInfoStore: "Game Info store link",
  libraryRoute: "Heroic Library page",
};

const STATE_LABELS: Record<HookState, string> = {
  ok: "Working",
  degraded: "Limited",
  failed: "Unavailable",
};

const STATE_COLORS: Record<HookState, string> = {
  ok: "#9ee2b5",
  degraded: "#ffd28a",
  failed: "#ffb4b4",
};

const note12 = { fontSize: 12, color: "#b7cddd", lineHeight: 1.45 };

function sentence(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
}

function backupLabel(b: MatchBackupSummary) {
  return `${formatBackupDate(b.createdAt)}${b.automatic ? " (automatic)" : ""}`;
}

type BackupList = { directory: string; backups: MatchBackupSummary[] };
type RestoreTarget = {
  path: string;
  label: string;
  summary?: MatchBackupSummary;
};

const panel = {
  marginTop: 12,
  padding: 10,
  borderRadius: 6,
  background: "rgba(255,255,255,0.05)",
  fontSize: 12,
  color: "#b8cfe3",
  lineHeight: 1.5,
  overflowWrap: "anywhere" as const,
};

function SettingsModal({
  host,
  closeModal,
}: {
  host: Host;
  closeModal?: () => void;
}) {
  const session = useLibrarySession();
  const settings = session.settings;
  const hooks = useSyncExternalStore(subscribeHooks, hookHealth);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [versions, setVersions] = useState<Diagnostics | null>(null);
  const [backups, setBackups] = useState<BackupList | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [target, setTarget] = useState<RestoreTarget>();
  const counts = useMemo(
    () => countMatchChoices(session.mappings),
    [session.mappings],
  );
  // Before the backend answers, the session holds safe placeholders.
  const disabled = busy || !session.loaded;

  async function loadBackups() {
    const list = await listMatchBackups();
    setBackups(list);
    return list;
  }

  useEffect(() => {
    void loadBackups().catch(() => {});
  }, []);

  useEffect(() => {
    let open = true;
    api
      .diagnostics()
      .then((result) => {
        if (open) setVersions(result);
      })
      .catch(() => {});
    return () => {
      open = false;
    };
  }, []);

  async function apply(patch: Partial<PluginSettings>, saved: string) {
    setBusy(true);
    setNote("");
    try {
      await updateSettingsInSession(patch);
      setNote(saved);
    } catch {
      setNote("Could not save settings.");
    } finally {
      setBusy(false);
    }
  }

  async function clearCache() {
    setBusy(true);
    setNote("");
    try {
      await api.clearMetadataCache();
      await refreshLibrarySession(host);
      setNote("Metadata cache cleared. Manual Steam matches were kept.");
    } catch {
      setNote("Could not clear the metadata cache.");
    } finally {
      setBusy(false);
    }
  }

  async function rematchReview() {
    setBusy(true);
    setNote("");
    try {
      const res = await startRematchReview();
      if ("error" in res) {
        setNote(res.error);
      } else if (res.count === 0) {
        setNote("No unmatched or ambiguous games to re-match.");
      } else {
        await refreshLibrarySession(host);
        setNote(
          `Re-matching ${res.count} game${res.count === 1 ? "" : "s"} in the background. Open Heroic Library to track progress.`,
        );
      }
    } catch {
      setNote("Could not start re-matching.");
    } finally {
      setBusy(false);
    }
  }

  async function runMatchBackup() {
    setBusy(true);
    setNote("");
    try {
      setNote(await backupMatches());
      await loadBackups().catch(() => {});
    } catch {
      setNote("Could not save the match backup.");
    } finally {
      setBusy(false);
    }
  }

  async function openMatchRestore() {
    setBusy(true);
    setNote("");
    try {
      await loadBackups();
      setRestoring(true);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not list backups.");
    } finally {
      setBusy(false);
    }
  }

  async function pickMatchFile() {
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
        setTarget({
          path: picked.realpath,
          label: picked.realpath.split("/").pop() || picked.realpath,
        });
    } catch {
      // Closing the picker rejects; nothing to do.
    }
  }

  async function runMatchRestore(path: string) {
    setBusy(true);
    setNote("Restoring Steam matches…");
    try {
      setNote(await restoreMatches(host, path));
    } catch {
      setNote("Could not restore the match backup.");
    } finally {
      setTarget(undefined);
      setRestoring(false);
      setBusy(false);
      void loadBackups().catch(() => {});
    }
  }

  const close = () => {
    if (!busy) closeModal?.();
  };
  // B steps back out of the restore screens before it closes settings.
  // Steam runs `onCancel() || closeModal()`, so true keeps the dialog open.
  const back = () => {
    if (busy) return true;
    if (target) setTarget(undefined);
    else if (restoring) setRestoring(false);
    else return false;
    return true;
  };
  const latest = backups?.backups[0];
  const capabilities = session.capabilities;

  return (
    <ModalRoot
      closeModal={close}
      onCancel={back}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>
        {restoring ? "Restore Steam Matches" : "Heroic Integration Settings"}
      </DialogHeader>
      <DialogBody>
        {note && (
          <div
            aria-live="polite"
            style={{ fontSize: 13, color: "#9ee2b5", marginBottom: 10 }}
          >
            {note}
          </div>
        )}
        {restoring ? (
          target ? (
            <>
              <div style={{ fontSize: 15, overflowWrap: "anywhere" }}>
                Restore Steam matches from {target.label}?
              </div>
              <div style={{ ...note12, marginTop: 8 }}>
                {target.summary &&
                  `${sentence(describeMatchCounts(target.summary))} `}
                Adds saved manual matches, “no Steam match” choices and sync
                preferences. Choices you changed since are kept, and automatic matches
                only fill games that haven’t been checked. Shortcuts and
                collections stay as they are. Your current matches are backed up
                first.
              </div>
              <Focusable
                flow-children="row"
                style={{ display: "flex", gap: 10, marginTop: 14 }}
              >
                <DialogButton
                  style={{ flex: "1 1 0" }}
                  disabled={busy}
                  onClick={() => void runMatchRestore(target.path)}
                >
                  {busy ? "Restoring…" : "Restore"}
                </DialogButton>
                <DialogButton
                  style={{ flex: "1 1 0" }}
                  disabled={busy}
                  onClick={() => setTarget(undefined)}
                >
                  Cancel
                </DialogButton>
              </Focusable>
            </>
          ) : (
            <>
              <div style={note12}>
                {backups?.backups.length
                  ? "Choose a backup. Games are matched by their Heroic store copy, so restoring works after a reinstall."
                  : "No backups yet."}{" "}
                Backups are saved in {backups?.directory}.
              </div>
              <Focusable
                flow-children="column"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  marginTop: 10,
                }}
              >
                {backups?.backups.map((b) => (
                  <DialogButton
                    key={b.name}
                    disabled={busy}
                    onClick={() =>
                      setTarget({
                        path: b.path,
                        label: backupLabel(b),
                        summary: b,
                      })
                    }
                  >
                    {backupLabel(b)}
                    <div style={note12}>{sentence(describeMatchCounts(b))}</div>
                  </DialogButton>
                ))}
                <DialogButton
                  disabled={busy}
                  onClick={() => void pickMatchFile()}
                >
                  Choose a file…
                </DialogButton>
                <DialogButton
                  disabled={busy}
                  onClick={() => setRestoring(false)}
                >
                  Back
                </DialogButton>
              </Focusable>
            </>
          )
        ) : (
          <>
            <ToggleField
              label="Inject into Steam All Games & Installed"
              description="Shows synced Heroic games inline with Steam games."
              checked={settings.injectIntoNativeLibrary}
              disabled={disabled}
              onChange={(v) =>
                void apply(
                  { injectIntoNativeLibrary: v },
                  v
                    ? "Heroic games now appear in All Games and Installed."
                    : "Heroic games no longer appear in Steam's collections.",
                )
              }
            />
            <ToggleField
              label="Set Platform Metadata to Steam"
              description="Marks synced Heroic games as Steam games with their installed state, for filters such as TabMaster."
              checked={settings.treatAsSteamPlatform}
              disabled={disabled || !settings.injectIntoNativeLibrary}
              onChange={(v) =>
                void apply(
                  { treatAsSteamPlatform: v },
                  v
                    ? "Heroic games now report Platform: Steam."
                    : "Heroic games now report as non-Steam games.",
                )
              }
            />
            <ToggleField
              label="Auto-apply Steam & Heroic artwork"
              description="Adds grid, hero, logo and header art to new shortcuts."
              checked={settings.autoApplyArtwork}
              disabled={disabled}
              onChange={(v) => void apply({ autoApplyArtwork: v }, "Saved.")}
            />
            <ToggleField
              label="Match Steam metadata when viewing a game"
              description="Only confident, unique matches are accepted automatically."
              checked={settings.autoMatchOnView}
              disabled={disabled}
              onChange={(v) => void apply({ autoMatchOnView: v }, "Saved.")}
            />
            <DropdownItem
              label="Heroic Library cards per row"
              disabled={disabled}
              selectedOption={settings.cardsPerRow}
              rgOptions={[3, 4, 5, 6].map((n) => ({
                label: `${n} cards`,
                data: n,
              }))}
              onChange={(option) =>
                void apply({ cardsPerRow: Number(option.data) }, "Saved.")
              }
            />

            <div style={panel}>
              <strong>Steam matches</strong>
              <div>{sentence(describeMatchCounts(counts))}</div>
              <div>
                {latest
                  ? `Newest backup: ${backupLabel(latest)}.`
                  : "No backups yet."}{" "}
                Changes are backed up automatically to{" "}
                {backups?.directory ?? "~/Documents/Heroic Match Backups"}.
                Shortcuts aren’t included.
              </div>
              <Focusable
                flow-children="row"
                style={{
                  display: "flex",
                  gap: 8,
                  flexWrap: "wrap",
                  marginTop: 8,
                }}
              >
                <DialogButton
                  style={{ width: "auto" }}
                  disabled={disabled}
                  onClick={() => void runMatchBackup()}
                >
                  Back Up Matches
                </DialogButton>
                <DialogButton
                  style={{ width: "auto" }}
                  disabled={disabled}
                  onClick={() => void openMatchRestore()}
                >
                  Restore Matches…
                </DialogButton>
              </Focusable>
            </div>

            <div style={panel}>
              <div>
                <strong>Versions:</strong> Plugin{" "}
                {versions?.plugin || "unknown"} · Decky{" "}
                {versions?.decky || "unknown"} · Steam build{" "}
                {versions?.steam || "unknown"} · Heroic{" "}
                {versions ? versions.heroic || "not found" : "checking…"}
              </div>
              {capabilities && (
                <>
                  <div>
                    <strong>Heroic:</strong>{" "}
                    {capabilities.installMode === "flatpak"
                      ? "Flatpak. Installs run in the background with Heroic's tools."
                      : capabilities.installMode === "native"
                        ? "Native package. Installs open Heroic."
                        : "Not found."}
                  </div>
                  <div>
                    <strong>Store caches:</strong>{" "}
                    {Object.entries(capabilities.stores)
                      .map(
                        ([name, store]) =>
                          `${name} ${store.available ? "ready" : "missing"}`,
                      )
                      .join(" · ")}
                  </div>
                </>
              )}
            </div>

            <div style={panel}>
              <strong>Steam integration</strong>
              {hooks.length === 0 && <div>Not loaded yet.</div>}
              {hooks.map((hook) => (
                <div key={hook.name}>
                  {HOOK_NAMES[hook.name] ?? hook.name}:{" "}
                  <span style={{ color: STATE_COLORS[hook.state] }}>
                    {STATE_LABELS[hook.state]}
                  </span>
                  {hook.detail && ` · ${hook.detail}`}
                </div>
              ))}
            </div>

            <Focusable
              flow-children="row"
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 10,
                marginTop: 14,
              }}
            >
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <DialogButton
                  style={{ width: "auto" }}
                  disabled={busy}
                  onClick={() => void rematchReview()}
                >
                  Re-match Unmatched &amp; Ambiguous
                </DialogButton>
                <DialogButton
                  style={{ width: "auto" }}
                  disabled={busy}
                  onClick={() => void clearCache()}
                >
                  Clear Metadata Cache
                </DialogButton>
              </div>
              <DialogButton
                style={{ width: "auto" }}
                disabled={busy}
                onClick={close}
              >
                Close
              </DialogButton>
            </Focusable>
          </>
        )}
      </DialogBody>
    </ModalRoot>
  );
}

export function showSettings(host: Host) {
  showModal(<SettingsModal host={host} />);
}
