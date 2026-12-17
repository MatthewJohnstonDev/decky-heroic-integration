import {
  DialogBody,
  DialogButton,
  DialogHeader,
  DropdownItem,
  ModalRoot,
  showModal,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { api, type InstallPlan } from "./api";
import {
  activeDownload,
  cancelDownload,
  dismissDownload,
  refreshDownload,
  trackDownload,
  useDownload,
} from "./downloads";
import { getSession, sessionSignal } from "./session";
import { heroicKeyOf, openHeroicLauncher, type Game, type Host } from "./steam";

function bytes(value: number) {
  const mib = value / 1048576;
  return mib >= 1024
    ? `${(mib / 1024).toFixed(2)} GiB`
    : `${mib.toFixed(1)} MiB`;
}

export function DownloadRow({
  gameKey,
  activeOnly = false,
}: {
  gameKey?: string;
  activeOnly?: boolean;
}) {
  const job = useDownload();
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const active = activeDownload();
  useEffect(() => {
    setError("");
  }, [job?.id, job?.status]);
  if (!job || (gameKey && gameKey !== job.key) || (activeOnly && !active))
    return null;
  async function cancel(id: string) {
    setCancelling(true);
    setError("");
    try {
      await cancelDownload(id);
    } catch {
      setError("Could not confirm cancellation. Check Quick Access.");
    } finally {
      setCancelling(false);
    }
  }
  return (
    <div
      style={{
        background: "#182735",
        padding: "10px 14px",
        flexShrink: 0,
        color: "#e0edf7",
        overflowWrap: "anywhere",
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 600 }}>Heroic · {job.title}</div>
      {active && job.download === 0 ? (
        <div>Registering existing files in Heroic…</div>
      ) : active ? (
        <>
          <progress
            style={{ width: "100%", accentColor: "#1a9fff" }}
            max={100}
            value={job.percent || undefined}
          />
          <div style={{ fontSize: 13 }}>
            {job.percent ? `${job.percent.toFixed(1)}%` : "Preparing download…"}{" "}
            · {job.received > 0 && `${bytes(job.received)} / `}
            {bytes(job.download)}
            {job.speed > 0 && ` · ${bytes(job.speed)}/s`}
            {job.eta && ` · ${job.eta} left`}
          </div>
          <DialogButton
            disabled={cancelling || job.status === "cancelling"}
            onClick={() => cancel(job.id)}
          >
            {cancelling || job.status === "cancelling"
              ? "Cancelling…"
              : "Cancel download"}
          </DialogButton>
          {error && <div>{error}</div>}
        </>
      ) : (
        <div style={{ fontSize: 13 }}>
          {job.message}
          {job.status !== "done" && <div>{job.path}</div>}
          <DialogButton
            onClick={() => {
              setError("");
              void dismissDownload(job.id).catch(() =>
                setError("Could not dismiss download. Try again."),
              );
            }}
          >
            Dismiss
          </DialogButton>
          {error && <div>{error}</div>}
        </div>
      )}
    </div>
  );
}

type Props = {
  host: Host;
  game: Game;
  verify?: () => Promise<void>;
  fallback?: () => Promise<void>;
  closeModal?: () => void;
};

function InstallDialog({
  host,
  game,
  verify,
  fallback,
  closeModal,
  release,
}: Props & { release: () => void }) {
  useEffect(() => release, [release]);
  function close() {
    closeModal?.();
    release();
  }
  const key = heroicKeyOf(game);
  const [plan, setPlan] = useState<InstallPlan>();
  const [drive, select] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [monitoring] = useState(() => !!activeDownload());
  const location = plan?.drives.find((d) => d.id === drive);
  const target = location && plan ? `${location.path}/${plan.folder}` : "";
  const spaceNeeded = location?.spaceNeeded ?? plan?.disk ?? 0;
  const enoughSpace =
    location &&
    plan &&
    (plan.registerOnly || location.free >= spaceNeeded + 256 * 1048576);
  const signal = sessionSignal();
  useEffect(() => {
    if (monitoring) return;
    let open = true;
    setError("");
    setPlan(undefined);
    api
      .prepareInstall(key)
      .then((result) => {
        if (!open || signal.aborted) return;
        if ("error" in result) return setError(result.error);
        const previous = result.drives.find(
          (d) => result.previous === `${d.path}/${result.folder}`,
        );
        select((previous ?? result.drives[0]).id);
        setPlan(result);
      })
      .catch(() => {
        if (open) setError("Installer unavailable. Retry or open Heroic.");
      });
    return () => {
      open = false;
    };
  }, [attempt, key, monitoring, signal]);

  async function confirm(inHeroic: boolean) {
    if (busy || signal.aborted) return;
    setBusy(true);
    setError("");
    try {
      await verify?.();
      if (signal.aborted) return;
      if (inHeroic) {
        if (fallback) await fallback();
        else {
          const opened = await openHeroicLauncher(
            host,
            getSession().heroicLauncherAppId,
            signal,
          );
          if (signal.aborted) return;
          if (!opened.launched) return setError(opened.message);
        }
      } else if (plan && location && enoughSpace) {
        const result = await api.startInstall(key, plan.token, location.id);
        if (signal.aborted) return;
        if ("error" in result) {
          if (/expired/i.test(result.error)) setPlan(undefined);
          return setError(result.error);
        }
        trackDownload(result.job);
      } else return;
      close();
    } catch (err) {
      if (signal.aborted) return;
      // A lost RPC response doesn't mean the runner failed to start.
      if (!inHeroic) refreshDownload();
      setError(
        err instanceof Error
          ? err.message
          : "Could not start the installation.",
      );
    } finally {
      setBusy(false);
    }
  }

  const cancel = () => {
    if (!busy) close();
  };
  return (
    <ModalRoot
      closeModal={cancel}
      onCancel={cancel}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>
        {monitoring ? "Heroic download" : `Install ${game.title}`}
      </DialogHeader>
      <DialogBody>
        {monitoring ? (
          <DownloadRow />
        ) : (
          <>
            {!plan && !error && (
              <div>Checking {game.store} download size and storage…</div>
            )}
            {plan && (
              <>
                <div style={{ fontSize: 16, marginBottom: 10 }}>
                  {game.store} · Windows base game{" "}
                  {plan.language && `· ${plan.language}`}
                  {plan.registerOnly ? (
                    <div>
                      Game files found. Finish adding this game to Heroic
                      without downloading it again.
                    </div>
                  ) : (
                    <div>
                      Download: {bytes(plan.download)} ·{" "}
                      {spaceNeeded < plan.disk
                        ? `Estimated additional space: ${bytes(spaceNeeded)}`
                        : `Estimated space: ${bytes(plan.disk)}`}
                    </div>
                  )}
                </div>
                {!plan.registerOnly && (
                  <DropdownItem
                    label="Install to"
                    disabled={busy}
                    selectedOption={drive}
                    rgOptions={plan.drives.map((d) => ({
                      label: `${d.name} · ${bytes(d.free)} free`,
                      data: d.id,
                    }))}
                    onChange={(option) => select(String(option.data))}
                  />
                )}
                <div
                  style={{
                    fontSize: 13,
                    color: "#b7cddd",
                    overflowWrap: "anywhere",
                    marginBottom: 12,
                  }}
                >
                  {target}
                  <div>
                    Keep the Heroic launcher window closed.{" "}
                    {!plan.registerOnly &&
                      "Track progress in Downloads or Quick Access."}
                  </div>
                  {game.runner === "gog" && (
                    <div>
                      GOG: backs up Heroic’s install list before adding this
                      game.
                    </div>
                  )}
                  {!enoughSpace && (
                    <div>Not enough space. Allow 256 MiB extra.</div>
                  )}
                </div>
                <DialogButton
                  disabled={!enoughSpace || busy}
                  onClick={() => confirm(false)}
                >
                  {busy
                    ? "Starting…"
                    : plan.registerOnly
                      ? "Finish installation"
                      : plan.previous === target
                        ? "Retry download"
                        : "Install"}
                </DialogButton>
              </>
            )}
            {error && (
              <>
                <div role="alert" style={{ color: "#ffce91" }}>
                  {error}
                </div>
                <DialogButton
                  disabled={busy}
                  onClick={() => setAttempt(attempt + 1)}
                >
                  Retry
                </DialogButton>
              </>
            )}
            {(error || plan) && (
              <DialogButton disabled={busy} onClick={() => confirm(true)}>
                Open Heroic instead
              </DialogButton>
            )}
          </>
        )}
        <DialogButton disabled={busy} onClick={cancel}>
          {monitoring ? "Close" : "Cancel"}
        </DialogButton>
      </DialogBody>
    </ModalRoot>
  );
}

let modal: ReturnType<typeof showModal> | undefined;
export function showInstaller(props: Props) {
  if (modal) return;
  function release() {
    if (modal === opened) modal = undefined;
  }
  const opened = showModal(
    <InstallDialog {...props} release={release} />,
    undefined,
    {
      strTitle: "Heroic installation",
      bNeverPopOut: true,
      fnOnClose: release,
    },
  );
  modal = opened;
  void opened.ClosedPromise?.then(release, release);
}

export function closeInstaller() {
  const opened = modal;
  modal = undefined;
  opened?.Close();
}
