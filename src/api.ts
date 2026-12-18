import { callable } from "@decky/api";
import {
  type ArtworkBundle,
  type Game,
  type GameMetadataResponse,
  type IdentityMapping,
  type LibrarySnapshot,
  type MatchBatchResponse,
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
};

export type UninstallPlan = { token: string; path: string; missing: boolean };

export type Download = {
  id: string;
  key: string;
  action?: "uninstall";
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
  prepareInstall: (key: string) =>
    getRpc<[string], InstallPlan | { error: string }>("prepare_install")(key),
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
  downloadStatus: () => getRpc<[], Download | null>("download_status")(),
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
