import { api, type InstallationState } from "./api";
import { useEffect, useState } from "react";
import { updateInteropMappings } from "./interop";
import {
  updateNativeLibraryRegistry,
  type NativeSteamHost,
} from "./nativeSteam";
import {
  emptyScan,
  heroicKeyOf,
  scanHeroicShortcuts,
  type Host,
  type ShortcutScan,
} from "./steam";
import {
  DEFAULT_SETTINGS,
  type Game,
  type HeroicCapabilities,
  type IdentityMapping,
  type LibrarySnapshot,
  type MappingUpdate,
  type PluginSettings,
  type SteamMetadata,
  type SteamMetadataSummary,
} from "./types";

export type SessionState = {
  games: Game[];
  gamesByKey: ReadonlyMap<string, Game>;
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

const emptySession: SessionState = {
  games: [],
  gamesByKey: new Map(),
  warnings: [],
  capabilities: null,
  mappings: {},
  metadataSummaries: {},
  liveShortcuts: {},
  heroicLauncherAppId: null,
  // No automatic changes until the backend returns the user's preferences.
  settings: {
    ...DEFAULT_SETTINGS,
    injectIntoNativeLibrary: false,
    autoApplyArtwork: false,
    autoMatchOnView: false,
  },
  loaded: false,
  loading: false,
  error: "",
  pendingGameKey: null,
};

let session = emptySession;
let lifetime = new AbortController();
type RefreshResult = LibrarySnapshot & { scan: ShortcutScan };
let reading: Promise<RefreshResult | null> | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let attempts = 0;
let lastScanComplete = false;
let installRevision = 0;
const dirtyMappings = new Set<string>();
const dirtyShortcuts = new Set<string>();

export function sessionSignal() {
  return lifetime.signal;
}

export function isShortcutScanComplete() {
  return lastScanComplete;
}

export function startLibrarySession() {
  lifetime.abort();
  const controller = new AbortController();
  lifetime = controller;
  reading = undefined;
  clearTimeout(retry);
  clearTimeout(publishTimer);
  publishTimer = undefined;
  batching = false;
  session = published = emptySession;
  attempts = 0;
  lastScanComplete = false;
  installRevision = 0;
  dirtyMappings.clear();
  dirtyShortcuts.clear();
  return () => {
    if (lifetime !== controller) return;
    controller.abort();
    clearTimeout(retry);
    clearTimeout(publishTimer);
    reading = undefined;
    lastScanComplete = false;
    installRevision = 0;
    dirtyMappings.clear();
    dirtyShortcuts.clear();
    sessionListeners.clear();
    session = published = emptySession;
  };
}

const sessionListeners = new Set<() => void>();

// Keep reads synchronous during a batch. Notify Steam and React together
// at bounded intervals so adding N games does not rebuild N collections.
let published = emptySession;
let batching = false;
let publishTimer: ReturnType<typeof setTimeout> | undefined;

export function batchLibraryUpdates() {
  const signal = sessionSignal();
  batching = true;
  return () => {
    if (signal.aborted) return;
    batching = false;
    publish();
  };
}

function setSession(patch: Partial<Omit<SessionState, "gamesByKey">>) {
  if (lifetime.signal.aborted) return;
  session = { ...session, ...patch };
  // Bulk operations recheck individual games after each Steam or catalogue call.
  if (patch.games)
    session.gamesByKey = new Map(patch.games.map((g) => [heroicKeyOf(g), g]));
  if (batching && !patch.settings && !patch.games) {
    publishTimer ??= setTimeout(publish, 200);
  } else {
    publish();
  }
}

function publish() {
  clearTimeout(publishTimer);
  publishTimer = undefined;
  if (published === session || lifetime.signal.aborted) return;
  const previous = published;
  published = session;
  const shortcutsChanged =
    previous.mappings !== session.mappings ||
    previous.liveShortcuts !== session.liveShortcuts;
  if (shortcutsChanged) {
    try {
      updateInteropMappings(session.mappings, session.liveShortcuts);
    } catch {
      // Never let interop updates block UI updates
    }
  }
  if (
    shortcutsChanged ||
    previous.games !== session.games ||
    previous.metadataSummaries !== session.metadataSummaries ||
    previous.settings.injectIntoNativeLibrary !==
      session.settings.injectIntoNativeLibrary ||
    previous.settings.treatAsSteamPlatform !==
      session.settings.treatAsSteamPlatform
  ) {
    try {
      updateNativeLibraryRegistry(
        session.games,
        session.mappings,
        session.liveShortcuts,
        session.settings.injectIntoNativeLibrary,
        typeof window !== "undefined"
          ? (window as unknown as NativeSteamHost)
          : undefined,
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
  }
  sessionListeners.forEach((fn) => fn());
}

export function applyUpdates(updates: Record<string, "plugin" | "heroic">) {
  const games = session.games.map((game) => {
    const next = game.installed || game.needsRepair ? updates[heroicKeyOf(game)] : undefined;
    return game.update === next ? game : { ...game, update: next };
  });
  if (games.some((game, i) => game !== session.games[i])) {
    installRevision++;
    setSession({ games });
  }
}

export function applyInstallationState(state: InstallationState): Game[] {
  const changed: Game[] = [];
  const games = session.games.map((game) => {
    if (!state.runners.includes(game.runner)) return game;
    const key = heroicKeyOf(game);
    const entry = state.installed[key];
    // Some runners write the manifest before Heroic finishes setup.
    if (state.queued.includes(key)) return game;
    const needsRepair =
      !entry && (state.repair ? state.repair.includes(key) : !!game.needsRepair);
    const update = entry || needsRepair
      ? state.updates
        ? state.updates[key]
        : game.update
      : undefined;
    if (
      game.installed === !!entry &&
      !!game.needsRepair === needsRepair &&
      game.update === update &&
      (!entry ||
        !entry.installSizeBytes ||
        game.installSizeBytes === entry.installSizeBytes)
    )
      return game;
    const next = {
      ...game,
      installed: !!entry,
      needsRepair,
      update,
      installSize: entry?.installSize ?? null,
      installSizeBytes: entry?.installSizeBytes ?? null,
    };
    if (game.installed !== next.installed) changed.push(next);
    return next;
  });
  if (games.some((game, i) => game !== session.games[i])) {
    installRevision++;
    setSession({ games });
  }
  return changed;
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

type MappingChange = "lookup" | "manual" | "sync";

// Lookups (including delayed Match Library batches) may predate a user edit
// even with identical timestamps. Only the relevant action can override it.
// Catalogue responses never establish shortcut existence or ownership.
function catalogueUpdate(mapping: IdentityMapping, change: MappingChange): IdentityMapping {
  const current = session.mappings[mapping.heroicKey];
  const keepMatch = change !== "manual" &&
    (current?.matchSource === "manual" || current?.matchSource === "manual_unmatched");
  const keepSync = change !== "sync" && (current?.skipSync || current?.allowSync);
  const shortcutId =
    current?.shortcutId ?? session.liveShortcuts[mapping.heroicKey] ?? null;
  const managedByPlugin =
    current && current.shortcutId === shortcutId
      ? (current.managedByPlugin ?? false)
      : false;
  return {
    ...(keepMatch ? current : mapping),
    skipSync: keepSync ? current.skipSync : mapping.skipSync,
    allowSync: keepSync ? current.allowSync : mapping.allowSync,
    shortcutId,
    managedByPlugin,
  };
}

export function updateMappingInSession(
  mapping: IdentityMapping,
  metadata?: SteamMetadata | null,
  change: MappingChange = "lookup",
) {
  dirtyMappings.add(mapping.heroicKey);
  const nextMappings = {
    ...session.mappings,
    [mapping.heroicKey]: catalogueUpdate(mapping, change),
  };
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
  setSession({ mappings: nextMappings, metadataSummaries: nextSummaries });
}

export function setPendingGameKey(heroicKey: string | null) {
  setSession({ pendingGameKey: heroicKey });
}

export function mergeBatchMappingsInSession(res: MappingUpdate, change: "lookup" | "sync" = "lookup") {
  const mappings = { ...session.mappings };
  for (const mapping of Object.values(res.mappings ?? {})) {
    dirtyMappings.add(mapping.heroicKey);
    mappings[mapping.heroicKey] = catalogueUpdate(mapping, change);
  }
  setSession({
    mappings,
    metadataSummaries: {
      ...session.metadataSummaries,
      ...res.metadataSummaries,
    },
  });
}

export function updateShortcutInSession(
  heroicKey: string,
  shortcutId: number | null,
  managedByPlugin: boolean,
) {
  dirtyShortcuts.add(heroicKey);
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
          managedByPlugin: !!shortcutId && managedByPlugin,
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

// Boot, Quick Access and the full-screen route may request the same scan.
export function refreshLibrarySession(
  host: Host,
): Promise<RefreshResult | null> {
  const signal = sessionSignal();
  if (signal.aborted) return Promise.resolve(null);
  reading ??= readLibrary(host, signal).finally(() => {
    if (!signal.aborted) reading = undefined;
  });
  return reading;
}

async function readLibrary(
  host: Host,
  signal: AbortSignal,
): Promise<RefreshResult | null> {
  const initialSettings = session.settings;
  const initialInstallRev = installRevision;
  dirtyMappings.clear();
  dirtyShortcuts.clear();
  setSession({ loading: true, error: "" });
  try {
    const [data, settings] = await Promise.all([
      api.library(),
      api.getSettings().catch(() => null),
    ]);
    if (signal.aborted) return null;
    const scan = await scanHeroicShortcuts(host, signal).catch(emptyScan);
    if (signal.aborted) return null;
    lastScanComplete = scan.complete;
    const mappings = { ...data.mappings };
    const warnings = [...data.warnings];
    if (!settings)
      warnings.push("Could not read plugin settings. Refresh to try again.");
    clearTimeout(retry);
    if (!scan.complete) {
      warnings.push(
        "Steam shortcut scan incomplete. Creation and cleanup are paused.",
      );
      if (attempts++ < 3)
        retry = setTimeout(() => void refreshLibrarySession(host), 2000);
    } else {
      attempts = 0;
    }
    if (scan.duplicates.size)
      warnings.push(
        "Multiple shortcuts found for the same game. Those games were skipped.",
      );

    const changes: Record<string, number | null> = {};
    for (const [key, id] of Object.entries(scan.games)) {
      if (dirtyShortcuts.has(key)) continue;
      if (mappings[key]?.shortcutId !== id) changes[key] = id;
      if (!mappings[key]) {
        mappings[key] = {
          heroicKey: key,
          steamAppId: null,
          matchSource: "unresolved",
          confidence: 0,
          steamTitle: null,
          shortcutId: id,
          managedByPlugin: false,
          candidates: [],
          updatedAt: Math.floor(Date.now() / 1000),
        };
      }
    }
    for (const [key, mapping] of Object.entries(mappings)) {
      if (dirtyShortcuts.has(key)) continue;
      const id = scan.games[key] ?? null;
      if (mapping.shortcutId === id) continue;
      // An incomplete scan must never erase the last good database record.
      if (scan.complete && !scan.duplicates.has(key)) changes[key] = id;
      mappings[key] = { ...mapping, shortcutId: id, managedByPlugin: false };
    }
    if (scan.complete && Object.keys(changes).length) {
      try {
        await api.syncShortcutMappings(changes);
      } catch {
        warnings.push(
          "Could not save Steam shortcut changes. Refresh before syncing.",
        );
      }
    }
    if (signal.aborted) return null;

    // Reconcile concurrent updates that landed while scanning/syncing.
    const liveShortcuts = { ...scan.games };
    for (const key of dirtyShortcuts) {
      const liveId = session.liveShortcuts[key];
      if (liveId && liveId > 0) liveShortcuts[key] = liveId;
      else delete liveShortcuts[key];
      const current = session.mappings[key];
      if (current) {
        mappings[key] = mappings[key]
          ? {
              ...mappings[key],
              shortcutId: current.shortcutId,
              managedByPlugin: current.managedByPlugin,
            }
          : current;
      }
    }
    let metadataSummaries = data.metadataSummaries ?? {};
    if (dirtyMappings.size) {
      metadataSummaries = { ...metadataSummaries, ...session.metadataSummaries };
      for (const key of dirtyMappings) {
        const current = session.mappings[key];
        if (!current) continue;
        const base = mappings[key];
        mappings[key] = base
          ? {
              ...current,
              shortcutId: dirtyShortcuts.has(key)
                ? current.shortcutId
                : base.shortcutId,
              managedByPlugin: dirtyShortcuts.has(key)
                ? current.managedByPlugin
                : base.managedByPlugin,
            }
          : current;
      }
    }
    let games = data.games;
    if (installRevision !== initialInstallRev && session.games.length) {
      games = data.games.map((g) => {
        const newer = session.gamesByKey.get(heroicKeyOf(g));
        return newer
          ? {
              ...g,
              installed: newer.installed,
              needsRepair: newer.needsRepair,
              update: newer.update,
              installSize: newer.installSize,
              installSizeBytes: newer.installSizeBytes,
            }
          : g;
      });
    }

    setSession({
      games,
      warnings,
      capabilities: data.capabilities ?? null,
      mappings,
      metadataSummaries,
      liveShortcuts,
      heroicLauncherAppId: scan.heroicAppId,
      // A user may have saved settings while Steam was still being scanned.
      settings:
        settings && session.settings === initialSettings
          ? settings
          : session.settings,
      loaded: true,
      loading: false,
      error: "",
    });
    return { ...data, games, mappings, metadataSummaries, scan };
  } catch {
    if (!signal.aborted) {
      lastScanComplete = false;
      setSession({
        loading: false,
        loaded: true,
        error: "Could not load the Heroic library.",
      });
    }
    return null;
  }
}

export async function updateSettingsInSession(
  patch: Partial<PluginSettings>,
): Promise<PluginSettings> {
  const signal = sessionSignal();
  const saved = await api.saveSettings(patch);
  signal.throwIfAborted();
  setSession({ settings: saved });
  return saved;
}
