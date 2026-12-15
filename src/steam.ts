export type Game = {
  runner: string;
  store: string;
  id: string;
  title: string;
  installed: boolean;
  modified: number;
};
type Details = { strShortcutExe: string; strShortcutLaunchOptions: string };
type Steam = {
  Apps: {
    RegisterForAppDetails(
      id: number,
      callback: (data: Details) => void,
    ): { unregister(): void };
    AddShortcut(
      name: string,
      exe: string,
      start: string,
      options: string,
    ): Promise<number>;
    SetShortcutName(id: number, name: string): void;
    SetShortcutLaunchOptions(id: number, options: string): void;
    RunGame(id: string, args: string, controller: number, source: number): void;
  };
};
type Store = {
  allApps: { app_type: number; appid: number }[];
  GetAppOverviewByAppID(id: number): unknown;
};
export type Host = { SteamClient: Steam; appStore: Store };

function inspect(apps: Steam["Apps"], id: number) {
  let subscription: { unregister(): void } | undefined;
  let timeout: ReturnType<typeof setTimeout>;
  return new Promise<Details>((resolve, reject) => {
    timeout = setTimeout(
      () =>
        reject(
          Error(
            "Steam shortcut details timed out. Retry once the library loads.",
          ),
        ),
      2500,
    );
    subscription = apps.RegisterForAppDetails(id, (d) => {
      if (
        typeof d?.strShortcutExe === "string" &&
        typeof d.strShortcutLaunchOptions === "string"
      )
        resolve(d);
    });
  }).finally(() => {
    clearTimeout(timeout);
    subscription?.unregister();
  });
}

function matches(d: Details, g: Game) {
  const exe = d.strShortcutExe.replace(/"/g, "").trim();
  const opts = d.strShortcutLaunchOptions;
  if (
    !["flatpak", "/usr/bin/flatpak"].includes(exe) ||
    !/^run com\.heroicgameslauncher\.hgl\s/.test(opts)
  )
    return false;
  const raw = opts.match(/heroic:\/\/launch\?[^"\s]+/)?.[0];
  if (!raw) return false;
  const params = new URL(raw).searchParams;
  return params.get("appName") === g.id && params.get("runner") === g.runner;
}

let pending = false;
export async function prepare(host: Host, g: Game, create: boolean) {
  if (pending) throw Error("Another shortcut check is running.");
  pending = true;
  try {
    if (
      !g.installed ||
      !/^(legendary|gog|nile)$/.test(g.runner) ||
      !/^[\w.-]+$/.test(g.id)
    )
      throw Error("Game unavailable. Refresh the library.");
    const apps = host.SteamClient?.Apps,
      store = host.appStore;
    if (
      !apps?.RegisterForAppDetails ||
      !store?.allApps?.length ||
      !store.GetAppOverviewByAppID
    )
      throw Error("Steam library unavailable. Open Heroic instead.");
    const shortcuts = store.allApps.filter((a) => a.app_type === 0x40000000);
    for (let i = 0; i < shortcuts.length; i += 16) {
      const batch = shortcuts.slice(i, i + 16);
      const details = await Promise.all(
        batch.map((a) => inspect(apps, a.appid)),
      );
      const found = batch.find((_, j) => matches(details[j], g));
      if (found) return found.appid;
    }
    if (!create) return null;
    if (
      !apps.AddShortcut ||
      !apps.SetShortcutName ||
      !apps.SetShortcutLaunchOptions
    )
      throw Error("Steam cannot create shortcuts on this client.");
    const opts =
      'run com.heroicgameslauncher.hgl --no-gui "heroic://launch?appName=' +
      g.id +
      "&runner=" +
      g.runner +
      '"';
    const id = await apps.AddShortcut(
      g.title,
      '"/usr/bin/flatpak"',
      '"/usr/bin"',
      opts,
    );
    if (!Number.isInteger(id) || id <= 0)
      throw Error("Steam declined the shortcut.");
    apps.SetShortcutName(id, g.title);
    apps.SetShortcutLaunchOptions(id, opts);
    for (let i = 0; i < 30; i++) {
      if (
        store.GetAppOverviewByAppID(id) &&
        store.allApps.some((a) => a.appid === id && a.app_type === 0x40000000)
      ) {
        if (matches(await inspect(apps, id), g)) return id;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("Check the new shortcut in Steam before retrying.");
  } finally {
    pending = false;
  }
}
