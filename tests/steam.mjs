import test from "node:test";
import assert from "node:assert/strict";
import {
  applyShortcutArtwork,
  buildHeroicLaunchOptions,
  resolveShortcut,
  syncManagedOptions,
  openHeroicLauncher,
  removeManagedShortcut,
  scanHeroicShortcuts,
} from "../src/steam.ts";
import { installInteropBridge, updateInteropMappings } from "../src/interop.ts";
import {
  getHeroicGameByShortcutId,
  indexSteamLibrary,
  installNativeAppDetailsPatch,
  installNativeCollectionPatch,
  installNativeInstallWizardPatch,
  installNativeStoreLinkPatch,
  updateNativeLibraryRegistry,
} from "../src/nativeSteam.ts";

async function prepare(host, game, create) {
  return (await resolveShortcut(host, game, {create}))?.shortcutId ?? null;
}

const game = {
  runner: "legendary",
  id: "Test",
  title: "Sample",
  installed: true,
};

function fixture() {
  const allApps = [{ app_type: 1, appid: 12 }];
  const data = new Map();
  const artworkCalls = [];
  const runs = [];
  const Apps = {
    AddShortcut(name, exe, start, options) {
      const id = allApps.length + 100;
      allApps.push({ app_type: 0x40000000, appid: id });
      data.set(id, { strShortcutExe: exe, strShortcutLaunchOptions: options });
      return id;
    },
    SetShortcutName() {},
    SetShortcutLaunchOptions(id, options) {
      const cur = data.get(id);
      if (cur) data.set(id, { ...cur, strShortcutLaunchOptions: options });
    },
    RemoveShortcut(id) {
      data.delete(id);
      const idx = allApps.findIndex((a) => a.appid === id);
      if (idx >= 0) allApps.splice(idx, 1);
    },
    SetCustomArtworkForApp(id, base64, ext, assetType) {
      artworkCalls.push([id, base64, ext, assetType]);
    },
    RunGame(...args) {
      runs.push(args);
    },
    RegisterForAppDetails(id, cb) {
      cb(data.get(id));
      return { unregister() {} };
    },
  };
  return {
    artworkCalls,
    runs,
    SteamClient: { Apps },
    appStore: { allApps, GetAppOverviewByAppID: (id) => data.get(id) },
  };
}

test("browse does not write, creation is explicit, repeat reuses by identity", async () => {
  const h = fixture();
  assert.equal(await prepare(h, game, false), null);
  assert.equal(h.appStore.allApps.length, 1);
  const id = await prepare(h, game, true);
  assert.equal(id, 101);
  assert.equal(await prepare(h, { ...game, title: "Renamed" }, true), id);
  assert.equal(await prepare(h, { ...game, runner: "gog" }, false), null);
  assert.equal(h.appStore.allApps.length, 2);
});

test("creation waits for Steam to publish launch options but refuses a conflicting identity", async () => {
  const host = fixture();
  const apps = host.SteamClient.Apps;
  const original = apps.RegisterForAppDetails;
  let calls = 0;
  apps.RegisterForAppDetails = (id, cb) => {
    if (++calls === 1) {
      cb({strShortcutExe: "/usr/bin/flatpak", strLaunchOptions: ""});
      return {unregister() {}};
    }
    return original(id, cb);
  };
  assert.deepEqual(await resolveShortcut(host, game, {create: true}), {shortcutId: 101, created: true});
  assert.equal(calls, 2);
  assert.equal(host.appStore.allApps.length, 2);
  const other = fixture();
  other.SteamClient.Apps.RegisterForAppDetails = (id, cb) => {
    cb({strShortcutExe: "flatpak", strLaunchOptions: buildHeroicLaunchOptions({...game, id: "Changed"})});
    return {unregister() {}};
  };
  await assert.rejects(resolveShortcut(other, game, {create: true}), /shortcut changed/i);
});

test("creation accepts a later launch-options event on the same subscription", async () => {
  const host = fixture();
  let subscriptions = 0;
  host.SteamClient.Apps.RegisterForAppDetails = (id, cb) => {
    subscriptions++;
    cb({strShortcutExe: "flatpak", strLaunchOptions: ""});
    queueMicrotask(() => cb(host.appStore.GetAppOverviewByAppID(id)));
    return {unregister() {}};
  };
  assert.equal(await prepare(host, game, true), 101);
  assert.equal(subscriptions, 1);
});

test("Steam library includes family loans and ignores shortcuts, demos, tools and unowned catalogue entries", () => {
  const host = fixture();
  const family = [
    { BIsBorrowed: () => true },
    { owner_account_id: 123, visible_in_game_list: true },
    { BIsOwnedByAnotherUser: () => true },
    { BIsShared: () => true },
  ].map((fields, i) => ({ appid: 201 + i, app_type: 1, BIsOwned: () => false, ...fields }));
  host.appStore.allApps.push(...family);
  const excluded = [
    { visible_in_game_list: false, owner_account_id: 123 },
    { app_type: 8 },
    { app_type: 4 },
    { app_type: 0x40000000 },
    { appid: 3000000000 },
    { __dhiHeroicShortcut: true },
    { BIsModOrShortcut: () => true },
    { BIsOwned: () => false, installed: true },
    { BIsOwned() { throw Error("client loading"); } },
  ].map((fields, i) => ({
    appid: 100 + i, app_type: 1, display_name: "Sample", BIsOwned: () => true, ...fields,
  }));
  host.appStore.allApps.push(...excluded, {
    appid: 777, app_type: 1, display_name: "Another release", BIsOwned: () => true,
  });
  const owned = indexSteamLibrary(host).includes;
  for (const app of family)
    assert.equal(owned(game, {matchSource: "auto", steamAppId: app.appid}), true);
  for (const app of excluded) {
    assert.equal(owned(game, {matchSource: "auto", steamAppId: app.appid}), false, String(app.appid));
  }
  assert.equal(owned(game, {matchSource: "manual", steamAppId: 777}), true);
});

test("title fallback respects explicit matches, ambiguous games and distinct editions", () => {
  const host = fixture();
  const app = {appid: 101, app_type: 1, display_name: "Sample", BIsOwned: () => true};
  host.appStore.allApps.push(app);
  const owned = indexSteamLibrary(host).includes;
  assert.equal(owned(game), true);
  assert.equal(owned({...game, title: "Sample Remastered"}), false);
  assert.equal(owned({...game, title: "Sample 2"}), false);
  assert.equal(owned(game, {matchSource: "manual", steamAppId: 999}), false);
  for (const matchSource of ["ambiguous", "unmatched", "unresolved"]) {
    assert.equal(owned(game, {matchSource}), true);
  }
  assert.equal(owned(game, {matchSource: "manual_unmatched"}), false);
  assert.equal(owned(game, {matchSource: "auto", steamAppId: 999}), true);
  host.appStore.allApps.push({...app, appid: 102});
  const ambiguous = indexSteamLibrary(host).includes;
  assert.equal(ambiguous(game), false);
  assert.equal(ambiguous(game, {matchSource: "manual", steamAppId: 102}), true);
});

test("Steam year suffix requires evidence and never overwrites a manual release", () => {
  const host = fixture();
  host.appStore.allApps.push({appid: 7670, app_type: 1, display_name: "BioShock™ (2007)", BIsOwned: () => true});
  const {includes} = indexSteamLibrary(host);
  const title = {title: "BioShock"};
  const mapping = {matchSource: "auto", steamAppId: 4029400, candidates: [{steamAppId: 7670}]};
  assert.equal(includes(title, mapping), true);
  assert.equal(includes(title, {...mapping, matchSource: "manual"}), false);
  assert.equal(includes(title), false);
  assert.equal(includes({...title, releaseYear: 2007}), true);
  assert.equal(includes({...title, releaseYear: 2026}, mapping), false);
  assert.equal(includes({title: "BioShock 2"}, mapping), false);
});

test("reuse Heroic's Flatpak shortcut", async () => {
  const h = fixture();
  h.SteamClient.Apps.AddShortcut(
    "Custom",
    '"flatpak"',
    "/",
    'run com.heroicgameslauncher.hgl --no-gui --no-sandbox "heroic://launch?appName=Test&runner=legendary"',
  );
  assert.equal(await prepare(h, game, false), 101);
});

test("reject invalid and unavailable targets", async () => {
  const h = fixture();
  for (const change of [
    { installed: false },
    { runner: "bad" },
    { id: "x&runner=gog" },
  ])
    await assert.rejects(prepare(h, { ...game, ...change }, true));
  h.appStore.allApps = [];
  await assert.rejects(prepare(h, game, true));
});

test("scanHeroicShortcuts finds Heroic games and launcher shortcut, and openHeroicLauncher runs it", async () => {
  const h = fixture();
  h.SteamClient.Apps.AddShortcut(
    "Sample",
    '"/usr/bin/flatpak"',
    '"/usr/bin"',
    'run com.heroicgameslauncher.hgl --no-gui "heroic://launch?appName=Test&runner=legendary"',
  );
  h.SteamClient.Apps.AddShortcut(
    "Heroic Games Launcher",
    '"/usr/bin/flatpak"',
    '"/usr/bin"',
    "run com.heroicgameslauncher.hgl",
  );
  h.SteamClient.Apps.AddShortcut("Other App", '"/usr/bin/other"', "/", "");

  const scanned = await scanHeroicShortcuts(h);
  assert.deepEqual(scanned.games, { "legendary:Test": 101 });
  assert.equal(scanned.heroicAppId, 102);

  const launchRes = await openHeroicLauncher(h, scanned.heroicAppId);
  assert.equal(launchRes.launched, true);
  assert.deepEqual(h.runs, [["102", "", -1, 200]]);
});

test("applyShortcutArtwork applies supported slots and fails closed when unsupported", async () => {
  const h = fixture();
  const res = await applyShortcutArtwork(h, 101, {
    grid: { base64: "AAA", ext: "jpg", sourceUrl: "https://example.com/g.jpg" },
    hero: { base64: "BBB", ext: "png", sourceUrl: "https://example.com/h.png" },
    logo: null,
  });
  assert.equal(res.supported, true);
  assert.deepEqual(res.applied, ["grid", "hero"]);
  assert.deepEqual(h.artworkCalls, [
    [101, "AAA", "jpg", 0],
    [101, "BBB", "png", 1],
  ]);

  delete h.SteamClient.Apps.SetCustomArtworkForApp;
  const unsupported = await applyShortcutArtwork(h, 101, {
    grid: { base64: "AAA", ext: "jpg", sourceUrl: "https://example.com/g.jpg" },
    hero: null,
    logo: null,
  });
  assert.deepEqual(unsupported, { supported: false, applied: [] });
});

test("read-only interop bridge exposes shortcut -> Steam AppID lookup and cleans up", () => {
  const target = {};
  const remove = installInteropBridge(target);
  assert.ok(target.__HEROIC_INTEGRATION__);
  assert.equal(target.__HEROIC_INTEGRATION__.version, 1);

  let notified = 0;
  const unsub = target.__HEROIC_INTEGRATION__.subscribe(() => {
    notified++;
  });

  updateInteropMappings(
    {
      "gog:123": {
        heroicKey: "gog:123",
        steamAppId: 292030,
        matchSource: "manual",
        confidence: 1,
        steamTitle: "The Witcher 3",
        shortcutId: 5001,
        candidates: [],
        updatedAt: 1,
      },
    },
    { "gog:123": 5001 },
  );

  assert.equal(notified, 1);
  assert.equal(target.__HEROIC_INTEGRATION__.getSteamAppIdForShortcut(5001), 292030);
  assert.equal(target.__HEROIC_INTEGRATION__.getSteamAppIdForShortcut(9999), null);
  assert.equal(
    target.__HEROIC_INTEGRATION__.getEntryForShortcut(5001).heroicKey,
    "gog:123",
  );

  unsub();
  remove();
  assert.equal(target.__HEROIC_INTEGRATION__, undefined);
});

test("Shortcut helper sets --no-gui only when installed and supports safe removal", async () => {
  const h = fixture();
  const uninstalled = { ...game, id: "Uninst", installed: false };
  assert.doesNotMatch(buildHeroicLaunchOptions(uninstalled), /--no-gui/);
  assert.match(buildHeroicLaunchOptions(game), /--no-gui/);

  const res1 = await resolveShortcut(h, uninstalled, { create: true, allowUninstalled: true });
  assert.equal(res1.created, true);
  assert.equal(h.appStore.allApps.length, 2);
  // Verify unquoted exe path so Steam does not double-quote shortcuts.vdf
  assert.equal(h.appStore.GetAppOverviewByAppID(res1.shortcutId).strShortcutExe, "/usr/bin/flatpak");

  // Reusing existing shortcut updates launch options when installed state flips
  const installed = { ...uninstalled, installed: true };
  const res2 = await resolveShortcut(h, installed, { create: true });
  await syncManagedOptions(h, installed, res2.shortcutId, () => true);
  assert.match(h.appStore.GetAppOverviewByAppID(res1.shortcutId).strShortcutLaunchOptions, /--no-gui/);
  assert.equal(res2.created, false);
  assert.equal(res2.shortcutId, res1.shortcutId);

  assert.equal(await removeManagedShortcut(h, installed, res1.shortcutId, () => true), true);
  assert.equal(h.appStore.allApps.length, 1);
});

test("native Steam collection patch injects all synced Heroic games into All Games and only installed into Installed, then cleans up", () => {
  class MockCollection {
    constructor(id, initialApps) {
      this.id = id;
      this._base = [...initialApps];
      this._apps = [...initialApps];
      this.updateAppsCalls = 0;
    }
    get visibleApps() {
      return this._apps;
    }
    get allApps() {
      return this._apps;
    }
    get apps() {
      return new Set(this._apps.map((a) => a.appid));
    }
    UpdateApps(toAdd, toRemove) {
      this.updateAppsCalls++;
      const rem = new Set(toRemove);
      const next = this._apps.filter((a) => !rem.has(a.appid));
      const seen = new Set(next.map((a) => a.appid));
      for (const ov of toAdd) {
        if (!seen.has(ov.appid)) {
          next.push(ov);
          seen.add(ov.appid);
        }
      }
      this._apps = next;
    }
    UpdateAllApps() {
      this._apps = [...this._base];
    }
  }

  class MockSteamOverview {
    constructor(appid, appType, installed) {
      this.appid = appid;
      this.app_type = appType;
      this.local_per_client_data = { installed, display_status: 11, is_available_on_current_platform: true };
      this.per_client_data = [this.local_per_client_data];
    }
    // Read-only prototype getters just like real Steam CAppOverview!
    get installed() {
      return Boolean(this.local_per_client_data?.installed);
    }
    get canonicalAppType() {
      return this.app_type;
    }
    get steam_machine_compat_category() { return 0; }
    BIsSteamDeckVerified() { return this.steam_deck_compat_category === 3; }
    BIsSteamOSCompatible() { return this.steam_os_compat_category === 2; }
    BIsShortcut() {
      return this.app_type === 0x40000000;
    }
  }

  const steamGame = new MockSteamOverview(10, 1, true);
  const heroicInstalled = new MockSteamOverview(2001, 0x40000000, true);
  // Steam falsely marks every shortcut as installed=true by default!
  const heroicUninstalled = new MockSteamOverview(2002, 0x40000000, true);
  const byId = new Map([
    [10, steamGame],
    [2001, heroicInstalled],
    [2002, heroicUninstalled],
  ]);

  const allGamesCol = new MockCollection("all-games", [steamGame]);
  // Even if Steam put uninstalled shortcut 2002 in local-install, our patch must exclude it!
  const installedCol = new MockCollection("local-install", [steamGame, heroicUninstalled]);
  const favoritesCol = new MockCollection("favorite", [steamGame]);
  const deckCol = new MockCollection("deck-games", [steamGame]);
  const wizardCalls = [];
  const runCalls = [];
  const storeCalls = [];
  const execUrlCalls = [];
  const navExtCalls = [];
  const mockNav = {
    NavigateToExternalWeb(url) {
      navExtCalls.push(url);
    },
    Navigate(route) {
      navExtCalls.push(route);
    },
  };

  const mockHost = {
    SteamClient: {
      Apps: {
        RunGame(...args) {
          runCalls.push(args);
        },
        ShowStore(id) {
          storeCalls.push(id);
        },
      },
      URL: {
        ExecuteSteamURL(url) {
          execUrlCalls.push(url);
        },
      },
      Installs: {
        OpenInstallWizard(ids) {
          wizardCalls.push(ids);
        },
        OpenUninstallWizard(ids) {
          wizardCalls.push(["uninstall", ...ids]);
        },
      },
    },
    appStore: {
      allApps: [steamGame, heroicInstalled, heroicUninstalled],
      GetAppOverviewByAppID: (id) => byId.get(id) ?? null,
      GetStorePageURLForApp: (app) => `https://store.steampowered.com/app/${app.appid}/`,
    },
    appDetailsStore: {
      GetDescriptions: () => null,
      GetAssociations: () => null,
      GetAppDetails: () => ({ vecDeckCompatTestResults: [] }),
    },
    collectionStore: {
      allGamesCollection: allGamesCol,
      localGamesCollection: installedCol,
      myGamesCollection: allGamesCol,
      allAppsCollection: allGamesCol,
      deckGamesCollection: deckCol,
      BIsHidden: () => false,
    },
  };

  const cleanup = installNativeCollectionPatch(mockHost);
  const installRequests = [], uninstallRequests = [];
  const manager = {
    InstallApp(...args) { wizardCalls.push(args); },
  };
  const originalInstall = manager.InstallApp;
  const cleanupWizard = installNativeInstallWizardPatch(mockHost, manager,
    (id, game) => installRequests.push([id, game.key]),
    (id, game) => uninstallRequests.push([id, game.key]));
  const cleanupStore = installNativeStoreLinkPatch(mockHost, mockNav);
  const cleanupDetails = installNativeAppDetailsPatch(mockHost);
  updateNativeLibraryRegistry(
    [
      { key: "legendary:A", runner: "legendary", store: "Epic", id: "A", title: "Installed Heroic", installed: true, installSizeBytes: 31782757990, developer: "Coffee Stain", modified: 1 },
      { key: "gog:B", runner: "gog", store: "GOG", id: "B", title: "Uninstalled Heroic", installed: false, releaseYear: 2023, modified: 1 },
    ],
    {
      "legendary:A": {
        heroicKey: "legendary:A",
        steamAppId: 526870,
        matchSource: "auto",
        confidence: 0.94,
        steamTitle: "Satisfactory",
        shortcutId: 2001,
        candidates: [],
        updatedAt: 1,
      },
    },
    { "legendary:A": 2001, "gog:B": 2002 },
    true,
    mockHost,
    {
      treatAsSteamPlatform: true,
      metadataSummaries: {
        "526870": {
          steamAppId: 526870,
          shortDescription: "First-person open-world factory building.",
          deckCompat: {
            category: 3,
            label: "Verified",
            platforms: {
              steamOS: { category: 1, checks: [] },
              machine: { category: 2, checks: [] },
              frame: { category: 0, checks: [] },
            },
            checks: [{ text: "Works with default Steam Deck controls", passed: true }],
          },
          metacritic: 91,
          reviews: { scoreDesc: "Overwhelmingly Positive", total: 1000, positive: 980, percent: 98 },
          developers: ["Coffee Stain Studios"],
          publishers: ["Coffee Stain Publishing"],
          features: ["Single-player", "Full controller support", "Online Co-op"],
          releaseTimestamp: 1725926400,
        },
      },
    },
  );

  // Platform metadata = Steam (app_type = 1, BIsShortcut() = false) + rich native fields
  assert.equal(heroicInstalled.app_type, 1);
  assert.equal(heroicInstalled.BIsShortcut(), false);
  assert.equal(heroicInstalled.steam_deck_compat_category, 3);
  assert.equal(heroicInstalled.BIsSteamDeckVerified(), true);
  assert.equal(heroicInstalled.BIsSteamOSCompatible(), false);
  assert.equal(heroicInstalled.steam_machine_compat_category, 2);
  assert.equal(heroicInstalled.steam_frame_compat_category, 0);
  // Steam's compositor uses this field to select the actual game window.
  assert.equal(heroicInstalled.shortcut_override_appid, undefined);
  assert.equal(heroicInstalled.metacritic_score, 91);
  assert.equal(heroicInstalled.review_percentage_with_bombs, 98);
  assert.equal(heroicInstalled.review_score_with_bombs, 9);
  assert.equal(heroicInstalled.size_on_disk, 31782757990);
  assert.equal(heroicInstalled.controller_support, 2);
  assert.equal(heroicInstalled.rt_original_release_date, 1725926400);
  assert.deepEqual(heroicInstalled.store_category, [2, 28, 38]);
  assert.equal(heroicInstalled.association[0].name, "Coffee Stain Studios");
  assert.equal(heroicUninstalled.size_on_disk, 0);

  // Store Page links redirect matched Heroic shortcut -> Steam Store AppID 526870!
  assert.equal(
    mockHost.appStore.GetStorePageURLForApp(heroicInstalled),
    "https://store.steampowered.com/app/526870/",
  );
  assert.equal(
    mockHost.appStore.GetStorePageURLForApp(steamGame),
    "https://store.steampowered.com/app/10/",
  );
  mockHost.SteamClient.Apps.ShowStore(2001);
  mockHost.SteamClient.Apps.ShowStore(10);
  assert.deepEqual(storeCalls, [526870, 10]);
  mockHost.SteamClient.URL.ExecuteSteamURL("steam://store/2001");
  mockHost.SteamClient.URL.ExecuteSteamURL("steam://store/10");
  assert.deepEqual(execUrlCalls, ["steam://store/526870", "steam://store/10"]);
  mockNav.NavigateToExternalWeb("https://store.steampowered.com/app/2001/");
  mockNav.NavigateToExternalWeb("https://store.steampowered.com/app/10/");
  assert.deepEqual(navExtCalls, [
    "https://store.steampowered.com/app/526870/",
    "https://store.steampowered.com/app/10/",
  ]);

  // appDetailsStore returns Heroic/Steam description, developers, and unmodified shared details
  assert.match(mockHost.appDetailsStore.GetDescriptions(2001).strSnippet, /factory building/);
  assert.equal(mockHost.appDetailsStore.GetDescriptions(10), null);
  assert.equal(
    mockHost.appDetailsStore.GetAssociations(2001).rgDevelopers[0].strName,
    "Coffee Stain Studios",
  );
  assert.equal(
    mockHost.appDetailsStore.GetAppDetails(2001).vecDeckCompatTestResults.length,
    0,
  );

  // Installed recognition accurately reflects Heroic (installed=true/11 vs installed=false/9!)
  assert.equal(heroicInstalled.local_per_client_data.installed, true);
  assert.equal(heroicInstalled.local_per_client_data.display_status, 11);
  assert.equal(heroicUninstalled.local_per_client_data.installed, false);
  assert.equal(heroicUninstalled.local_per_client_data.display_status, 9);
  assert.equal(heroicUninstalled.per_client_data[0].installed, false);

  // All Games has Steam + BOTH Heroic games
  assert.deepEqual(allGamesCol.visibleApps.map((a) => a.appid), [10, 2001, 2002]);
  assert.equal(allGamesCol.apps.has(2002), true);

  // Installed has Steam + ONLY installed Heroic game (uninstalled 2002 filtered out!)
  assert.deepEqual(installedCol.visibleApps.map((a) => a.appid), [10, 2001]);
  assert.equal(installedCol.apps.has(2002), false);

  // Steam's JS action and the optional CEF fallback handle only single Heroic games.
  manager.InstallApp(2002, "client");
  mockHost.SteamClient.Installs.OpenInstallWizard([2002]);
  mockHost.SteamClient.Installs.OpenUninstallWizard([2001], false);
  assert.deepEqual(installRequests, [[2002, "gog:B"], [2002, "gog:B"]]);
  assert.deepEqual(uninstallRequests, [[2001, "legendary:A"]]);
  assert.equal(runCalls.length, 0);
  assert.equal(wizardCalls.length, 0);
  manager.InstallApp(10, "client");
  assert.deepEqual(wizardCalls.pop(), [10, "client"]);

  // Normal Steam games still use Steam's native Install/Uninstall wizards untouched
  mockHost.SteamClient.Installs.OpenInstallWizard([10]);
  mockHost.SteamClient.Installs.OpenUninstallWizard([10], false);
  assert.deepEqual(wizardCalls, [[10], ["uninstall", 10]]);

  // Unrelated collections remain untouched
  assert.deepEqual(favoritesCol.visibleApps.map((a) => a.appid), [10]);
  assert.equal(getHeroicGameByShortcutId(2001)?.title, "Installed Heroic");

  // Verify UpdateAllApps keeps getter injection intact and visible_in_game_list is true
  allGamesCol.UpdateAllApps();
  assert.deepEqual(allGamesCol.visibleApps.map((a) => a.appid), [10, 2001, 2002]);
  assert.equal(heroicUninstalled.visible_in_game_list, true);

  // Cleanup restores original overview fields and descriptors cleanly
  cleanupDetails();
  cleanupStore();
  cleanupWizard();
  assert.equal(manager.InstallApp, originalInstall);
  cleanup();
  assert.equal(
    mockHost.appStore.GetStorePageURLForApp(heroicInstalled),
    "https://store.steampowered.com/app/2001/",
  );
  assert.equal(heroicInstalled.app_type, 0x40000000);
  assert.equal(heroicUninstalled.local_per_client_data.installed, true);
  assert.equal(heroicUninstalled.local_per_client_data.display_status, 11);
  assert.deepEqual(allGamesCol.visibleApps.map((a) => a.appid), [10]);
  assert.deepEqual(installedCol.visibleApps.map((a) => a.appid), [10, 2002]);
});

test("native SteamClient patches fail closed on frozen CEF host objects without throwing", () => {
  const frozenHost = {
    SteamClient: {
      Apps: Object.freeze({ ShowStore() {}, RunGame() {} }),
      URL: Object.freeze({ ExecuteSteamURL() {} }),
      Installs: Object.freeze({ OpenInstallWizard() {}, OpenUninstallWizard() {} }),
    },
    appStore: Object.freeze({
      allApps: [],
      GetAppOverviewByAppID: () => null,
      GetStorePageURLForApp: () => "",
    }),
  };
  const c1 = installNativeStoreLinkPatch(frozenHost);
  const c2 = installNativeInstallWizardPatch(frozenHost);
  c1();
  c2();
});

test("Installed hydrates after All Games, then stops retrying", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = { appid: 3660842623, app_type: 0x40000000 };
  let ready = false, updates = 0;
  const local = { visibleApps: [], UpdateAllApps() { updates++; this.visibleApps = [app]; } };
  const host = {
    appStore: { GetAppOverviewByAppID: () => app },
    collectionStore: {
      allGamesCollection: { visibleApps: [app] },
      get localGamesCollection() {
        if (!ready) throw new Error("booting");
        return local;
      },
    },
  };
  const cleanup = installNativeCollectionPatch(host);
  t.after(cleanup);
  updateNativeLibraryRegistry([game], {}, { "legendary:Test": app.appid }, true, host);
  ready = true;
  t.mock.timers.tick(1200);
  assert.equal(updates, 1);
  t.mock.timers.tick(2400);
  assert.equal(updates, 1);
});

test("a late collection store recovers without reopening Quick Access", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = { appid: 3660842623, app_type: 0x40000000 };
  class Collection {
    id = "all-games";
    get visibleApps() { return []; }
  }
  const all = new Collection();
  let ready = false;
  const host = {
    appStore: { GetAppOverviewByAppID: () => app },
    get collectionStore() {
      if (!ready) throw Error("still loading");
      return { allGamesCollection: all, localGamesCollection: { visibleApps: [app] } };
    },
  };
  const cleanup = installNativeCollectionPatch(host);
  t.after(cleanup);
  updateNativeLibraryRegistry([game], {}, { "legendary:Test": app.appid }, true, host);
  ready = true;
  t.mock.timers.tick(1200);
  assert.deepEqual(all.visibleApps, [app]);
});

test("plugin reload preserves observable client data used by Home and Installed", () => {
  // Replacing a MobX accessor deletes its backing map entry even when the
  // replacement descriptor has the same getter and setter.
  const values = new Map([
    ["installed", { value: true }],
    ["display_status", { value: 11 }],
  ]);
  const data = {};
  for (const key of values.keys()) {
    Object.defineProperty(data, key, {
      configurable: true,
      get() { return values.get(key).value; },
      set(value) { values.get(key).value = value; },
    });
  }
  const client = new Proxy(data, {
    defineProperty(target, key, descriptor) {
      values.delete(key);
      return Reflect.defineProperty(target, key, descriptor);
    },
  });
  const app = { appid: 4141800709, app_type: 0x40000000, local_per_client_data: client };
  const host = {
    appStore: { GetAppOverviewByAppID: () => app },
    collectionStore: {
      allGamesCollection: { visibleApps: [app] },
      get localGamesCollection() {
        return { visibleApps: client.installed ? [app] : [] };
      },
    },
  };
  const games = [{ ...game, installed: false }];
  const ids = { "legendary:Test": app.appid };
  for (const disableFirst of [false, true, false]) {
    const cleanup = installNativeCollectionPatch(host);
    try {
      updateNativeLibraryRegistry(games, {}, ids, true, host);
      assert.equal(client.installed, false);
      assert.equal(client.display_status, 9);
      assert.equal(host.collectionStore.localGamesCollection.visibleApps.length, 0);
      if (disableFirst) updateNativeLibraryRegistry(games, {}, ids, false, host);
    } finally {
      cleanup();
    }
    assert.equal(client.installed, true);
    assert.equal(client.display_status, 11);
    assert.deepEqual(host.collectionStore.localGamesCollection.visibleApps, [app]);
    assert.equal(Object.hasOwn(client, "is_invalid_os_type"), false);
  }
});

test("current Steam launch field, empty legacy options and conflicting callbacks", async (t) => {
  const host = fixture();
  const apps = host.SteamClient.Apps;
  const id = apps.AddShortcut("App", "/usr/bin/flatpak", "/", "");
  const detail = host.appStore.GetAppOverviewByAppID(id);
  detail.strLaunchOptions = buildHeroicLaunchOptions(game);
  assert.equal(await prepare(host, game, false), id);
  delete detail.strShortcutLaunchOptions;
  assert.equal(await prepare(host, game, false), id);
  let released = 0;
  apps.RegisterForAppDetails = (_, cb) => {
    cb({ ...detail, unAppID: id + 1 });
    cb({ ...detail, strShortcutLaunchOptions: "different" });
    return { unregister() { released++; } };
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = assert.rejects(prepare(host, game, true), /incomplete/);
  t.mock.timers.tick(1200);
  await pending;
  assert.equal(released, 1);
  assert.equal(host.appStore.allApps.length, 2);
});

test("ambiguous duplicates and stale IDs cannot trigger creation, edits or cleanup", async () => {
  const host = fixture();
  const apps = host.SteamClient.Apps;
  const opts = buildHeroicLaunchOptions(game);
  const first = apps.AddShortcut("My Game", "/usr/bin/flatpak", "/", opts);
  const other = apps.AddShortcut("Second", "/usr/bin/flatpak", "/", opts);
  const scan = await scanHeroicShortcuts(host);
  assert.deepEqual(scan.games, {});
  await assert.rejects(resolveShortcut(host, game, { create: true, scan }), /Multiple/);
  assert.equal(host.appStore.allApps.length, 3);
  apps.SetShortcutLaunchOptions(first, opts.replace("legendary", "gog"));
  await assert.rejects(removeManagedShortcut(host, game, first, () => true), /changed/);
  assert.equal(await removeManagedShortcut(host, game, other, () => false), false);
  apps.SetShortcutLaunchOptions(other, opts + " --custom");
  await syncManagedOptions(host, { ...game, installed: false }, other, () => true);
  assert.equal(await removeManagedShortcut(host, game, other, () => true), false);
  assert.equal(host.appStore.GetAppOverviewByAppID(other).strShortcutLaunchOptions, opts + " --custom");
  assert.equal(host.appStore.allApps.length, 3);
});

test("matched shortcuts keep their Gamescope window identity and live Steam states", (t) => {
  const id = 3529948781;
  const client = { installed: true, display_status: 11 };
  const app = { appid: id, app_type: 0x40000000, local_per_client_data: client,
    shortcut_override_appid: 0, m_gameid: "15161014570983620608" };
  let refresh;
  const host = {
    appStore: { GetAppOverviewByAppID: () => app },
    SteamClient: { Apps: { RegisterForAppOverviewChanges(fn) { refresh = fn; } } },
  };
  const cleanup = installNativeCollectionPatch(host);
  t.after(cleanup);
  const key = "legendary:Test";
  const sync = installed => updateNativeLibraryRegistry([{...game, installed}],
    {[key]: {steamAppId: 322110}}, {[key]: id}, true, host);

  sync(false);
  assert.equal(client.display_status, 9);
  sync(true);
  assert.equal(client.display_status, 11);
  const methods = [app.GetGameID, app.BIsShortcut, app.BIsModOrShortcut, app.BIsOwned];
  for (const status of [1, 4, 8, 37]) {
    client.display_status = status;
    refresh();
    sync(true);
    assert.equal(client.display_status, status, "Steam owns the lifecycle during play");
    assert.equal(app.shortcut_override_appid || app.appid, id);
    assert.equal(app.GetGameID(), "15161014570983620608");
    assert.deepEqual([app.GetGameID, app.BIsShortcut, app.BIsModOrShortcut, app.BIsOwned], methods);
  }
  app.shortcut_override_appid = 123;
  client.display_status = 4;
  refresh();
  assert.equal(app.shortcut_override_appid, 123, "Steam's own overrides are preserved");
  cleanup();
  assert.equal(client.display_status, 4);
  assert.equal(app.shortcut_override_appid, 123);
});

test("clearing a match and disabling injection restore native properties and links", (t) => {
  const app = {appid: 101, app_type: 0x40000000, metacritic_score: 21};
  const host = {
    appStore: {GetAppOverviewByAppID: () => app},
    appDetailsStore: {GetDescriptions: () => null},
    SteamClient: {Apps: {ShowStore: (...args) => args}},
  };
  const cleanup = installNativeCollectionPatch(host);
  const links = installNativeStoreLinkPatch(host);
  const details = installNativeAppDetailsPatch(host);
  t.after(() => { details(); links(); cleanup(); });
  const key = "legendary:Test";
  const mappings = {[key]: {shortcutId: app.appid, steamAppId: 470}};
  const live = {[key]: app.appid};
  const games = [{...game, description: "Heroic description"}];
  const opts = {metadataSummaries: {470: {
    metacritic: 80, features: ["Full controller support"], developers: ["Studio"],
    deckCompat: {category: 2, platforms: {}}, reviews: {total: 500, percent: 95},
  }}};
  updateNativeLibraryRegistry(games, mappings, {}, true, host, opts);
  assert.equal(app.app_type, 0x40000000, "cached mappings alone are not live");
  updateNativeLibraryRegistry(games, mappings, live, true, host, opts);
  assert.equal(app.controller_support, 2);
  assert.equal(app.metacritic_score, 80);
  assert.deepEqual(host.SteamClient.Apps.ShowStore(101, "arg"), [470, "arg"]);
  updateNativeLibraryRegistry(games, {}, live, true, host);
  for (const key of ["controller_support", "review_score_with_bombs", "association",
                     "steam_deck_compat_category", "shortcut_override_appid", "store_category"]) {
    assert.equal(Object.hasOwn(app, key), false, key);
  }
  assert.equal(app.metacritic_score, 21);
  updateNativeLibraryRegistry(games, mappings, live, false, host, opts);
  assert.equal(getHeroicGameByShortcutId(101), null);
  assert.equal(host.appDetailsStore.GetDescriptions(101), null);
  assert.deepEqual(host.SteamClient.Apps.ShowStore(101), [101]);
  assert.equal(app.app_type, 0x40000000);
});

test("teardown preserves newer wrappers and detaches from replaced overviews", () => {
  class Collection {
    id = "all-games";
    get visibleApps() { return []; }
    UpdateAllApps() { return "original"; }
  }
  const all = new Collection();
  const first = {appid: 101, app_type: 0x40000000};
  let current = first;
  const host = {
    appStore: {GetAppOverviewByAppID: () => current},
    collectionStore: {allGamesCollection: all},
  };
  const cleanup = installNativeCollectionPatch(host);
  const refresh = () => updateNativeLibraryRegistry([game], {}, {"legendary:Test":101}, true, host);
  refresh();
  assert.equal(first.app_type, 1);
  current = { appid: 101, app_type: 0x40000000 };
  refresh();
  assert.equal(first.app_type, 0x40000000);
  assert.equal(current.app_type, 1);
  const getter = Object.getOwnPropertyDescriptor(Collection.prototype, "visibleApps").get;
  const externalGetter = function() {return [...getter.call(this), "external"];};
  Object.defineProperty(Collection.prototype, "visibleApps", {get: externalGetter});
  const update = Collection.prototype.UpdateAllApps;
  const externalMethod = function() {return update.call(this) + " external";};
  Collection.prototype.UpdateAllApps = externalMethod;
  cleanup();
  cleanup();
  assert.equal(current.app_type, 0x40000000);
  assert.equal(Collection.prototype.UpdateAllApps, externalMethod);
  assert.equal(Object.getOwnPropertyDescriptor(Collection.prototype, "visibleApps").get, externalGetter);
  assert.deepEqual(all.visibleApps, ["external"]);
  assert.equal(all.UpdateAllApps(), "original external");
});

test("a throwing Steam getter and a failed navigation are isolated without repeating the call", () => {
  let count = 0;
  const navigation = {
    get NavigateToExternalWeb() { throw Error("changed shape"); },
    Navigate() { count++; throw Error("navigation failed"); },
  };
  const cleanup = installNativeStoreLinkPatch({}, navigation);
  assert.throws(() => navigation.Navigate("/library"), /navigation failed/);
  assert.equal(count, 1);
  cleanup();
});

test("a reused creation ID cannot overwrite an unrelated entry", async () => {
  const host = fixture();
  const apps = host.SteamClient.Apps;
  const unrelated = apps.AddShortcut("Other", "/bin/other", "/", "--original");
  apps.AddShortcut = () => unrelated;
  await assert.rejects(prepare(host, game, true), /existing shortcut/);
  assert.equal(host.appStore.GetAppOverviewByAppID(unrelated).strShortcutLaunchOptions, "--original");
});

test("bulk sync rechecks shortcuts added by another tool after the initial scan", async () => {
  const host = fixture();
  const scan = await scanHeroicShortcuts(host);
  const options = buildHeroicLaunchOptions(game) + " --custom";
  const id = host.SteamClient.Apps.AddShortcut("My game", "/usr/bin/flatpak", "/", options);
  const result = await resolveShortcut(host, game, { create: true, scan });
  assert.deepEqual(result, { shortcutId: id, created: false });
  assert.equal(host.appStore.allApps.length, 2);
  assert.equal(host.appStore.GetAppOverviewByAppID(id).strShortcutLaunchOptions, options);
});

test("unavailable Steam subsystems cannot strand navigation and install hooks", () => {
  const navigate = () => {};
  const install = () => {};
  const navigation = { Navigate: navigate };
  const manager = { InstallApp: install };
  const host = {
    SteamClient: {
      get URL() { throw Error("URL unavailable"); },
      get Installs() { throw Error("Installs unavailable"); },
    },
  };
  const removeLinks = installNativeStoreLinkPatch(host, navigation);
  const removeInstall = installNativeInstallWizardPatch(host, manager, () => {}, () => {});
  assert.notEqual(navigation.Navigate, navigate);
  assert.notEqual(manager.InstallApp, install);
  removeInstall();
  removeLinks();
  assert.equal(navigation.Navigate, navigate);
  assert.equal(manager.InstallApp, install);
});

test("shifting per-client data references keeps active patches intact and restores cleanly", () => {
  const clientA = { installed: true, display_status: 11 };
  const clientB = { installed: true, display_status: 11 };
  const app = {
    appid: 3001,
    app_type: 0x40000000,
    local_per_client_data: clientA,
    per_client_data: [clientA, clientB],
  };
  const host = {
    appStore: { GetAppOverviewByAppID: () => app },
  };
  const cleanup = installNativeCollectionPatch(host);
  const uninstalled = [{ ...game, installed: false }];
  const live = { "legendary:Test": 3001 };

  updateNativeLibraryRegistry(uninstalled, {}, live, true, host);
  assert.equal(clientA.installed, false);
  assert.equal(clientB.installed, false);
  assert.equal(clientB.display_status, 9);

  // Drop clientA so clientB shifts from index 1 -> 0.
  app.local_per_client_data = clientB;
  app.per_client_data = [clientB];
  updateNativeLibraryRegistry(uninstalled, {}, live, true, host);
  assert.equal(clientA.installed, true, "removed client is restored");
  assert.equal(clientB.installed, false, "retained client stays patched");
  assert.equal(clientB.display_status, 9);

  // Re-add clientA after clientB ([B, A]).
  app.per_client_data = [clientB, clientA];
  updateNativeLibraryRegistry(uninstalled, {}, live, true, host);
  assert.equal(clientA.installed, false);
  assert.equal(clientB.installed, false);

  cleanup();
  assert.equal(clientA.installed, true);
  assert.equal(clientB.installed, true);
  assert.equal(clientB.display_status, 11);
});

test("unrelated non-Steam shortcuts with conflicting or omitted launch options do not break scans", async () => {
  const host = fixture();
  const apps = host.SteamClient.Apps;
  const heroicId = apps.AddShortcut(
    "Sample",
    "/usr/bin/flatpak",
    "/usr/bin",
    buildHeroicLaunchOptions(game),
  );
  const otherConflict = apps.AddShortcut("RetroArch", "/usr/bin/retroarch", "/", "--legacy");
  host.appStore.GetAppOverviewByAppID(otherConflict).strLaunchOptions = "--current";
  const otherMissing = apps.AddShortcut("Browser", "/usr/bin/chromium", "/", "");
  delete host.appStore.GetAppOverviewByAppID(otherMissing).strShortcutLaunchOptions;

  const scan = await scanHeroicShortcuts(host);
  assert.equal(scan.complete, true);
  assert.deepEqual(scan.games, { "legendary:Test": heroicId });
});

test("late localGamesCollection hydrates for uninstalled-only shortcuts and handles ObservableSet-like apps", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = {
    appid: 3660842624,
    app_type: 0x40000000,
    local_per_client_data: { installed: true, display_status: 11 },
  };
  class ObservableSetLike {
    constructor(items) { this._set = new Set(items); }
    add(v) { this._set.add(v); return this; }
    has(v) { return this._set.has(v); }
    [Symbol.iterator]() { return this._set[Symbol.iterator](); }
  }
  class LocalCollection {
    id = "local-install";
    get visibleApps() { return [app]; }
    get apps() { return new ObservableSetLike([app.appid]); }
  }
  let localReady = false;
  const local = new LocalCollection();
  const host = {
    appStore: {
      GetAppOverviewByAppID: (id) => (id === app.appid ? app : null),
    },
    collectionStore: {
      allGamesCollection: { id: "all-games", visibleApps: [app] },
      get localGamesCollection() {
        if (!localReady) throw Error("booting");
        return local;
      },
    },
  };
  const cleanup = installNativeCollectionPatch(host);
  t.after(cleanup);
  updateNativeLibraryRegistry(
    [{ ...game, installed: false }],
    {},
    { "legendary:Test": app.appid },
    true,
    host,
  );
  localReady = true;
  t.mock.timers.tick(1200);
  assert.deepEqual(local.visibleApps, []);
  assert.equal(local.apps.has(app.appid), false);
});

test("store link reverse cleanup, inherited setters, silently ignored writes and throwing stores fail safely", () => {
  const originalNavigate = (url) => url;
  const sharedNav = { Navigate: originalNavigate };
  const host = {
    SteamUIStore: sharedNav,
    get appDetailsStore() { throw Error("booting"); },
    get appStore() { throw Error("booting"); },
  };
  const removeLinks = installNativeStoreLinkPatch(host, sharedNav);
  const removeDetails = installNativeAppDetailsPatch(host);
  assert.equal(indexSteamLibrary(host).ids.size, 0);
  removeDetails();
  removeLinks();
  assert.equal(sharedNav.Navigate, originalNavigate);

  // Silently ignored write must not report install handoff as available.
  const ignoredManager = {
    get InstallApp() { return originalNavigate; },
    set InstallApp(_v) { /* ignored */ },
  };
  const removeIgnored = installNativeInstallWizardPatch({}, ignoredManager, () => {}, () => {});
  assert.equal(ignoredManager.InstallApp, originalNavigate);
  removeIgnored();

  // Inherited setter must be restored via setter rather than delete.
  let stored = originalNavigate;
  const proto = {};
  Object.defineProperty(proto, "InstallApp", {
    configurable: true,
    get() { return stored; },
    set(v) { stored = v; },
  });
  const inheritedManager = Object.create(proto);
  const removeInherited = installNativeInstallWizardPatch({}, inheritedManager, () => {}, () => {});
  assert.notEqual(stored, originalNavigate);
  removeInherited();
  assert.equal(stored, originalNavigate);
});

test("install state reaches mounted library tiles through Steam's app map", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Shaped like Steam's plain overview: status getters read client data,
  // and MobX only sees which object the shallow map holds for an ID.
  class Overview {
    BHasObservables() { return false; }
    get most_available_per_client_data() { return this.per_client_data[0]; }
    get local_per_client_data() { return this.per_client_data.find((c) => c.clientid === "0"); }
    get display_status() { return this.most_available_per_client_data.display_status; }
    get installed() { return this.most_available_per_client_data.installed; }
  }
  const id = 3529948781;
  const steamOverview = () => Object.assign(new Overview(), {
    appid: id, app_type: 0x40000000, m_gameid: "15161014570983620608",
    per_client_data: [{ clientid: "0", display_status: 11, installed: true }],
  });
  const merges = [];
  class AppMap extends Map {
    merge(entries) {
      merges.push(entries.map(([appid]) => appid));
      for (const [appid, ov] of entries) this.set(appid, ov);
      return this;
    }
  }
  const map = new AppMap([[id, steamOverview()]]);
  const host = { appStore: { m_mapApps: map, GetAppOverviewByAppID: (appid) => map.get(appid) ?? null } };
  const cleanup = installNativeCollectionPatch(host);
  t.after(cleanup);
  const key = "legendary:Test";
  const sync = (installed, enabled = true) =>
    updateNativeLibraryRegistry([{ ...game, installed }], {}, { [key]: id }, enabled, host);
  const assertSteamValues = (ov) => {
    assert.ok(ov instanceof Overview);
    assert.equal(ov.app_type, 0x40000000);
    assert.equal(ov.display_status, 11);
    assert.equal(ov.installed, true);
    for (const prop of ["__dhiHeroicShortcut", "installed", "BIsShortcut", "GetGameID"])
      assert.equal(Object.hasOwn(ov, prop), false, prop);
  };

  const original = map.get(id);
  sync(false);
  assert.equal(map.get(id), original, "the map write waits until Steam is idle");
  t.mock.timers.tick(1);
  const uninstalled = map.get(id);
  assert.notEqual(uninstalled, original);
  assert.ok(uninstalled instanceof Overview);
  assert.equal(uninstalled.display_status, 9);
  assert.equal(uninstalled.installed, false);
  assert.equal(uninstalled.app_type, 1);
  assert.equal(uninstalled.GetGameID(), "15161014570983620608");
  assert.equal(original.app_type, 0x40000000, "the replaced object is restored");
  assert.equal(Object.hasOwn(original, "__dhiHeroicShortcut"), false);

  sync(false);
  t.mock.timers.tick(1);
  assert.equal(map.get(id), uninstalled, "an unchanged state keeps the same object");
  assert.equal(merges.length, 1);

  sync(true);
  t.mock.timers.tick(1);
  const installed = map.get(id);
  assert.notEqual(installed, uninstalled);
  assert.equal(installed.display_status, 11);
  assert.equal(installed.installed, true);

  // Steam tracks the active game by its object during Launching and Running.
  installed.per_client_data[0].display_status = 4;
  sync(false);
  t.mock.timers.tick(1);
  assert.equal(map.get(id), installed);
  installed.per_client_data[0].display_status = 11;

  // Steam replaced the object before the timer fired. Never put back the old one.
  sync(true);
  const fresh = steamOverview();
  map.set(id, fresh);
  t.mock.timers.tick(1);
  assert.equal(map.get(id), fresh);

  // An observable overview reports its own changes.
  fresh.BHasObservables = () => true;
  sync(false);
  t.mock.timers.tick(1);
  assert.equal(map.get(id), fresh);
  assert.equal(fresh.display_status, 9);
  delete fresh.BHasObservables;
  sync(true);
  sync(false);
  t.mock.timers.tick(1);
  assert.notEqual(map.get(id), fresh);

  // Turning injection off publishes Steam's own values, not the patched copy.
  sync(false, false);
  t.mock.timers.tick(1);
  assertSteamValues(map.get(id));

  // Unloading the plugin refreshes the tiles at once.
  sync(false);
  t.mock.timers.tick(1);
  assert.equal(map.get(id).display_status, 9);
  cleanup();
  assertSteamValues(map.get(id));
});

test("library tiles keep the patched object when Steam's app map is missing or refuses a write", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = { clientid: "0", display_status: 11, installed: true };
  const app = { appid: 101, app_type: 0x40000000, per_client_data: [client],
    local_per_client_data: client, BHasObservables: () => false };
  const map = new Map([[101, app]]);
  map.set = function (appid, value) {
    if (value !== app) throw new Error("frozen");
    return Map.prototype.set.call(this, appid, value);
  };
  for (const appStore of [{ GetAppOverviewByAppID: () => app },
                          { m_mapApps: map, GetAppOverviewByAppID: () => app }]) {
    const host = { appStore };
    const cleanup = installNativeCollectionPatch(host);
    updateNativeLibraryRegistry([{ ...game, installed: false }], {}, { "legendary:Test": 101 }, true, host);
    t.mock.timers.tick(1);
    assert.equal(map.get(101), app);
    assert.equal(client.display_status, 9, "the in-place patch stays");
    assert.equal(app.app_type, 1);
    cleanup();
    assert.equal(client.display_status, 11);
    assert.equal(app.app_type, 0x40000000);
  }
});
