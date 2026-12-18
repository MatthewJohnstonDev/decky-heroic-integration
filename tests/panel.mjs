// Exercise the shipped ZIP bundle (QAM + full-screen library + match modal + interop bridge).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import React from "react";
import jsx from "react/jsx-runtime";
import { act, create } from "react-test-renderer";

const games = Array.from({ length: 1000 }, (_, i) => ({
  key: "legendary:" + i,
  title: "Game " + (i + 1),
  runner: "legendary",
  store: "Epic",
  installed: true,
  id: String(i),
  modified: 1,
}));
games.push(
  {
    key: "gog:123",
    title: "Café Racer",
    store: "GOG",
    developer: "Élan Studios",
    runner: "gog",
    id: "123",
    installed: false,
    modified: 1,
  },
  {
    key: "nile:123",
    title: "Café Racer",
    store: "Amazon",
    runner: "nile",
    id: "123",
    installed: true,
    modified: 1,
  },
);

const runs = [];
const notices = [];
const writes = [];
const installState = {runners: ["gog"], installed: {}, queued: []};
const plan = {
  token: "plan-1", folder: "Test", download: 104857600, disk: 209715200, language: "en-US",
  drives: [
    {id: "internal", name: "Internal storage", path: "/home/deck/Games/Heroic", free: 1073741824},
    {id: "card", name: "SD", path: "/run/media/deck/SD/Games/Heroic", free: 1073741824},
    {id: "full", name: "Full", path: "/run/media/deck/Full", free: 1024},
  ],
};
let download, planError;
const starts = [], uninstalls = [];
const installManager = {
  InstallApp() { throw Error("Should not reach Steam install wizard"); },
  ResetInstallState() {},
  CancelRequestedInstall() {},
};
const pages = [];
const routes = new Map();
const routePatches = new Map();
const modals = [];
const allApps = [{ appid: 1, app_type: 1 }];
const appDetails = new Map();

const mappings = {
  "nile:123": {
    heroicKey: "nile:123",
    steamAppId: 1145360,
    matchSource: "auto",
    confidence: 0.94,
    steamTitle: "Café Racer",
    shortcutId: null,
    candidates: [
      { steamAppId: 1145360, title: "Café Racer", score: 0.94 },
      { steamAppId: 222222, title: "Café Racer Remastered", score: 0.72, warnings: ["Edition/variant differs (remastered)"] },
    ],
    updatedAt: 1,
  },
};

const metadataByAppId = {
  1145360: {
    steamAppId: 1145360,
    title: "Café Racer",
    shortDescription: "High-speed arcade racing.",
    developers: ["Indie Studio"],
    genres: ["Racing"],
    reviews: { scoreDesc: "Very Positive", total: 500, positive: 460, percent: 92 },
    deckCompat: { category: 3, label: "Verified", checks: [{ text: "Works with default Steam Deck controls", passed: true, locToken: "#SteamDeckVerified_TestResult_DefaultControllerConfigFullyFunctional", displayType: 4 }] },
    protonDb: { tier: "Platinum", total: 80 },
    provenanceNote: "Metadata, reviews, and compatibility reflect the Steam release and may differ from your Epic, GOG, or Amazon build.",
  },
  222222: {
    steamAppId: 222222,
    title: "Café Racer Remastered",
    shortDescription: "Remastered edition.",
    developers: ["Indie Studio"],
    genres: ["Racing"],
    provenanceNote: "Metadata, reviews, and compatibility reflect the Steam release and may differ from your Epic, GOG, or Amazon build.",
  },
};

let libraryGate, matchGate;
let libraryCalls = 0;
let settings = {
  autoMatchOnView: true,
  autoApplyArtwork: true,
  injectIntoNativeLibrary: true,
  cardsPerRow: 4,
  defaultTab: "all",
  showHeroicArtFallback: true,
};

globalThis.window = {
  __DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit: {
    connect: (version) => ({
      _version: version,
      useQuickAccessVisible: () => true,
      toaster: { toast({body}) { notices.push(body); } },
      routerHook: {
        addRoute(path, component) {
          routes.set(path, component);
        },
        removeRoute(path) {
          routes.delete(path);
        },
        addPatch(path, patch) {
          routePatches.set(path, patch);
          return patch;
        },
        removePatch(path) {
          routePatches.delete(path);
        },
      },
      callable: (key) => async (...args) => {
        switch (key) {
          case "library":
            libraryCalls++;
            if (libraryGate) await libraryGate;
            return {
              games: structuredClone(games),
              warnings: [],
              capabilities: {
                installMode: "flatpak",
                flatpakDetected: true,
                nativeDetected: false,
                cacheDirectory: "/mock/store_cache",
                stores: { Epic: { available: true, modified: 1 }, GOG: { available: true, modified: 1 }, Amazon: { available: true, modified: 1 } },
                capabilities: { readLibrary: true, launchViaSteamShortcut: true, installControl: "heroic-handoff", uninstallControl: "heroic-handoff", downloadProgress: false },
              },
              mappings: structuredClone(mappings),
              metadataSummaries: { "1145360": structuredClone(metadataByAppId[1145360]) },
            };
          case "get_settings":
            return structuredClone(settings);
          case "save_settings":
            settings = { ...settings, ...args[0] };
            return structuredClone(settings);
          case "record_shortcut_mapping": {
            const [heroicKey, shortcutId, managed] = args;
            const previous = mappings[heroicKey];
            mappings[heroicKey] = {
              ...(mappings[heroicKey] || {
                heroicKey,
                steamAppId: null,
                matchSource: "unresolved",
                confidence: 0,
                steamTitle: null,
                candidates: [],
                updatedAt: 1,
              }),
              shortcutId,
              managedByPlugin: managed ?? (previous?.shortcutId === shortcutId && previous?.managedByPlugin === true),
            };
            return structuredClone(mappings[heroicKey]);
          }
          case "sync_shortcut_mappings":
            for (const [key, id] of Object.entries(args[0])) {
              if (mappings[key]?.shortcutId !== id)
                mappings[key] = { ...mappings[key], heroicKey: key, shortcutId: id, managedByPlugin: false };
            }
            return Object.keys(args[0] || {}).length;
          case "get_game_metadata": {
            const [heroicKey] = args;
            const m = mappings[heroicKey] || null;
            const meta = m?.steamAppId ? metadataByAppId[m.steamAppId] || null : null;
            return {
              game: games.find((g) => g.key === heroicKey) || null,
              mapping: m ? structuredClone(m) : null,
              metadata: meta ? structuredClone(meta) : null,
              offline: false,
            };
          }
          case "search_steam_candidates":
            return {
              candidates: [
                { steamAppId: 222222, title: "Café Racer Remastered", score: 0.91 },
              ],
              offline: false,
            };
          case "set_manual_match": {
            const [heroicKey, steamAppId, steamTitle] = args;
            mappings[heroicKey] = {
              ...(mappings[heroicKey] || { heroicKey, shortcutId: null, candidates: [] }),
              steamAppId,
              steamTitle,
              matchSource: steamAppId ? "manual" : "manual_unmatched",
              confidence: steamAppId ? 1 : 0,
              updatedAt: 2,
            };
            return {
              mapping: structuredClone(mappings[heroicKey]),
              metadata: steamAppId ? structuredClone(metadataByAppId[steamAppId] || null) : null,
              offline: false,
            };
          }
          case "get_artwork_data":
            return { grid: null, hero: null, logo: null };
          case "match_game": {
            if (matchGate) await matchGate;
            const [heroicKey] = args;
            if (freshMatches.has(heroicKey)) mappings[heroicKey] = structuredClone(freshMatches.get(heroicKey));
            const m = mappings[heroicKey] || null;
            const meta = m?.steamAppId ? metadataByAppId[m.steamAppId] || null : null;
            return { mapping: m, candidates: m?.candidates || [], metadata: meta, offline: false, error: null };
          }
          case "match_batch": {
            const [keys] = args;
            const outMappings = {};
            const outSummaries = {};
            for (const k of keys || []) {
              if (mappings[k]) {
                outMappings[k] = structuredClone(mappings[k]);
                const aid = mappings[k].steamAppId;
                if (aid && metadataByAppId[aid]) outSummaries[String(aid)] = structuredClone(metadataByAppId[aid]);
              }
            }
            return { matched: Object.keys(outMappings).length, ambiguous: 0, failed: 0, mappings: outMappings, metadataSummaries: outSummaries };
          }
          case "installation_state": return structuredClone(installState);
          case "prepare_install": return planError ? {error: planError} : structuredClone(plan);
          case "start_install":
            starts.push(args);
            download = { id: args[1], title: "Café Racer", key: args[0], percent: 0, speed: 0,
              status: "running", download: plan.download, path: "/test", message: "" };
            return {job: structuredClone(download)};
          case "prepare_uninstall": return planError ? {error: planError}
            : {token: "remove-1", path: "/run/media/deck/SD/Games/Heroic/Test", missing: false};
          case "start_uninstall":
            uninstalls.push(args);
            download = { id: args[1], title: "Café Racer", key: args[0], action: "uninstall", percent: 0,
              speed: 0, status: "running", download: 0, path: "/test", message: "" };
            return {job: structuredClone(download)};
          case "download_status": return structuredClone(download);
          case "dismiss_download":
            if (args[0] !== download?.id || ["running", "cancelling"].includes(download.status)) return false;
            download = null;
            return true;
          case "cancel_install":
            assert.equal(args[0], download.id);
            download.status = "cancelled";
            download.message = "Download cancelled.";
            return structuredClone(download);
          case "clear_metadata_cache":
            return { ok: true };
          case "log_diagnostic":
            return { ok: true };
          default:
            throw new Error("Unexpected RPC: " + key);
        }
      },
    }),
  },
  appStore: {
    allApps,
    GetAppOverviewByAppID: (id) => allApps.find((a) => a.appid === id),
  },
  SteamClient: {
    Apps: {
      RegisterForAppDetails(id, cb) {
        cb(appDetails.get(id));
        return { unregister() {} };
      },
      AddShortcut(name, exe, dir, opts) {
        assert.equal(name, "Café Racer");
        assert.match(opts, /appName=123&runner=nile/);
        appDetails.set(1234, { strShortcutExe: exe, strShortcutLaunchOptions: opts });
        allApps.push({ appid: 1234, app_type: 0x40000000 });
        return 1234;
      },
      SetShortcutName() {},
      SetShortcutLaunchOptions(id, options) {
        writes.push([id, options]);
        const details = appDetails.get(id);
        if (details) {
          const field = "strLaunchOptions" in details ? "strLaunchOptions" : "strShortcutLaunchOptions";
          details[field] = options;
        }
      },
      SetCustomArtworkForApp() {},
      RunGame(...args) {
        runs.push(args);
      },
    },
  },
};

class InfoPanel extends React.Component {
  render() {
    // MobX replaces the prototype method with a locked instance method.
    Object.defineProperty(this, "render", {
      value: () => React.createElement("article", this.props),
    });
    return this.render();
  }
}
const urls = {
  BuildStoreAppURL(id, source) { return [id, source]; },
  BuildStoreAppDlcURL() {},
};
globalThis.DFL = {
  createReactTreePatcher([step], handler) {
    return (_, tree) => {
      const node = step(tree);
      if (node) globalThis.DFL.afterPatch(node, "type", handler);
      return tree;
    };
  },
  findModuleExport: (predicate) => [urls, InfoPanel, installManager].find(predicate),
  ButtonItem: "button",
  DialogButton: "button",
  DialogButtonPrimary: "button",
  DialogFooter: "footer",
  DialogHeader: "header",
  DialogBody: "div",
  ModalRoot: "div",
  Focusable: "div",
  PanelSection: "section",
  PanelSectionRow: "row",
  DropdownItem: "select",
  TextField: "input",
  ToggleField: "input",
  afterPatch(obj, prop, handler) {
    const orig = obj[prop];
    obj[prop] = function (...args) {
      return handler(args, orig.apply(this, args));
    };
    return { unpatch() { obj[prop] = orig; } };
  },
  findInReactTree(node, filter) {
    if (!node || typeof node !== "object") return null;
    if (filter(node)) return node;
    const kids = node.props?.children;
    if (Array.isArray(kids)) {
      for (const k of kids) {
        const hit = globalThis.DFL.findInReactTree(k, filter);
        if (hit) return hit;
      }
    } else if (kids && typeof kids === "object") {
      return globalThis.DFL.findInReactTree(kids, filter);
    }
    return null;
  },
  showModal: (el) => {
    modals.push(el);
    return { Close() {} };
  },
  Navigation: {
    Navigate: (path) => pages.push(path),
    NavigateBack: () => pages.push("BACK"),
    CloseSideMenus() {},
  },
};
globalThis.SP_JSX = jsx;
globalThis.SP_REACT = React;

const bundleInfo = JSON.parse(
  execFileSync("python3", [
    "-c",
    `import json, zipfile
with zipfile.ZipFile("build/decky-heroic-integration.zip") as z:
 assert z.testzip() is None
 names = z.namelist()
 js = z.read("decky-heroic-integration/dist/index.js").decode()
 print(json.dumps({"names": names, "js": js}))`,
  ]).toString(),
);

test("release ZIP includes py_modules and compiled dist/index.js", () => {
  for (const required of [
    "decky-heroic-integration/plugin.json",
    "decky-heroic-integration/main.py",
    "decky-heroic-integration/dist/index.js",
    "decky-heroic-integration/py_modules/heroic.py",
    "decky-heroic-integration/py_modules/downloads.py",
    "decky-heroic-integration/py_modules/installers.py",
    "decky-heroic-integration/py_modules/matcher.py",
    "decky-heroic-integration/py_modules/metadata.py",
    "decky-heroic-integration/py_modules/storage.py",
  ]) {
    assert.ok(bundleInfo.names.includes(required), `Missing ${required} in ZIP`);
  }
});

const plugin = (
  await import(
    "data:text/javascript;base64," + Buffer.from(bundleInfo.js).toString("base64")
  )
).default;

const text = (n) =>
  typeof n === "string" ? n : (n.children || []).map(text).join("");

async function mountElement(t, element) {
  let ui;
  await act(async () => {
    ui = create(element);
  });
  t.after(() => ui.unmount());
  const buttons = () => ui.root.findAllByType("button");
  return {
    root: ui.root,
    unmount: () => act(() => ui.unmount()),
    labels: () => buttons().map(text),
    click: (label) =>
      act(async () => {
        const b = buttons().find((n) => text(n).startsWith(label));
        assert.ok(b, `Button not found: ${label}`);
        assert.ok(!b.props.disabled, `Button disabled: ${label}`);
        await b.props.onClick();
      }),
  search: (value) =>
    act(() => {
      const inputs = ui.root.findAllByType("input");
      const searchInput = inputs.find((n) => n.props.placeholder || n.props["aria-label"]?.includes("Search") || n.props["aria-label"]?.includes("Filter")) || inputs[0];
      searchInput.props.onChange({ target: { value } });
    }),
    choose: (label, data) =>
      act(() => ui.root.findByProps({ label }).props.onChange({ data })),
    content: () => text(ui.root),
  };
}

const initialMappings = structuredClone(mappings);
const initialSettings = structuredClone(settings);
const freshMatches = new Map();
test.beforeEach(() => {
  freshMatches.clear();
  starts.length = uninstalls.length = modals.length = notices.length = 0;
  planError = download = null;
  installState.runners = ["gog"];
  installState.queued = [];
  installState.installed = {};
  settings = structuredClone(initialSettings);
  for (const key of Object.keys(mappings)) delete mappings[key];
  Object.assign(mappings, structuredClone(initialMappings));
  allApps.splice(1);
  appDetails.clear();
  runs.length = writes.length = libraryCalls = 0;
  libraryGate = matchGate = undefined;
});

function addAmazonShortcut(id = 1234) {
  const app = { appid: id, app_type: 0x40000000 };
  allApps.push(app);
  appDetails.set(id, {
    unAppID: id,
    strShortcutExe: "/usr/bin/flatpak",
    strLaunchOptions: 'run com.heroicgameslauncher.hgl --no-gui "heroic://launch?appName=123&runner=nile"',
  });
  return app;
}

test("controller return after sign-in resumes only the current Heroic shortcut without relaunching", async (t) => {
  const id = 3529948781;
  const app = addAmazonShortcut(id);
  app.local_per_client_data = {display_status: 4, installed: true};
  const events = [];
  window.SteamUIStore = {
    MainRunningAppID: id,
    NavigateToRunningApp(replace) { events.push(["resume", this.MainRunningAppID, replace]); },
  };
  t.mock.method(DFL.Navigation, "CloseSideMenus", () => events.push("close"));
  const def = plugin();
  t.after(() => {
    def.onDismount();
    delete window.SteamUIStore;
  });
  const panel = await mountElement(t, def.content);
  assert.equal(panel.labels()[0], "Return to Café Racer");
  const navigationCount = pages.length;
  await panel.click("Return to Café Racer");
  assert.deepEqual(events, [["resume", id, true], "close"]);
  assert.deepEqual(runs, []);
  assert.equal(pages.length, navigationCount);
  assert.equal(app.local_per_client_data.display_status, 4);
  // A native game became active while Quick Access was open.
  window.SteamUIStore.MainRunningAppID = 1145360;
  await panel.click("Return to Café Racer");
  assert.equal(events.length, 2);
  assert.ok(!panel.labels().some(label => label.startsWith("Return to ")));
});

test("large library, numeric sorting, pagination and return to results", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount?.());
  const ui = await mountElement(t, def.content);
  assert.match(ui.content(), /1–8 of 1002/);
  await ui.choose("Store", "Epic");
  await ui.click("Next page");
  assert.ok(ui.labels().some((s) => s.startsWith("Game 9Epic")));
  await ui.click("Game 10Epic");
  await ui.click("Back to library");
  assert.match(ui.content(), /9–16 of 1000/);
  await ui.choose("Sort", "Z–A");
  assert.match(ui.content(), /1–8 of 1000/);
  assert.ok(ui.labels().some((s) => s.startsWith("Game 1000Epic")));
  assert.equal(allApps.length, 1);
});

test("accent-insensitive search, combined filters, reset and uninstalled game", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount?.());
  const ui = await mountElement(t, def.content);
  await ui.search("racer cafe");
  assert.match(ui.content(), /1–2 of 2 games/);
  await ui.choose("Store", "GOG");
  await ui.choose("Show", "Installed");
  assert.match(ui.content(), /No games match/);
  await ui.choose("Show", "Not installed");
  await ui.click("Café Racer");
  assert.ok(!ui.labels().includes("Find Steam shortcut"));
  await ui.click("Back to library");
  await ui.click("Reset filters");
  assert.match(ui.content(), /1–8 of 1002/);
});

test("selected Amazon copy opens and launches via shortcut, populates interop bridge, then blocks stale launch", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount?.());
  const ui = await mountElement(t, def.content);
  await ui.click("Open Heroic Library");
  assert.equal(pages.at(-1), "/heroic-library");

  await ui.search("cafe");
  await ui.click("Café RacerAmazon");
  await ui.click("Find Steam shortcut");
  await ui.click("Add non-Steam shortcut");
  await ui.click("Open Steam game page");
  await ui.click("Play through Heroic");
  assert.equal(pages.at(-1), "/library/app/1234");
  assert.deepEqual(runs, [["1234", "", -1, 200]]);

  // Interop bridge should now resolve shortcut 1234 -> Steam AppID 1145360!
  assert.equal(globalThis.window.__HEROIC_INTEGRATION__.getSteamAppIdForShortcut(1234), 1145360);

  games.at(-1).installed = false;
  await ui.click("Play through Heroic");
  assert.match(ui.content(), /Installation changed/);
  assert.equal(runs.length, 1);
  assert.equal(allApps.length, 2);
  assert.equal(mappings["nile:123"].managedByPlugin, true);
  games.at(-1).installed = true;
});

test("full-screen Heroic Library route renders tabs, details provenance, and manual match modal", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount?.());
  const RouteComponent = routes.get("/heroic-library");
  assert.ok(RouteComponent, "Expected /heroic-library route to be registered");

  const ui = await mountElement(t, React.createElement(RouteComponent));
  assert.match(ui.content(), /Heroic Library/);
  assert.match(ui.content(), /1001 installed/);

  await ui.click("Not Installed");
  assert.match(ui.content(), /Showing 1 of 1 games/);
  await ui.click("All (1002)");
  await ui.search("racer elan gog");
  assert.match(ui.content(), /Showing 1 of 1 games/);
  await ui.search("racer elan amazon");
  assert.equal(ui.root.findAllByProps({className: "dhi-card"}).length, 0);
  await ui.search("cafe");
  await ui.click("Amazon");
  assert.match(ui.content(), /Showing 1 of 1 games/);

  // Open game details card
  const card = ui.root.find((n) => n.props.className === "dhi-card");
  await act(async () => {
    card.props.onClick();
  });
  assert.match(ui.content(), /Steam Catalogue Metadata/);
  assert.match(ui.content(), /may differ from your Epic, GOG, or Amazon build/);
  assert.match(ui.content(), /ProtonDB: Platinum/);
  assert.match(ui.content(), /Steam Deck \(Steam release\): Verified/);

  // Open manual Steam match modal and pick override
  modals.length = 0;
  await ui.click("Change Steam Match");
  assert.equal(modals.length, 1);
  const modalUi = await mountElement(t, modals[0]);
  await modalUi.click("Search");
  await modalUi.click("Café Racer Remastered");
  assert.equal(mappings["nile:123"].matchSource, "manual");
  assert.equal(mappings["nile:123"].steamAppId, 222222);
});

test("Native Game Info and existing companion widgets receive matched data without an extra row", async (t) => {
  addAmazonShortcut();
  const original = InfoPanel.prototype.render;
  const originalURL = urls.BuildStoreAppURL;
  Object.assign(mappings["nile:123"], { shortcutId: 1234, steamAppId: 1145360 });
  // An older on-disk summary may have labels only. The metadata RPC supplies tokens.
  const tokens = metadataByAppId[1145360].deckCompat.checks;
  metadataByAppId[1145360].deckCompat.checks = [{text: "Legacy label", passed: true}];
  const def = plugin();
  t.after(() => {
    metadataByAppId[1145360].deckCompat.checks = tokens;
    def.onDismount();
    assert.equal(InfoPanel.prototype.render, original);
    assert.equal(urls.BuildStoreAppURL, originalURL);
  });
  await mountElement(t, def.content);
  metadataByAppId[1145360].deckCompat.checks = tokens;
  metadataByAppId[1145360].deckCompat.platforms = {
    machine: { category: 3, checks: [{displayType: 4, locToken: "#SteamMachine_TestResult_ControllerGlyphsMatchDevice"}] },
    steamOS: { category: 2, checks: [{displayType: 3, locToken: "#SteamOS_TestResult_GameStartupFunctional"}] },
    frame: { category: 1, checks: [{displayType: 2, locToken: "#SteamFrame_TestResult_SteamOSDoesNotSupport"}] },
  };
  const details = Object.freeze({ unAppID: 1234, vecDeckCompatTestResults: [] });
  const props = { bFastRender: false, details, overview: { appid: 1234 } };
  function ProtonMedal({ appId }) { return React.createElement("span", null, appId); }
  function gamePage(input) {
    const render = () => React.createElement("main", null, [
      React.createElement(ProtonMedal, {key: "medal"}),
      React.createElement("div", { key: "hltb", id: "hltb-for-deck", appId: input.overview.appid }, "HLTB"),
      React.createElement("section", { key: "nav", navRef: {} },
        React.createElement(InfoPanel, input)),
    ]);
    const route = { renderFunc: () => ({ props: { children: { type: render, props: input } } }) };
    routePatches.get("/library/app/:appid")(route);
    return route.renderFunc().props.children.type();
  }
  const ui = await mountElement(t, gamePage(props));
  await act(() => ui.root.findByType(InfoPanel).instance.forceUpdate());
  assert.match(ui.content(), /HLTB/);
  assert.doesNotMatch(ui.content(), /via Heroic|Heroic details/);
  assert.equal(ui.root.findByType("main").children.length, 3);
  assert.equal(ui.root.findByType(ProtonMedal).props.appId, "1145360");
  assert.equal(ui.root.findByProps({id: "hltb-for-deck"}).props.appId, 1145360);
  const body = ui.root.findByType("article").props;
  assert.equal(body.overview, props.overview);
  assert.equal(body.details.unAppID, 1234);
  assert.deepEqual(body.details.vecDeckCompatTestResults, [{
    test_result: 4,
    test_loc_token: "#SteamDeckVerified_TestResult_DefaultControllerConfigFullyFunctional",
  }]);
  for (const [device, platform] of [["SteamMachine", "machine"], ["SteamOS", "steamOS"], ["SteamFrame", "frame"]]) {
    const field = "vec" + device + "CompatTestResults";
    const check = metadataByAppId[1145360].deckCompat.platforms[platform].checks[0];
    assert.deepEqual(body.details[field], [{ test_result: check.displayType, test_loc_token: check.locToken }]);
    assert.equal(details[field], undefined);
  }
  assert.deepEqual(details.vecDeckCompatTestResults, []);
  assert.deepEqual(urls.BuildStoreAppURL(1234, "primarylinks"), [1145360, "primarylinks"]);
  assert.deepEqual(urls.BuildStoreAppURL(1, "primarylinks"), [1, "primarylinks"]);
  {
    const other = await mountElement(t, gamePage({ ...props, overview: { appid: 1 } }));
    assert.doesNotMatch(other.content(), /via Heroic/);
    assert.equal(other.root.findByType("article").props.details, details);
  }
});

test("native Install opens the verified shortcut only on explicit fallback and tracks Heroic completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = 4141800709;
  const key = "gog:123";
  const gameId = ((BigInt(id) << 32n) | 0x02000000n).toString();
  const app = { appid: id, app_type: 0x40000000, local_per_client_data: {},
    m_gameid: gameId,
    BIsModOrShortcut() { return this.app_type === 0x40000000; },
    GetGameID() { return this.BIsModOrShortcut() ? this.m_gameid : String(this.appid); },
  };
  allApps.push(app);
  const opts = 'run com.heroicgameslauncher.hgl "heroic://launch?appName=123&runner=gog"';
  appDetails.set(id, {strShortcutExe: "/usr/bin/flatpak", strShortcutLaunchOptions: opts});
  mappings[key] = { heroicKey: key, shortcutId: id, managedByPlugin: true, steamAppId: 1145360 };
  const orig = installManager.InstallApp;
  const def = plugin();
  t.after(() => {
    def.onDismount();
    assert.equal(installManager.InstallApp, orig);
    allApps.pop();
    appDetails.delete(id);
    delete mappings[key];
  });
  await mountElement(t, def.content);
  const before = runs.length;
  writes.length = 0;
  assert.equal(app.local_per_client_data.display_status, 9);
  await act(async () => {
    installManager.InstallApp(id, "local");
    installManager.InstallApp(id, "local");
  });
  assert.equal(modals.length, 1);
  assert.equal(runs.length, before);
  planError = "This title needs another launcher.";
  const dialog = await mountElement(t, modals[0]);
  assert.match(dialog.content(), /another launcher/);
  await dialog.click("Open Heroic instead");
  assert.deepEqual(runs.slice(before), [[gameId, "", -1, 200]]);
  installState.queued = [key];
  installState.installed[key] = { installSizeBytes: 4096, installSize: "4 KB" };
  await act(async () => installManager.InstallApp(id, "local"));
  assert.equal(runs.length, before + 1);
  assert.equal(app.installed, false);
  installState.queued = [];
  await act(async () => t.mock.timers.tick(4000));
  assert.equal(app.installed, true);
  assert.equal(app.local_per_client_data.display_status, 11);
  assert.equal(app.size_on_disk, 4096);
  assert.deepEqual(writes, [[id, opts.replace(' "heroic:', ' --no-gui "heroic:')]]);
  assert.match(notices.at(-1), /Ready to play/);
  await act(async () => installManager.InstallApp(id, "local"));
  assert.equal(runs.length, before + 1);
  delete installState.installed[key];
  appDetails.get(id).strShortcutLaunchOptions = opts.replace("runner=gog", "runner=nile");
  await act(async () => installManager.InstallApp(id, "local"));
  assert.equal(runs.length, before + 1);
  assert.equal(writes.length, 1);
});

function addInstallShortcut(runner) {
  const id = runner === "gog" ? 3141800709 : 3141800710;
  const key = `${runner}:123`;
  const app = {
    appid: id, app_type: 0x40000000, local_per_client_data: {},
    m_gameid: ((BigInt(id) << 32n) | 0x02000000n).toString(),
    GetGameID() { return this.app_type === 0x40000000 ? this.m_gameid : String(this.appid); },
  };
  allApps.push(app);
  appDetails.set(id, {
    strShortcutExe: "/usr/bin/flatpak",
    strLaunchOptions: `run com.heroicgameslauncher.hgl "heroic://launch?appName=123&runner=${runner}"`,
  });
  mappings[key] = {...mappings[key], heroicKey: key, shortcutId: id, managedByPlugin: true};
  return app;
}

for (const [runner, store, otherRunner] of [["gog", "GOG", "nile"], ["nile", "Amazon", "gog"]]) {
  test(`${store} Install → reload → Play targets only that store's copy`, async (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const key = `${runner}:123`;
    const amazon = games.find(g => g.key === "nile:123");
    const gog = games.find(g => g.key === "gog:123");
    amazon.installed = false;
    installState.runners = ["gog", "nile"];
    const app = addInstallShortcut(runner);
    const other = addInstallShortcut(otherRunner);
    const untouched = structuredClone(appDetails.get(other.appid));
    let def = plugin();
    t.after(() => {
      def.onDismount();
      amazon.installed = true;
      gog.installed = false;
    });
    await mountElement(t, def.content);
    await act(async () => installManager.InstallApp(app.appid));
    const dialog = await mountElement(t, modals[0]);
    assert.ok(dialog.content().includes(`${store} · Windows base game`));
    await dialog.click("Install");
    assert.deepEqual(starts, [[key, "plan-1", "internal"]]);
    assert.deepEqual(runs, []);
    assert.equal(app.local_per_client_data.display_status, 9);

    installState.installed[key] = {installSizeBytes: plan.disk};
    games.find(g => g.key === key).installed = true;
    Object.assign(download, {status: "done", message: "Ready to play."});
    await act(async () => t.mock.timers.tick(1000));
    assert.equal(app.local_per_client_data.display_status, 11);
    assert.equal(other.local_per_client_data.display_status, 9);
    assert.deepEqual(writes, [[app.appid,
      `run com.heroicgameslauncher.hgl --no-gui "heroic://launch?appName=123&runner=${runner}"`]]);
    assert.deepEqual(appDetails.get(other.appid), untouched);

    def.onDismount();
    def = plugin();
    const panel = await mountElement(t, def.content);
    await panel.search("cafe");
    await panel.choose("Store", store);
    await panel.click("Café Racer");
    await panel.click("Find Steam shortcut");
    await panel.click("Play through Heroic");
    assert.deepEqual(runs, [[app.m_gameid, "", -1, 200]]);
    assert.equal(allApps.length, 3);
    assert.equal(writes.length, 1);
  });
}

test("reloading after a missed completion reconciles launch options and dismissal survives reload", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const app = addInstallShortcut("gog");
  const gog = games.find(g => g.key === "gog:123");
  let def = plugin();
  t.after(() => { def.onDismount(); gog.installed = false; });
  await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  const dialog = await mountElement(t, modals[0]);
  await dialog.click("Install");
  def.onDismount();
  installState.installed[gog.key] = {installSizeBytes: plan.disk};
  gog.installed = true;
  Object.assign(download, {status: "done", message: "Ready to play."});
  def = plugin();
  const panel = await mountElement(t, def.content);
  assert.equal(app.installed, true);
  assert.match(appDetails.get(app.appid).strLaunchOptions, /--no-gui/);
  assert.equal(writes.length, 1);
  assert.equal(notices.length, 0, "do not toast an old job");
  await panel.click("Dismiss");
  await act(async () => t.mock.timers.tick(1));
  assert.equal(download, null);
  assert.doesNotMatch(panel.content(), /Ready to play/);
  def.onDismount();
  def = plugin();
  const reloaded = await mountElement(t, def.content);
  assert.doesNotMatch(reloaded.content(), /Ready to play/);
  assert.equal(writes.length, 1);
});

test("a finished install stops rescanning when a shortcut never returns its details", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const apps = window.SteamClient.Apps;
  const inspect = apps.RegisterForAppDetails;
  const gog = games.find(g => g.key === "gog:123");
  const app = addInstallShortcut("gog");
  const silent = 4321;
  allApps.push({ appid: silent, app_type: 0x40000000 });
  apps.RegisterForAppDetails = (id, cb) =>
    id === silent ? { unregister() {} } : inspect(id, cb);
  gog.installed = true;
  installState.installed[gog.key] = {installSizeBytes: plan.disk};
  download = { id: "done-1", title: gog.title, key: gog.key, percent: 100, speed: 0,
    status: "done", download: plan.download, path: "/test", message: "Ready to play." };
  const def = plugin();
  t.after(() => {
    def.onDismount();
    apps.RegisterForAppDetails = inspect;
    gog.installed = false;
  });
  const advance = async (seconds) => {
    for (let i = 0; i < seconds * 2; i++) {
      t.mock.timers.tick(500);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await advance(60);
  const settled = libraryCalls;
  assert.ok(settled > 1, "an incomplete scan is retried");
  assert.match(appDetails.get(app.appid).strLaunchOptions, /--no-gui/);
  await advance(120);
  assert.equal(libraryCalls, settled, "retries must stop while the finished job is still shown");
  assert.equal(writes.length, 1);
});

test("installer releases a missing or rejected close promise and ignores stale close events", async (t) => {
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => def.onDismount());
  await mountElement(t, def.content);
  const open = () => act(async () => installManager.InstallApp(app.appid));
  await open();
  const first = await mountElement(t, modals[0]);
  await first.click("Cancel");
  let reject, oldClose;
  t.mock.method(DFL, "showModal", (element, _, options) => {
    modals.push(element);
    oldClose = options.fnOnClose;
    return {Close() {}, ClosedPromise: new Promise((_, fail) => { reject = fail; })};
  });
  await open();
  assert.equal(modals.length, 2);
  const releasePrevious = oldClose;
  await act(async () => reject(Error("Steam closed")));
  await open();
  assert.equal(modals.length, 3);
  releasePrevious();
  await open();
  assert.equal(modals.length, 3);
});

test("controller back cannot dismiss the installer during verification", async (t) => {
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => def.onDismount());
  await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  let closes = 0;
  const dialog = await mountElement(t, React.cloneElement(modals[0], {closeModal: () => closes++}));
  let verify;
  t.mock.method(window.SteamClient.Apps, "RegisterForAppDetails", (id, cb) => {
    verify = () => cb(appDetails.get(id));
    return {unregister() {}};
  });
  let pending;
  await act(async () => {
    pending = dialog.root.findAllByType("button").find(b => text(b) === "Install").props.onClick();
  });
  const modal = dialog.root.find(n => typeof n.props.onCancel === "function");
  assert.equal(modal.props.bCancelDisabled, true);
  modal.props.onCancel();
  assert.equal(closes, 0);
  await act(async () => { verify(); await pending; });
  assert.equal(closes, 1);
  assert.equal(starts.length, 1);
});

test("route patches restore live routes once and captured wrappers go inert on unload", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount());
  const routes = [];
  for (const path of ["/library/app/:appid", "/library/downloads"]) {
    const patch = routePatches.get(path);
    for (let i = 0; i < 5; i++) {
      const page = React.createElement("div", null, path);
      const original = () => page;
      const route = {renderFunc: original};
      patch(route);
      const wrapped = route.renderFunc;
      assert.notEqual(wrapped, original);
      patch(route);
      assert.equal(route.renderFunc, wrapped);
      routes.push({route, original, wrapped, page});
    }
  }
  def.onDismount();
  for (const {route, original, wrapped, page} of routes) {
    assert.equal(route.renderFunc, original);
    assert.equal(wrapped(), page);
  }
});

test("Steam Install selects storage, downloads in background, then enables Play without opening Heroic", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => def.onDismount());
  const panel = await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  const dialog = await mountElement(t, modals[0]);
  assert.match(dialog.content(), /100.0 MiB.*200.0 MiB/);
  await dialog.choose("Install to", "full");
  assert.match(dialog.content(), /Not enough space/);
  assert.equal(dialog.root.findAllByType("button").find(b => text(b) === "Install").props.disabled, true);
  await dialog.choose("Install to", "card");
  assert.match(dialog.content(), /SD\/Games\/Heroic\/Test/);
  assert.deepEqual(starts, []);
  await dialog.click("Install");
  assert.deepEqual(starts, [["gog:123", "plan-1", "card"]]);
  const route = { renderFunc: () => React.createElement("div", null, "Steam download") };
  const orig = route.renderFunc;
  routePatches.get("/library/downloads")(route);
  const page = await mountElement(t, route.renderFunc());
  Object.assign(download, {percent: 32.1, speed: 3145728, eta: "00:01:20"});
  await act(async () => t.mock.timers.tick(1000));
  assert.match(page.content(), /32.1%.*3.0 MiB\/s.*00:01:20.*Steam download/);
  assert.match(panel.content(), /Cancel download/);
  assert.equal(app.installed, false);
  installState.installed["gog:123"] = {installSizeBytes: plan.disk};
  Object.assign(download, {status: "done", message: "Ready to play."});
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(app.installed, true);
  assert.equal(app.local_per_client_data.display_status, 11);
  assert.match(writes.at(-1)[1], /--no-gui/);
  assert.equal(page.content(), "Steam download");
  assert.deepEqual(runs, []);
  def.onDismount();
  assert.equal(route.renderFunc, orig);
});

for (const missed of [false, true]) {
  test(`Steam Uninstall confirms the folder, then offers Install again${missed ? " after a missed completion" : ""}`, async (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const steam = [];
    window.SteamClient.Installs = { OpenUninstallWizard(...args) { steam.push(args); } };
    const amazon = games.find(g => g.key === "nile:123");
    installState.runners = ["nile"];
    installState.installed["nile:123"] = {installSizeBytes: plan.disk};
    const app = addInstallShortcut("nile");
    appDetails.get(app.appid).strLaunchOptions =
      'run com.heroicgameslauncher.hgl --no-gui "heroic://launch?appName=123&runner=nile"';
    let def = plugin();
    t.after(() => {
      def.onDismount();
      amazon.installed = true;
      delete window.SteamClient.Installs;
    });
    const panel = await mountElement(t, def.content);
    assert.equal(app.local_per_client_data.display_status, 11);
    await act(async () => window.SteamClient.Installs.OpenUninstallWizard([app.appid], "0", true));
    assert.equal(modals.length, 1);
    const dialog = await mountElement(t, modals[0]);
    assert.match(dialog.content(), /SD\/Games\/Heroic\/Test/);
    assert.deepEqual(uninstalls, []);
    await dialog.click("Uninstall");
    assert.deepEqual(uninstalls, [["nile:123", "remove-1"]]);
    await act(async () => t.mock.timers.tick(1));
    assert.match(panel.content(), /Uninstalling…/);
    assert.ok(!panel.labels().includes("Cancel download"));
    assert.equal(app.installed, true);

    delete installState.installed["nile:123"];
    Object.assign(download, {status: "done", message: "Uninstalled."});
    if (missed) {
      def.onDismount();
      amazon.installed = false;
      def = plugin();
      await mountElement(t, def.content);
    }
    await act(async () => t.mock.timers.tick(1000));
    assert.equal(app.local_per_client_data.display_status, 9);
    assert.deepEqual(writes, [[app.appid, 'run com.heroicgameslauncher.hgl "heroic://launch?appName=123&runner=nile"']]);
    if (!missed) assert.equal(notices.at(-1), "Uninstalled.");
    assert.ok(allApps.includes(app), "the shortcut stays for a reinstall");
    assert.deepEqual([steam, runs], [[], []]);
  });
}

test("Quick Access can uninstall without a shortcut and shows why it was refused", async (t) => {
  settings.injectIntoNativeLibrary = false;
  const def = plugin();
  t.after(() => def.onDismount());
  const panel = await mountElement(t, def.content);
  await panel.search("cafe");
  await panel.choose("Store", "GOG");
  await panel.click("Café Racer");
  assert.ok(!panel.labels().includes("Uninstall"));
  await panel.click("Back to library");
  await panel.choose("Store", "Amazon");
  await panel.click("Café Racer");
  planError = "Exit the game before uninstalling it.";
  await panel.click("Uninstall");
  const dialog = await mountElement(t, modals[0]);
  assert.match(dialog.content(), /Exit the game/);
  assert.ok(!dialog.labels().includes("Uninstall"));
  planError = undefined;
  await dialog.click("Retry");
  await dialog.click("Uninstall");
  assert.deepEqual(uninstalls, [["nile:123", "remove-1"]]);
});

test("retry uses the additional space estimate only on the original drive", async (t) => {
  const original = plan.drives;
  plan.drives = original.map(d => ({...d, free: 300 * 1048576,
    spaceNeeded: d.id === "card" ? 44 * 1048576 : plan.disk}));
  plan.previous = `${original[1].path}/${plan.folder}`;
  t.after(() => {
    plan.drives = original;
    delete plan.previous;
  });
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => def.onDismount());
  await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  const dialog = await mountElement(t, modals[0]);
  assert.match(dialog.content(), /Estimated additional space: 44.0 MiB/);
  await dialog.choose("Install to", "internal");
  assert.match(dialog.content(), /Not enough space/);
  await dialog.choose("Install to", "card");
  await dialog.click("Retry download");
  assert.deepEqual(starts, [["gog:123", "plan-1", "card"]]);
});

test("GOG recovery offers only the existing folder and switches to Play after registration", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const original = {...plan};
  Object.assign(plan, {registerOnly: true, download: 0, drives: [{...plan.drives[1], free: 1024}]});
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => {
    def.onDismount();
    Object.assign(plan, original);
    delete plan.registerOnly;
  });
  await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  const dialog = await mountElement(t, modals[0]);
  assert.match(dialog.content(), /without downloading it again/);
  assert.match(dialog.content(), /SD\/Games\/Heroic\/Test/);
  assert.equal(dialog.root.findAllByProps({label: "Install to"}).length, 0);
  assert.deepEqual(starts, []);
  await dialog.click("Finish installation");
  assert.deepEqual(starts, [["gog:123", "plan-1", "card"]]);
  installState.installed["gog:123"] = {installSizeBytes: plan.disk};
  download.status = "done";
  await act(async () => t.mock.timers.tick(1));
  assert.equal(app.local_per_client_data.display_status, 11);
  assert.match(writes.at(-1)[1], /--no-gui/);
  assert.deepEqual(runs, []);
});

test("install confirmation rejects a shortcut repurposed while the dialog is open", async (t) => {
  const app = addInstallShortcut("gog");
  const def = plugin();
  t.after(() => def.onDismount());
  await mountElement(t, def.content);
  await act(async () => installManager.InstallApp(app.appid));
  const dialog = await mountElement(t, modals[0]);
  appDetails.get(app.appid).strLaunchOptions = "unrelated";
  await dialog.click("Install");
  assert.match(dialog.content(), /shortcut changed/i);
  assert.deepEqual(starts, []);
  assert.deepEqual(runs, []);
});

test("Quick Access can start and cancel without a shortcut or native install hooks", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  t.mock.method(DFL, "findModuleExport", () => undefined);
  settings.injectIntoNativeLibrary = false;
  const def = plugin();
  t.after(() => def.onDismount());
  const panel = await mountElement(t, def.content);
  await panel.search("cafe");
  await panel.choose("Store", "GOG");
  await panel.click("Café Racer");
  await panel.click("Install");
  const dialog = await mountElement(t, modals[0]);
  await dialog.click("Install");
  await panel.click("Cancel download");
  await act(async () => t.mock.timers.tick(1));
  assert.match(panel.content(), /Download cancelled/);
  assert.equal(allApps.length, 1);
  assert.deepEqual(runs, []);
});

test("cleanup leaves a replacement shortcut alone", async (t) => {
  const key = "gog:123";
  const previous = 4141800709;
  const replacement = 4141800710;
  mappings[key] = {
    heroicKey: key,
    shortcutId: previous,
    managedByPlugin: true,
    steamAppId: 1145360,
  };
  const removed = [];
  window.SteamClient.Apps.RemoveShortcut = (id) => removed.push(id);
  allApps.push({
    appid: replacement,
    app_type: 0x40000000,
    local_per_client_data: {},
  });
  appDetails.set(replacement, {
    strShortcutExe: "/usr/bin/flatpak",
    strShortcutLaunchOptions:
      'run com.heroicgameslauncher.hgl "heroic://launch?appName=123&runner=gog"',
  });
  const def = plugin();
  t.after(() => {
    def.onDismount();
    allApps.pop();
    appDetails.delete(replacement);
    delete mappings[key];
    delete window.SteamClient.Apps.RemoveShortcut;
  });
  const ui = await mountElement(t, def.content);
  if (
    ui.labels().some((label) => label.startsWith("Remove Uninstalled Synced"))
  ) {
    await ui.click("Remove Uninstalled Synced");
  }
  assert.equal(mappings[key].managedByPlugin, false);
  assert.deepEqual(removed, []);
});

test("bulk sync respects edits to launch options", async (t) => {
  const key = "nile:123";
  const id = 4141800751;
  const oldGames = games.slice();
  const oldMapping = mappings[key];
  games.splice(
    0,
    games.length,
    oldGames.find((g) => g.key === key),
  );
  mappings[key] = {
    heroicKey: key,
    shortcutId: id,
    managedByPlugin: true,
    steamAppId: 1145360,
    matchSource: "auto",
  };
  allApps.push({ appid: id, app_type: 0x40000000, local_per_client_data: {} });
  appDetails.set(id, {
    strShortcutExe: "/usr/bin/flatpak",
    strShortcutLaunchOptions:
      'run com.heroicgameslauncher.hgl --custom-flag "heroic://launch?appName=123&runner=nile"',
  });
  const def = plugin();
  t.after(() => {
    def.onDismount();
    allApps.pop();
    appDetails.delete(id);
    mappings[key] = oldMapping;
    games.splice(0, games.length, ...oldGames);
  });
  const ui = await mountElement(t, def.content);
  writes.length = 0;
  await ui.click("Sync Installed to Steam");
  assert.match(ui.content(), /0 added, 1 linked/);
  assert.deepEqual(writes, []);
});

test("Decky 4 discovers unexported Vite singletons by scope and restores them on unload", async (t) => {
  const originalInstall = installManager.InstallApp;
  const originalURL = urls.BuildStoreAppURL;
  t.mock.method(DFL, "findModuleExport", () => undefined);
  DFL.findVar = predicate => [urls, installManager].find(predicate);
  t.after(() => { delete DFL.findVar; });
  addAmazonShortcut();
  const def = plugin();
  try {
    await mountElement(t, def.content);
    assert.notEqual(installManager.InstallApp, originalInstall);
    assert.deepEqual(urls.BuildStoreAppURL(1234, "page"), [1145360, "page"]);
  } finally {
    def.onDismount();
  }
  assert.equal(installManager.InstallApp, originalInstall);
  assert.equal(urls.BuildStoreAppURL, originalURL);
});

test("late startup results cannot reapply patches after dismount", async (t) => {
  const app = addAmazonShortcut();
  const gate = Promise.withResolvers();
  libraryGate = gate.promise;
  const def = plugin();
  await mountElement(t, def.content);
  assert.equal(libraryCalls, 1, "boot and panel share one in-flight refresh");
  def.onDismount();
  await act(async () => { gate.resolve(); });
  assert.equal(app.app_type, 0x40000000);
  assert.equal(Object.hasOwn(app, "__dhiHeroicShortcut"), false);
  assert.equal(window.__HEROIC_INTEGRATION__, undefined);
  assert.equal(routes.size, 0);
  assert.equal(routePatches.size, 0);
});

test("Quick Access can still launch when optional discovery fails", async (t) => {
  t.mock.method(DFL, "findModuleExport", () => { throw Error("module unavailable"); });
  addAmazonShortcut();
  const def = plugin();
  t.after(() => def.onDismount());
  const ui = await mountElement(t, def.content);
  assert.match(ui.content(), /install action is unavailable/);
  await ui.search("cafe");
  await ui.click("Café RacerAmazon");
  await ui.click("Find Steam shortcut");
  await ui.click("Play through Heroic");
  assert.deepEqual(runs, [["1234", "", -1, 200]]);
  assert.equal(mappings["nile:123"].managedByPlugin, false);
});

test("a failed boot and unavailable settings keep native injection off until recovery", async (t) => {
  const app = addAmazonShortcut();
  const gate = Promise.withResolvers();
  libraryGate = gate.promise;
  const def = plugin();
  t.after(() => def.onDismount());
  const panel = await mountElement(t, def.content);
  await act(async () => { gate.reject(Error("backend starting")); });
  libraryGate = undefined;
  settings = null;
  await panel.click("Refresh local cache");
  assert.match(panel.content(), /Could not read plugin settings/);
  assert.equal(app.app_type, 0x40000000);
  settings = structuredClone(initialSettings);
  await panel.click("Refresh local cache");
  assert.equal(app.app_type, 1);
});

test("a user shortcut appearing between Find and Add stays user-owned", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount());
  const ui = await mountElement(t, def.content);
  await ui.search("cafe");
  await ui.click("Café RacerAmazon");
  await ui.click("Find Steam shortcut");
  addAmazonShortcut(4499);
  await ui.click("Add non-Steam shortcut");
  assert.equal(mappings["nile:123"].shortcutId, 4499);
  assert.equal(mappings["nile:123"].managedByPlugin, false);
  assert.deepEqual(writes, []);
  assert.equal(allApps.length, 2);
});

test("full-screen shortcut creation is tracked and cleanup removes exactly that shortcut", async (t) => {
  const removed = [];
  window.SteamClient.Apps.RemoveShortcut = id => removed.push(id);
  const def = plugin();
  t.after(() => {
    def.onDismount();
    delete window.SteamClient.Apps.RemoveShortcut;
  });
  const panel = await mountElement(t, def.content);
  const page = await mountElement(t, React.createElement(routes.get("/heroic-library")));
  await page.search("cafe");
  await page.click("Amazon");
  await act(async () => page.root.findByProps({className: "dhi-card"}).props.onClick());
  await page.click("Add Non-Steam Shortcut");
  assert.equal(mappings["nile:123"].managedByPlugin, true);
  assert.equal(mappings["nile:123"].shortcutId, 1234);
  await panel.click("Remove All Plugin-Synced");
  assert.deepEqual(removed, [1234]);
  assert.equal(mappings["nile:123"].shortcutId, null);
  assert.equal(window.__HEROIC_INTEGRATION__.getEntryForShortcut(1234), null);
});

test("both bulk modes always skip owned Steam releases including first-time matches", async (t) => {
  const original = games.splice(0, games.length, ...games.slice(-2));
  settings.skipSteamOwned = false; // Obsolete saved value must have no effect.
  // The Steam name differs from the Heroic name; both copies match by AppID.
  const steamGame = Object.freeze({
    appid: 1145360, app_type: 1, display_name: "Localized title",
    installed: false, BIsOwned() { return true; },
  });
  allApps.push(steamGame);
  freshMatches.set("gog:123", {...mappings["nile:123"], heroicKey: "gog:123"});
  const def = plugin();
  t.after(() => {
    def.onDismount();
    games.splice(0, games.length, ...original);
  });
  const panel = await mountElement(t, def.content);
  assert.equal(panel.root.findAllByProps({label: "Skip games owned on Steam"}).length, 0);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /0 added, 0 linked, 1 already in Steam/);
  await panel.click("Sync All Heroic Games");
  assert.match(panel.content(), /0 added, 0 linked, 2 already in Steam/);
  assert.equal(mappings["gog:123"].steamAppId, steamGame.appid);
  assert.equal(mappings["gog:123"].shortcutId, null);
  assert.equal(mappings["nile:123"].shortcutId, null);
  assert.deepEqual(window.__HEROIC_INTEGRATION__.getAllShortcutMappings(), {});
  assert.deepEqual(writes, []);
  assert.equal(allApps.length, 2);

  await panel.click("Café RacerAmazon");
  await panel.click("Find Steam shortcut");
  await panel.click("Add non-Steam shortcut");
  await panel.click("Back to library");
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /0 added, 1 linked/);
  assert.equal(mappings["nile:123"].managedByPlugin, true);
  assert.equal(allApps.length, 3);
});

test("local ownership lookup works without auto-match and still allows an explicit shortcut", async (t) => {
  const original = games.splice(0, games.length, games.at(-1));
  settings.autoMatchOnView = false;
  delete mappings["nile:123"];
  allApps.push({
    appid: 123, app_type: 1, display_name: "CAFÉ  RACER™",
    visible_in_game_list: true, subscribed_to: true,
  });
  const def = plugin();
  t.after(() => {
    def.onDismount();
    games.splice(0, games.length, ...original);
  });
  const panel = await mountElement(t, def.content);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /1 already in Steam/);
  assert.equal(mappings["nile:123"], undefined);
  await panel.click("Café RacerAmazon");
  await panel.click("Find Steam shortcut");
  await panel.click("Add non-Steam shortcut");
  assert.equal(mappings["nile:123"].shortcutId, 1234);
  assert.equal(allApps.length, 3);
});

test("cancelling during catalogue matching leaves the unlinked game out of sync progress", async (t) => {
  const def = plugin();
  t.after(() => def.onDismount());
  const reports = [];
  let panel, finish;
  const onRender = () => {
    const count = panel?.content().match(/Processing (\d+)\//);
    if (count) reports.push(Number(count[1]));
  };
  panel = await mountElement(t, React.createElement(React.Profiler, {id: "sync", onRender}, def.content));
  matchGate = new Promise(resolve => { finish = resolve; });
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /Processing 0\//);
  await panel.click("Cancel Sync");
  await act(async () => finish());
  assert.match(panel.content(), /Sync cancelled: 0 added, 0 linked/);
  assert.ok(reports.length > 0);
  assert.equal(Math.max(...reports), 0);
  assert.equal(allApps.length, 1);
});

test("bulk creation publishes in batches while preserving every new ID", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = games.slice();
  games.splice(0, games.length, ...old.slice(0, 100));
  settings.autoApplyArtwork = settings.autoMatchOnView = false;
  const apps = window.SteamClient.Apps;
  t.mock.method(apps, "AddShortcut", (_name, exe, _dir, options) => {
    const id = 3000000000 + allApps.length;
    allApps.push({appid: id, app_type: 0x40000000});
    appDetails.set(id, {strShortcutExe: exe, strLaunchOptions: options});
    return id;
  });
  const def = plugin();
  t.after(() => {
    def.onDismount();
    games.splice(0, games.length, ...old);
  });
  const panel = await mountElement(t, def.content);
  const bridge = window.__HEROIC_INTEGRATION__;
  let updates = 0;
  bridge.subscribe(() => updates++);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /100 added, 0 linked/);
  assert.equal(Object.keys(bridge.getAllShortcutMappings()).length, 100);
  assert.ok(updates <= 2, "one refresh plus one flush");
  for (const game of games) assert.equal(mappings[game.key].managedByPlugin, true);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /0 added, 100 linked/);
  assert.equal(allApps.length, 101);
});

test("missing Steam APIs leave the library browsable and cannot create duplicates", async (t) => {
  const apps = window.SteamClient.Apps;
  const inspect = apps.RegisterForAppDetails;
  delete apps.RegisterForAppDetails;
  addAmazonShortcut();
  const def = plugin();
  t.after(() => {
    def.onDismount();
    apps.RegisterForAppDetails = inspect;
  });
  const panel = await mountElement(t, def.content);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /scan incomplete/);
  assert.equal(allApps.length, 2);
  assert.deepEqual(writes, []);
  assert.deepEqual(window.__HEROIC_INTEGRATION__.getAllShortcutMappings(), {});
  apps.RegisterForAppDetails = inspect;
  await panel.click("Refresh local cache");
  assert.equal(window.__HEROIC_INTEGRATION__.getSteamAppIdForShortcut(1234), 1145360);
});

test("failure to remove a Decky route does not prevent other hooks from unloading", async (t) => {
  const manager = installManager.InstallApp;
  const app = addAmazonShortcut();
  t.mock.method(routePatches, "delete", () => { throw Error("router was replaced"); });
  const def = plugin();
  await mountElement(t, def.content);
  assert.equal(app.app_type, 1);
  def.onDismount();
  assert.equal(app.app_type, 0x40000000);
  assert.equal(installManager.InstallApp, manager);
  assert.equal(window.__HEROIC_INTEGRATION__, undefined);
  routePatches.clear();
});

function copyFixture(t, rows) {
  const original = games.splice(0, games.length, ...rows);
  const created = [];
  const removed = [];
  const apps = window.SteamClient.Apps;
  t.mock.method(apps, "AddShortcut", (name, exe, _dir, options) => {
    const id = 3100000000 + allApps.length;
    created.push([name, options]);
    allApps.push({appid: id, app_type: 0x40000000});
    appDetails.set(id, {strShortcutExe: exe, strLaunchOptions: options});
    return id;
  });
  apps.RemoveShortcut = id => {
    removed.push(id);
    allApps.splice(allApps.findIndex(app => app.appid === id), 1);
    appDetails.delete(id);
  };
  t.after(() => {
    delete apps.RemoveShortcut;
    games.splice(0, games.length, ...original);
  });
  const def = plugin();
  t.after(() => def.onDismount());
  return {created, removed, def};
}

for (const linked of [true, false]) {
  test(`Sync All respects completion during matching for a ${linked ? "linked" : "new"} shortcut`, async (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const game = {...games.find(g => g.key === "gog:123")};
    if (linked) {
      addInstallShortcut("gog");
      mappings[game.key].matchSource = "unresolved";
    }
    const {def, created} = copyFixture(t, [game]);
    const panel = await mountElement(t, def.content);
    await panel.click("Café Racer");
    await panel.click("Install");
    const dialog = await mountElement(t, modals[0]);
    await dialog.click("Install");
    await panel.click("Back to library");
    const gate = Promise.withResolvers();
    matchGate = gate.promise;
    await panel.click("Sync All Heroic Games");
    assert.match(panel.content(), /Processing 0\//);
    game.installed = true;
    installState.installed[game.key] = {installSizeBytes: plan.disk};
    download.status = "done";
    await act(async () => t.mock.timers.tick(1000));
    assert.equal(writes.length, linked ? 1 : 0);
    await act(async () => gate.resolve());
    assert.equal(created.length, linked ? 0 : 1);
    assert.equal(writes.length, 1);
    const id = mappings[game.key].shortcutId;
    assert.match(appDetails.get(id).strLaunchOptions, /--no-gui/);
    assert.equal(window.appStore.GetAppOverviewByAppID(id).installed, true);
  });
}

test("Sync All reconciles an install that finishes while Steam publishes a new shortcut", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const game = {...games.find(g => g.key === "gog:123")};
  const {def, created} = copyFixture(t, [game]);
  const panel = await mountElement(t, def.content);
  await panel.click("Café Racer");
  await panel.click("Install");
  const dialog = await mountElement(t, modals[0]);
  await dialog.click("Install");
  await panel.click("Back to library");
  let publish;
  t.mock.method(window.SteamClient.Apps, "RegisterForAppDetails", (id, cb) => {
    if (!publish) publish = () => cb(appDetails.get(id));
    else cb(appDetails.get(id));
    return {unregister() {}};
  });
  await panel.click("Sync All Heroic Games");
  assert.doesNotMatch(created[0][1], /--no-gui/);
  installState.installed[game.key] = {installSizeBytes: plan.disk};
  download.status = "done";
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(writes.length, 1);
  await act(async () => publish());
  assert.equal(writes.length, 2);
  assert.match(appDetails.get(mappings[game.key].shortcutId).strLaunchOptions, /--no-gui/);
});

test("Steam Families availability skips both sync modes without changing metadata", async (t) => {
  allApps.push({appid: 1145360, app_type: 1, display_name: "Another language",
    owner_account_id: 2, visible_in_game_list: true, BIsOwned: () => false});
  const {created, def} = copyFixture(t, [games.at(-1)]);
  const panel = await mountElement(t, def.content);
  for (const action of ["Sync Installed to Steam", "Sync All Heroic Games"]) {
    await panel.click(action);
    assert.match(panel.content(), /1 already in Steam/);
  }
  assert.equal(mappings["nile:123"].shortcutId, null);
  assert.deepEqual(created, []);
});

test("first sync chooses installed Heroic copies, then stable store order, even for fresh matches", async (t) => {
  const [gog, amazon] = games.slice(-2);
  const rows = [
    {...gog, title: "Localized name"}, amazon,
    {...amazon, installed: false, title: "Breathedge", id: "456", key: "nile:456"},
    {...gog, store: "Epic", runner: "legendary", title: "Breathedge", id: "456", key: "legendary:456"},
    {...amazon, installed: false, title: "Baldur’s Gate II: Enhanced Edition", id: "789", key: "nile:789"},
    {...gog, title: "Baldur's Gate II - Enhanced Edition", id: "789", key: "gog:789"},
  ];
  for (const row of rows.slice(0, 4)) {
    freshMatches.set(row.key, {...mappings["nile:123"], heroicKey: row.key,
      steamAppId: row.id === "123" ? 1145360 : 738520});
  }
  delete mappings["nile:123"];
  const {created, removed, def} = copyFixture(t, rows);
  const panel = await mountElement(t, def.content);
  await panel.click("Sync All Heroic Games");
  assert.equal(created.length, 3);
  assert.match(panel.content(), /3 duplicate Heroic copies skipped/);
  for (const key of ["nile:123", "legendary:456", "gog:789"])
    assert.ok(mappings[key]?.managedByPlugin, key);
  for (const key of ["gog:123", "nile:456", "nile:789"])
    assert.ok(!mappings[key]?.shortcutId, key);
  await panel.click("Sync All Heroic Games");
  assert.match(panel.content(), /0 added, 3 linked, 3 duplicate Heroic copies skipped/);
  assert.equal(created.length, 3);
  assert.deepEqual(removed, []);
});

test("an existing other-store shortcut blocks a second automatic copy, even in installed-only mode", async (t) => {
  mappings["gog:123"] = {...mappings["nile:123"], heroicKey: "gog:123"};
  const existing = addInstallShortcut("gog");
  const {created, def} = copyFixture(t, games.slice(-2));
  const panel = await mountElement(t, def.content);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /0 added, 0 linked, 1 duplicate Heroic/);
  assert.equal(created.length, 0);
  assert.equal(mappings["gog:123"].shortcutId, existing.appid);
  await panel.click("Café RacerAmazon");
  await panel.click("Find Steam shortcut");
  await panel.click("Add non-Steam shortcut");
  assert.equal(created.length, 1);
  assert.match(created[0][1], /runner=nile/);
});

test("same title with distinct confirmed releases stays separate", async (t) => {
  mappings["gog:123"] = {...mappings["nile:123"], heroicKey: "gog:123", matchSource: "manual", steamAppId: 22};
  const {created, def} = copyFixture(t, games.slice(-2));
  const panel = await mountElement(t, def.content);
  await panel.click("Sync All Heroic Games");
  assert.equal(created.length, 2);
  await panel.click("Review Duplicate Shortcuts");
  assert.match(panel.content(), /No duplicate plugin shortcuts/);
});

test("duplicate review requires confirmation, keeps the installed copy and never deletes on sync", async (t) => {
  mappings["gog:123"] = {...mappings["nile:123"], heroicKey: "gog:123"};
  const extra = addInstallShortcut("gog");
  const keep = addInstallShortcut("nile");
  const {removed, def} = copyFixture(t, games.slice(-2));
  const panel = await mountElement(t, def.content);
  await panel.click("Sync All Heroic Games");
  await panel.click("Review Duplicate Shortcuts");
  assert.match(panel.content(), /Keep Amazon/);
  await panel.click("Remove GOG shortcut");
  await panel.click("Cancel");
  assert.deepEqual(removed, []);
  await panel.click("Remove GOG shortcut");
  await panel.click("Confirm removal");
  assert.deepEqual(removed, [extra.appid]);
  assert.equal(mappings["nile:123"].shortcutId, keep.appid);
  assert.equal(mappings["gog:123"].shortcutId, null);
  assert.match(panel.content(), /No duplicate plugin shortcuts/);
});

test("duplicate review refuses disappearing alternatives and customized shortcuts", async (t) => {
  const app = addInstallShortcut("nile");
  const steam = {appid: 1145360, app_type: 1, BIsOwned: () => true};
  allApps.push(steam);
  const {removed, def} = copyFixture(t, [games.at(-1)]);
  const panel = await mountElement(t, def.content);
  await panel.click("Review Duplicate Shortcuts");
  await panel.click("Remove Amazon shortcut");
  allApps.pop();
  await panel.click("Confirm removal");
  assert.deepEqual(removed, []);
  await panel.click("Back to library");
  allApps.push(steam);
  await panel.click("Review Duplicate Shortcuts");
  await panel.click("Remove Amazon shortcut");
  appDetails.get(app.appid).strLaunchOptions += " --custom";
  await panel.click("Confirm removal");
  assert.deepEqual(removed, []);
  assert.match(panel.content(), /Skipped/);
});

test("an alternate shortcut added during matching is included in the final duplicate check", async (t) => {
  const rows = games.slice(-2);
  delete mappings["nile:123"];
  const gate = Promise.withResolvers();
  matchGate = gate.promise;
  const {created, def} = copyFixture(t, rows);
  const panel = await mountElement(t, def.content);
  await panel.click("Sync Installed to Steam");
  assert.match(panel.content(), /Processing 0\/1/);
  addInstallShortcut("gog");
  await act(async () => gate.resolve());
  assert.deepEqual(created, []);
  assert.match(panel.content(), /1 duplicate Heroic copy skipped/);
});

test("duplicate review preserves user-created shortcuts even when another copy is installed", async (t) => {
  mappings["gog:123"] = {...mappings["nile:123"], heroicKey: "gog:123"};
  const keep = addInstallShortcut("gog");
  mappings["gog:123"].managedByPlugin = false;
  const extra = addInstallShortcut("nile");
  const {removed, def} = copyFixture(t, games.slice(-2));
  const panel = await mountElement(t, def.content);
  await panel.click("Review Duplicate Shortcuts");
  assert.match(panel.content(), /Keep GOG/);
  assert.ok(!panel.labels().includes("Remove GOG shortcut"));
  await panel.click("Remove Amazon shortcut");
  await panel.click("Confirm removal");
  assert.deepEqual(removed, [extra.appid]);
  assert.equal(mappings["gog:123"].shortcutId, keep.appid);
  assert.equal(mappings["gog:123"].managedByPlugin, false);
});

test("Quick Access remount during an active bulk sync preserves progress and Cancel Sync", async (t) => {
  const rows = games.slice(-2);
  delete mappings["nile:123"];
  const gate = Promise.withResolvers();
  matchGate = gate.promise;
  const {created, def} = copyFixture(t, rows);
  const firstMount = await mountElement(t, def.content);
  await firstMount.click("Sync Installed to Steam");
  assert.match(firstMount.content(), /Processing 0\/1/);
  await firstMount.unmount();

  const remounted = await mountElement(t, def.content);
  assert.match(remounted.content(), /Processing 0\/1/);
  assert.ok(remounted.labels().includes("Cancel Sync"));
  await remounted.click("Cancel Sync");
  await act(async () => gate.resolve());
  assert.deepEqual(created, []);
});

test("a throwing modal Close during dismount does not abort teardown of earlier hooks", async (t) => {
  const originalShowModal = globalThis.DFL.showModal;
  t.after(() => { globalThis.DFL.showModal = originalShowModal; });
  globalThis.DFL.showModal = (el) => {
    modals.push(el);
    return { Close() { throw Error("modal already disposed"); } };
  };
  const {def} = copyFixture(t, [{...games.at(-2), installed: false}]);
  const panel = await mountElement(t, def.content);
  await panel.click("Café Racer");
  await panel.click("Install");
  assert.equal(modals.length, 1);
  assert.doesNotThrow(() => def.onDismount());
  assert.equal(globalThis.window.__HEROIC_INTEGRATION__, undefined);
});
