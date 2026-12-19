import { useSyncExternalStore } from "react";
import type { Download, DownloadQueue } from "./api";

// Progress changes once a second. Keep it out of the library registry so a
// single transfer never causes Steam to rebuild collections or resort games.
export let job: Download | null = null;
let queueState: DownloadQueue = { queue: [], skipped: [] };
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function useDownload() {
  return useSyncExternalStore(subscribe, () => job);
}
export function useDownloadQueue() {
  return useSyncExternalStore(subscribe, () => queueState);
}
export function activeDownload() {
  return job?.status === "running" || job?.status === "cancelling" ? job : null;
}
/** A download is running, or the queue is handing over to its next game. */
export function downloadsBusy() {
  return !!activeDownload() || queueState.queue.length > 0;
}
export function publish(next: Download | null, nextQueue?: DownloadQueue) {
  job = next;
  if (nextQueue) queueState = nextQueue;
  for (const fn of listeners) fn();
}

export function publishQueue(nextQueue: DownloadQueue) {
  queueState = nextQueue;
  for (const fn of listeners) fn();
}

let starting: { key: string } | undefined;

export function beginUpdate(key: string) {
  const request = { key };
  starting = request;
  for (const fn of listeners) fn();
  return () => {
    if (starting === request) {
      starting = undefined;
      for (const fn of listeners) fn();
    }
  };
}

export function isUpdating(key: string, current = job) {
  return (
    starting?.key === key ||
    (current?.key === key &&
      current.action === "update" &&
      (current.status === "running" || current.status === "cancelling"))
  );
}

export function useUpdating(key: string) {
  return useSyncExternalStore(subscribe, () => isUpdating(key));
}
