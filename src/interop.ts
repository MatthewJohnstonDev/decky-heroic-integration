import type { HeroicInteropBridge, IdentityMapping, InteropEntry } from "./types";

const BRIDGE_KEY = "__HEROIC_INTEGRATION__";

let entriesByShortcut: Record<string, InteropEntry> = {};
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // Never let a third-party listener break plugin updates
    }
  });
}

export function updateInteropMappings(
  mappings: Record<string, IdentityMapping> | undefined,
  liveShortcuts?: Record<string, number>,
): void {
  const next: Record<string, InteropEntry> = {};

  if (mappings) {
    for (const [heroicKey, m] of Object.entries(mappings)) {
      const sid = liveShortcuts ? liveShortcuts[heroicKey] : m.shortcutId;
      if (typeof sid !== "number" || !Number.isInteger(sid) || sid <= 0) continue;
      const idx = heroicKey.indexOf(":");
      if (idx <= 0) continue;
      next[String(sid)] = Object.freeze({
        heroicKey,
        runner: heroicKey.slice(0, idx),
        appName: heroicKey.slice(idx + 1),
        steamAppId: typeof m.steamAppId === "number" ? m.steamAppId : null,
        matchSource: m.matchSource,
        confidence: m.confidence,
      });
    }
  }

  if (liveShortcuts) {
    for (const [heroicKey, sid] of Object.entries(liveShortcuts)) {
      if (next[String(sid)]) continue;
      const idx = heroicKey.indexOf(":");
      if (idx <= 0) continue;
      next[String(sid)] = Object.freeze({
        heroicKey,
        runner: heroicKey.slice(0, idx),
        appName: heroicKey.slice(idx + 1),
        steamAppId: null,
        matchSource: "unresolved",
        confidence: 0,
      });
    }
  }

  entriesByShortcut = next;
  notify();
}

export function createReadOnlyBridge(): HeroicInteropBridge {
  return Object.freeze({
    version: 1 as const,
    getSteamAppIdForShortcut(shortcutId: number): number | null {
      const entry = entriesByShortcut[String(shortcutId)];
      return entry?.steamAppId ?? null;
    },
    getEntryForShortcut(shortcutId: number): InteropEntry | null {
      const entry = entriesByShortcut[String(shortcutId)];
      return entry ? { ...entry } : null;
    },
    getAllShortcutMappings(): Record<string, InteropEntry> {
      const copy: Record<string, InteropEntry> = {};
      for (const [k, v] of Object.entries(entriesByShortcut)) {
        copy[k] = { ...v };
      }
      return copy;
    },
    subscribe(listener: () => void): () => void {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
}

export function installInteropBridge(target: Record<string, unknown> = window as unknown as Record<string, unknown>): () => void {
  const bridge = createReadOnlyBridge();
  try {
    Object.defineProperty(target, BRIDGE_KEY, {
      value: bridge,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {
    // Ignore if target is non-configurable in restricted environments
  }
  return () => {
    listeners.clear();
    entriesByShortcut = {};
    try {
      if ((target as Record<string, unknown>)[BRIDGE_KEY] === bridge) {
        delete (target as Record<string, unknown>)[BRIDGE_KEY];
      }
    } catch {
      // Ignore cleanup errors
    }
  };
}
