import test from "node:test";
import assert from "node:assert/strict";
import { prepare } from "../src/steam.ts";
const game = {
  runner: "legendary",
  id: "Test",
  title: "Sample",
  installed: true,
};
function fixture() {
  const allApps = [{ app_type: 1, appid: 12 }];
  const data = new Map();
  const Apps = {
    AddShortcut(name, exe, start, options) {
      const id = allApps.length + 100;
      allApps.push({ app_type: 0x40000000, appid: id });
      data.set(id, { strShortcutExe: exe, strShortcutLaunchOptions: options });
      return id;
    },
    SetShortcutName() {},
    SetShortcutLaunchOptions() {},
    RegisterForAppDetails(id, cb) {
      cb(data.get(id));
      return { unregister() {} };
    },
  };
  return {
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
