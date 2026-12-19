import type {
  NativeSteamHost,
  CollectionLike,
  CollectionStoreLike,
  OverviewLike,
} from "./host";
import {
  safeWrapMethod,
  findOwnerWithDescriptor,
  optionalHostObject,
} from "./patch.ts";
import {
  applyOverviewState,
  bindOverviewHost,
  restoreAllPatchedOverviews,
  restoreMissingOverviews,
  selfHealOverview,
} from "./overview.ts";
import {
  injectionEnabled,
  installedHeroicShortcutIds,
  allHeroicShortcutIds,
  shortcutToGame,
  shortcutToSummary,
  emitDiag,
  replaceRegistry,
} from "./registry.ts";
import { reportHook } from "../health.ts";

const ALL_GAMES_COLLECTION_IDS = new Set([
  "all-games",
  "my-games",
  "all-apps-alpha",
  "all-apps-recent",
]);

const INSTALLED_COLLECTION_IDS = new Set(["local-install"]);

let inCollectionSync = false;
let hydrationRetries = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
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
  const out = new Set<CollectionLike>();
  for (const k of keys) {
    const col = safeGetCollection(cs, k);
    if (col) out.add(col);
  }
  return Array.from(out);
}

function syncMobxCollections(
  host?: NativeSteamHost,
  skip?: CollectionLike,
): void {
  if (!host || inCollectionSync) return;
  // During boot Steam can expose appStore before collectionStore. Missing
  // collections are not ready yet; let the same bounded retry handle them.
  const cs = optionalHostObject(() => host.collectionStore);

  inCollectionSync = true;
  try {
    const allIds = Array.from(allHeroicShortcutIds);
    const installedIds = Array.from(installedHeroicShortcutIds);
    const uninstalledIds = allIds.filter(
      (id) => !installedHeroicShortcutIds.has(id),
    );

    discover?.(cs);
    for (const col of getManagedCollections(cs, true)) {
      if (col === skip) continue;
      try {
        col.UpdateAllApps?.();
        col.ClearAppCounts?.();
      } catch {
        // Ignore
      }
    }

    const allGamesCol = safeGetCollection(cs, "allGamesCollection");
    const localCol = safeGetCollection(cs, "localGamesCollection");
    function containsSample(
      col: CollectionLike | null,
      id: number | undefined,
    ) {
      if (id === undefined) return true;
      try {
        return col?.visibleApps?.some(
          (app) => (app as OverviewLike)?.appid === id,
        );
      } catch {
        return false;
      }
    }
    function excludesSample(
      col: CollectionLike | null,
      id: number | undefined,
    ) {
      if (id === undefined) return true;
      try {
        return (
          Array.isArray(col?.visibleApps) &&
          !col.visibleApps.some((app) => (app as OverviewLike)?.appid === id)
        );
      } catch {
        return false;
      }
    }
    const storeReady = Boolean(
      optionalHostObject(() => host.appStore)?.GetAppOverviewByAppID,
    );
    const ready =
      storeReady &&
      containsSample(allGamesCol, uninstalledIds[0] ?? installedIds[0]) &&
      containsSample(localCol, installedIds[0]) &&
      excludesSample(localCol, uninstalledIds[0]);
    if (ready || !injectionEnabled) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      hydrationRetries = 0;
      if (ready && injectionEnabled) reportHook("collections", "ok");
    } else if (!retryTimer && hydrationRetries < 10) {
      hydrationRetries++;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (injectionEnabled && allHeroicShortcutIds.size > 0) {
          syncAllPatchedOverviews(host);
        }
      }, 1200);
    } else if (!retryTimer) {
      reportHook(
        "collections",
        "degraded",
        "All Games or Installed didn't pick up Heroic games. Open the library again or reload the plugin.",
      );
    }
  } finally {
    inCollectionSync = false;
  }
}

export function syncAllPatchedOverviews(
  host?: NativeSteamHost,
  resetRetries = false,
): void {
  if (inCollectionSync) return;
  if (resetRetries) hydrationRetries = 0;
  restoreMissingOverviews();
  const store = optionalHostObject(() => host?.appStore);
  if (store?.GetAppOverviewByAppID) {
    for (const [sid, game] of shortcutToGame) {
      try {
        const ov = store.GetAppOverviewByAppID(sid) as OverviewLike | null;
        if (ov?.appid === sid)
          applyOverviewState(ov, game, shortcutToSummary.get(sid));
      } catch {
        emitDiag("Steam overview unavailable during refresh");
      }
    }
  }
  if (resetRetries || injectionEnabled) syncMobxCollections(host);
}

function idsForCollection(
  col: CollectionLike | null | undefined,
): Set<number> | null {
  if (!injectionEnabled || !col || !allHeroicShortcutIds.size) return null;
  const id = col.id ?? col.m_strId;
  if (typeof id !== "string") return null;
  if (ALL_GAMES_COLLECTION_IDS.has(id)) return allHeroicShortcutIds;
  if (INSTALLED_COLLECTION_IDS.has(id)) return installedHeroicShortcutIds;
  return null;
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
      const overview = store.GetAppOverviewByAppID(sid) as
        | OverviewLike
        | null
        | undefined;
      if (overview) {
        selfHealOverview(overview);
        filtered.push(overview);
        present.add(sid);
      }
    } catch {
      continue;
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
      if (
        isInstalledCol &&
        shortcutToGame.has(aid) &&
        !installedHeroicShortcutIds.has(aid)
      ) {
        continue;
      }
      merged.set(aid, val);
    }
    for (const sid of extraIds) {
      if (merged.has(sid)) continue;
      try {
        if (cs?.BIsHidden?.(sid)) continue;
        const ov = store.GetAppOverviewByAppID(sid);
        if (ov) merged.set(sid, ov);
      } catch {
        continue;
      }
    }
    return merged;
  }

  const setCandidate = base as unknown as Partial<Set<number>> &
    Partial<Iterable<number>>;
  const isSetLike =
    base instanceof Set ||
    (!!base &&
      typeof setCandidate.add === "function" &&
      typeof setCandidate.has === "function" &&
      typeof setCandidate[Symbol.iterator] === "function");
  if (!isSetLike) return base;
  const merged = new Set<number>();
  for (const aid of base as Iterable<number>) {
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
      if (store.GetAppOverviewByAppID(sid)) {
        merged.add(sid);
      }
    } catch {
      continue;
    }
  }
  return merged;
}

// Recheck the store during hydration. Steam may publish Installed after All
// Games and may replace a collection with an instance of a different class.
let discover: ((store?: CollectionStoreLike) => void) | undefined;

export function installNativeCollectionPatch(
  host: NativeSteamHost,
): () => void {
  let active = true;
  bindOverviewHost(host);
  const cleanups: (() => void)[] = [];
  const patched = new WeakMap<object, Set<string>>();
  function patchCollection(col: CollectionLike, prop: string) {
    const found = findOwnerWithDescriptor(col, prop);
    if (!found) return;
    const { owner, descriptor } = found;
    const keys = patched.get(owner) ?? new Set<string>();
    if (keys.has(prop)) return;

    if (prop === "UpdateAllApps") {
      if (typeof descriptor.value !== "function") return;
      const remove = safeWrapMethod(
        owner,
        prop,
        (original) =>
          function (this: CollectionLike, ...args: unknown[]) {
            const result = original.apply(this, args);
            try {
              if (!inCollectionSync && idsForCollection(this))
                syncMobxCollections(host, this);
            } catch {
              emitDiag("Steam collection refresh unavailable");
            }
            return result;
          },
      );
      if (!remove) return;
      cleanups.push(remove);
    } else {
      const original = descriptor.get;
      // Never replace a MobX observable defined on the instance.
      if (owner === col || !descriptor.configurable || !original) return;
      function get(this: CollectionLike) {
        const base = original!.call(this);
        if (!active) return base;
        try {
          const extra = idsForCollection(this);
          if (!extra) return base;
          const id = String(this.id ?? this.m_strId);
          return prop === "apps"
            ? mergeAppIdSet(id, base, extra, host)
            : mergeOverviewArray(id, base, extra, host);
        } catch {
          return base;
        }
      }
      Object.defineProperty(owner, prop, { ...descriptor, get });
      cleanups.push(() => {
        if (Object.getOwnPropertyDescriptor(owner, prop)?.get === get)
          Object.defineProperty(owner, prop, descriptor);
      });
    }
    keys.add(prop);
    patched.set(owner, keys);
  }

  discover = (store) => {
    for (const col of getManagedCollections(store)) {
      for (const prop of ["UpdateAllApps", "visibleApps", "allApps", "apps"]) {
        try {
          patchCollection(col, prop);
        } catch {
          emitDiag(`Steam collection hook unavailable: ${prop}`);
        }
      }
    }
  };
  try {
    discover(optionalHostObject(() => host.collectionStore));
    const sub = host.SteamClient?.Apps?.RegisterForAppOverviewChanges?.(() => {
      if (active && injectionEnabled && allHeroicShortcutIds.size)
        syncAllPatchedOverviews(host);
    });
    if (sub) cleanups.push(() => sub.unregister?.());
  } catch {
    emitDiag("Steam overview subscription unavailable");
  }

  return () => {
    if (!active) return;
    active = false;
    discover = undefined;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    hydrationRetries = 0;
    replaceRegistry([], {}, {}, false);
    for (const remove of cleanups.reverse()) {
      try {
        remove();
      } catch {
        emitDiag("Could not detach a Steam collection hook");
      }
    }
    restoreAllPatchedOverviews();
    bindOverviewHost(null);
    syncMobxCollections(host);
  };
}
