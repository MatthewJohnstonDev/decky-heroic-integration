// Back up and restore the Steam collections that synced Heroic games belong to.
// Steam stores a shortcut's collection membership locally, not in the cloud,
// and drops it when the shortcut is removed. Backups key each game by its
// Heroic identity so a recreated shortcut with a new ID can be restored.

export const BACKUP_FORMAT = "decky-heroic-integration.collections";

export type CollectionBackup = {
  format: typeof BACKUP_FORMAT;
  version: 1;
  createdAt: string;
  collections: { id: string; name: string }[];
  games: Record<
    string,
    {
      title?: string;
      collections: string[];
      favorite?: boolean;
      hidden?: boolean;
    }
  >;
};

export type RestoreResult = {
  added: number;
  alreadyPresent: number;
  createdCollections: string[];
  missing: string[];
  failedCollections: string[];
};

type UserCollection = {
  id?: string;
  displayName?: string;
  bIsDynamic?: boolean;
  bAllowsDragAndDrop?: boolean;
  apps?: { has(id: number): boolean };
  internalAddedList?: { has(id: number): boolean };
  AsDragDropCollection?: () => {
    AddApps(apps: unknown[]): void;
  } | null;
  Save?: () => Promise<void>;
};

type CollectionStore = {
  userCollections?: UserCollection[];
  GetCollection?: (id: string) => UserCollection | null | undefined;
  GetUserCollectionsByName?: (name: string) => UserCollection[];
  NewUnsavedCollection?: (
    name: string,
    filter: undefined,
    apps: unknown[],
  ) => UserCollection;
  SaveCollection?: (col: UserCollection) => Promise<void>;
  BIsSystemCollectionId?: (id: string) => boolean;
  BIsSystemCollectionName?: (name: string) => boolean;
  BIsFavorite?: (appid: number) => boolean;
  BIsHidden?: (appid: number) => boolean;
  SetAppsAsFavorite?: (appids: number[], add: boolean) => void;
  SetAppsAsHidden?: (appids: number[], add: boolean) => void;
};

export type BackupHost = {
  collectionStore?: unknown;
  appStore?: { GetAppOverviewByAppID(id: number): unknown };
};

function store(host: BackupHost): CollectionStore | null {
  try {
    const cs = host.collectionStore as CollectionStore | undefined;
    return cs && Array.isArray(cs.userCollections) ? cs : null;
  } catch {
    return null;
  }
}

function isUserCollection(cs: CollectionStore, col: UserCollection) {
  const id = col?.id;
  if (typeof id !== "string" || id === "uncategorized") return false;
  try {
    if (cs.BIsSystemCollectionId?.(id)) return false;
  } catch {
    return false;
  }
  return col.bAllowsDragAndDrop !== false;
}

// Dynamic collections gain games through their filters. Only games the user
// added by hand need restoring; the filter will pick up the rest again.
function holds(col: UserCollection, appid: number): boolean {
  try {
    return Boolean(
      col.bIsDynamic ? col.internalAddedList?.has(appid) : col.apps?.has(appid),
    );
  } catch {
    return false;
  }
}

export function collectionStoreReady(host: BackupHost): boolean {
  return store(host) !== null;
}

/** Read the collections each synced Heroic game currently belongs to. */
export function readCollectionAssignments(
  host: BackupHost,
  games: { key: string; title: string }[],
  liveShortcuts: Record<string, number>,
): CollectionBackup | null {
  const cs = store(host);
  if (!cs) return null;
  const titles = new Map(games.map((g) => [g.key, g.title]));
  const shortcuts = Object.entries(liveShortcuts).filter(
    ([key, id]) => titles.has(key) && Number.isInteger(id) && id > 0,
  );
  const backup: CollectionBackup = {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    collections: [],
    games: {},
  };
  const entry = (key: string) =>
    (backup.games[key] ??= { title: titles.get(key), collections: [] });

  for (const col of cs.userCollections ?? []) {
    if (!isUserCollection(cs, col)) continue;
    let used = false;
    for (const [key, id] of shortcuts) {
      if (!holds(col, id)) continue;
      entry(key).collections.push(col.id!);
      used = true;
    }
    if (used)
      backup.collections.push({
        id: col.id!,
        name: String(col.displayName ?? col.id),
      });
  }
  for (const [key, id] of shortcuts) {
    try {
      if (cs.BIsFavorite?.(id)) entry(key).favorite = true;
      if (cs.BIsHidden?.(id)) entry(key).hidden = true;
    } catch {
      continue;
    }
  }
  return backup;
}

export function countAssignments(backup: CollectionBackup): number {
  return Object.values(backup.games).reduce(
    (n, g) =>
      n + g.collections.length + (g.favorite ? 1 : 0) + (g.hidden ? 1 : 0),
    0,
  );
}

function sameName(a: string, b: string) {
  return a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
}

function resolveCollection(
  cs: CollectionStore,
  saved: { id: string; name: string },
): UserCollection | null {
  try {
    const byId = cs.GetCollection?.(saved.id);
    if (byId && isUserCollection(cs, byId)) return byId;
  } catch {
    // Fall through to a name lookup.
  }
  const byName =
    (() => {
      try {
        return cs.GetUserCollectionsByName?.(saved.name);
      } catch {
        return undefined;
      }
    })() ??
    (cs.userCollections ?? []).filter(
      (c) =>
        typeof c.displayName === "string" &&
        sameName(c.displayName, saved.name),
    );
  return byName.find((c) => isUserCollection(cs, c)) ?? null;
}

/**
 * Add synced games back into the collections recorded in a backup. Restoring
 * only adds: games are never removed from a collection, and collections that
 * no longer exist are created by name.
 */
export async function restoreCollectionAssignments(
  host: BackupHost,
  backup: CollectionBackup,
  liveShortcuts: Record<string, number>,
): Promise<RestoreResult> {
  const cs = store(host);
  const apps = host.appStore;
  if (!cs || !apps?.GetAppOverviewByAppID)
    throw Error("Steam collections are not ready. Try again in a moment.");

  const result: RestoreResult = {
    added: 0,
    alreadyPresent: 0,
    createdCollections: [],
    missing: [],
    failedCollections: [],
  };
  const overview = (id: number) => {
    try {
      return apps.GetAppOverviewByAppID(id) ?? null;
    } catch {
      return null;
    }
  };

  const members = new Map<string, number[]>();
  const favorites: number[] = [];
  const hidden: number[] = [];
  for (const [key, game] of Object.entries(backup.games)) {
    const id = liveShortcuts[key];
    if (!id || !overview(id)) {
      result.missing.push(game.title ?? key);
      continue;
    }
    for (const cid of game.collections) {
      const list = members.get(cid) ?? [];
      list.push(id);
      members.set(cid, list);
    }
    if (game.favorite) favorites.push(id);
    if (game.hidden) hidden.push(id);
  }

  for (const saved of backup.collections) {
    const ids = members.get(saved.id);
    if (!ids?.length) continue;
    try {
      const col = resolveCollection(cs, saved);
      if (col) {
        const pending = ids.filter((id) => !col.apps?.has(id));
        result.alreadyPresent += ids.length - pending.length;
        if (!pending.length) continue;
        const target = col.AsDragDropCollection?.();
        if (!target) throw Error("read-only");
        target.AddApps(pending.map(overview).filter(Boolean));
        result.added += pending.length;
      } else {
        if (
          cs.BIsSystemCollectionName?.(saved.name) ||
          !cs.NewUnsavedCollection
        )
          throw Error("reserved");
        const created = cs.NewUnsavedCollection(
          saved.name,
          undefined,
          ids.map(overview).filter(Boolean),
        );
        if (created.Save) await created.Save();
        else if (cs.SaveCollection) await cs.SaveCollection(created);
        else throw Error("unsupported");
        result.createdCollections.push(saved.name);
        result.added += ids.length;
      }
    } catch {
      result.failedCollections.push(saved.name);
    }
    // Each change writes Steam's local storage; let it settle between them.
    await new Promise((r) => setTimeout(r, 25));
  }

  const flag = (
    ids: number[],
    has: ((id: number) => boolean) | undefined,
    set: ((ids: number[], add: boolean) => void) | undefined,
    label: string,
  ) => {
    if (!ids.length) return;
    try {
      const pending = ids.filter((id) => !has?.call(cs, id));
      result.alreadyPresent += ids.length - pending.length;
      if (!pending.length) return;
      if (!set) throw Error("unsupported");
      set.call(cs, pending, true);
      result.added += pending.length;
    } catch {
      result.failedCollections.push(label);
    }
  };
  flag(favorites, cs.BIsFavorite, cs.SetAppsAsFavorite, "Favorites");
  flag(hidden, cs.BIsHidden, cs.SetAppsAsHidden, "Hidden");
  return result;
}

export function describeRestore(r: RestoreResult): string {
  const parts = [
    r.added
      ? `Restored ${r.added} collection ${r.added === 1 ? "assignment" : "assignments"}`
      : "Nothing to restore",
  ];
  if (r.createdCollections.length)
    parts.push(`created ${r.createdCollections.join(", ")}`);
  if (r.alreadyPresent) parts.push(`${r.alreadyPresent} already in place`);
  let text = parts.join(", ") + ".";
  if (r.missing.length)
    text += ` ${r.missing.length} ${r.missing.length === 1 ? "game isn't" : "games aren't"} in Steam yet. Sync them, then restore again.`;
  if (r.failedCollections.length)
    text += ` Could not update ${r.failedCollections.join(", ")}.`;
  return text;
}
