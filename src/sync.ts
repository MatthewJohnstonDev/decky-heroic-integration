import { useSyncExternalStore } from "react";
import { api } from "./api";
import { indexSteamLibrary, type NativeSteamHost } from "./nativeSteam";
import { compareCopies, indexHeroicCopies, releaseId } from "./releases";
import type { IdentityMapping } from "./types";
import {
  batchLibraryUpdates,
  getSession,
  refreshLibrarySession,
  sessionSignal,
  updateMappingInSession,
} from "./session";
import {
  linkShortcut,
  managedGames,
  ownsShortcut,
  syncShortcutArt,
  unlinkManagedGame,
} from "./shortcuts";
import {
  heroicKeyOf,
  verifiedShortcutOptions,
  type Host,
  type Game,
  type ShortcutScan,
} from "./steam";

export type SyncProgress = {
  done: number;
  total: number;
  created: number;
  reused: number;
  skippedSteam: number;
  skippedCopies: number;
  skippedExtras: number;
  enriched: number;
  removed: number;
  failed: number;
  currentTitle: string;
};

const NON_GAME_EXTRA_RE =
  /\b(modkit|devkit|sdk|pre[- ]game editor|in[- ]game editor|resource archiver|soundtrack|ost|artbook|art book|dedicated server|test branch|public testing|experimental|legacy mode)\b|beta$/i;

export function isNonGameExtra(game: Pick<Game, "title">): boolean {
  return NON_GAME_EXTRA_RE.test(game.title);
}

export function skippedInBulkSync(
  game: Game,
  mapping: IdentityMapping | null | undefined,
  hasShortcut: boolean,
): boolean {
  if (mapping?.skipSync) return true;
  return !hasShortcut && !game.installed && !mapping?.allowSync && isNonGameExtra(game);
}

export type CancelToken = { cancelled: boolean };
type ProgressHandler = (progress: SyncProgress) => void;

export type ActiveSync = {
  progress: SyncProgress;
  cancel?: () => void;
};

let running: AbortSignal | undefined;
let activeSync: ActiveSync | null = null;
const syncListeners = new Set<() => void>();
function subscribeSync(fn: () => void) {
  syncListeners.add(fn);
  return () => syncListeners.delete(fn);
}
function publishSync(next: ActiveSync | null) {
  activeSync = next;
  for (const fn of syncListeners) fn();
}
export function useSyncState() {
  return useSyncExternalStore(subscribeSync, () => activeSync);
}
export function isSyncRunning() {
  return running !== undefined && !running.aborted;
}

async function runBatch(
  host: Host,
  targets: () => Game[],
  process: (
    game: Game,
    scan: ShortcutScan,
    progress: SyncProgress,
    signal: AbortSignal,
  ) => Promise<void | "cancelled">,
  onProgress?: ProgressHandler,
  token?: CancelToken,
): Promise<SyncProgress> {
  const signal = sessionSignal();
  if (running === signal) throw Error("A Steam sync is already running.");
  running = signal;
  let flush: (() => void) | undefined;
  const cancel = token
    ? () => {
        token.cancelled = true;
      }
    : undefined;
  const emit = (progress: SyncProgress) => {
    const snap = { ...progress };
    publishSync({ progress: snap, cancel });
    onProgress?.(snap);
  };
  try {
    const snapshot = await refreshLibrarySession(host);
    signal.throwIfAborted();
    if (!snapshot) throw Error("Could not refresh Heroic. Try again.");
    if (!snapshot.scan.complete)
      throw Error("Steam shortcut scan incomplete. Refresh before syncing.");
    const games = targets();
    flush = batchLibraryUpdates();
    const progress: SyncProgress = {
      done: 0,
      total: games.length,
      created: 0,
      reused: 0,
      skippedSteam: 0,
      skippedCopies: 0,
      skippedExtras: 0,
      enriched: 0,
      removed: 0,
      failed: 0,
      currentTitle: "",
    };
    emit(progress);
    for (const game of games) {
      if (signal.aborted || token?.cancelled) break;
      progress.currentTitle = game.title;
      emit(progress);
      try {
        if (
          (await process(game, snapshot.scan, progress, signal)) === "cancelled"
        )
          break;
      } catch {
        if (signal.aborted) break;
        progress.failed++;
      }
      progress.done++;
      if (!signal.aborted) emit(progress);
    }
    return progress;
  } finally {
    if (running === signal) {
      running = undefined;
      publishSync(null);
    }
    flush?.();
  }
}

export function syncHeroicLibraryToSteam(
  host: Host,
  mode: "installed" | "all",
  onProgress?: ProgressHandler,
  token?: CancelToken,
) {
  let indexedIds: Set<number> | undefined;
  let steam: ReturnType<typeof indexSteamLibrary>;
  let copies: ReturnType<typeof indexHeroicCopies>;
  function inventory(scan: ShortcutScan) {
    // An external addition replaces knownIds during resolveShortcut's rescan.
    if (indexedIds !== scan.knownIds) {
      const { games, mappings } = getSession();
      steam = indexSteamLibrary(host);
      copies = indexHeroicCopies(games, mappings, scan);
      indexedIds = scan.knownIds;
    }
  }
  return runBatch(
    host,
    () => {
      const { games, capabilities, liveShortcuts } = getSession();
      if (capabilities?.installMode !== "flatpak")
        throw Error("Creating Steam shortcuts requires Heroic Flatpak.");
      // Resolve missing catalogue IDs on live shortcuts before adding new games.
      return games
        .filter((g) => mode === "all" || g.installed)
        .sort(
          (a, b) =>
            Number(!!liveShortcuts[heroicKeyOf(b)]) -
              Number(!!liveShortcuts[heroicKeyOf(a)]) || compareCopies(a, b),
        );
    },
    async (game, scan, progress, signal) => {
      const key = heroicKeyOf(game);
      const { settings, mappings } = getSession();
      if (skippedInBulkSync(game, mappings[key], !!scan.games[key])) {
        progress.skippedExtras++;
        return;
      }
      // Resolve the catalogue identity before creating anything, even on the
      // first sync. An explicit Heroic shortcut always remains a separate copy.
      if (
        settings.autoMatchOnView &&
        (!mappings[key] || mappings[key].matchSource === "unresolved")
      ) {
        try {
          const { mapping, metadata } = await api.matchGame(key, false);
          if (!signal.aborted && mapping) {
            updateMappingInSession(mapping, metadata);
            if (mapping.steamAppId) progress.enriched++;
          }
        } catch {
          // Matching is optional, and Heroic artwork may still be available.
        }
      }
      signal.throwIfAborted();
      if (token?.cancelled) return "cancelled" as const;
      // The batch and catalogue lookup may predate a completed install.
      const live = getSession().gamesByKey.get(key);
      if (!live || (mode === "installed" && !live.installed)) return;
      const result = await linkShortcut(host, live, true, scan, (current) => {
        const mapping = getSession().mappings[key];
        // A user can change their preference during matching or a Steam rescan.
        if (skippedInBulkSync(live, mapping, false)) {
          progress.skippedExtras++;
          return false;
        }
        inventory(current);
        if (steam.includes(live, mapping)) {
          progress.skippedSteam++;
          copies.record(live, mapping);
          return false;
        }
        if (copies.includes(live, mapping)) {
          progress.skippedCopies++;
          return false;
        }
        // Reserve the release before Steam writes anything. A lost response
        // must not trigger a second addition through another storefront.
        copies.record(live, mapping);
        return true;
      });
      if (!result) return;
      if (result.created) progress.created++;
      else progress.reused++;
      if (!signal.aborted && result.created && settings.autoApplyArtwork) {
        await syncShortcutArt(host, live, result.shortcutId).catch(() => {});
      }
    },
    onProgress,
    token,
  );
}

export function enrichSyncedHeroicGames(
  host: Host,
  onProgress?: ProgressHandler,
  token?: CancelToken,
) {
  return runBatch(
    host,
    () => {
      const { games, liveShortcuts } = getSession();
      return games.filter((game) => liveShortcuts[heroicKeyOf(game)]);
    },
    async (game, scan, progress, signal) => {
      const key = heroicKeyOf(game);
      const { mapping, metadata } = await api.getGameMetadata(key, false);
      signal.throwIfAborted();
      if (mapping) updateMappingInSession(mapping, metadata);
      if (token?.cancelled) return "cancelled" as const;
      const art = await syncShortcutArt(host, game, scan.games[key]);
      if (art.applied.length || metadata) progress.enriched++;
    },
    onProgress,
    token,
  );
}

export function removeManagedHeroicShortcuts(
  host: Host,
  scope: "uninstalled" | "all",
  onProgress?: ProgressHandler,
) {
  // Refresh can remove candidates, never expand beyond the scope shown on click.
  const before = getSession();
  const selected = new Set(managedGames(before, scope).map(heroicKeyOf));
  return runBatch(
    host,
    () => {
      const session = getSession();
      return managedGames(session, scope).filter((game) => {
        const key = heroicKeyOf(game);
        return (
          selected.has(key) &&
          before.liveShortcuts[key] === session.liveShortcuts[key]
        );
      });
    },
    async (game, scan, progress) => {
      if (
        await unlinkManagedGame(
          host,
          game,
          scan.games[heroicKeyOf(game)],
          scope,
        )
      )
        progress.removed++;
      else progress.failed++;
    },
    onProgress,
  );
}

export type DuplicateShortcut = {
  game: Game;
  id: number;
  appId: number;
  keep: Game | undefined;
  keepId: number;
};

// Removal needs stronger evidence than skipping creation. Never offer cleanup
// based on similar names, stale database IDs, or an ambiguous catalogue match.
export function duplicateShortcuts(host: Host): DuplicateShortcut[] {
  const session = getSession();
  const steam = indexSteamLibrary(host);
  const kept = new Map<number, Game>();
  const duplicates: DuplicateShortcut[] = [];
  const { games, liveShortcuts, mappings } = session;
  const managed = (game: Game) => {
    const key = heroicKeyOf(game);
    return ownsShortcut(session, key, liveShortcuts[key]);
  };
  const linked = games
    .filter((g) => liveShortcuts[heroicKeyOf(g)])
    .sort(
      (a, b) => Number(managed(a)) - Number(managed(b)) || compareCopies(a, b),
    );
  for (const game of linked) {
    const key = heroicKeyOf(game);
    const id = liveShortcuts[key];
    const appId = releaseId(mappings[key]);
    if (!appId) continue;
    const keep = kept.get(appId);
    if (!steam.ids.has(appId) && !keep) {
      kept.set(appId, game);
    } else if (managed(game)) {
      duplicates.push({
        game,
        id,
        appId,
        keep,
        keepId: keep ? liveShortcuts[heroicKeyOf(keep)] : appId,
      });
    }
  }
  return duplicates;
}

export async function removeDuplicateShortcut(
  host: NativeSteamHost,
  selected: DuplicateShortcut,
) {
  const key = heroicKeyOf(selected.game);
  const result = await runBatch(
    host,
    () => {
      const current = duplicateShortcuts(host).find(
        (d) =>
          d.id === selected.id &&
          heroicKeyOf(d.game) === key &&
          d.appId === selected.appId &&
          d.keepId === selected.keepId &&
          d.game.installed === selected.game.installed &&
          (d.keep && heroicKeyOf(d.keep)) ===
            (selected.keep && heroicKeyOf(selected.keep)),
      );
      return current ? [current.game] : [];
    },
    async (game, _, progress, signal) => {
      if (selected.keep)
        await verifiedShortcutOptions(host, selected.keepId, selected.keep);
      signal.throwIfAborted();
      if (host.SteamUIStore?.MainRunningAppID === selected.id)
        throw Error("Game is running.");
      if (await unlinkManagedGame(host, game, selected.id, "all"))
        progress.removed++;
    },
  );
  return result.removed === 1;
}
