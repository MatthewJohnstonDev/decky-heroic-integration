import {
  DialogBody,
  DialogButton,
  DialogButtonPrimary,
  DialogFooter,
  DialogHeader,
  DropdownItem,
  Focusable,
  ModalRoot,
} from "@decky/ui";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import {
  api,
  type DriveOption,
  type InstallPlan,
  type PartialDownload,
} from "./api";
import {
  activeDownload,
  cancelDownload,
  clearSkippedQueue,
  dismissDownload,
  downloadsBusy,
  publishQueue,
  refreshDownload,
  removeQueued,
  trackDownload,
  useDownload,
  useDownloadQueue,
} from "./downloads";
import { openDialog } from "./modal";
import { getSession, sessionSignal } from "./session";
import { heroicKeyOf, openHeroicLauncher, type Game, type Host } from "./steam";

function languageName(code: string) {
  try {
    return (
      new Intl.DisplayNames(undefined, {
        type: "language",
        languageDisplay: "standard",
      }).of(code) || code
    );
  } catch {
    return code;
  }
}

function bytes(value: number) {
  const mib = value / 1048576;
  return mib >= 1024
    ? `${(mib / 1024).toFixed(2)} GiB`
    : `${mib.toFixed(1)} MiB`;
}

/** Equal-width buttons in one row, like Steam's own confirm dialogs. */
export function DialogActions({ children }: { children: ReactNode }) {
  return (
    <DialogFooter>
      <Focusable
        flow-children="horizontal"
        style={{ display: "flex", gap: 12, marginTop: 8 }}
      >
        {children}
      </Focusable>
    </DialogFooter>
  );
}

export const actionButton: CSSProperties = { flex: "1 1 0", minWidth: 0 };

export const alertStyle: CSSProperties = {
  color: "#ffce91",
  marginTop: 10,
  overflowWrap: "anywhere",
};

const rowButton: CSSProperties = { marginTop: 10 };

/** Offer to delete what a cancelled or failed download left, after a confirmation. */
export function PartialFiles({
  gameKey,
  onDeleted,
}: {
  gameKey: string;
  onDeleted?: () => void;
}) {
  const job = useDownload();
  const active = !!activeDownload();
  const [files, setFiles] = useState<PartialDownload | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let open = true;
    setFiles(null);
    setConfirming(false);
    if (active) return;
    api
      .partialDownload(gameKey)
      .then((result) => {
        if (open) setFiles(result);
      })
      .catch(() => {});
    return () => {
      open = false;
    };
  }, [gameKey, active, job?.id, job?.status]);

  async function remove() {
    setBusy(true);
    setError("");
    try {
      const result = await api.deletePartialDownload(gameKey);
      if ("error" in result) return setError(result.error);
      setFiles(null);
      refreshDownload();
      onDeleted?.();
    } catch {
      setError("Could not delete the files. Try again.");
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  if (!files) return error ? <div style={alertStyle}>{error}</div> : null;
  return (
    <div style={{ fontSize: 13, marginTop: 10 }}>
      {confirming ? (
        <>
          <div>
            Delete {bytes(files.bytes)} of downloaded files in {files.path}? The
            next install starts again from the beginning.
          </div>
          <Focusable flow-children="horizontal" style={{ display: "flex", gap: 12 }}>
            <DialogButton
              style={{ ...rowButton, ...actionButton }}
              disabled={busy}
              onClick={() => void remove()}
            >
              {busy ? "Deleting…" : "Delete files"}
            </DialogButton>
            <DialogButton
              style={{ ...rowButton, ...actionButton }}
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep files
            </DialogButton>
          </Focusable>
        </>
      ) : (
        <DialogButton style={rowButton} onClick={() => setConfirming(true)}>
          Delete partial files ({bytes(files.bytes)})
        </DialogButton>
      )}
      {error && <div style={alertStyle}>{error}</div>}
    </div>
  );
}

export function DownloadRow({
  gameKey,
  activeOnly = false,
}: {
  gameKey?: string;
  activeOnly?: boolean;
}) {
  const job = useDownload();
  const { queue, skipped } = useDownloadQueue();
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const active = activeDownload();
  useEffect(() => {
    setError("");
  }, [job?.id, job?.status]);
  const showQueue = !gameKey && !activeOnly && (queue.length > 0 || skipped.length > 0);
  if (!showQueue && (!job || (gameKey && gameKey !== job.key) || (activeOnly && !active)))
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
      {job && (!gameKey || gameKey === job.key) && (!activeOnly || active) && (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Heroic · {job.title}</div>
          {active && job.action === "uninstall" ? (
            <div>Uninstalling…</div>
          ) : active && job.action === "update" ? (
            <>
              <progress
                style={{ width: "100%", accentColor: "#1a9fff" }}
                max={100}
                value={job.percent || undefined}
              />
              <div style={{ fontSize: 13 }}>
                {job.percent ? `Updating… ${job.percent.toFixed(1)}%` : "Checking update…"}
                {job.speed > 0 && ` · ${bytes(job.speed)}/s`}
                {job.eta && ` · ${job.eta} left`}
              </div>
              <DialogButton
                style={rowButton}
                disabled={cancelling || job.status === "cancelling"}
                onClick={() => cancel(job.id)}
              >
                {cancelling || job.status === "cancelling"
                  ? "Cancelling…"
                  : "Cancel update"}
              </DialogButton>
              {error && <div style={alertStyle}>{error}</div>}
            </>
          ) : active && job.download === 0 ? (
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
                style={rowButton}
                disabled={cancelling || job.status === "cancelling"}
                onClick={() => cancel(job.id)}
              >
                {cancelling || job.status === "cancelling"
                  ? "Cancelling…"
                  : "Cancel download"}
              </DialogButton>
              {error && <div style={alertStyle}>{error}</div>}
            </>
          ) : (
            <div style={{ fontSize: 13 }}>
              {job.message}
              {job.status !== "done" && <div>{job.path}</div>}
              {job.status !== "done" &&
                job.action !== "uninstall" &&
                job.action !== "update" && <PartialFiles gameKey={job.key} />}
              <DialogButton
                style={rowButton}
                onClick={() => {
                  setError("");
                  void dismissDownload(job.id).catch(() =>
                    setError("Could not dismiss this message. Try again."),
                  );
                }}
              >
                Dismiss
              </DialogButton>
              {error && <div style={alertStyle}>{error}</div>}
            </div>
          )}
        </>
      )}
      {activeOnly && !gameKey && queue.length > 0 && (
        <div style={{ fontSize: 12, color: "#b7cddd", marginTop: 6 }}>
          {queue.length} more queued. Manage in Quick Access.
        </div>
      )}
      {showQueue && queue.length > 0 && (
        <div style={{ marginTop: 10, fontSize: 13 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Queued ({queue.length})
          </div>
          {queue.map((item) => (
            <div
              key={item.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                marginTop: 6,
              }}
            >
              <span>
                {item.title} · {item.driveName}
              </span>
              <DialogButton
                style={{ width: "auto", minWidth: 0, padding: "4px 10px" }}
                onClick={() => void removeQueued(item.id).catch(() => {})}
              >
                Remove
              </DialogButton>
            </div>
          ))}
        </div>
      )}
      {showQueue && skipped.length > 0 && (
        <div style={{ marginTop: 10, fontSize: 12, color: "#ffce91" }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Skipped</div>
          {skipped.map((item) => (
            <div key={item.id}>
              {item.title}: {item.reason}
            </div>
          ))}
          <DialogButton
            style={rowButton}
            onClick={() => void clearSkippedQueue().catch(() => {})}
          >
            Clear skipped
          </DialogButton>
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
  const [language, setLanguage] = useState<string>();
  const [loading, setLoading] = useState(false);
  // Between queued games no download runs, but Install would still be refused.
  const [monitoring] = useState(downloadsBusy);
  const { queue } = useDownloadQueue();
  const [queueDrives, setQueueDrives] = useState<DriveOption[]>();
  const [queueDrive, setQueueDrive] = useState("");
  const currentJob = useDownload();
  const canQueue =
    monitoring &&
    !game.installed &&
    !game.needsRepair &&
    currentJob?.key !== key &&
    !queue.some((item) => item.key === key);
  // Heroic lists the failed install, so the backend would refuse anyway.
  const repair = !!game.needsRepair;
  const location = plan?.drives.find((d) => d.id === drive);
  const target = location && plan ? `${location.path}/${plan.folder}` : "";
  const differentPartial = !!plan?.previous && plan.previous !== target;
  const spaceNeeded = location?.spaceNeeded ?? plan?.disk ?? 0;
  const enoughSpace =
    location &&
    plan &&
    (plan.registerOnly || location.free >= spaceNeeded + 256 * 1048576);
  const signal = sessionSignal();
  useEffect(() => {
    if (!canQueue) return;
    let open = true;
    api
      .listDrives(key)
      .then((list) => {
        if (!open || signal.aborted) return;
        setQueueDrives(list);
        if (list.length) setQueueDrive((cur) => (list.some((d) => d.id === cur) ? cur : list[0].id));
        else setError("No writable storage available. Reconnect the original drive and retry.");
      })
      .catch(() => {});
    return () => {
      open = false;
    };
  }, [canQueue, key, signal]);
  useEffect(() => {
    if (monitoring || repair) return;
    let open = true;
    setError("");
    setLoading(true);
    // A language change keeps the current plan on screen, with Install
    // disabled, so controller focus stays on the dropdown.
    api
      .prepareInstall(key, language)
      .then((result) => {
        if (!open || signal.aborted) return;
        if ("error" in result) {
          setPlan(undefined);
          return setError(result.error);
        }
        const previous = result.drives.find(
          (d) => result.previous === `${d.path}/${result.folder}`,
        );
        select((current) =>
          result.drives.some((d) => d.id === current)
            ? current
            : (previous ?? result.drives[0]).id,
        );
        setPlan(result);
      })
      .catch(() => {
        if (!open) return;
        setPlan(undefined);
        setError("Installer unavailable. Retry or open Heroic.");
      })
      .finally(() => {
        if (open) setLoading(false);
      });
    return () => {
      open = false;
    };
  }, [attempt, key, language, monitoring, repair, signal]);

  async function confirm(inHeroic: boolean) {
    if (busy || signal.aborted) return;
    setBusy(true);
    setError("");
    try {
      await verify?.();
      if (signal.aborted) return;
      if (inHeroic) {
        // The shortcut fallback tracks a new install, not a repair.
        if (fallback && !repair) await fallback();
        else {
          const opened = await openHeroicLauncher(
            host,
            getSession().heroicLauncherAppId,
            signal,
          );
          if (signal.aborted) return;
          if (!opened.launched) return setError(opened.message);
        }
      } else if (plan && location && enoughSpace && !loading && !differentPartial) {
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

  async function addToQueue() {
    if (busy || !queueDrive || signal.aborted) return;
    setBusy(true);
    setError("");
    try {
      await verify?.();
      if (signal.aborted) return;
      const result = await api.queueInstall(key, queueDrive, language);
      if (signal.aborted) return;
      if ("error" in result) return setError(result.error);
      publishQueue({ queue: result.queue, skipped: result.skipped });
      refreshDownload();
      close();
    } catch (err) {
      if (!signal.aborted)
        setError(
          err instanceof Error ? err.message : "Could not add to the queue.",
        );
    } finally {
      setBusy(false);
    }
  }

  const cancel = () => {
    if (!busy) close();
  };
  // Retry is the main action only when there is nothing to install yet.
  const RetryButton = plan ? DialogButton : DialogButtonPrimary;
  return (
    <ModalRoot
      closeModal={cancel}
      onCancel={cancel}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>
        {monitoring ? "Heroic is busy" : `Install ${game.title}`}
      </DialogHeader>
      <DialogBody>
        {monitoring ? (
          <>
            <DownloadRow />
            {canQueue && queueDrives && queueDrives.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>
                  Queue {game.title}
                </div>
                <DropdownItem
                  label="Install to"
                  disabled={busy}
                  selectedOption={queueDrive}
                  rgOptions={queueDrives.map((d) => ({
                    label: `${d.name} · ${bytes(d.free)} free`,
                    data: d.id,
                  }))}
                  onChange={(option) => setQueueDrive(String(option.data))}
                />
                <div style={{ fontSize: 12, color: "#b7cddd", marginTop: 6 }}>
                  Checks download details, free space and Heroic when it starts.
                  Skipped if anything changed.
                </div>
              </div>
            )}
            {error && (
              <div role="alert" style={alertStyle}>
                {error}
              </div>
            )}
          </>
        ) : repair ? (
          <div role="alert" style={alertStyle}>
            The last install didn’t finish, and Heroic still lists it. Open
            Heroic to repair or uninstall the game, then install it here.
          </div>
        ) : (
          <>
            {!plan && !error && (
              <div>Checking {game.store} download size and storage…</div>
            )}
            {plan && (
              <>
                <div style={{ fontSize: 16, marginBottom: 10 }}>
                  {game.store} · Windows base game{" "}
                  {plan.language && `· ${languageName(plan.language)}`}
                  {plan.registerOnly ? (
                    <div>
                      Game files found. Finish adding this game to Heroic
                      without downloading it again.
                    </div>
                  ) : loading ? (
                    <div>Updating download size…</div>
                  ) : (
                    <div>
                      Download: {bytes(plan.download)} ·{" "}
                      {spaceNeeded < plan.disk
                        ? `Estimated additional space: ${bytes(spaceNeeded)}`
                        : `Estimated space: ${bytes(plan.disk)}`}
                    </div>
                  )}
                  {!!plan.dlcs && (
                    <div style={{ fontSize: 13, color: "#b7cddd" }}>
                      You own {plan.dlcs} DLC for this game. Only the base game
                      is installed here. Add DLC in Heroic afterwards.
                    </div>
                  )}
                </div>
                {!plan.registerOnly && (plan.languages?.length ?? 0) > 1 && (
                  <DropdownItem
                    label="Language"
                    disabled={busy || loading}
                    selectedOption={plan.language}
                    rgOptions={(plan.languages ?? []).map((code) => ({
                      label: languageName(code),
                      data: code,
                    }))}
                    onChange={(option) => setLanguage(String(option.data))}
                  />
                )}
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
                    marginTop: 8,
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
                  {differentPartial && (
                    <div>Retry on the original drive or remove the partial files first. Previous folder: {plan.previous}</div>
                  )}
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
        {!monitoring && repair && (
          <DialogButtonPrimary
            style={actionButton}
            disabled={busy}
            onClick={() => confirm(true)}
          >
            Open Heroic to repair
          </DialogButtonPrimary>
        )}
        {!monitoring && !repair && plan && (
          <DialogButtonPrimary
            style={actionButton}
            disabled={!enoughSpace || busy || loading || differentPartial}
            onClick={() => confirm(false)}
          >
            {busy
              ? "Starting…"
              : plan.registerOnly
                ? "Finish installation"
                : plan.previous === target
                  ? "Retry download"
                  : "Install"}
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
        {!monitoring && !repair && (error || plan) && (
          <DialogButton
            style={actionButton}
            disabled={busy}
            onClick={() => confirm(true)}
          >
            Open Heroic instead
          </DialogButton>
        )}
        {canQueue && queueDrives && queueDrives.length > 0 && (
          <DialogButtonPrimary
            style={actionButton}
            disabled={busy || !queueDrive}
            onClick={() => void addToQueue()}
          >
            {busy ? "Adding…" : "Add to queue"}
          </DialogButtonPrimary>
        )}
        <DialogButton style={actionButton} disabled={busy} onClick={cancel}>
          {monitoring ? "Close" : "Cancel"}
        </DialogButton>
      </DialogActions>
    </ModalRoot>
  );
}

export function showInstaller(props: Props) {
  openDialog("Heroic installation", (release) => (
    <InstallDialog {...props} release={release} />
  ));
}
