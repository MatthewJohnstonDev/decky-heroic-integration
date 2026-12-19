// What each Steam hook could do on this client, for the settings screen.
// Hooks report when they install and again if Steam's structure changes.
export type HookState = "ok" | "degraded" | "failed";
export type HookHealth = { name: string; state: HookState; detail: string };

const hooks = new Map<string, HookHealth>();
const listeners = new Set<() => void>();
let snapshot: HookHealth[] = [];

function publish() {
  snapshot = [...hooks.values()];
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // A listener must not stop the others.
    }
  }
}

export function reportHook(name: string, state: HookState, detail = "") {
  const current = hooks.get(name);
  if (current?.state === state && current.detail === detail) return;
  hooks.set(name, { name, state, detail });
  publish();
}

export function hookReported(name: string) {
  return hooks.has(name);
}

export function forgetHook(name: string) {
  if (hooks.delete(name)) publish();
}

export function clearHooks() {
  if (!hooks.size) return;
  hooks.clear();
  publish();
}

export function subscribeHooks(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function hookHealth() {
  return snapshot;
}
