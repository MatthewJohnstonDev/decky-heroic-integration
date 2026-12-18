import type { Game, SteamMetadataSummary } from "../types";
import type {
  AppMapLike,
  OverviewLike,
  ClientDataLike,
  NativeSteamHost,
} from "./host";
import { findOwnerWithDescriptor, optionalHostObject } from "./patch.ts";
import {
  steamPlatformEnabled,
  injectionEnabled,
  shortcutToGame,
  shortcutToSummary,
  emitDiag,
} from "./registry.ts";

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

// Steam EDisplayStatus values from @decky/ui
const DISPLAY_STATUS_LAUNCHING = 1;
const DISPLAY_STATUS_RUNNING = 4;
const DISPLAY_STATUS_READY_TO_INSTALL = 9;
const DISPLAY_STATUS_READY_TO_LAUNCH = 11;
const APP_TYPE_STEAM_GAME = 1;
const alwaysFalse = () => false;
const alwaysTrue = () => true;

type SavedProp = {
  target: Record<string, unknown>;
  prop: string;
  created: boolean;
  original: unknown;
  applied: unknown;
};

type SavedOverviewState = {
  overview: OverviewLike;
  gameId: () => unknown;
  savedProps: Map<object, Map<string, SavedProp>>;
  touched: Map<object, Set<string>>;
  // Set when a patch or restore wrote a value since the last pass.
  changed: boolean;
};

const patchedOverviews = new Map<number, SavedOverviewState>();
function markTouched(
  state: SavedOverviewState,
  target: object,
  prop: string,
): void {
  let props = state.touched.get(target);
  if (!props) {
    props = new Set();
    state.touched.set(target, props);
  }
  props.add(prop);
}

// MobX proxies remove the observable's backing entry when defineProperty
// replaces an accessor, even with its own descriptor. Always use the existing
// setter for both writes and cleanup. Only shadow inherited read-only getters.
function safePatchProp(
  state: SavedOverviewState,
  target: Record<string, unknown>,
  prop: string,
  value: unknown,
): boolean {
  markTouched(state, target, prop);
  try {
    let targetProps = state.savedProps.get(target);
    let saved = targetProps?.get(prop);
    const own = Object.getOwnPropertyDescriptor(target, prop);
    const descriptor = own ?? findOwnerWithDescriptor(target, prop)?.descriptor;
    const shadow = !own && descriptor?.get && !descriptor.set;
    if (own && !own.writable && !own.set) return false;
    const before = target[prop];
    if (!shadow && Object.is(before, value)) return true;
    if (shadow) {
      Object.defineProperty(target, prop, {
        value,
        configurable: true,
        writable: true,
        enumerable: descriptor.enumerable,
      });
    } else {
      target[prop] = value;
    }
    state.changed = true;
    if (!saved) {
      saved = {
        target,
        prop,
        created: !own && !descriptor?.set,
        original: before,
        applied: value,
      };
      if (!targetProps) {
        targetProps = new Map();
        state.savedProps.set(target, targetProps);
      }
      targetProps.set(prop, saved);
    } else if (!saved.created && !Object.is(before, saved.applied)) {
      // Steam refreshed the value since our previous patch.
      saved.original = before;
    }
    saved.applied = target[prop];
    return true;
  } catch {
    return false;
  }
}

function restoreSavedProp(entry: SavedProp): boolean {
  const { target, prop, created, original, applied } = entry;
  try {
    if (!Object.is(target[prop], applied)) return false;
    if (created) delete target[prop];
    else target[prop] = original;
    return true;
  } catch {
    // Steam may already have replaced or frozen this object.
    return false;
  }
}

function collectClientDataRefs(ov: OverviewLike): ClientDataLike[] {
  const refs = new Set<ClientDataLike>();
  for (const key of [
    "local_per_client_data",
    "most_available_per_client_data",
    "selected_per_client_data",
    "per_client_data",
  ] as const) {
    try {
      const ref = ov[key];
      for (const value of Array.isArray(ref) ? ref : [ref]) {
        if (value && typeof value === "object") refs.add(value);
      }
    } catch {
      // A computed property can throw while Steam is still loading.
    }
  }
  return Array.from(refs);
}

function restoreOverview(state: SavedOverviewState): boolean {
  const entries: SavedProp[] = [];
  for (const props of state.savedProps.values()) {
    for (const entry of props.values()) entries.push(entry);
  }
  let changed = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (restoreSavedProp(entries[i])) changed = true;
  }
  state.savedProps.clear();
  return changed;
}

// Steam builds most overviews as plain objects. MobX tracks only which object
// appStore.m_mapApps holds for each app ID, so a library tile ignores edits
// made in place until it remounts. After changing a rendered value, publish a
// copy, as Steam does after a custom sort name change.
let republishHost: NativeSteamHost | null = null;
const pendingRepublish = new Map<number, OverviewLike>();
let republishTimer: ReturnType<typeof setTimeout> | null = null;

export function bindOverviewHost(host: NativeSteamHost | null): void {
  republishHost = host;
  if (republishTimer) clearTimeout(republishTimer);
  republishTimer = null;
  pendingRepublish.clear();
}

// Collection getters call in here while MobX derives a value. Defer the map
// write so it never runs inside a derivation or a React render.
function queueRepublish(ov: OverviewLike): void {
  if (!republishHost) return;
  pendingRepublish.set(ov.appid, ov);
  republishTimer ??= setTimeout(flushRepublish, 0);
}

function appMap(): AppMapLike | null {
  try {
    const map = optionalHostObject(() => republishHost?.appStore)?.m_mapApps;
    return typeof map?.get === "function" && typeof map.set === "function"
      ? map
      : null;
  } catch {
    return null;
  }
}

// Observable overviews already report changes. Steam tracks the active game
// through Launching and Running, so leave that object in place until it stops.
function canRepublish(ov: OverviewLike): boolean {
  try {
    if (typeof ov.BHasObservables !== "function" || ov.BHasObservables())
      return false;
    return !collectClientDataRefs(ov).some(
      (cd) =>
        cd.display_status === DISPLAY_STATUS_LAUNCHING ||
        cd.display_status === DISPLAY_STATUS_RUNNING,
    );
  } catch {
    return false;
  }
}

function copyOverview(ov: OverviewLike): OverviewLike | null {
  try {
    const Overview = Object.getPrototypeOf(ov)?.constructor;
    if (typeof Overview !== "function") return null;
    const copy = Object.assign(new Overview(), ov) as OverviewLike;
    return copy.appid === ov.appid ? copy : null;
  } catch {
    return null;
  }
}

function repatch(ov: OverviewLike): void {
  const game = injectionEnabled ? shortcutToGame.get(ov.appid) : undefined;
  if (game) patchOverview(ov, game, shortcutToSummary.get(ov.appid));
}

function flushRepublish(): void {
  if (republishTimer) clearTimeout(republishTimer);
  republishTimer = null;
  const queued = Array.from(pendingRepublish.values());
  pendingRepublish.clear();
  const map = appMap();
  if (!map) return;
  const replaced = new Map<OverviewLike, OverviewLike>();
  for (const ov of queued) {
    try {
      if (map.get(ov.appid) !== ov || !canRepublish(ov)) continue;
      // Copy Steam's own values so a later restore puts back the right ones.
      const state = patchedOverviews.get(ov.appid);
      if (state?.overview === ov) restoreOverview(state);
      const copy = copyOverview(ov);
      repatch(copy ?? ov);
      if (copy) replaced.set(ov, copy);
    } catch {
      emitDiag("Steam library tile refresh unavailable");
    }
  }
  if (!replaced.size) return;
  const entries = Array.from(replaced, ([ov, copy]): [number, unknown] => [
    ov.appid,
    copy,
  ]);
  try {
    // merge() runs every set in one MobX transaction.
    if (typeof map.merge === "function") map.merge(entries);
    else for (const [appid, copy] of entries) map.set(appid, copy);
  } catch {
    emitDiag("Steam library tile refresh failed");
    for (const ov of replaced.keys()) {
      if (map.get(ov.appid) === ov) repatch(ov);
    }
  }
}

export function restoreAllPatchedOverviews(): void {
  for (const state of patchedOverviews.values()) {
    if (restoreOverview(state)) queueRepublish(state.overview);
  }
  patchedOverviews.clear();
  // Teardown: refresh the tiles now rather than from a timer after unload.
  flushRepublish();
}

export function applyOverviewState(
  ov: OverviewLike,
  game: Game,
  summary: SteamMetadataSummary | undefined,
): void {
  if (patchOverview(ov, game, summary)) queueRepublish(ov);
}

// Returns true if any value on the overview or its client data changed.
function patchOverview(
  ov: OverviewLike,
  game: Game,
  summary: SteamMetadataSummary | undefined,
): boolean {
  let state = patchedOverviews.get(ov.appid);
  if (!state || state.overview !== ov) {
    if (state) restoreOverview(state);
    state = {
      overview: ov,
      gameId: () => ov.m_gameid,
      savedProps: new Map(),
      touched: new Map(),
      changed: false,
    };
    patchedOverviews.set(ov.appid, state);
  }

  state.changed = false;
  state.touched.clear();
  safePatchProp(state, ov, "__dhiHeroicShortcut", true);

  safePatchProp(state, ov, "visible_in_game_list", true);

  // 1. Authoritative installed / uninstalled recognition
  const isInstalled = Boolean(game.installed);
  const status = isInstalled
    ? DISPLAY_STATUS_READY_TO_LAUNCH
    : DISPLAY_STATUS_READY_TO_INSTALL;

  const clientRefs = collectClientDataRefs(ov);
  for (const cd of clientRefs) {
    const rec = cd as unknown as Record<string, unknown>;
    safePatchProp(state, rec, "installed", isInstalled);
    // Steam uses Launching (1) and Running (4) to track the active game and
    // switch away from the library. Only translate idle Install/Play states.
    try {
      const current = cd.display_status;
      if (
        current == null ||
        current === 0 ||
        current === DISPLAY_STATUS_READY_TO_INSTALL ||
        current === DISPLAY_STATUS_READY_TO_LAUNCH
      ) {
        safePatchProp(state, rec, "display_status", status);
      }
    } catch {
      // A client can disappear mid-refresh. Leave its status to Steam.
      markTouched(state, rec, "display_status");
    }
    safePatchProp(state, rec, "is_available_on_current_platform", true);
    safePatchProp(state, rec, "is_invalid_os_type", false);
  }
  safePatchProp(state, ov, "installed", isInstalled);

  // 2. Platform metadata = Steam (fixes Steam Library filters & TabMaster Platform: Steam)
  if (steamPlatformEnabled) {
    safePatchProp(state, ov, "app_type", APP_TYPE_STEAM_GAME);
    safePatchProp(state, ov, "canonicalAppType", APP_TYPE_STEAM_GAME);
    safePatchProp(state, ov, "BIsShortcut", alwaysFalse);
    // Steam normally branches on BIsModOrShortcut in GetGameID. Preserve
    // the original 64-bit shortcut identity for RunGame and CancelLaunch.
    if (
      typeof ov.m_gameid === "string" &&
      /^[1-9]\d{9,19}$/.test(ov.m_gameid)
    ) {
      safePatchProp(state, ov, "GetGameID", state.gameId);
    }
    safePatchProp(state, ov, "BIsModOrShortcut", alwaysFalse);
    safePatchProp(state, ov, "BIsOwned", alwaysTrue);
  }

  // 3. Enrich native Steam card metadata (size on disk, Deck compat, reviews,
  // Metacritic, release date, controller support, store categories, developer/publisher)
  if (
    isInstalled &&
    typeof game.installSizeBytes === "number" &&
    game.installSizeBytes > 0
  ) {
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

  // Never set shortcut_override_appid to the catalogue ID. Steam forwards
  // it to Gamescope's SetComposition instead of the running shortcut ID.
  const compat = summary?.deckCompat;
  const platforms = compat?.platforms;
  // Steam's own compatibility methods read these independent categories.
  // Restore the previous values if a match is cleared or replaced.
  for (const [prop, category] of Object.entries({
    steam_deck_compat_category: compat?.category,
    steam_os_compat_category: platforms?.steamOS?.category,
    steam_machine_compat_category: platforms?.machine?.category,
    steam_frame_compat_category: platforms?.frame?.category,
  })) {
    if (typeof category === "number") {
      safePatchProp(state, ov, prop, category);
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
      safePatchProp(
        state,
        ov,
        "review_percentage_with_bombs",
        summary.reviews.percent,
      );
      safePatchProp(
        state,
        ov,
        "review_percentage_without_bombs",
        summary.reviews.percent,
      );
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

  // Restore all fields no longer supplied, including ratings, store IDs,
  // associations and controllers when a match changes or is cleared.
  for (const [target, props] of state.savedProps) {
    const touchedProps = state.touched.get(target);
    for (const [prop, saved] of props) {
      if (!touchedProps?.has(prop)) {
        if (restoreSavedProp(saved)) state.changed = true;
        props.delete(prop);
      }
    }
    if (!props.size) state.savedProps.delete(target);
  }
  return state.changed;
}

export function restoreMissingOverviews() {
  for (const [sid, state] of patchedOverviews) {
    if (!shortcutToGame.has(sid)) {
      if (restoreOverview(state)) queueRepublish(state.overview);
      patchedOverviews.delete(sid);
    }
  }
}

export function selfHealOverview(ov: OverviewLike | null | undefined): void {
  if (!ov || !injectionEnabled) return;
  try {
    const game = shortcutToGame.get(ov.appid);
    if (!game) return;
    const needsPlatform =
      steamPlatformEnabled && ov.app_type !== APP_TYPE_STEAM_GAME;
    const needsInstalled =
      ov.local_per_client_data &&
      ov.local_per_client_data.installed !== Boolean(game.installed);
    if (
      needsPlatform ||
      needsInstalled ||
      patchedOverviews.get(ov.appid)?.overview !== ov
    ) {
      applyOverviewState(ov, game, shortcutToSummary.get(ov.appid));
    }
  } catch {
    // Ignore transient MobX getter errors while Steam is loading.
  }
}
