// Exercise the shipped JS using React, with Decky components and Steam replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import React from "react";
import jsx from "react/jsx-runtime";
import { act, create } from "react-test-renderer";

const games = Array.from({ length: 1000 }, (_, i) => ({
  title: "Game " + (i + 1),
  runner: "legendary",
  store: "Epic",
  installed: true,
  id: String(i),
  modified: 1,
}));
games.push(
  {
    title: "Café Racer",
    store: "GOG",
    runner: "gog",
    id: "123",
    installed: false,
    modified: 1,
  },
  {
    title: "Café Racer",
    store: "Amazon",
    runner: "nile",
    id: "123",
    installed: true,
    modified: 1,
  },
);
const runs = [],
  pages = [];
const allApps = [{ appid: 1, app_type: 1 }];
let details;
globalThis.window = {
  __DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit: {
    connect: (version) => ({
      _version: version,
      callable: (key) => {
        assert.equal(key, "library");
        return async () => ({ games: structuredClone(games), warnings: [] });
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
        cb(details);
        return { unregister() {} };
      },
      AddShortcut(name, exe, dir, opts) {
        assert.equal(name, "Café Racer");
        assert.match(opts, /appName=123&runner=nile/);
        details = { strShortcutExe: exe, strShortcutLaunchOptions: opts };
        allApps.push({ appid: 1234, app_type: 0x40000000 });
        return 1234;
      },
      SetShortcutName() {},
      SetShortcutLaunchOptions() {},
      RunGame(...args) {
        runs.push(args);
      },
    },
  },
};
globalThis.DFL = {
  ButtonItem: "button",
  PanelSection: "section",
  PanelSectionRow: "row",
  DropdownItem: "select",
  TextField: "input",
  Navigation: { Navigate: (path) => pages.push(path), CloseSideMenus() {} },
};
globalThis.SP_JSX = jsx;
globalThis.SP_REACT = React;
const js = execFileSync("python3", [
  "-c",
  `import zipfile
with zipfile.ZipFile("decky-heroic-integration.zip") as z:
 assert z.testzip() is None
 print(z.read("decky-heroic-integration/dist/index.js").decode())`,
]);
const plugin = (
  await import("data:text/javascript;base64," + js.toString("base64"))
).default;
const text = (n) => (typeof n === "string" ? n : n.children.map(text).join(""));
async function mount(t) {
  let ui;
  await act(async () => {
    ui = create(plugin().content);
  });
  t.after(() => ui.unmount());
  const buttons = () => ui.root.findAllByType("button");
  return {
    labels: () => buttons().map(text),
    click: (label) =>
      act(async () => {
        const b = buttons().find((n) => text(n).startsWith(label));
        assert.ok(b, label);
        assert.ok(!b.props.disabled);
        await b.props.onClick();
      }),
    search: (value) =>
      act(() =>
        ui.root.findByType("input").props.onChange({ target: { value } }),
      ),
    choose: (label, data) =>
      act(() => ui.root.findByProps({ label }).props.onChange({ data })),
    content: () => text(ui.root),
  };
}
test("large library, numeric sorting, pagination and return to results", async (t) => {
  const ui = await mount(t);
  assert.match(ui.content(), /1–8 of 1002/);
  await ui.choose("Store", "Epic");
  await ui.click("Next page");
  assert.ok(ui.labels().some((s) => s.startsWith("Game 9Epic")));
  await ui.click("Game 10Epic");
  await ui.click("Back to library");
  assert.match(ui.content(), /9–16 of 1000/);
  await ui.choose("Sort", "Z–A");
  assert.match(ui.content(), /1–8 of 1000/);
  assert.ok(ui.labels()[1].startsWith("Game 1000Epic"));
  assert.equal(allApps.length, 1);
});
test("accent-insensitive search, combined filters, reset and uninstalled game", async (t) => {
  const ui = await mount(t);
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
test("selected Amazon copy opens and launches via shortcut, then blocks stale launch", async (t) => {
  const ui = await mount(t);
  await ui.search("cafe");
  await ui.click("Café RacerAmazon");
  await ui.click("Find Steam shortcut");
  await ui.click("Add non-Steam shortcut");
  await ui.click("Open Steam game page");
  await ui.click("Play through Heroic");
  assert.deepEqual(pages, ["/library/app/1234"]);
  assert.deepEqual(runs, [["1234", "", -1, 200]]);
  games.at(-1).installed = false;
  await ui.click("Play through Heroic");
  assert.match(ui.content(), /Installation changed/);
  assert.equal(runs.length, 1);
  assert.equal(allApps.length, 2);
});
