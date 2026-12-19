import { useSyncExternalStore } from "react";
import { api } from "./api";
import { mergeBatchMappingsInSession, sessionSignal } from "./session";
import type { LibraryMatchState, MappingUpdate } from "./types";

// The backend matches the library at Steam's pace. New matches refresh
// Steam's collections, so merge them in batches rather than on every poll.
const POLL_MS = 2000;
const MERGE_MS = 15000;

let state: LibraryMatchState | null = null;
let stopRequested = "";
const listeners = new Set<() => void>();
let wake: (() => void) | undefined;

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useLibraryMatch() {
  return useSyncExternalStore(subscribe, () => state);
}

function publish(next: LibraryMatchState | null) {
  if (next?.status === "running" && next.id === stopRequested)
    next = { ...next, status: "stopping" };
  state = next;
  for (const fn of listeners) fn();
}

function stateOf(next: LibraryMatchState): LibraryMatchState {
  return {
    id: next.id,
    status: next.status,
    phase: next.phase,
    done: next.done,
    total: next.total,
    matched: next.matched,
    review: next.review,
    details: next.details,
    failed: next.failed,
    waiting: next.waiting,
    message: next.message,
  };
}

export async function startLibraryMatch() {
  const signal = sessionSignal();
  const next = await api.startLibraryMatch();
  if (signal.aborted) return;
  publish(stateOf(next));
  wake?.();
}

export async function startRematchReview() {
  const signal = sessionSignal();
  const res = await api.rematchReview();
  if (signal.aborted || "error" in res) return res;
  if (res.count > 0) {
    publish(stateOf(res.job));
    wake?.();
  }
  return res;
}

export async function stopLibraryMatch() {
  const signal = sessionSignal();
  const next = await api.cancelLibraryMatch();
  if (signal.aborted) return;
  stopRequested = next.id;
  publish(stateOf(next));
  wake?.();
}

export function watchLibraryMatch() {
  const signal = sessionSignal();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let jobId = "";
  let cursor = 0;
  let lastMerge = 0;
  let pending: MappingUpdate = { mappings: {}, metadataSummaries: {} };

  function flush() {
    if (
      !Object.keys(pending.mappings).length &&
      !Object.keys(pending.metadataSummaries).length
    )
      return;
    mergeBatchMappingsInSession(pending);
    pending = { mappings: {}, metadataSummaries: {} };
    lastMerge = Date.now();
  }
  function schedule(delay: number) {
    clearTimeout(timer);
    const request = ++revision;
    timer = setTimeout(() => void poll(request), delay);
  }
  async function poll(request: number) {
    try {
      const next = await api.libraryMatchStatus(jobId, cursor);
      if (signal.aborted || request !== revision) return;
      jobId = next.id;
      cursor = next.cursor;
      Object.assign(pending.mappings, next.mappings);
      Object.assign(pending.metadataSummaries, next.metadataSummaries);
      const running = next.status === "running";
      if (!running || Date.now() - lastMerge >= MERGE_MS) flush();
      publish(stateOf(next));
      if (running) schedule(POLL_MS);
    } catch {
      if (!signal.aborted && request === revision) schedule(5000);
    }
  }
  wake = () => schedule(0);
  void poll(++revision);
  return () => {
    revision++;
    clearTimeout(timer);
    wake = undefined;
    stopRequested = "";
    publish(null);
  };
}
