import { toaster } from "@decky/api";
import { useSyncExternalStore } from "react";
import { api, type Download } from "./api";
import {
  applyInstallationState,
  getSession,
  isShortcutScanComplete,
  refreshLibrarySession,
  sessionSignal,
} from "./session";
import { updateManagedOptions } from "./shortcuts";
import { heroicKeyOf, type Host } from "./steam";

// Progress changes once a second. Keep it out of the library registry so a
// single transfer never causes Steam to rebuild collections or resort games.
let job: Download | null = null;
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function useDownload() {
  return useSyncExternalStore(subscribe, () => job);
}
export function activeDownload() {
  return job?.status === "running" || job?.status === "cancelling" ? job : null;
}
function publish(next: Download | null) {
  job = next;
  for (const fn of listeners) fn();
}

let wake: (() => void) | undefined;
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
  let reconcilingId: string | null = null;
  let reconcileAttempts = 0;
  function schedule(delay: number) {
    clearTimeout(timer);
    const request = ++revision;
    timer = setTimeout(() => void poll(request), delay);
  }
  async function poll(request: number) {
    try {
      const next = await api.downloadStatus();
      if (signal.aborted || request !== revision) return;
      const previous = activeDownload();
      const finished =
        previous &&
        next?.id === previous.id &&
        next.status !== "running" &&
        next.status !== "cancelling";
      let needsScanRetry = false;
      if (next?.status === "done" && (finished || reconciledDoneId !== next.id)) {
        if (reconcilingId !== next.id) {
          reconcilingId = next.id;
          reconcileAttempts = 0;
        }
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
        const game = session.games.find((g) => heroicKeyOf(g) === next.key);
        // Launch options depend on both states: an uninstalled game must not
        // keep the flag that hides Heroic's window.
        const expected = next.action !== "uninstall";
        if (
          game?.installed === expected &&
          !!state.installed[next.key] === expected &&
          !state.queued.includes(next.key) &&
          !changed.includes(game)
        )
          changed.push(game);
        for (const current of changed) {
          if (signal.aborted || request !== revision) return;
          const id = session.liveShortcuts[heroicKeyOf(current)];
          if (id) await updateManagedOptions(host, current, id).catch(() => {});
        }
        if (
          (isShortcutScanComplete() && session.games.length > 0) ||
          reconcileAttempts >= MAX_RECONCILE_ATTEMPTS
        ) {
          reconciledDoneId = next.id;
        } else {
          needsScanRetry = true;
        }
      }
      if (signal.aborted || request !== revision) return;
      publish(next);
      if (activeDownload()) schedule(1000);
      else if (needsScanRetry) schedule(2000);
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
  void poll(++revision);
  return () => {
    revision++;
    clearTimeout(timer);
    wake = undefined;
    publish(null);
  };
}
