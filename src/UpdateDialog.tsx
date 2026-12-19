import {
  DialogBody,
  DialogButton,
  DialogButtonPrimary,
  DialogHeader,
  ModalRoot,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { api, type UpdatePlan } from "./api";
import { activeDownload, refreshDownload, trackDownload } from "./downloads";
import { beginUpdate } from "./downloadState";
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

function UpdateDialog({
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
  const [plan, setPlan] = useState<UpdatePlan>();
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
      .prepareUpdate(key)
      .then((result) => {
        if (!open || signal.aborted) return;
        if ("error" in result) setError(result.error);
        else setPlan(result);
      })
      .catch(() => {
        if (open) setError("Updater unavailable. Retry or open Heroic.");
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
      refreshDownload();
      setError(
        err instanceof Error ? err.message : "Could not update the game.",
      );
    } finally {
      setBusy(false);
    }
  }

  const update = () =>
    run(async () => {
      if (!plan) return;
      const finish = beginUpdate(key);
      signal.addEventListener("abort", finish, { once: true });
      try {
        const result = await api.startUpdate(key, plan.token);
        if (signal.aborted) return;
        if ("error" in result) {
          if (/expired|changed/i.test(result.error)) setPlan(undefined);
          return result.error;
        }
        trackDownload(result.job);
      } finally {
        signal.removeEventListener("abort", finish);
        finish();
      }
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
  const RetryButton = plan ? DialogButton : DialogButtonPrimary;

  return (
    <ModalRoot
      closeModal={cancel}
      onCancel={cancel}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>
        {monitoring ? "Heroic is busy" : `Update ${game.title}?`}
      </DialogHeader>
      <DialogBody>
        {monitoring ? (
          <DownloadRow />
        ) : (
          <>
            {!plan && !error && <div>Checking update details…</div>}
            {plan && (
              <>
                <div style={{ fontSize: 16, marginBottom: 10 }}>
                  {game.store} · Windows base game
                  <div>
                    Installed: {plan.installed} → Latest: {plan.latest}
                  </div>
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
                    Keep the Heroic launcher window closed. Track progress in
                    Downloads or Quick Access.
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
            onClick={update}
          >
            {busy ? "Starting…" : "Update"}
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
        {!monitoring && (error || plan) && (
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

export function showUpdater(props: Props) {
  openDialog("Heroic update", (release) => (
    <UpdateDialog {...props} release={release} />
  ));
}
