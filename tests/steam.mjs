import test from "node:test";
import assert from "node:assert/strict";
import {
  applyShortcutArtwork,
  buildHeroicLaunchOptions,
  ensureHeroicShortcut,
  openHeroicLauncher,
  prepare,
  removeSteamShortcut,
  scanHeroicShortcuts,
} from "../src/steam.ts";
import { installInteropBridge, updateInteropMappings } from "../src/interop.ts";
import {
  getHeroicGameByShortcutId,
  installNativeAppDetailsPatch,
  installNativeCollectionPatch,
  installNativeInstallWizardPatch,
  installNativeStoreLinkPatch,
  updateNativeLibraryRegistry,
} from "../src/nativeSteam.ts";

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

test("Option A shortcut helper sets --no-gui only when installed and supports safe removal", async () => {
  const h = fixture();
  const uninstalled = { ...game, id: "Uninst", installed: false };
  assert.doesNotMatch(buildHeroicLaunchOptions(uninstalled), /--no-gui/);
  assert.match(buildHeroicLaunchOptions(game), /--no-gui/);

  const res1 = await ensureHeroicShortcut(h, uninstalled, null, { allowUninstalled: true });
  assert.equal(res1.created, true);
  assert.equal(h.appStore.allApps.length, 2);
  // Verify unquoted exe path so Steam does not double-quote shortcuts.vdf
  assert.equal(h.appStore.GetAppOverviewByAppID(res1.shortcutId).strShortcutExe, "/usr/bin/flatpak");

  // Reusing existing shortcut updates launch options when installed state flips
  const res2 = await ensureHeroicShortcut(h, { ...uninstalled, installed: true }, res1.shortcutId, {
    allowUninstalled: true,
    updateLaunchOptions: true,
  });
  assert.equal(res2.created, false);
  assert.equal(res2.shortcutId, res1.shortcutId);

  assert.equal(removeSteamShortcut(h, res1.shortcutId), true);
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
  const cleanupWizard = installNativeInstallWizardPatch(mockHost);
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
  assert.equal(heroicInstalled.shortcut_override_appid, 526870);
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

  // Clicking Steam's native Install/Uninstall button on Heroic games hands off to Heroic!
  mockHost.SteamClient.Installs.OpenInstallWizard([2002]);
  mockHost.SteamClient.Installs.OpenUninstallWizard([2001], false);
  assert.deepEqual(runCalls, [["2002", "", -1, 200], ["2001", "", -1, 200]]);
  assert.equal(wizardCalls.length, 0);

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
