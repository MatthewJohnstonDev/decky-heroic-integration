import {
  api,
  getSession,
  refreshLibrarySession,
  updateMappingInSession,
  updateShortcutInSession,
} from "./api";
import {
  applyShortcutArtwork,
  ensureHeroicShortcut,
  heroicKeyOf,
  removeSteamShortcut,
  scanHeroicShortcuts,
  type Host,
} from "./steam";

export type SyncProgress = {
  done: number;
  total: number;
  created: number;
  reused: number;
  enriched: number;
  removed: number;
  failed: number;
  currentTitle: string;
};

export type CancelToken = { cancelled: boolean };

export async function syncHeroicLibraryToSteam(
  host: Host,
  mode: "installed" | "all",
  onProgress?: (p: SyncProgress) => void,
  token: CancelToken = { cancelled: false },
): Promise<SyncProgress> {
  const snap = await refreshLibrarySession(host, {
    scanShortcuts: true,
    loadSettings: true,
  });
  const currentSession = getSession();
  const games = snap?.games ?? currentSession.games;
  const targets = mode === "installed" ? games.filter((g) => g.installed) : games;

  const scanned = await scanHeroicShortcuts(host);
  const existingByKey = { ...scanned.games };
  const autoArt = currentSession.settings.autoApplyArtwork;
  const autoMatch = currentSession.settings.autoMatchOnView;

  const progress: SyncProgress = {
    done: 0,
    total: targets.length,
    created: 0,
    reused: 0,
    enriched: 0,
    removed: 0,
    failed: 0,
    currentTitle: "",
  };
  onProgress?.({ ...progress });

  for (const g of targets) {
    if (token.cancelled) break;
    const key = heroicKeyOf(g);
    progress.currentTitle = g.title;
    onProgress?.({ ...progress });

    try {
      const existingId = existingByKey[key] ?? null;
      const existingMapping = getSession().mappings[key];
      const { shortcutId, created } = await ensureHeroicShortcut(
        host,
        g,
        existingId,
        {
          allowUninstalled: mode === "all",
          // Only rewrite launch options automatically on plugin-managed shortcuts
          updateLaunchOptions: Boolean(existingMapping?.managedByPlugin),
        },
      );
      existingByKey[key] = shortcutId;
      if (created) {
        progress.created++;
      } else {
        progress.reused++;
      }

      const managedFlag = created ? true : existingMapping?.managedByPlugin ?? false;
      updateShortcutInSession(key, shortcutId, managedFlag);
      await api.recordShortcutMapping(key, shortcutId, managedFlag).catch(() => {});

      // Match Steam metadata first so newly created shortcuts immediately receive
      // crisp Steam vertical grid/hero/logo/header art + Deck/Reviews/Metacritic metadata!
      if (
        autoMatch &&
        (!existingMapping || existingMapping.matchSource === "unresolved")
      ) {
        try {
          const matched = await api.matchGame(key, false);
          if (matched.mapping) {
            updateMappingInSession(matched.mapping, matched.metadata);
            if (matched.mapping.steamAppId) progress.enriched++;
          }
        } catch {
          // Best-effort matching
        }
      }

      if (created && autoArt) {
        try {
          const art = await api.getArtworkData(key);
          await applyShortcutArtwork(host, shortcutId, art);
        } catch {
          // Artwork is best-effort and never aborts library sync
        }
      }
    } catch {
      progress.failed++;
    } finally {
      progress.done++;
      onProgress?.({ ...progress });
    }
  }

  return progress;
}

/**
 * Match Steam metadata and sync all 4 Steam artwork slots (Capsule, Hero, Logo, Header)
 * for every currently synced Heroic shortcut so native Steam cards & game pages look complete.
 */
export async function enrichSyncedHeroicGames(
  host: Host,
  onProgress?: (p: SyncProgress) => void,
  token: CancelToken = { cancelled: false },
): Promise<SyncProgress> {
  await refreshLibrarySession(host, { scanShortcuts: true, loadSettings: true });
  const session = getSession();
  const syncedGames = session.games.filter((g) => {
    const k = heroicKeyOf(g);
    return Boolean(session.liveShortcuts[k] ?? session.mappings[k]?.shortcutId);
  });

  const progress: SyncProgress = {
    done: 0,
    total: syncedGames.length,
    created: 0,
    reused: 0,
    enriched: 0,
    removed: 0,
    failed: 0,
    currentTitle: "",
  };
  onProgress?.({ ...progress });

  for (const g of syncedGames) {
    if (token.cancelled) break;
    const key = heroicKeyOf(g);
    const sid = getSession().liveShortcuts[key] ?? getSession().mappings[key]?.shortcutId;
    progress.currentTitle = g.title;
    onProgress?.({ ...progress });

    if (!sid || sid <= 0) {
      progress.done++;
      onProgress?.({ ...progress });
      continue;
    }

    try {
      const metaRes = await api.getGameMetadata(key, false);
      if (metaRes.mapping) {
        updateMappingInSession(metaRes.mapping, metaRes.metadata);
      }
      const art = await api.getArtworkData(key);
      const applied = await applyShortcutArtwork(host, sid, art);
      if (applied.applied.length > 0 || metaRes.metadata) {
        progress.enriched++;
      }
    } catch {
      progress.failed++;
    } finally {
      progress.done++;
      onProgress?.({ ...progress });
    }
  }

  return progress;
}

export async function removeManagedHeroicShortcuts(
  host: Host,
  scope: "uninstalled" | "all",
  onProgress?: (p: SyncProgress) => void,
): Promise<SyncProgress> {
  const session = getSession();
  const gameByKey = new Map(session.games.map((g) => [heroicKeyOf(g), g]));
  const targets: { key: string; shortcutId: number; title: string }[] = [];

  for (const [key, m] of Object.entries(session.mappings)) {
    if (!m.managedByPlugin) continue;
    const sid = session.liveShortcuts[key] ?? m.shortcutId;
    if (!sid || sid <= 0) continue;
    const g = gameByKey.get(key);
    if (scope === "uninstalled" && g?.installed) continue;
    targets.push({ key, shortcutId: sid, title: g?.title || key });
  }

  const progress: SyncProgress = {
    done: 0,
    total: targets.length,
    created: 0,
    reused: 0,
    enriched: 0,
    removed: 0,
    failed: 0,
    currentTitle: "",
  };
  onProgress?.({ ...progress });

  for (const item of targets) {
    progress.currentTitle = item.title;
    onProgress?.({ ...progress });
    const ok = removeSteamShortcut(host, item.shortcutId);
    if (ok) {
      progress.removed++;
      updateShortcutInSession(item.key, null, false);
      await api.recordShortcutMapping(item.key, null, false).catch(() => {});
    } else {
      progress.failed++;
    }
    progress.done++;
    onProgress?.({ ...progress });
  }

  return progress;
}
