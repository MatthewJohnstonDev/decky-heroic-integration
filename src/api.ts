import { callable } from "@decky/api";
import {
  type ArtworkBundle,
  type Game,
  type GameMetadataResponse,
  type IdentityMapping,
  type LibraryMatchState,
  type LibrarySnapshot,
  type MappingUpdate,
  type MatchCandidate,
  type PluginSettings,
  type SteamMetadata,
} from "./types";
import type { CollectionBackup } from "./collectionBackup";

const rpcCache = new Map<string, (...args: unknown[]) => Promise<unknown>>();

function getRpc<Args extends unknown[], Return>(
  name: string,
): (...args: Args) => Promise<Return> {
  let fn = rpcCache.get(name);
  if (!fn) {
    fn = callable<Args, Return>(name) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    rpcCache.set(name, fn);
  }
  return fn as (...args: Args) => Promise<Return>;
}

export type InstallationState = {
  runners: string[];
  installed: Record<string, Pick<Game, "installSize" | "installSizeBytes">>;
  queued: string[];
  /** Failed installs that Heroic still lists. */
  repair?: string[];
  /** Installed games with a newer build. */
  updates?: Record<string, "plugin" | "heroic">;
};

export type InstallPlan = {
  token: string;
  registerOnly: boolean;
  drives: {
    id: string;
    name: string;
    path: string;
    free: number;
    spaceNeeded?: number;
  }[];
  folder: string;
  previous?: string | null;
  download: number;
  disk: number;
  language: string;
  /** Language choices. Empty when there is nothing to choose. */
  languages?: string[];
  /** Owned DLC that this base-game install leaves out. */
  dlcs?: number;
};

export type Diagnostics = {
  plugin: string;
  decky: string;
  steam: string;
  heroic: string;
};

export type DriveOption = {
  id: string;
  name: string;
  path: string;
  free: number;
};

export type QueuedInstall = {
  id: string;
  key: string;
  title: string;
  drive: string;
  driveName: string;
  language?: string | null;
};

export type SkippedInstall = {
  id: string;
  key: string;
  title: string;
  reason: string;
};

export type DownloadQueue = {
  queue: QueuedInstall[];
  skipped: SkippedInstall[];
};

export type UninstallPlan = { token: string; path: string; missing: boolean };

export type UpdatePlan = {
  token: string;
  path: string;
  installed: string;
  latest: string;
};

/** Files left by a cancelled or failed download that may be deleted. */
export type PartialDownload = { path: string; bytes: number };

export type Download = {
  id: string;
  key: string;
  action?: "uninstall" | "update";
  title: string;
  path: string;
  download: number;
  percent: number;
  received: number;
  speed: number;
  eta: string;
  status:
    "running" | "cancelling" | "done" | "failed" | "cancelled" | "interrupted";
  message: string;
};

export type BackupSummary = {
  name: string;
  path: string;
  createdAt: string;
  automatic: boolean;
  games: number;
  collections: number;
};

/** A saved copy of Steam matches and sync choices. */
export type MatchBackupSummary = {
  name: string;
  path: string;
  createdAt: string;
  automatic: boolean;
  games: number;
  manual: number;
  noMatch: number;
  auto: number;
  syncSkips: number;
  syncAllows: number;
};

export type MatchRestoreResult = {
  manual: number;
  noMatch: number;
  auto: number;
  syncSkips: number;
  syncAllows: number;
  /** Saved choices left alone because a different match or sync choice was made since. */
  kept: number;
  unchanged: number;
  /** Restored Steam matches without cached Steam details yet. */
  needDetails: number;
};

type Failure = { error: string };

export const api = {
  saveCollectionBackup: (backup: CollectionBackup, automatic = false) =>
    getRpc<
      [CollectionBackup, boolean],
      (BackupSummary & { skipped: false }) | { skipped: true } | Failure
    >("save_collection_backup")(backup, automatic),
  listCollectionBackups: () =>
    getRpc<[], { directory: string; backups: BackupSummary[] } | Failure>(
      "list_collection_backups",
    )(),
  readCollectionBackup: (location: string) =>
    getRpc<[string], (BackupSummary & { backup: CollectionBackup }) | Failure>(
      "read_collection_backup",
    )(location),
  saveMatchBackup: () =>
    getRpc<
      [boolean],
      (MatchBackupSummary & { skipped: false }) | { skipped: true } | Failure
    >("save_match_backup")(false),
  listMatchBackups: () =>
    getRpc<[], { directory: string; backups: MatchBackupSummary[] } | Failure>(
      "list_match_backups",
    )(),
  restoreMatchBackup: (location: string) =>
    getRpc<[string], MatchRestoreResult | Failure>("restore_match_backup")(
      location,
    ),
  prepareInstall: (key: string, language?: string) =>
    getRpc<[string, string | null], InstallPlan | { error: string }>(
      "prepare_install",
    )(key, language ?? null),
  startInstall: (key: string, token: string, drive: string) =>
    getRpc<[string, string, string], { job: Download } | { error: string }>(
      "start_install",
    )(key, token, drive),
  prepareUninstall: (key: string) =>
    getRpc<[string], UninstallPlan | { error: string }>("prepare_uninstall")(
      key,
    ),
  startUninstall: (key: string, token: string) =>
    getRpc<[string, string], { job: Download } | { error: string }>(
      "start_uninstall",
    )(key, token),
  checkUpdates: () =>
    getRpc<[], { updates: Record<string, "plugin" | "heroic"> }>(
      "check_updates",
    )(),
  prepareUpdate: (key: string) =>
    getRpc<[string], UpdatePlan | { error: string }>("prepare_update")(key),
  startUpdate: (key: string, token: string) =>
    getRpc<[string, string], { job: Download } | { error: string }>(
      "start_update",
    )(key, token),
  downloadQueue: () =>
    getRpc<[], DownloadQueue & { job: Download | null }>("download_queue")(),
  listDrives: (key: string) => getRpc<[string], DriveOption[]>("list_drives")(key),
  queueInstall: (key: string, drive: string, language?: string) =>
    getRpc<
      [string, string, string | null],
      ({ item: QueuedInstall } & DownloadQueue) | { error: string }
    >("queue_install")(key, drive, language ?? null),
  removeQueued: (id: string) =>
    getRpc<[string], DownloadQueue>("remove_queued")(id),
  clearSkippedQueue: () =>
    getRpc<[], DownloadQueue>("clear_skipped_queue")(),
  partialDownload: (key: string) =>
    getRpc<[string], PartialDownload | null>("partial_download")(key),
  deletePartialDownload: (key: string) =>
    getRpc<[string], { ok: true } | { error: string }>(
      "delete_partial_download",
    )(key),
  dismissDownload: (id: string) =>
    getRpc<[string], boolean>("dismiss_download")(id),
  cancelInstall: (id: string) =>
    getRpc<[string], Download | null>("cancel_install")(id),
  installationState: () =>
    getRpc<[], InstallationState>("installation_state")(),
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
  startLibraryMatch: () =>
    getRpc<[], LibraryMatchState>("start_library_match")(),
  rematchReview: () =>
    getRpc<[], { count: number; job: LibraryMatchState } | { error: string }>(
      "rematch_review",
    )(),
  libraryMatchStatus: (jobId: string, cursor: number) =>
    getRpc<
      [string, number],
      LibraryMatchState & MappingUpdate & { cursor: number }
    >("library_match_status")(jobId, cursor),
  cancelLibraryMatch: () =>
    getRpc<[], LibraryMatchState>("cancel_library_match")(),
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
  setSkipSync: (heroicKeys: string[], skip: boolean) =>
    getRpc<[string[], boolean], { mappings: Record<string, IdentityMapping> }>(
      "set_skip_sync",
    )(heroicKeys, skip),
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
  diagnostics: () => getRpc<[], Diagnostics>("diagnostics")(),
  clearMetadataCache: () =>
    getRpc<[], { ok: boolean }>("clear_metadata_cache")(),
  logDiagnostic: (message: string) =>
    getRpc<[string], { ok: boolean }>("log_diagnostic")(message),
};
