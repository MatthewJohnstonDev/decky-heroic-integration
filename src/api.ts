import { callable } from "@decky/api";
import { useEffect, useState } from "react";
import { updateInteropMappings } from "./interop";
import { updateNativeLibraryRegistry, type NativeSteamHost } from "./nativeSteam";
import { scanHeroicShortcuts, type Host } from "./steam";
import {
  DEFAULT_SETTINGS,
  type ArtworkBundle,
  type Game,
  type GameMetadataResponse,
  type HeroicCapabilities,
  type IdentityMapping,
  type LibrarySnapshot,
  type MatchBatchResponse,
  type MatchCandidate,
  type PluginSettings,
  type SteamMetadata,
  type SteamMetadataSummary,
} from "./types";

const rpcCache = new Map<string, (...args: unknown[]) => Promise<unknown>>();

function getRpc<Args extends unknown[], Return>(
  name: string,
): (...args: Args) => Promise<Return> {
  let fn = rpcCache.get(name);
  if (!fn) {
    fn = callable<Args, Return>(name) as (...args: unknown[]) => Promise<unknown>;
    rpcCache.set(name, fn);
  }
  return fn as (...args: Args) => Promise<Return>;
}

export const api = {
  library: () => getRpc<[], LibrarySnapshot>("library")(),
  getSettings: () => getRpc<[], PluginSettings>("get_settings")(),
  saveSettings: (patch: Partial<PluginSettings>) =>
    getRpc<[Partial<PluginSettings>], PluginSettings>("save_settings")(patch),
  matchGame: (heroicKey: string, force = false) =>
    getRpc<
      [string, boolean],
      {
        mapping: IdentityMapping | null;
        candidates: MatchCandidate[];
        metadata: SteamMetadata | null;
        offline: boolean;
        error?: string | null;
      }
    >("match_game")(heroicKey, force),
  matchBatch: (heroicKeys: string[]) =>
    getRpc<[string[]], MatchBatchResponse>("match_batch")(heroicKeys),
  searchSteamCandidates: (query: string, heroicKey?: string) =>
    getRpc<
      [string, string | null],
      { candidates: MatchCandidate[]; offline: boolean; error?: string | null }
    >("search_steam_candidates")(query, heroicKey ?? null),
  setManualMatch: (
    heroicKey: string,
    steamAppId: number | null,
    steamTitle?: string | null,
  ) =>
    getRpc<
      [string, number | null, string | null],
      {
        mapping: IdentityMapping;
        metadata: SteamMetadata | null;
        offline: boolean;
      }
    >("set_manual_match")(heroicKey, steamAppId, steamTitle ?? null),
  getGameMetadata: (heroicKey: string, forceRefresh = false) =>
    getRpc<[string, boolean], GameMetadataResponse>("get_game_metadata")(
      heroicKey,
      forceRefresh,
    ),
  recordShortcutMapping: (
    heroicKey: string,
    shortcutId: number | null,
    managedByPlugin?: boolean,
  ) =>
    getRpc<[string, number | null, boolean | null], IdentityMapping>(
      "record_shortcut_mapping",
    )(heroicKey, shortcutId, managedByPlugin ?? null),
  syncShortcutMappings: (pairs: Record<string, number | null>) =>
    getRpc<[Record<string, number | null>], number>("sync_shortcut_mappings")(
      pairs,
    ),
  getArtworkData: (heroicKey: string) =>
    getRpc<[string], ArtworkBundle>("get_artwork_data")(heroicKey),
  clearMetadataCache: () =>
    getRpc<[], { ok: boolean }>("clear_metadata_cache")(),
  logDiagnostic: (message: string) =>
    getRpc<[string], { ok: boolean }>("log_diagnostic")(message),
};

export type SessionState = {
  games: Game[];
  warnings: string[];
  capabilities: HeroicCapabilities | null;
  mappings: Record<string, IdentityMapping>;
  metadataSummaries: Record<string, SteamMetadataSummary>;
  liveShortcuts: Record<string, number>;
  heroicLauncherAppId: number | null;
  settings: PluginSettings;
  loaded: boolean;
  loading: boolean;
  error: string;
  pendingGameKey: string | null;
};

let session: SessionState = {
  games: [],
  warnings: [],
  capabilities: null,
  mappings: {},
  metadataSummaries: {},
  liveShortcuts: {},
  heroicLauncherAppId: null,
  settings: { ...DEFAULT_SETTINGS },
  loaded: false,
  loading: false,
  error: "",
  pendingGameKey: null,
};

const sessionListeners = new Set<() => void>();

function setSession(patch: Partial<SessionState>) {
  session = { ...session, ...patch };
  try {
    updateInteropMappings(session.mappings, session.liveShortcuts);
  } catch {
    // Never let interop updates block UI updates
  }
  try {
    updateNativeLibraryRegistry(
      session.games,
      session.mappings,
      session.liveShortcuts,
      session.settings.injectIntoNativeLibrary,
      typeof window !== "undefined" ? (window as unknown as NativeSteamHost) : undefined,
      {
        treatAsSteamPlatform: session.settings.treatAsSteamPlatform,
        metadataSummaries: session.metadataSummaries,
      },
    );
  } catch (e) {
    void api
      .logDiagnostic(
        `native registry update failed: ${e instanceof Error ? e.message : String(e)}`,
      )
      .catch(() => {});
  }
  sessionListeners.forEach((fn) => fn());
}

export function getSession(): SessionState {
  return session;
}

export function useLibrarySession(): SessionState {
  const [snap, setSnap] = useState<SessionState>(session);
  useEffect(() => {
    const onUpdate = () => setSnap(session);
    sessionListeners.add(onUpdate);
    setSnap(session);
    return () => {
      sessionListeners.delete(onUpdate);
    };
  }, []);
  return snap;
}

export function updateMappingInSession(
  mapping: IdentityMapping,
  metadata?: SteamMetadata | null,
) {
  const nextMappings = { ...session.mappings, [mapping.heroicKey]: mapping };
  const nextSummaries = { ...session.metadataSummaries };
  if (metadata && typeof metadata.steamAppId === "number") {
    nextSummaries[String(metadata.steamAppId)] = {
      steamAppId: metadata.steamAppId,
      title: metadata.title,
      shortDescription: metadata.shortDescription,
      headerImage: metadata.headerImage,
      capsuleImage: metadata.capsuleImage,
      gridImage: metadata.gridImage,
      reviews: metadata.reviews,
      deckCompat: metadata.deckCompat,
      protonDb: metadata.protonDb,
      metacritic: metadata.metacritic,
      genres: metadata.genres,
      features: metadata.features,
      developers: metadata.developers,
      publishers: metadata.publishers,
      releaseDate: metadata.releaseDate,
      releaseYear: metadata.releaseYear,
      releaseTimestamp: metadata.releaseTimestamp,
    };
  }
  const nextShortcuts = { ...session.liveShortcuts };
  if (typeof mapping.shortcutId === "number" && mapping.shortcutId > 0) {
    nextShortcuts[mapping.heroicKey] = mapping.shortcutId;
  }
  setSession({
    mappings: nextMappings,
    metadataSummaries: nextSummaries,
    liveShortcuts: nextShortcuts,
  });
}

export function setPendingGameKey(heroicKey: string | null) {
  setSession({ pendingGameKey: heroicKey });
}

export function mergeBatchMappingsInSession(res: MatchBatchResponse) {
  setSession({
    mappings: { ...session.mappings, ...(res.mappings || {}) },
    metadataSummaries: {
      ...session.metadataSummaries,
      ...(res.metadataSummaries || {}),
    },
  });
}

export function updateShortcutInSession(
  heroicKey: string,
  shortcutId: number | null,
  managedByPlugin?: boolean,
) {
  const nextShortcuts = { ...session.liveShortcuts };
  if (shortcutId && shortcutId > 0) {
    nextShortcuts[heroicKey] = shortcutId;
  } else {
    delete nextShortcuts[heroicKey];
  }
  const existing = session.mappings[heroicKey];
  const nextMappings = {
    ...session.mappings,
    [heroicKey]: existing
      ? {
          ...existing,
          shortcutId,
          managedByPlugin:
            shortcutId === null
              ? false
              : managedByPlugin !== undefined
                ? managedByPlugin
                : existing.managedByPlugin,
        }
      : {
          heroicKey,
          steamAppId: null,
          matchSource: "unresolved" as const,
          confidence: 0,
          steamTitle: null,
          shortcutId,
          managedByPlugin: Boolean(shortcutId && managedByPlugin),
          candidates: [],
          updatedAt: Math.floor(Date.now() / 1000),
        },
  };
  setSession({ liveShortcuts: nextShortcuts, mappings: nextMappings });
}

export async function refreshLibrarySession(
  host: Host,
  options: { scanShortcuts?: boolean; loadSettings?: boolean } = {},
): Promise<LibrarySnapshot | null> {
  setSession({ loading: true, error: "" });
  try {
    const data = await api.library();
    const mappings = data.mappings ?? {};
    const metadataSummaries = data.metadataSummaries ?? {};

    let liveShortcuts = session.liveShortcuts;
    let heroicLauncherAppId = session.heroicLauncherAppId;
    if (options.scanShortcuts !== false) {
      try {
        const scanned = await scanHeroicShortcuts(host);
        liveShortcuts = scanned.games;
        heroicLauncherAppId = scanned.heroicAppId;
        if (Object.keys(liveShortcuts).length > 0) {
          void api.syncShortcutMappings(liveShortcuts).catch(() => {});
        }
      } catch {
        // Non-fatal if Steam shortcut store isn't ready yet
      }
    }

    let settings = session.settings;
    if (options.loadSettings) {
      try {
        settings = await api.getSettings();
      } catch {
        // Keep current defaults
      }
    }

    setSession({
      games: data.games,
      warnings: data.warnings,
      capabilities: data.capabilities ?? null,
      mappings,
      metadataSummaries,
      liveShortcuts,
      heroicLauncherAppId,
      settings,
      loaded: true,
      loading: false,
      error: "",
    });
    return data;
  } catch {
    setSession({
      games: [],
      warnings: [],
      loaded: true,
      loading: false,
      error: "Could not load the Heroic library.",
    });
    return null;
  }
}

export async function updateSettingsInSession(
  patch: Partial<PluginSettings>,
): Promise<PluginSettings> {
  const saved = await api.saveSettings(patch);
  setSession({ settings: saved });
  return saved;
}
