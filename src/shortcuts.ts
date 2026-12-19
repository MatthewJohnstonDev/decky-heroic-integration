import { api } from "./api";
import { isUpdating } from "./downloadState";
import {
  getSession,
  sessionSignal,
  updateShortcutInSession,
  type SessionState,
} from "./session";
import {
  applyShortcutArtwork,
  heroicKeyOf,
  removeManagedShortcut,
  resolveShortcut,
  shortcutGameId,
  syncManagedOptions,
  verifiedShortcutOptions,
  type Game,
  type Host,
  type ShortcutScan,
} from "./steam";

export function ownsShortcut(
  session: SessionState,
  key: string,
  id: number,
): boolean {
  const mapping = session.mappings[key];
  return (
    !!id &&
    session.liveShortcuts[key] === id &&
    mapping?.shortcutId === id &&
    mapping.managedByPlugin === true
  );
}

function inCleanupScope(game: Game, scope: "uninstalled" | "all") {
  // A game awaiting repair is still registered even though Play is disabled.
  return scope === "all" || (!game.installed && !game.needsRepair);
}

export function managedGames(
  session: SessionState,
  scope: "uninstalled" | "all",
) {
  return session.games.filter((game) => {
    const key = heroicKeyOf(game);
    return (
      inCleanupScope(game, scope) &&
      ownsShortcut(session, key, session.liveShortcuts[key])
    );
  });
}

export async function updateManagedOptions(host: Host, game: Game, id: number) {
  const key = heroicKeyOf(game);
  const signal = sessionSignal();
  await syncManagedOptions(host, game, id, () => {
    const session = getSession();
    if (signal.aborted || !ownsShortcut(session, key, id)) return false;
    // Steam may return the details after a newer install state was published.
    return session.gamesByKey.get(key)?.installed === game.installed;
  });
}

export async function unlinkManagedGame(
  host: Host,
  game: Game,
  id: number,
  scope: "all" | "uninstalled",
) {
  const key = heroicKeyOf(game);
  const signal = sessionSignal();
  const removed = await removeManagedShortcut(host, game, id, () => {
    const session = getSession();
    if (signal.aborted || !ownsShortcut(session, key, id)) return false;
    const current = session.gamesByKey.get(key);
    return !!current && inCleanupScope(current, scope);
  });
  if (!removed) return false;
  signal.throwIfAborted();
  updateShortcutInSession(key, null, false);
  await api.recordShortcutMapping(key, null, false).catch(() => {});
  return true;
}

export async function syncShortcutArt(host: Host, game: Game, id: number) {
  const signal = sessionSignal();
  const key = heroicKeyOf(game);
  const artwork = await api.getArtworkData(key);
  await verifiedShortcutOptions(host, id, game);
  signal.throwIfAborted();
  if (getSession().liveShortcuts[key] !== id)
    throw Error("Steam shortcut changed. Refresh the library.");
  return applyShortcutArtwork(host, id, artwork, signal);
}

export async function linkShortcut(
  host: Host,
  game: Game,
  create: boolean,
  scan?: ShortcutScan,
  canCreate?: (scan: ShortcutScan) => boolean,
) {
  const signal = sessionSignal();
  const result = await resolveShortcut(host, game, {
    create,
    scan,
    canCreate,
    allowUninstalled: !!scan,
    signal,
  });
  signal.throwIfAborted();
  if (!result) return null;
  const key = heroicKeyOf(game);
  const { shortcutId: id, created } = result;
  const session = getSession();
  const owned = created || ownsShortcut(session, key, id);
  if (
    created ||
    session.liveShortcuts[key] !== id ||
    session.mappings[key]?.shortcutId !== id
  ) {
    // A lookup is never proof of creation, even if the button said "Add".
    await api.recordShortcutMapping(key, id, created ? true : undefined);
    signal.throwIfAborted();
    updateShortcutInSession(key, id, owned);
  }
  if (scan && owned) {
    // A download can finish while Steam creates or verifies the shortcut.
    const live = getSession().gamesByKey.get(key);
    if (live && (!created || live.installed !== game.installed))
      await updateManagedOptions(host, live, id);
  }
  return result;
}

export type ShortcutAction =
  "find" | "create" | "play" | "createAndPlay" | "page";

export async function performShortcutAction(
  host: Host,
  game: Game,
  action: ShortcutAction,
) {
  const signal = sessionSignal();
  const key = heroicKeyOf(game);
  const play = action === "play" || action === "createAndPlay";
  if (play && isUpdating(key)) throw Error("Wait for the update to finish.");
  const fresh = await api.library();
  signal.throwIfAborted();
  const current = fresh.games.find((g) => heroicKeyOf(g) === heroicKeyOf(game));
  if (!current?.installed)
    throw Error("Installation changed. Refresh the library.");
  const create = action === "create" || action === "createAndPlay";
  if (create && fresh.capabilities?.installMode !== "flatpak")
    throw Error("Creating Steam shortcuts requires Heroic Flatpak.");
  const result = await linkShortcut(host, current, create);
  signal.throwIfAborted();
  if (!result) return null;
  const { shortcutId: id, created } = result;
  if (created && getSession().settings.autoApplyArtwork) {
    void syncShortcutArt(host, current, id).catch(() => {});
  }
  if (play) {
    if (!created && ownsShortcut(getSession(), heroicKeyOf(current), id)) {
      await updateManagedOptions(host, current, id).catch(() => {});
      signal.throwIfAborted();
    }
    // The update may have started while looking up or creating the shortcut.
    const { job } = await api.downloadQueue();
    signal.throwIfAborted();
    if (isUpdating(key, job)) throw Error("Wait for the update to finish.");
    await verifiedShortcutOptions(host, id, current);
    signal.throwIfAborted();
    if (isUpdating(key)) throw Error("Wait for the update to finish.");
    await host.SteamClient.Apps.RunGame(shortcutGameId(host, id), "", -1, 200);
  }
  return id;
}
