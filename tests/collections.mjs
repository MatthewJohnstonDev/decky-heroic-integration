import test from "node:test";
import assert from "node:assert/strict";
import {
  countAssignments,
  describeRestore,
  readCollectionAssignments,
  restoreCollectionAssignments,
} from "../src/collectionBackup.ts";

// Mirrors the parts of Steam's collection store that backups use.
function fakeSteam(shortcutIds) {
  const overviews = new Map(shortcutIds.map((id) => [id, { appid: id }]));
  const saves = [];
  class Collection {
    constructor(id, name, { dynamic = [], added = [] } = {}) {
      this.id = id;
      this.displayName = name;
      this.filterApps = new Set(dynamic);
      this.internalAddedList = new Set(added);
      this.bIsDynamic = dynamic.length > 0;
      this.bAllowsDragAndDrop = !id.startsWith("partner-");
    }
    get apps() {
      return new Set([...this.filterApps, ...this.internalAddedList]);
    }
    AsDragDropCollection() {
      return this.bAllowsDragAndDrop ? this : null;
    }
    AddApps(list) {
      for (const o of list) this.internalAddedList.add(o.appid);
      saves.push(this.id);
    }
    async Save() {
      saves.push(this.id);
      store.userCollections.push(this);
    }
  }
  const system = new Set(["favorite", "hidden", "uncategorized"]);
  const favorite = new Collection("favorite", "Favorites");
  const hidden = new Collection("hidden", "Hidden");
  const store = {
    userCollections: [favorite, hidden],
    BIsSystemCollectionId: (id) => system.has(id),
    BIsSystemCollectionName: (name) => ["Favorites", "Hidden"].includes(name),
    GetCollection(id) {
      return [favorite, hidden, ...this.userCollections].find((c) => c.id === id) ?? null;
    },
    GetUserCollectionsByName(name) {
      return this.userCollections.filter(
        (c) => c.displayName.localeCompare(name, undefined, { sensitivity: "accent" }) === 0,
      );
    },
    NewUnsavedCollection(name, filter, apps) {
      return new Collection("uc-new-" + name, name, { added: apps.map((a) => a.appid) });
    },
    BIsFavorite: (id) => favorite.apps.has(id),
    BIsHidden: (id) => hidden.apps.has(id),
    SetAppsAsFavorite: (ids) => ids.forEach((id) => favorite.internalAddedList.add(id)),
    SetAppsAsHidden: (ids) => ids.forEach((id) => hidden.internalAddedList.add(id)),
  };
  const host = {
    collectionStore: store,
    appStore: { GetAppOverviewByAppID: (id) => overviews.get(id) ?? null },
  };
  return { host, store, Collection, favorite, hidden, saves };
}

const games = [
  { key: "legendary:A", title: "Alpha" },
  { key: "gog:B", title: "Beta" },
  { key: "nile:C", title: "Gamma" },
];

test("export records manual collections, favorites and hidden, but not filter matches or other apps", () => {
  const { host, store, Collection, favorite, hidden } = fakeSteam([3000000001, 3000000002, 3000000003]);
  store.userCollections.push(
    new Collection("uc-rpg", "RPGs", { added: [3000000001, 3000000002, 440] }),
    new Collection("uc-dyn", "Deck Verified", { dynamic: [3000000001], added: [3000000003] }),
    new Collection("partner-ea", "EA", { added: [3000000001] }),
  );
  favorite.internalAddedList.add(3000000002);
  hidden.internalAddedList.add(3000000003);
  const backup = readCollectionAssignments(host, games, {
    "legendary:A": 3000000001,
    "gog:B": 3000000002,
    "nile:C": 3000000003,
    "gog:unknown": 3000000009,
  });
  assert.deepEqual(backup.collections, [
    { id: "uc-rpg", name: "RPGs" },
    { id: "uc-dyn", name: "Deck Verified" },
  ]);
  assert.deepEqual(backup.games, {
    "legendary:A": { title: "Alpha", collections: ["uc-rpg"] },
    "gog:B": { title: "Beta", collections: ["uc-rpg"], favorite: true },
    "nile:C": { title: "Gamma", collections: ["uc-dyn"], hidden: true },
  });
  assert.equal(countAssignments(backup), 5);
  assert.equal(readCollectionAssignments({}, games, {}), null);
});

test("restore matches by Heroic key after shortcuts get new IDs, creates missing collections and only adds", async () => {
  const { host, store, Collection, favorite, saves } = fakeSteam([3100000001, 3100000002]);
  // RPGs was renamed-in-place to a new ID on this device; Couch is gone.
  const rpg = new Collection("uc-other-id", "rpgs", { added: [3100000002, 77] });
  store.userCollections.push(rpg);
  const backup = {
    format: "decky-heroic-integration.collections",
    version: 1,
    createdAt: "2026-12-18T10:00:00Z",
    collections: [
      { id: "uc-rpg", name: "RPGs" },
      { id: "uc-couch", name: "Couch" },
      { id: "uc-fav", name: "Favorites" },
    ],
    games: {
      "legendary:A": { title: "Alpha", collections: ["uc-rpg", "uc-couch"], favorite: true },
      "gog:B": { title: "Beta", collections: ["uc-rpg"] },
      "nile:C": { title: "Gamma", collections: ["uc-couch"] },
      "gog:D": { title: "Delta", collections: ["uc-fav"] },
    },
  };
  const result = await restoreCollectionAssignments(host, backup, {
    "legendary:A": 3100000001,
    "gog:B": 3100000002,
    "gog:D": 3100000002,
  });
  assert.deepEqual([...rpg.internalAddedList].sort((a, b) => a - b), [77, 3100000001, 3100000002]);
  const couch = store.userCollections.find((c) => c.displayName === "Couch");
  assert.deepEqual([...couch.apps], [3100000001]);
  assert.ok(favorite.apps.has(3100000001));
  assert.deepEqual(result, {
    added: 3,
    alreadyPresent: 1,
    createdCollections: ["Couch"],
    missing: ["Gamma"],
    failedCollections: ["Favorites"],
  });
  assert.deepEqual(saves, ["uc-other-id", "uc-new-Couch"]);
  assert.match(describeRestore(result), /Restored 3 collection assignments, created Couch, 1 already in place\. 1 game isn't in Steam yet\..*Could not update Favorites\./);

  // A second restore changes nothing.
  const again = await restoreCollectionAssignments(host, backup, {
    "legendary:A": 3100000001,
    "gog:B": 3100000002,
  });
  assert.equal(again.added, 0);
  assert.equal(again.alreadyPresent, 4);
  assert.equal(saves.length, 2);
});

test("restore refuses to run before Steam's collection store loads", async () => {
  await assert.rejects(
    restoreCollectionAssignments({ appStore: { GetAppOverviewByAppID() {} } }, { collections: [], games: {} }, {}),
    /not ready/,
  );
});
