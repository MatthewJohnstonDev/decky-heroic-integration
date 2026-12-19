import { toaster } from "@decky/api";
import { api, type Download } from "./api";
import {
  applyInstallationState,
  applyUpdates,
  getSession,
  isShortcutScanComplete,
  refreshLibrarySession,
  sessionSignal,
} from "./session";
import { updateManagedOptions } from "./shortcuts";
import { heroicKeyOf, type Host } from "./steam";

import { activeDownload, job, publish, publishQueue } from "./downloadState";
export {
  activeDownload,
  downloadsBusy,
  publishQueue,
  useDownload,
  useDownloadQueue,
} from "./downloadState";

export async function removeQueued(id: string) {
  const signal = sessionSignal();
  const next = await api.removeQueued(id);
  if (!signal.aborted && next) publishQueue(next);
}

export async function clearSkippedQueue() {
  const signal = sessionSignal();
  const next = await api.clearSkippedQueue();
  if (!signal.aborted && next) publishQueue(next);
}

let wake: (() => void) | undefined;
let checkUpdates: (() => void) | undefined;

export function refreshUpdates() {
  checkUpdates?.();
}

export function trackDownload(next: Download) {
  publish(next);
  wake?.();
}

export async function dismissDownload(id: string) {
  if (activeDownload() || job?.id !== id) return;
  const signal = sessionSignal();
  const dismissed = await api.dismissDownload(id);
  if (signal.aborted || job?.id !== id) return;
  if (!dismissed) throw Error("Could not dismiss download.");
  publish(null);
  wake?.();
}

export function refreshDownload() {
  wake?.();
}

export async function cancelDownload(id: string) {
  const signal = sessionSignal();
  const result = await api.cancelInstall(id);
  if (!signal.aborted && job?.id === id && result?.id === id) {
    // Poll for final state, including the case where completion won the race.
    wake?.();
  }
}

// A shortcut that never returns its details keeps every scan incomplete. Each
// retry reloads the library and Steam collections, so stop after a few.
const MAX_RECONCILE_ATTEMPTS = 4;

export function watchDownloads(host: Host) {
  const signal = sessionSignal();
  let timer: ReturnType<typeof setTimeout>;
  let revision = 0;
  let reconciledDoneId: string | null = null;
  const pending = new Map<string, boolean>();
  let reconcileAttempts = 0;
  // The backend caches successful GOG checks for six hours and failures
  // for 30 minutes. Keep checking even when the transfer poll is idle.
  let updateTimer: ReturnType<typeof setTimeout>;
  let checking = false;
  async function check() {
    if (checking || signal.aborted) return;
    checking = true;
    clearTimeout(updateTimer);
    try {
      const res = await api.checkUpdates();
      if (signal.aborted || !res?.updates) return;
      // The startup snapshot may predate this response. Join its Steam scan
      // so the updates land on the games it publishes.
      if (getSession().loading) await refreshLibrarySession(host);
      if (!signal.aborted) applyUpdates(res.updates);
    } catch {
      // Keep the last known state and retry after the offline interval.
    } finally {
      checking = false;
      if (!signal.aborted) updateTimer = setTimeout(check, 30 * 60 * 1000);
    }
  }

  function schedule(delay: number) {
    clearTimeout(timer);
    const request = ++revision;
    timer = setTimeout(() => void poll(request), delay);
  }
  async function poll(request: number) {
    try {
      // The job and queue must describe the same instant during handoff.
      const { job: next, ...nextQueue } = await api.downloadQueue();
      if (signal.aborted || request !== revision) return;
      const previous = activeDownload();
      const finished =
        previous &&
        next?.id === previous.id &&
        next.status !== "running" &&
        next.status !== "cancelling";
      // A poll can jump straight from one running job to another. Keep
      // the previous key across scan retries, even if the next job fails.
      if (previous && next && next.id !== previous.id) {
        pending.set(previous.key, previous.action !== "uninstall");
      }
      if (
        next?.status === "done" &&
        (finished || reconciledDoneId !== next.id)
      ) {
        pending.set(next.key, next.action !== "uninstall");
      }
      if (pending.size || finished) {
        reconcileAttempts++;
        // The frontend may have missed the transition while Steam reloaded.
        // Wait for a complete shortcut scan before updating launch options.
        if (
          !getSession().loaded ||
          getSession().loading ||
          !isShortcutScanComplete()
        ) {
          await refreshLibrarySession(host);
          if (signal.aborted || request !== revision) return;
        }
        const state = await api.installationState();
        if (signal.aborted || request !== revision) return;
        const changed = applyInstallationState(state);
        const session = getSession();
        for (const [key, expected] of pending) {
          // A concurrent library refresh may already have consumed the change.
          const game = session.gamesByKey.get(key);
          if (
            game?.installed === expected &&
            state.runners.includes(game.runner) &&
            !!state.installed[key] === expected &&
            !state.queued.includes(key) &&
            !changed.includes(game)
          )
            changed.push(game);
        }
        for (const current of changed) {
          if (signal.aborted || request !== revision) return;
          const id = session.liveShortcuts[heroicKeyOf(current)];
          if (id) await updateManagedOptions(host, current, id).catch(() => {});
        }
        if (
          (isShortcutScanComplete() && session.games.length > 0) ||
          reconcileAttempts >= MAX_RECONCILE_ATTEMPTS
        ) {
          if (next?.status === "done") reconciledDoneId = next.id;
          pending.clear();
          reconcileAttempts = 0;
        }
      }
      if (signal.aborted || request !== revision) return;
      publish(next, nextQueue);
      if (activeDownload() || nextQueue.queue.length > 0) schedule(1000);
      else if (pending.size) schedule(2000);
      if (finished) {
        try {
          toaster?.toast?.({
            title: next.title,
            body: next.message,
            playSound: false,
          });
        } catch {
          // Toast availability must not affect download state updates.
        }
      }
    } catch {
      if (!signal.aborted && request === revision) schedule(4000);
    }
  }
  wake = () => schedule(0);
  checkUpdates = check;
  void poll(++revision);
  void check();
  return () => {
    revision++;
    clearTimeout(timer);
    clearTimeout(updateTimer);
    checkUpdates = undefined;
    wake = undefined;
    publish(null, { queue: [], skipped: [] });
  };
}
