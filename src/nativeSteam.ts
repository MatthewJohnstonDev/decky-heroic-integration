import type { Host } from "./steam";
import type { Game, IdentityMapping, SteamMetadataSummary } from "./types";

function heroicKeyOf(g: Pick<Game, "key" | "runner" | "id">): string {
  return g.key || `${g.runner}:${g.id}`;
}

type ClientDataLike = {
  installed?: boolean;
  display_status?: number;
  is_available_on_current_platform?: boolean;
  is_invalid_os_type?: boolean;
};

type OverviewLike = Record<string, unknown> & {
  appid: number;
  app_type?: number;
  canonicalAppType?: number;
  visible_in_game_list?: boolean;
  installed?: boolean;
  size_on_disk?: number;
  steam_deck_compat_category?: number;
  metacritic_score?: number;
  review_percentage_with_bombs?: number;
  review_percentage_without_bombs?: number;
  review_score_with_bombs?: number;
  review_score_without_bombs?: number;
  rt_original_release_date?: number;
  rt_steam_release_date?: number;
  controller_support?: number;
  store_category?: number[];
  association?: { type: number; name: string }[];
  shortcut_override_appid?: number;
  local_per_client_data?: ClientDataLike;
  most_available_per_client_data?: ClientDataLike;
  selected_per_client_data?: ClientDataLike;
  per_client_data?: ClientDataLike[];
  BIsShortcut?: () => boolean;
  BIsModOrShortcut?: () => boolean;
  BIsOwned?: () => boolean;
  BIsSteamDeckVerified?: () => boolean;
  BIsSteamOSCompatible?: () => boolean;
  __dhiHeroicShortcut?: boolean;
};

const FEATURE_TO_STORE_CATEGORY: Record<string, number> = {
  "Multi-player": 1,
  "Single-player": 2,
  "Co-op": 9,
  "Partial Controller Support": 18,
  MMO: 20,
  "Shared/Split Screen": 24,
  "Cross-Platform Multiplayer": 27,
  "Full controller support": 28,
  "Online PvP": 36,
  "Shared/Split Screen PvP": 37,
  "Online Co-op": 38,
  "Shared/Split Screen Co-op": 39,
  PvP: 49,
};

function computeSteamReviewScore(percent: number, total: number): number {
  if (total < 10) return 0;
  if (percent >= 95 && total >= 500) return 9;
  if (percent >= 80 && total >= 50) return 8;
  if (percent >= 80) return 7;
  if (percent >= 70) return 6;
  if (percent >= 40) return 5;
  if (percent >= 20) return 4;
  return 3;
}

type CollectionLike = Record<string, unknown> & {
  id?: string;
  m_strId?: string;
  m_rgApps?: number[];
  m_setApps?: Set<number>;
  m_mapApps?: Map<number, unknown>;
  visibleApps?: unknown[];
  allApps?: unknown[];
  apps?: Set<number> | Map<number, unknown>;
  UpdateApps?: (toAdd: unknown[], toRemove: number[]) => void;
  SetApps?: (rgApps: number[]) => void;
  UpdateAllApps?: () => void;
  ClearAppCounts?: () => void;
};

type CollectionStoreLike = {
  allGamesCollection?: CollectionLike;
  localGamesCollection?: CollectionLike;
  myGamesCollection?: CollectionLike;
  allAppsCollection?: CollectionLike;
  deckGamesCollection?: CollectionLike;
  deckDesktopApps?: CollectionLike;
  BIsHidden?: (appId: number) => boolean;
  BIsVisible?: (app: unknown) => boolean;
};

type AppDetailsStoreLike = {
  GetDescriptions?: (appid: number) => { strFullDescription?: string; strSnippet?: string } | null;
  GetAssociations?: (appid: number) => {
    rgDevelopers?: { strName: string; strURL: string }[];
    rgPublishers?: { strName: string; strURL: string }[];
    rgFranchises?: { strName: string; strURL: string }[];
  } | null;
};

export type NativeSteamHost = Host & {
  collectionStore?: CollectionStoreLike;
  appDetailsStore?: AppDetailsStoreLike;
  SteamUIStore?: {
    Navigate?: (route: string, ...args: unknown[]) => unknown;
  };
};

// Steam EDisplayStatus values from @decky/ui
const DISPLAY_STATUS_READY_TO_INSTALL = 9;
const DISPLAY_STATUS_READY_TO_LAUNCH = 11;
const APP_TYPE_STEAM_GAME = 1;

const ALL_GAMES_COLLECTION_IDS = new Set([
  "all-games",
  "my-games",
  "all-apps-alpha",
  "all-apps-recent",
]);

const INSTALLED_COLLECTION_IDS = new Set(["local-install"]);

type SavedProp = {
  target: Record<string, unknown>;
  prop: string;
  hadOwn: boolean;
  ownDescriptor: PropertyDescriptor | undefined;
};

type SavedOverviewState = {
  overview: OverviewLike;
  savedProps: Map<string, SavedProp>;
};

let injectionEnabled = true;
let steamPlatformEnabled = true;
let allHeroicShortcutIds = new Set<number>();
let installedHeroicShortcutIds = new Set<number>();
let shortcutToGame = new Map<number, Game>();
let shortcutToSummary = new Map<number, SteamMetadataSummary>();
let shortcutToSteamAppId = new Map<number, number>();
const patchedOverviews = new Map<number, SavedOverviewState>();
let inCollectionSync = false;
let hydrationRetries = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let diagLogger: ((msg: string) => void) | null = null;
let lastDiagMessage = "";

export function setNativeDiagnosticLogger(fn: ((msg: string) => void) | null): void {
  diagLogger = fn;
}

function emitDiag(msg: string): void {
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

function findDescriptorInChain(
  obj: object,
  prop: string,
): PropertyDescriptor | undefined {
  let cur: object | null = obj;
  while (cur && cur !== Object.prototype) {
    const d = Object.getOwnPropertyDescriptor(cur, prop);
    if (d) return d;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

/**
 * Safely override a property on an object (handling both data properties and
 * read-only prototype getters via Object.defineProperty without ever throwing).
 */
function safePatchProp(
  state: SavedOverviewState,
  target: Record<string, unknown>,
  prop: string,
  value: unknown,
  tagPrefix = "ov",
): boolean {
  const mapKey = `${tagPrefix}:${prop}`;
  if (!state.savedProps.has(mapKey)) {
    const hadOwn = Object.prototype.hasOwnProperty.call(target, prop);
    state.savedProps.set(mapKey, {
      target,
      prop,
      hadOwn,
      ownDescriptor: hadOwn ? Object.getOwnPropertyDescriptor(target, prop) : undefined,
    });
  }

  try {
    const own = Object.getOwnPropertyDescriptor(target, prop);
    if (own) {
      if (own.writable && !own.get && !own.set) {
        target[prop] = value;
        return true;
      }
      if (own.set) {
        target[prop] = value;
        return true;
      }
      if (own.configurable) {
        Object.defineProperty(target, prop, {
          value,
          configurable: true,
          enumerable: own.enumerable ?? true,
          writable: true,
        });
        return true;
      }
      return false;
    }

    const protoDesc = findDescriptorInChain(target, prop);
    if (protoDesc && protoDesc.get && !protoDesc.set) {
      // Prototype read-only getter — define an own shadowing property cleanly!
      Object.defineProperty(target, prop, {
        value,
        configurable: true,
        enumerable: protoDesc.enumerable ?? true,
        writable: true,
      });
      return true;
    }

    target[prop] = value;
    return true;
  } catch {
    try {
      Object.defineProperty(target, prop, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      return true;
    } catch {
      return false;
    }
  }
}

function restoreSavedProp(entry: SavedProp): void {
  try {
    if (entry.hadOwn && entry.ownDescriptor) {
      Object.defineProperty(entry.target, entry.prop, entry.ownDescriptor);
    } else {
      delete entry.target[entry.prop];
    }
  } catch {
    // Ignore if Steam replaced or froze the object
  }
}

function collectClientDataRefs(ov: OverviewLike): ClientDataLike[] {
  const refs = new Set<ClientDataLike>();
  try {
    if (ov.local_per_client_data && typeof ov.local_per_client_data === "object") {
      refs.add(ov.local_per_client_data);
    }
  } catch {
    // Ignore
  }
  try {
    if (
      ov.most_available_per_client_data &&
      typeof ov.most_available_per_client_data === "object"
    ) {
      refs.add(ov.most_available_per_client_data);
    }
  } catch {
    // Ignore
  }
  try {
    if (
      ov.selected_per_client_data &&
      typeof ov.selected_per_client_data === "object"
    ) {
      refs.add(ov.selected_per_client_data);
    }
  } catch {
    // Ignore
  }
  try {
    if (Array.isArray(ov.per_client_data)) {
      for (const item of ov.per_client_data) {
        if (item && typeof item === "object") refs.add(item);
      }
    }
  } catch {
    // Ignore
  }
  return Array.from(refs);
}

function restoreOverview(state: SavedOverviewState): void {
  const entries = Array.from(state.savedProps.values());
  for (let i = entries.length - 1; i >= 0; i--) {
    restoreSavedProp(entries[i]);
  }
  state.savedProps.clear();
  try {
    delete state.overview.__dhiHeroicShortcut;
  } catch {
    // Ignore
  }
}

export function restoreAllPatchedOverviews(): void {
  for (const state of patchedOverviews.values()) {
    restoreOverview(state);
  }
  patchedOverviews.clear();
}

function applyOverviewState(
  ov: OverviewLike,
  game: Game,
  summary: SteamMetadataSummary | undefined,
): void {
  let state = patchedOverviews.get(ov.appid);
  if (!state || state.overview !== ov) {
    state = { overview: ov, savedProps: new Map() };
    patchedOverviews.set(ov.appid, state);
  }

  try {
    ov.__dhiHeroicShortcut = true;
  } catch {
    // Ignore
  }

  safePatchProp(state, ov, "visible_in_game_list", true);

  // 1. Authoritative installed / uninstalled recognition
  const isInstalled = Boolean(game.installed);
  const status = isInstalled
    ? DISPLAY_STATUS_READY_TO_LAUNCH
    : DISPLAY_STATUS_READY_TO_INSTALL;

  const clientRefs = collectClientDataRefs(ov);
  clientRefs.forEach((cd, idx) => {
    const rec = cd as unknown as Record<string, unknown>;
    safePatchProp(state!, rec, "installed", isInstalled, `cd${idx}`);
    safePatchProp(state!, rec, "display_status", status, `cd${idx}`);
    safePatchProp(state!, rec, "is_available_on_current_platform", true, `cd${idx}`);
    safePatchProp(state!, rec, "is_invalid_os_type", false, `cd${idx}`);
  });
  safePatchProp(state, ov, "installed", isInstalled);

  // 2. Platform metadata = Steam (fixes Steam Library filters & TabMaster Platform: Steam)
  if (steamPlatformEnabled) {
    safePatchProp(state, ov, "app_type", APP_TYPE_STEAM_GAME);
    safePatchProp(state, ov, "canonicalAppType", APP_TYPE_STEAM_GAME);
    safePatchProp(state, ov, "BIsShortcut", () => false);
    safePatchProp(state, ov, "BIsModOrShortcut", () => false);
    safePatchProp(state, ov, "BIsOwned", () => true);
  } else {
    for (const p of ["app_type", "canonicalAppType", "BIsShortcut", "BIsModOrShortcut", "BIsOwned"]) {
      const saved = state.savedProps.get(`ov:${p}`);
      if (saved) {
        restoreSavedProp(saved);
        state.savedProps.delete(`ov:${p}`);
      }
    }
  }

  // 3. Enrich native Steam card metadata (size on disk, Deck compat, reviews,
  // Metacritic, release date, controller support, store categories, developer/publisher)
  if (isInstalled && typeof game.installSizeBytes === "number" && game.installSizeBytes > 0) {
    safePatchProp(state, ov, "size_on_disk", game.installSizeBytes);
  } else {
    safePatchProp(state, ov, "size_on_disk", 0);
  }

  const releaseTs =
    summary?.releaseTimestamp ??
    (typeof game.releaseYear === "number" && game.releaseYear >= 1970
      ? Math.floor(Date.UTC(game.releaseYear, 0, 1) / 1000)
      : null);
  if (typeof releaseTs === "number" && releaseTs > 0) {
    safePatchProp(state, ov, "rt_original_release_date", releaseTs);
    safePatchProp(state, ov, "rt_steam_release_date", releaseTs);
  }

  const associations: { type: number; name: string }[] = [];
  const devs = summary?.developers?.length
    ? summary.developers
    : game.developer
      ? [game.developer]
      : [];
  for (const name of devs) {
    if (name) associations.push({ type: 2, name });
  }
  for (const name of summary?.publishers ?? []) {
    if (name) associations.push({ type: 1, name });
  }
  if (associations.length > 0) {
    safePatchProp(state, ov, "association", associations);
  }

  const matchedSteamId = shortcutToSteamAppId.get(ov.appid);
  if (typeof matchedSteamId === "number" && matchedSteamId > 0) {
    safePatchProp(state, ov, "shortcut_override_appid", matchedSteamId);
  }

  const compat = summary?.deckCompat;
  const platforms = compat?.platforms;
  // Steam's own compatibility methods read these independent categories.
  // Restore the previous values if a match is cleared or replaced.
  for (const [prop, category] of Object.entries({
    steam_deck_compat_category: compat?.category,
    steam_os_compat_category: platforms?.steamOS.category,
    steam_machine_compat_category: platforms?.machine.category,
    steam_frame_compat_category: platforms?.frame.category,
  })) {
    if (typeof category === "number") {
      safePatchProp(state, ov, prop, category);
    } else {
      const saved = state.savedProps.get(`ov:${prop}`);
      if (saved) {
        restoreSavedProp(saved);
        state.savedProps.delete(`ov:${prop}`);
      }
    }
  }

  if (summary) {
    if (typeof summary.metacritic === "number") {
      safePatchProp(state, ov, "metacritic_score", summary.metacritic);
    }
    if (typeof summary.reviews?.percent === "number") {
      const score = computeSteamReviewScore(
        summary.reviews.percent,
        summary.reviews.total || 0,
      );
      safePatchProp(state, ov, "review_percentage_with_bombs", summary.reviews.percent);
      safePatchProp(state, ov, "review_percentage_without_bombs", summary.reviews.percent);
      if (score > 0) {
        safePatchProp(state, ov, "review_score_with_bombs", score);
        safePatchProp(state, ov, "review_score_without_bombs", score);
      }
    }
    if (summary.features && summary.features.length > 0) {
      if (summary.features.includes("Full controller support")) {
        safePatchProp(state, ov, "controller_support", 2);
      } else if (summary.features.includes("Partial Controller Support")) {
        safePatchProp(state, ov, "controller_support", 1);
      }
      const cats = summary.features
        .map((f) => FEATURE_TO_STORE_CATEGORY[f])
        .filter((n): n is number => typeof n === "number");
      if (cats.length > 0) {
        safePatchProp(state, ov, "store_category", cats);
      }
    }
  }
}

function inspectCollectionReadOnly(
  col: CollectionLike | null | undefined,
  sampleId?: number,
): string {
  if (!col) return "missing";
  try {
    const keys = Object.keys(col)
      .filter((k) => /app|map|set|filter|rg|id/i.test(k))
      .slice(0, 8)
      .join("|");
    const visDesc = findDescriptorInChain(col, "visibleApps");
    const appsVal = col.apps as unknown;
    const appsKind =
      appsVal instanceof Map
        ? `Map(${appsVal.size})`
        : appsVal instanceof Set
          ? `Set(${appsVal.size})`
          : appsVal && typeof appsVal === "object"
            ? `${(appsVal as { constructor?: { name?: string } }).constructor?.name || "Obj"}(size=${(appsVal as { size?: number }).size ?? "?"})`
            : typeof appsVal;
    const visLen = Array.isArray(col.visibleApps) ? col.visibleApps.length : -1;
    const hasSample =
      typeof sampleId === "number" &&
      Array.isArray(col.visibleApps) &&
      col.visibleApps.some((a) => (a as { appid?: number } | null)?.appid === sampleId);
    return `vis=${visLen},hasSample=${hasSample},visCfg=${Boolean(visDesc?.configurable)},apps=${appsKind},keys=${keys}`;
  } catch (e) {
    return `err:${e instanceof Error ? e.message : String(e)}`;
  }
}

function safeGetCollection(
  cs: CollectionStoreLike | null | undefined,
  key: keyof CollectionStoreLike,
): CollectionLike | null {
  if (!cs) return null;
  try {
    const val = cs[key];
    return val && typeof val === "object" ? (val as CollectionLike) : null;
  } catch {
    return null;
  }
}

function getManagedCollections(
  cs: CollectionStoreLike | null | undefined,
  includeExtra = false,
): CollectionLike[] {
  const keys: (keyof CollectionStoreLike)[] = includeExtra
    ? [
        "allGamesCollection",
        "myGamesCollection",
        "allAppsCollection",
        "localGamesCollection",
        "deckGamesCollection",
        "deckDesktopApps",
      ]
    : [
        "allGamesCollection",
        "localGamesCollection",
        "myGamesCollection",
        "allAppsCollection",
      ];
  const out: CollectionLike[] = [];
  for (const k of keys) {
    const col = safeGetCollection(cs, k);
    if (col) out.push(col);
  }
  return out;
}

export function syncMobxCollections(host?: NativeSteamHost): void {
  const cs = host?.collectionStore;
  const store = host?.appStore;
  if (!cs || !store?.GetAppOverviewByAppID || inCollectionSync) return;

  inCollectionSync = true;
  try {
    const allIds = Array.from(allHeroicShortcutIds);
    const installedIds = Array.from(installedHeroicShortcutIds);
    const uninstalledIds = allIds.filter((id) => !installedHeroicShortcutIds.has(id));

    if (injectionEnabled) {
      for (const col of getManagedCollections(cs, true)) {
        try {
          col.UpdateAllApps?.();
          col.ClearAppCounts?.();
        } catch {
          // Ignore
        }
      }
    }

    const allGamesCol = safeGetCollection(cs, "allGamesCollection");
    const localCol = safeGetCollection(cs, "localGamesCollection");
    const nonSteamCol = safeGetCollection(cs, "deckDesktopApps");

    const sampleUninst = uninstalledIds[0]
      ? (store.GetAppOverviewByAppID(uninstalledIds[0]) as OverviewLike | null)
      : null;
    const sampleVis = sampleUninst
      ? (() => {
          try {
            return cs.BIsVisible?.(sampleUninst);
          } catch {
            return "err";
          }
        })()
      : null;
    const sampleInfo = sampleUninst
      ? `sampleUninst(id=${sampleUninst.appid},type=${sampleUninst.app_type},inst=${sampleUninst.installed},localInst=${sampleUninst.local_per_client_data?.installed},status=${sampleUninst.local_per_client_data?.display_status},BIsVis=${sampleVis})`
      : "no-uninst";
    const allDiag = inspectCollectionReadOnly(allGamesCol, uninstalledIds[0]);
    const localDiag = inspectCollectionReadOnly(localCol, installedIds[0]);
    const nonSteamDiag = inspectCollectionReadOnly(nonSteamCol, uninstalledIds[0]);
    emitDiag(
      `nativeSync tracked=${allIds.length}(inst=${installedIds.length},uninst=${uninstalledIds.length}) ` +
        `allGames[${allDiag}] local[${localDiag}] nonSteam[${nonSteamDiag}] ${sampleInfo}`,
    );

    function containsSample(col: CollectionLike | null, id: number | undefined) {
      if (id === undefined) return true;
      try {
        return col?.visibleApps?.some((app) => (app as OverviewLike)?.appid === id);
      } catch {
        return false;
      }
    }
    const ready = containsSample(allGamesCol, uninstalledIds[0] ?? installedIds[0])
      && containsSample(localCol, installedIds[0]);
    if (ready || !injectionEnabled) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      hydrationRetries = 0;
    } else if (!retryTimer && hydrationRetries < 10) {
      hydrationRetries++;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (injectionEnabled && allHeroicShortcutIds.size > 0) {
          syncAllPatchedOverviews(host);
        }
      }, 1200);
    }
  } finally {
    inCollectionSync = false;
  }
}

export function syncAllPatchedOverviews(host?: NativeSteamHost): void {
  const store = host?.appStore;
  if (!store?.GetAppOverviewByAppID) return;

  for (const [sid, state] of Array.from(patchedOverviews.entries())) {
    if (!shortcutToGame.has(sid) || !injectionEnabled) {
      restoreOverview(state);
      patchedOverviews.delete(sid);
    }
  }

  if (injectionEnabled) {
    for (const [sid, game] of shortcutToGame.entries()) {
      const ov = store.GetAppOverviewByAppID(sid) as OverviewLike | null | undefined;
      if (!ov || typeof ov !== "object") continue;
      applyOverviewState(ov, game, shortcutToSummary.get(sid));
    }
  }

  syncMobxCollections(host);
}

export function updateNativeLibraryRegistry(
  games: Game[],
  mappings: Record<string, IdentityMapping>,
  liveShortcuts: Record<string, number>,
  enabled: boolean,
  host?: NativeSteamHost,
  options?: {
    treatAsSteamPlatform?: boolean;
    metadataSummaries?: Record<string, SteamMetadataSummary>;
  },
): void {
  injectionEnabled = enabled;
  if (typeof options?.treatAsSteamPlatform === "boolean") {
    steamPlatformEnabled = options.treatAsSteamPlatform;
  }

  const nextAll = new Set<number>();
  const nextInstalled = new Set<number>();
  const nextByShortcut = new Map<number, Game>();
  const nextSummaryByShortcut = new Map<number, SteamMetadataSummary>();
  const nextSteamIdByShortcut = new Map<number, number>();

  for (const g of games) {
    const key = heroicKeyOf(g);
    const sid = liveShortcuts[key] ?? mappings[key]?.shortcutId;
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
        nextSummaryByShortcut.set(sid, options.metadataSummaries[String(steamAppId)]);
      }
    }
  }

  if (nextAll.size !== allHeroicShortcutIds.size ||
      nextInstalled.size !== installedHeroicShortcutIds.size ||
      [...nextAll].some((id) => !allHeroicShortcutIds.has(id)) ||
      [...nextInstalled].some((id) => !installedHeroicShortcutIds.has(id))) {
    hydrationRetries = 0;
  }
  allHeroicShortcutIds = nextAll;
  installedHeroicShortcutIds = nextInstalled;
  shortcutToGame = nextByShortcut;
  shortcutToSummary = nextSummaryByShortcut;
  shortcutToSteamAppId = nextSteamIdByShortcut;

  syncAllPatchedOverviews(host);
}

function idsForCollection(col: CollectionLike | null | undefined): Set<number> | null {
  if (!injectionEnabled || !col) return null;
  const id = col.id ?? col.m_strId;
  if (typeof id !== "string") return null;
  if (ALL_GAMES_COLLECTION_IDS.has(id)) return allHeroicShortcutIds;
  if (INSTALLED_COLLECTION_IDS.has(id)) return installedHeroicShortcutIds;
  return null;
}

function selfHealOverview(ov: OverviewLike | null | undefined): void {
  if (!ov || !injectionEnabled) return;
  const game = shortcutToGame.get(ov.appid);
  if (!game) return;
  const needsPlatform = steamPlatformEnabled && ov.app_type !== APP_TYPE_STEAM_GAME;
  const needsInstalled =
    ov.local_per_client_data &&
    ov.local_per_client_data.installed !== Boolean(game.installed);
  if (needsPlatform || needsInstalled || !patchedOverviews.has(ov.appid)) {
    applyOverviewState(ov, game, shortcutToSummary.get(ov.appid));
  }
}

function mergeOverviewArray(
  colId: string,
  base: unknown[],
  extraIds: Set<number>,
  host: NativeSteamHost,
): unknown[] {
  if (!Array.isArray(base)) return base;
  const store = host.appStore;
  const cs = host.collectionStore;
  if (!store?.GetAppOverviewByAppID) return base;

  const isInstalledCol = INSTALLED_COLLECTION_IDS.has(colId);
  const filtered: unknown[] = [];
  const present = new Set<number>();

  for (const item of base) {
    const ov = item as OverviewLike | null;
    const aid = ov?.appid;
    if (typeof aid === "number") {
      selfHealOverview(ov);
      if (
        isInstalledCol &&
        shortcutToGame.has(aid) &&
        !installedHeroicShortcutIds.has(aid)
      ) {
        continue;
      }
      present.add(aid);
    }
    filtered.push(item);
  }

  for (const sid of extraIds) {
    if (present.has(sid)) continue;
    try {
      if (cs?.BIsHidden?.(sid)) continue;
    } catch {
      // Ignore
    }
    const overview = store.GetAppOverviewByAppID(sid) as OverviewLike | null | undefined;
    if (overview) {
      selfHealOverview(overview);
      filtered.push(overview);
      present.add(sid);
    }
  }
  return filtered;
}

function mergeAppIdSet(
  colId: string,
  base: Set<number> | Map<number, unknown>,
  extraIds: Set<number>,
  host: NativeSteamHost,
): Set<number> | Map<number, unknown> {
  const store = host.appStore;
  const cs = host.collectionStore;
  if (!store?.GetAppOverviewByAppID) return base;
  const isInstalledCol = INSTALLED_COLLECTION_IDS.has(colId);

  if (base && typeof (base as Map<number, unknown>).set === "function") {
    const merged = new Map<number, unknown>();
    for (const [aid, val] of (base as Map<number, unknown>).entries()) {
      if (isInstalledCol && shortcutToGame.has(aid) && !installedHeroicShortcutIds.has(aid)) {
        continue;
      }
      merged.set(aid, val);
    }
    for (const sid of extraIds) {
      if (merged.has(sid)) continue;
      try {
        if (cs?.BIsHidden?.(sid)) continue;
      } catch {
        // Ignore
      }
      const ov = store.GetAppOverviewByAppID(sid);
      if (ov) merged.set(sid, ov);
    }
    return merged;
  }

  if (!(base instanceof Set)) return base;
  const merged = new Set<number>();
  for (const aid of base) {
    if (
      isInstalledCol &&
      shortcutToGame.has(aid) &&
      !installedHeroicShortcutIds.has(aid)
    ) {
      continue;
    }
    merged.add(aid);
  }

  for (const sid of extraIds) {
    if (merged.has(sid)) continue;
    try {
      if (cs?.BIsHidden?.(sid)) continue;
    } catch {
      // Ignore
    }
    if (store.GetAppOverviewByAppID(sid)) {
      merged.add(sid);
    }
  }
  return merged;
}

type SavedDescriptor = {
  target: object;
  prop: string;
  descriptor: PropertyDescriptor;
};

function findOwnerWithDescriptor(
  obj: object,
  prop: string,
): { owner: object; descriptor: PropertyDescriptor } | null {
  let cur: object | null = obj;
  while (cur && cur !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc) return { owner: cur, descriptor: desc };
    cur = Object.getPrototypeOf(cur);
  }
  return null;
}

function safeWrapMethod<T extends object>(
  obj: T | null | undefined,
  prop: string,
  makeWrapper: (orig: (...args: any[]) => any) => (...args: any[]) => any,
): (() => void) | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const orig = rec[prop];
  if (typeof orig !== "function") return null;

  const wrapper = makeWrapper(orig as (...args: any[]) => any);
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    if (desc && desc.writable === false && !desc.configurable) {
      return null;
    }
    if (Object.isFrozen(obj)) {
      return null;
    }
    if (desc && !desc.writable && desc.configurable) {
      Object.defineProperty(obj, prop, {
        value: wrapper,
        configurable: true,
        writable: true,
        enumerable: desc.enumerable ?? true,
      });
    } else {
      rec[prop] = wrapper;
    }
    return () => {
      try {
        if (rec[prop] !== wrapper) return;
        if (desc) Object.defineProperty(obj, prop, desc);
        else delete rec[prop];
      } catch {
        // Ignore cleanup errors
      }
    };
  } catch {
    return null;
  }
}

function rewriteStoreUrlIfHeroic(url: string): string {
  if (typeof url !== "string") return url;
  // Matches https://store.steampowered.com/app/<id>..., steam://store/<id>, /steamweb?.../app/<id>
  return url.replace(
    /((?:store\.steampowered\.com\/app\/|steam:\/\/(?:store|url\/StoreAppPage)\/))(\d+)/gi,
    (full, prefix: string, rawId: string) => {
      const sid = Number.parseInt(rawId, 10);
      const steamAppId = shortcutToSteamAppId.get(sid);
      return steamAppId ? `${prefix}${steamAppId}` : full;
    },
  );
}

export function installStoreBuilderPatch(builder: object | undefined): () => void {
  const cleanup = safeWrapMethod(builder, "BuildStoreAppURL", (original) =>
    function (this: unknown, id: number, ...args: unknown[]) {
      const mapped = injectionEnabled && shortcutToSteamAppId.get(id);
      if (mapped) emitDiag(`Game Info Store URL shortcut=${id} steam=${mapped}`);
      return original.call(this, mapped || id, ...args);
    });
  emitDiag(`Game Info Store URL builder: ${cleanup ? "patched" : "unavailable"}`);
  return cleanup ?? (() => {});
}

/**
 * Safely redirect Steam's native Store Page link (GetStorePageURLForApp, Navigation,
 * SteamUIStore.Navigate, ShowStore, and steam://store/<id> URLs) from a Heroic shortcut ID
 * to its matched Steam Store AppID. Leaves standard Steam games untouched.
 */
export function installNativeStoreLinkPatch(
  host: NativeSteamHost,
  navigation?: {
    Navigate?: (route: string, ...args: unknown[]) => unknown;
    NavigateToExternalWeb?: (url: string, ...args: unknown[]) => unknown;
  },
): () => void {
  const cleanups: (() => void)[] = [];

  const u1 = safeWrapMethod(
    host?.appStore,
    "GetStorePageURLForApp",
    (orig) =>
      function patchedGetStorePageURLForApp(this: unknown, app: unknown) {
        try {
          const appId =
            typeof app === "number"
              ? app
              : (app as { appid?: number } | null)?.appid;
          if (typeof appId === "number") {
            const steamAppId = shortcutToSteamAppId.get(appId);
            if (steamAppId) {
              return `https://store.steampowered.com/app/${steamAppId}/`;
            }
          }
        } catch {
          // Fall through
        }
        return orig.call(this, app);
      },
  );
  if (u1) cleanups.push(u1);

  const uNavExt = safeWrapMethod(
    navigation,
    "NavigateToExternalWeb",
    (orig) =>
      function patchedNavigateToExternalWeb(
        this: unknown,
        url: string,
        ...rest: unknown[]
      ) {
        try {
          const next = rewriteStoreUrlIfHeroic(url);
          return orig.call(this, next, ...rest);
        } catch {
          return orig.call(this, url, ...rest);
        }
      },
  );
  if (uNavExt) cleanups.push(uNavExt);

  const uNav = safeWrapMethod(
    navigation,
    "Navigate",
    (orig) =>
      function patchedNavigate(this: unknown, route: string, ...rest: unknown[]) {
        try {
          const next = rewriteStoreUrlIfHeroic(route);
          return orig.call(this, next, ...rest);
        } catch {
          return orig.call(this, route, ...rest);
        }
      },
  );
  if (uNav) cleanups.push(uNav);

  const uUiNav = safeWrapMethod(
    host?.SteamUIStore,
    "Navigate",
    (orig) =>
      function patchedSteamUiNavigate(
        this: unknown,
        route: string,
        ...rest: unknown[]
      ) {
        try {
          const next = rewriteStoreUrlIfHeroic(route);
          return orig.call(this, next, ...rest);
        } catch {
          return orig.call(this, route, ...rest);
        }
      },
  );
  if (uUiNav) cleanups.push(uUiNav);

  const u2 = safeWrapMethod(
    host?.SteamClient?.Apps,
    "ShowStore",
    (orig) =>
      function patchedShowStore(this: unknown, appId: number) {
        try {
          const steamAppId = shortcutToSteamAppId.get(appId);
          if (steamAppId) {
            return orig.call(this, steamAppId);
          }
        } catch {
          // Fall through
        }
        return orig.call(this, appId);
      },
  );
  if (u2) cleanups.push(u2);

  const u3 = safeWrapMethod(
    host?.SteamClient?.URL,
    "ExecuteSteamURL",
    (orig) =>
      function patchedExecuteSteamURL(this: unknown, url: string) {
        try {
          const next = rewriteStoreUrlIfHeroic(url);
          return orig.call(this, next);
        } catch {
          return orig.call(this, url);
        }
      },
  );
  if (u3) cleanups.push(u3);

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

/**
 * Supply Game Info descriptions and associations for synced Heroic shortcuts.
 */
export function installNativeAppDetailsPatch(host: NativeSteamHost): () => void {
  const ds = host?.appDetailsStore;
  if (!ds) return () => {};
  const cleanups: (() => void)[] = [];

  const uDesc = safeWrapMethod(
    ds,
    "GetDescriptions",
    (orig) =>
      function patchedGetDescriptions(this: unknown, appId: number) {
        const base = orig.call(this, appId);
        try {
          const game = shortcutToGame.get(appId);
          if (!game) return base;
          const summary = shortcutToSummary.get(appId);
          const text = summary?.shortDescription || game.description;
          if (!text) return base;
          if (base?.strSnippet || base?.strFullDescription) return base;
          const note = summary
            ? `\n\n[${game.store} via Heroic — Steam release metadata]`
            : `\n\n[${game.store} via Heroic]`;
          return {
            strFullDescription: `${text}${note}`,
            strSnippet: text,
          };
        } catch {
          return base;
        }
      },
  );
  if (uDesc) cleanups.push(uDesc);

  const uAssoc = safeWrapMethod(
    ds,
    "GetAssociations",
    (orig) =>
      function patchedGetAssociations(this: unknown, appId: number) {
        const base = orig.call(this, appId);
        try {
          const game = shortcutToGame.get(appId);
          if (!game) return base;
          if (base?.rgDevelopers?.length || base?.rgPublishers?.length) return base;
          const summary = shortcutToSummary.get(appId);
          const devs = summary?.developers?.length
            ? summary.developers
            : game.developer
              ? [game.developer]
              : [];
          const pubs = summary?.publishers ?? [];
          if (!devs.length && !pubs.length) return base;
          return {
            rgDevelopers: devs.map((strName) => ({ strName, strURL: "" })),
            rgPublishers: pubs.map((strName) => ({ strName, strURL: "" })),
            rgFranchises: [],
          };
        } catch {
          return base;
        }
      },
  );
  if (uAssoc) cleanups.push(uAssoc);

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

/**
 * Safely redirect Steam's native Install & Uninstall buttons (OpenInstallWizard / OpenUninstallWizard)
 * to Heroic's handoff for Heroic shortcuts only. All Steam games pass through untouched.
 * Strictly fail-closed if Steam freezes SteamClient.Installs.
 */
export function installNativeInstallWizardPatch(host: NativeSteamHost): () => void {
  const cleanups: (() => void)[] = [];
  const installs = host?.SteamClient?.Installs;

  const u1 = safeWrapMethod(
    installs,
    "OpenInstallWizard",
    (orig) =>
      function patchedOpenInstallWizard(this: unknown, appIds: number[]) {
        try {
          if (
            Array.isArray(appIds) &&
            appIds.length === 1 &&
            typeof appIds[0] === "number" &&
            shortcutToGame.has(appIds[0])
          ) {
            host.SteamClient.Apps.RunGame(String(appIds[0]), "", -1, 200);
            return;
          }
        } catch {
          // Fall back to original
        }
        return orig.call(this, appIds);
      },
  );
  if (u1) cleanups.push(u1);

  const u2 = safeWrapMethod(
    installs,
    "OpenUninstallWizard",
    (orig) =>
      function patchedOpenUninstallWizard(
        this: unknown,
        appIds: number[],
        dontPrompt: boolean,
      ) {
        try {
          if (
            Array.isArray(appIds) &&
            appIds.length === 1 &&
            typeof appIds[0] === "number" &&
            shortcutToGame.has(appIds[0])
          ) {
            host.SteamClient.Apps.RunGame(String(appIds[0]), "", -1, 200);
            return;
          }
        } catch {
          // Fall back to original
        }
        return orig.call(this, appIds, dontPrompt);
      },
  );
  if (u2) cleanups.push(u2);

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

/**
 * Safely integrate synced Heroic shortcuts into Steam's native All Games and Installed
 * collections (both via MobX UpdateApps/UpdateAllApps and getter fallbacks) with Steam
 * platform metadata and accurate installed/uninstalled state. Restores all state on cleanup.
 */
export function installNativeCollectionPatch(host: NativeSteamHost): () => void {
  const saved: SavedDescriptor[] = [];
  const patchedKeys = new Set<string>();
  const cs = host?.collectionStore;

  let overviewSub: { unregister?: () => void } | void;
  try {
    overviewSub = host?.SteamClient?.Apps?.RegisterForAppOverviewChanges?.(() => {
      syncAllPatchedOverviews(host);
    });
  } catch {
    // Non-fatal if unavailable
  }

  const savedUpdateAll: { owner: Record<string, unknown>; orig: (...args: unknown[]) => unknown }[] = [];

  if (cs) {
    const collections = getManagedCollections(cs, false);

    const targets = new Map<object, number>();
    let nextId = 1;
    const tagOf = (obj: object) => {
      let id = targets.get(obj);
      if (!id) {
        id = nextId++;
        targets.set(obj, id);
      }
      return id;
    };

    for (const col of collections) {
      const updFound = findOwnerWithDescriptor(col, "UpdateAllApps");
      if (
        updFound &&
        typeof updFound.descriptor.value === "function" &&
        updFound.descriptor.writable !== false
      ) {
        const uKey = `${tagOf(updFound.owner)}:UpdateAllApps`;
        if (!patchedKeys.has(uKey)) {
          patchedKeys.add(uKey);
          const ownerRec = updFound.owner as Record<string, unknown>;
          const origFn = updFound.descriptor.value as (...args: unknown[]) => unknown;
          savedUpdateAll.push({ owner: ownerRec, orig: origFn });
          ownerRec.UpdateAllApps = function patchedUpdateAllApps(
            this: CollectionLike,
            ...args: unknown[]
          ) {
            const ret = origFn.apply(this, args);
            try {
              const id = String(this?.id ?? this?.m_strId ?? "");
              if (
                injectionEnabled &&
                !inCollectionSync &&
                (ALL_GAMES_COLLECTION_IDS.has(id) || INSTALLED_COLLECTION_IDS.has(id))
              ) {
                syncMobxCollections(host);
              }
            } catch {
              // Fail closed
            }
            return ret;
          };
        }
      }

      for (const prop of ["visibleApps", "allApps", "apps"] as const) {
        const found = findOwnerWithDescriptor(col, prop);
        if (
          !found ||
          !found.descriptor.configurable ||
          typeof found.descriptor.get !== "function"
        ) {
          continue;
        }
        const key = `${tagOf(found.owner)}:${prop}`;
        if (patchedKeys.has(key)) continue;
        patchedKeys.add(key);

        const origGet = found.descriptor.get;
        saved.push({ target: found.owner, prop, descriptor: found.descriptor });

        try {
          Object.defineProperty(found.owner, prop, {
            ...found.descriptor,
            get(this: CollectionLike) {
              const base = origGet.call(this);
              try {
                const extra = idsForCollection(this);
                if (!extra) return base;
                const colId = String(this.id ?? this.m_strId ?? "");
                if (prop === "apps") {
                  return mergeAppIdSet(colId, base as Set<number>, extra, host);
                }
                return mergeOverviewArray(colId, base as unknown[], extra, host);
              } catch {
                return base;
              }
            },
          });
        } catch {
          // Fail closed if Steam makes descriptors non-redefinable
        }
      }
    }
  }

  return () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    try {
      if (overviewSub && typeof overviewSub.unregister === "function") {
        overviewSub.unregister();
      }
    } catch {
      // Ignore
    }
    const prevEnabled = injectionEnabled;
    injectionEnabled = false;
    restoreAllPatchedOverviews();
    try {
      for (const col of getManagedCollections(cs, true)) {
        col.UpdateAllApps?.();
        col.ClearAppCounts?.();
      }
    } catch {
      // Ignore
    }
    injectionEnabled = prevEnabled;

    for (let i = savedUpdateAll.length - 1; i >= 0; i--) {
      try {
        savedUpdateAll[i].owner.UpdateAllApps = savedUpdateAll[i].orig;
      } catch {
        // Ignore
      }
    }
    for (let i = saved.length - 1; i >= 0; i--) {
      const { target, prop, descriptor } = saved[i];
      try {
        Object.defineProperty(target, prop, descriptor);
      } catch {
        // Ignore cleanup errors
      }
    }
    try {
      safeGetCollection(cs, "deckDesktopApps")?.UpdateAllApps?.();
    } catch {
      // Ignore
    }
    allHeroicShortcutIds = new Set();
    installedHeroicShortcutIds = new Set();
    shortcutToGame = new Map();
    shortcutToSummary = new Map();
    shortcutToSteamAppId = new Map();
    lastDiagMessage = "";
  };
}
