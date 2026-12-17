import type { Game, IdentityMapping, SteamMetadataSummary } from "../types";
import { heroicKeyOf } from "../steam.ts";

export let injectionEnabled = false;
export let steamPlatformEnabled = true;
export let allHeroicShortcutIds = new Set<number>();
export let installedHeroicShortcutIds = new Set<number>();
export let shortcutToGame = new Map<number, Game>();
export let shortcutToSummary = new Map<number, SteamMetadataSummary>();
export let shortcutToSteamAppId = new Map<number, number>();
let diagLogger: ((msg: string) => void) | null = null;
let lastDiagMessage = "";

export function setNativeDiagnosticLogger(
  fn: ((msg: string) => void) | null,
): void {
  diagLogger = fn;
  if (!fn) lastDiagMessage = "";
}

export function emitDiag(msg: string): void {
  if (!diagLogger || msg === lastDiagMessage) return;
  lastDiagMessage = msg;
  try {
    diagLogger(msg);
  } catch {
    // Never let diagnostics fail
  }
}

export function getHeroicGameByShortcutId(shortcutId: number): Game | null {
  return shortcutToGame.get(shortcutId) ?? null;
}

export function getSteamAppIdByShortcutId(shortcutId: number): number | null {
  return shortcutToSteamAppId.get(shortcutId) ?? null;
}

export function getNativeRegistrySnapshot(): {
  enabled: boolean;
  steamPlatformEnabled: boolean;
  allCount: number;
  installedCount: number;
} {
  return {
    enabled: injectionEnabled,
    steamPlatformEnabled,
    allCount: allHeroicShortcutIds.size,
    installedCount: installedHeroicShortcutIds.size,
  };
}

export function replaceRegistry(
  games: Game[],
  mappings: Record<string, IdentityMapping>,
  liveShortcuts: Record<string, number>,
  enabled: boolean,
  options?: {
    treatAsSteamPlatform?: boolean;
    metadataSummaries?: Record<string, SteamMetadataSummary>;
  },
): boolean {
  const wasEnabled = injectionEnabled;
  injectionEnabled = enabled;
  if (typeof options?.treatAsSteamPlatform === "boolean") {
    steamPlatformEnabled = options.treatAsSteamPlatform;
  } else if (!enabled) {
    steamPlatformEnabled = true;
  }

  const nextAll = new Set<number>();
  const nextInstalled = new Set<number>();
  const nextByShortcut = new Map<number, Game>();
  const nextSummaryByShortcut = new Map<number, SteamMetadataSummary>();
  const nextSteamIdByShortcut = new Map<number, number>();

  for (const g of enabled ? games : []) {
    const key = heroicKeyOf(g);
    const sid = liveShortcuts[key];
    if (typeof sid !== "number" || !Number.isInteger(sid) || sid <= 0) continue;
    nextAll.add(sid);
    nextByShortcut.set(sid, g);
    if (g.installed) {
      nextInstalled.add(sid);
    }
    const steamAppId = mappings[key]?.steamAppId;
    if (typeof steamAppId === "number" && steamAppId > 0) {
      nextSteamIdByShortcut.set(sid, steamAppId);
      if (options?.metadataSummaries?.[String(steamAppId)]) {
        nextSummaryByShortcut.set(
          sid,
          options.metadataSummaries[String(steamAppId)],
        );
      }
    }
  }

  const changed =
    wasEnabled !== enabled ||
    nextAll.size !== allHeroicShortcutIds.size ||
    nextInstalled.size !== installedHeroicShortcutIds.size ||
    [...nextAll].some((id) => !allHeroicShortcutIds.has(id)) ||
    [...nextInstalled].some((id) => !installedHeroicShortcutIds.has(id));
  allHeroicShortcutIds = nextAll;
  installedHeroicShortcutIds = nextInstalled;
  shortcutToGame = nextByShortcut;
  shortcutToSummary = nextSummaryByShortcut;
  shortcutToSteamAppId = nextSteamIdByShortcut;

  return changed;
}
