import type { ArtworkBundle, Game } from "./types";

export type { Game };

export type Details = {
  strShortcutExe: string;
  strShortcutLaunchOptions: string;
};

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
    SetShortcutExe?: (id: number, path: string) => void;
    SetShortcutStartDir?: (id: number, dir: string) => void;
    SetShortcutLaunchOptions(id: number, options: string): void;
    RemoveShortcut?: (id: number) => void;
    SetCustomArtworkForApp?: (
      id: number,
      base64: string,
      ext: string,
      assetType: number,
    ) => Promise<unknown> | unknown;
    RunGame(id: string, args: string, controller: number, source: number): void;
    ShowStore?: (appId: number) => void;
    RegisterForAppOverviewChanges?: (callback: (data: ArrayBuffer) => void) => { unregister?: () => void } | void;
  };
  URL?: {
    ExecuteSteamURL?: (url: string) => void;
  };
  Installs?: {
    OpenInstallWizard?: (appIds: number[]) => void;
    OpenUninstallWizard?: (appIds: number[], dontPrompt: boolean) => void;
  };
};

// Steam assigns non-Steam shortcut AppIDs with the high bit set (>= 0x80000000).
// Checking app_type, the high bit, and our in-memory marker ensures we always recognize
// Heroic shortcuts even when platform metadata overrides app_type to EAppType.Game (1).
export function isShortcutAppEntry(a: {
  app_type: number;
  appid: number;
  __dhiHeroicShortcut?: boolean;
}): boolean {
  return (
    a.app_type === 0x40000000 ||
    a.appid >= 2147483648 ||
    a.__dhiHeroicShortcut === true
  );
}

export function buildHeroicLaunchOptions(g: Pick<Game, "runner" | "id" | "installed">): string {
  const guiFlag = g.installed ? "--no-gui " : "";
  return `run com.heroicgameslauncher.hgl ${guiFlag}"heroic://launch?appName=${g.id}&runner=${g.runner}"`;
}

type Store = {
  allApps: { app_type: number; appid: number }[];
  GetAppOverviewByAppID(id: number): unknown;
  GetStorePageURLForApp?: (app: unknown) => string;
};

export type Host = { SteamClient: Steam; appStore: Store };

export function heroicKeyOf(g: Pick<Game, "key" | "runner" | "id">): string {
  return g.key || `${g.runner}:${g.id}`;
}

function inspect(apps: Steam["Apps"], id: number, timeoutMs = 2500) {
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
      timeoutMs,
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

export function parseHeroicShortcut(
  d: Details | null | undefined,
): { runner: string; id: string; key: string } | null {
  if (
    !d ||
    typeof d.strShortcutExe !== "string" ||
    typeof d.strShortcutLaunchOptions !== "string"
  ) {
    return null;
  }
  const exe = d.strShortcutExe.replace(/"/g, "").trim();
  const opts = d.strShortcutLaunchOptions;
  if (
    !["flatpak", "/usr/bin/flatpak"].includes(exe) ||
    !/^run com\.heroicgameslauncher\.hgl\s/.test(opts)
  ) {
    return null;
  }
  const raw = opts.match(/heroic:\/\/launch\?[^"\s]+/)?.[0];
  if (!raw) return null;
  try {
    const params = new URL(raw).searchParams;
    const id = params.get("appName");
    const runner = params.get("runner");
    if (
      !id ||
      !runner ||
      !/^(legendary|gog|nile)$/.test(runner) ||
      !/^[\w.-]+$/.test(id)
    ) {
      return null;
    }
    return { runner, id, key: `${runner}:${id}` };
  } catch {
    return null;
  }
}

export function isHeroicLauncherShortcut(d: Details | null | undefined): boolean {
  if (
    !d ||
    typeof d.strShortcutExe !== "string" ||
    typeof d.strShortcutLaunchOptions !== "string"
  ) {
    return false;
  }
  const exe = d.strShortcutExe.replace(/"/g, "").trim();
  const opts = d.strShortcutLaunchOptions.trim();
  if (exe.toLowerCase().includes("heroic")) return !opts.includes("heroic://launch");
  return (
    ["flatpak", "/usr/bin/flatpak"].includes(exe) &&
    /^run\b/.test(opts) &&
    opts.includes("com.heroicgameslauncher.hgl") &&
    !opts.includes("heroic://launch")
  );
}

function matches(d: Details, g: Game) {
  const parsed = parseHeroicShortcut(d);
  return parsed !== null && parsed.id === g.id && parsed.runner === g.runner;
}

export async function scanHeroicShortcuts(
  host: Host,
): Promise<{ games: Record<string, number>; heroicAppId: number | null }> {
  const games: Record<string, number> = {};
  let heroicAppId: number | null = null;
  const apps = host?.SteamClient?.Apps;
  const store = host?.appStore;
  if (!apps?.RegisterForAppDetails || !Array.isArray(store?.allApps)) {
    return { games, heroicAppId };
  }
  const shortcuts = store.allApps.filter(isShortcutAppEntry);
  for (let i = 0; i < shortcuts.length; i += 16) {
    const batch = shortcuts.slice(i, i + 16);
    const details = await Promise.all(
      batch.map((a) => inspect(apps, a.appid, 1200).catch(() => null)),
    );
    for (let j = 0; j < batch.length; j++) {
      const d = details[j];
      if (!d) continue;
      const parsed = parseHeroicShortcut(d);
      if (parsed) {
        games[parsed.key] = batch[j].appid;
      } else if (heroicAppId === null && isHeroicLauncherShortcut(d)) {
        heroicAppId = batch[j].appid;
      }
    }
  }
  return { games, heroicAppId };
}

export async function applyShortcutArtwork(
  host: Host,
  shortcutId: number,
  artwork: ArtworkBundle,
): Promise<{ supported: boolean; applied: string[] }> {
  const fn = host?.SteamClient?.Apps?.SetCustomArtworkForApp;
  if (typeof fn !== "function") {
    return { supported: false, applied: [] };
  }
  const applied: string[] = [];
  // Steam ELibraryAssetType: 0 = Capsule (grid), 1 = Hero, 2 = Logo, 3 = Header
  const targets: [keyof ArtworkBundle, number][] = [
    ["grid", 0],
    ["hero", 1],
    ["logo", 2],
    ["header", 3],
  ];
  for (const [slot, assetType] of targets) {
    const asset = artwork[slot];
    if (!asset?.base64 || (asset.ext !== "jpg" && asset.ext !== "png")) continue;
    try {
      await fn.call(host.SteamClient.Apps, shortcutId, asset.base64, asset.ext, assetType);
      applied.push(slot);
    } catch {
      // Fail closed per artwork slot so partial success or Steam API changes stay safe
    }
  }
  return { supported: true, applied };
}

export async function ensureHeroicShortcut(
  host: Host,
  g: Game,
  existingShortcutId?: number | null,
  options: { allowUninstalled?: boolean; updateLaunchOptions?: boolean } = {},
): Promise<{ shortcutId: number; created: boolean }> {
  if (!/^(legendary|gog|nile)$/.test(g.runner) || !/^[\w.-]+$/.test(g.id)) {
    throw Error("Invalid Heroic game identifier.");
  }
  if (!g.installed && !options.allowUninstalled) {
    throw Error("Game is not installed.");
  }
  const apps = host.SteamClient?.Apps;
  const store = host.appStore;
  if (!apps?.AddShortcut || !apps.SetShortcutName || !apps.SetShortcutLaunchOptions || !store) {
    throw Error("Steam shortcut API unavailable on this client.");
  }

  const desiredOpts = buildHeroicLaunchOptions(g);
  if (
    typeof existingShortcutId === "number" &&
    existingShortcutId > 0 &&
    store.GetAppOverviewByAppID(existingShortcutId)
  ) {
    if (options.updateLaunchOptions) {
      try {
        apps.SetShortcutExe?.(existingShortcutId, "/usr/bin/flatpak");
        apps.SetShortcutStartDir?.(existingShortcutId, "/usr/bin");
        apps.SetShortcutLaunchOptions(existingShortcutId, desiredOpts);
      } catch {
        // Non-fatal
      }
    }
    return { shortcutId: existingShortcutId, created: false };
  }

  const id = await apps.AddShortcut(
    g.title,
    "/usr/bin/flatpak",
    "/usr/bin",
    desiredOpts,
  );
  if (!Number.isInteger(id) || id <= 0) {
    throw Error(`Steam declined shortcut creation for ${g.title}.`);
  }
  apps.SetShortcutName(id, g.title);
  apps.SetShortcutLaunchOptions(id, desiredOpts);

  for (let i = 0; i < 20; i++) {
    if (store.GetAppOverviewByAppID(id)) {
      return { shortcutId: id, created: true };
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  return { shortcutId: id, created: true };
}

export function removeSteamShortcut(host: Host, shortcutId: number): boolean {
  const fn = host?.SteamClient?.Apps?.RemoveShortcut;
  if (typeof fn !== "function" || !Number.isInteger(shortcutId) || shortcutId <= 0) {
    return false;
  }
  try {
    fn.call(host.SteamClient.Apps, shortcutId);
    return true;
  } catch {
    return false;
  }
}

export async function openHeroicLauncher(
  host: Host,
  heroicAppId?: number | null,
): Promise<{ launched: boolean; message: string }> {
  const apps = host?.SteamClient?.Apps;
  if (!apps?.RunGame) {
    return {
      launched: false,
      message: "Steam launch API unavailable. Open Heroic Games Launcher directly.",
    };
  }
  let targetId = heroicAppId ?? null;
  if (!targetId) {
    const scan = await scanHeroicShortcuts(host);
    targetId = scan.heroicAppId;
  }
  if (targetId) {
    apps.RunGame(String(targetId), "", -1, 200);
    return { launched: true, message: "Opened Heroic Games Launcher via Steam." };
  }
  return {
    launched: false,
    message:
      "Add Heroic Games Launcher as a non-Steam app or open it in Desktop Mode to install/manage games.",
  };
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
    const shortcuts = store.allApps.filter(isShortcutAppEntry);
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
      "/usr/bin/flatpak",
      "/usr/bin",
      opts,
    );
    if (!Number.isInteger(id) || id <= 0)
      throw Error("Steam declined the shortcut.");
    apps.SetShortcutName(id, g.title);
    apps.SetShortcutLaunchOptions(id, opts);
    for (let i = 0; i < 30; i++) {
      if (
        store.GetAppOverviewByAppID(id) &&
        store.allApps.some((a) => a.appid === id && isShortcutAppEntry(a))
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
