import {
  DialogBody,
  DialogButton,
  DialogButtonPrimary,
  DialogHeader,
  ModalRoot,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { api, type UninstallPlan } from "./api";
import { activeDownload, refreshDownload, trackDownload } from "./downloads";
import {
  actionButton,
  alertStyle,
  DialogActions,
  DownloadRow,
} from "./InstallDialog";
import { openDialog } from "./modal";
import { getSession, sessionSignal } from "./session";
import { heroicKeyOf, openHeroicLauncher, type Game, type Host } from "./steam";

type Props = { host: Host; game: Game; closeModal?: () => void };

function UninstallDialog({
  host,
  game,
  closeModal,
  release,
}: Props & { release: () => void }) {
  useEffect(() => release, [release]);
  function close() {
    closeModal?.();
    release();
  }
  const key = heroicKeyOf(game);
  const [plan, setPlan] = useState<UninstallPlan>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [monitoring] = useState(() => !!activeDownload());
  const signal = sessionSignal();
  useEffect(() => {
    if (monitoring) return;
    let open = true;
    setError("");
    setPlan(undefined);
    api
      .prepareUninstall(key)
      .then((result) => {
        if (!open || signal.aborted) return;
        if ("error" in result) setError(result.error);
        else setPlan(result);
      })
      .catch(() => {
        if (open) setError("Uninstaller unavailable. Retry or open Heroic.");
      });
    return () => {
      open = false;
    };
  }, [attempt, key, monitoring, signal]);

  async function run(task: () => Promise<string | void>) {
    if (busy || signal.aborted) return;
    setBusy(true);
    setError("");
    try {
      const problem = await task();
      if (signal.aborted) return;
      if (problem) setError(problem);
      else close();
    } catch (err) {
      if (signal.aborted) return;
      // A lost RPC response doesn't mean the uninstall failed to start.
      refreshDownload();
      setError(
        err instanceof Error ? err.message : "Could not uninstall the game.",
      );
    } finally {
      setBusy(false);
    }
  }

  const uninstall = () =>
    run(async () => {
      if (!plan) return;
      const result = await api.startUninstall(key, plan.token);
      if (signal.aborted) return;
      if ("error" in result) {
        // Retry checks the folder again before offering to delete it.
        setPlan(undefined);
        return result.error;
      }
      trackDownload(result.job);
    });
  const openHeroic = () =>
    run(async () => {
      const opened = await openHeroicLauncher(
        host,
        getSession().heroicLauncherAppId,
        signal,
      );
      if (!opened.launched) return opened.message;
    });
  const cancel = () => {
    if (!busy) close();
  };
  // Retry is the main action only when there is nothing to uninstall yet.
  const RetryButton = plan ? DialogButton : DialogButtonPrimary;

  return (
    <ModalRoot
      closeModal={cancel}
      onCancel={cancel}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>
        {monitoring ? "Heroic is busy" : `Uninstall ${game.title}?`}
      </DialogHeader>
      <DialogBody>
        {monitoring ? (
          <DownloadRow />
        ) : (
          <>
            {!plan && !error && <div>Checking the game folder…</div>}
            {plan && (
              <>
                <div style={{ fontSize: 16, marginBottom: 10 }}>
                  {plan.missing
                    ? "The game folder is already gone. This removes the game from Heroic’s installed list."
                    : game.runner === "gog"
                      ? "Deletes the whole folder, including any saves or mods inside it."
                      : "Deletes the game’s files. Files added later, such as mods, stay in the folder."}
                  {!plan.missing && game.installSize && (
                    <div>Installed size: {game.installSize}</div>
                  )}
                </div>
                <div
                  style={{
                    fontSize: 13,
                    color: "#b7cddd",
                    overflowWrap: "anywhere",
                    marginTop: 8,
                  }}
                >
                  {plan.path}
                  <div>
                    Keeps the Wine prefix, Heroic settings and Steam shortcut.
                  </div>
                </div>
              </>
            )}
            {error && (
              <div role="alert" style={alertStyle}>
                {error}
              </div>
            )}
          </>
        )}
      </DialogBody>
      <DialogActions>
        {!monitoring && plan && (
          <DialogButtonPrimary
            style={actionButton}
            disabled={busy}
            onClick={uninstall}
          >
            {busy ? "Starting…" : "Uninstall"}
          </DialogButtonPrimary>
        )}
        {!monitoring && error && (
          <RetryButton
            style={actionButton}
            disabled={busy}
            onClick={() => setAttempt(attempt + 1)}
          >
            Retry
          </RetryButton>
        )}
        {!monitoring && error && (
          <DialogButton
            style={actionButton}
            disabled={busy}
            onClick={openHeroic}
          >
            Open Heroic instead
          </DialogButton>
        )}
        <DialogButton style={actionButton} disabled={busy} onClick={cancel}>
          {monitoring ? "Close" : "Cancel"}
        </DialogButton>
      </DialogActions>
    </ModalRoot>
  );
}

export function showUninstaller(props: Props) {
  openDialog("Heroic uninstall", (release) => (
    <UninstallDialog {...props} release={release} />
  ));
}
