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
            const [heroicKey, shortcutId] = args;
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
            };
            return structuredClone(mappings[heroicKey]);
          }
          case "sync_shortcut_mappings":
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
            const [heroicKey] = args;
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
      SetShortcutLaunchOptions() {},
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
  findModuleExport: (predicate) => [urls, InfoPanel].find(predicate),
  ButtonItem: "button",
  DialogButton: "button",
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
with zipfile.ZipFile("decky-heroic-integration.zip") as z:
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
