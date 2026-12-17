import type { ArtworkBundle, Game } from "./types";

export type { Game };

export type Details = {
  strShortcutExe: string;
  strShortcutLaunchOptions?: string;
  strLaunchOptions?: string;
  unAppID?: number;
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
    RegisterForAppOverviewChanges?: (
      callback: (data: ArrayBuffer) => void,
    ) => { unregister?: () => void } | void;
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

export function buildHeroicLaunchOptions(
  g: Pick<Game, "runner" | "id" | "installed">,
): string {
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

// The current Steam properties editor uses strLaunchOptions. Older
// callbacks also expose a shortcut-specific field. Never guess on conflict.
function launchOptions(details: Details): string | undefined {
  const { strLaunchOptions: current, strShortcutLaunchOptions: legacy } =
    details;
  if (current && legacy && current !== legacy) return undefined;
  return current || (legacy ?? current);
}

function maybeHeroicExe(exe: string): boolean {
  const cleaned = exe.replace(/"/g, "").trim();
  return (
    ["flatpak", "/usr/bin/flatpak"].includes(cleaned) ||
    cleaned.toLowerCase().includes("heroic")
  );
}

function validId(id: number) {
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff;
}

function inspect(
  apps: Steam["Apps"],
  id: number,
  timeoutMs = 2500,
  creating = false,
) {
  let subscription: { unregister(): void } | undefined;
  let timeout: ReturnType<typeof setTimeout>;
  let retry: ReturnType<typeof setTimeout> | undefined;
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
        (d.unAppID == null || d.unAppID === id) &&
        (!maybeHeroicExe(d.strShortcutExe) ||
          typeof launchOptions(d) === "string")
      ) {
        // Keep listening briefly for clients that update the same subscription.
        if (creating && launchOptions(d) === "")
          retry ??= setTimeout(() => resolve(d), 100);
        else resolve(d);
      }
    });
  }).finally(() => {
    clearTimeout(timeout);
    clearTimeout(retry);
    subscription?.unregister?.();
  });
}

export function parseHeroicShortcut(
  d: Details | null | undefined,
): { runner: string; id: string; key: string } | null {
  if (
    !d ||
    typeof d.strShortcutExe !== "string" ||
    typeof launchOptions(d) !== "string"
  ) {
    return null;
  }
  const exe = d.strShortcutExe.replace(/"/g, "").trim();
  const opts = launchOptions(d)!;
  if (
    !["flatpak", "/usr/bin/flatpak"].includes(exe) ||
    !/^run com\.heroicgameslauncher\.hgl\s/.test(opts)
  ) {
    return null;
  }
  const urls = opts.match(/heroic:\/\/launch\?[^"\s]+/g);
  if (urls?.length !== 1) return null;
  const raw = urls[0];
  try {
    const params = new URL(raw).searchParams;
    const id = params.get("appName");
    const runner = params.get("runner");
    if (
      !id ||
      !runner ||
      params.getAll("appName").length !== 1 ||
      params.getAll("runner").length !== 1 ||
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

export function isHeroicLauncherShortcut(
  d: Details | null | undefined,
): boolean {
  if (
    !d ||
    typeof d.strShortcutExe !== "string" ||
    typeof launchOptions(d) !== "string"
  ) {
    return false;
  }
  const exe = d.strShortcutExe.replace(/"/g, "").trim();
  const opts = launchOptions(d)!.trim();
  if (exe.toLowerCase().includes("heroic"))
    return !opts.includes("heroic://launch");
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

export function shortcutGameId(host: Host, id: number): string {
  const overview = host.appStore.GetAppOverviewByAppID(id) as {
    GetGameID?: () => string;
  } | null;
  const gameId = overview?.GetGameID?.();
  return gameId && gameId !== "0" ? gameId : String(id);
}

export async function verifiedShortcutOptions(
  host: Host,
  id: number,
  game: Game,
) {
  if (!validId(id) || !host.appStore.GetAppOverviewByAppID(id))
    throw Error("Steam shortcut unavailable. Refresh the library.");
  const details = await inspect(host.SteamClient.Apps, id);
  if (!matches(details, game))
    throw Error("Steam shortcut changed. Sync the library again.");
  return launchOptions(details)!;
}

export type ShortcutScan = {
  games: Record<string, number>;
  heroicAppId: number | null;
  complete: boolean;
  duplicates: Set<string>;
  knownIds: Set<number>;
};

export function emptyScan(): ShortcutScan {
  return {
    games: {},
    heroicAppId: null,
    complete: false,
    duplicates: new Set(),
    knownIds: new Set(),
  };
}

export async function scanHeroicShortcuts(
  host: Host,
  signal?: AbortSignal,
): Promise<ShortcutScan> {
  const scan = emptyScan();
  const apps = host?.SteamClient?.Apps;
  const all = host?.appStore?.allApps;
  if (!apps?.RegisterForAppDetails || !Array.isArray(all) || !all.length)
    return scan;
  scan.complete = true;
  scan.knownIds = new Set(all.map((app) => app.appid));
  const shortcuts = all.filter(isShortcutAppEntry);
  for (let i = 0; i < shortcuts.length; i += 16) {
    signal?.throwIfAborted();
    const batch = shortcuts.slice(i, i + 16);
    const details = await Promise.all(
      batch.map((a) => inspect(apps, a.appid, 1200).catch(() => null)),
    );
    for (const [index, detail] of details.entries()) {
      const id = batch[index].appid;
      if (!detail || !validId(id)) {
        scan.complete = false;
        continue;
      }
      const parsed = parseHeroicShortcut(detail);
      if (parsed) {
        const key = parsed.key;
        if (scan.games[key] && scan.games[key] !== id) {
          scan.duplicates.add(key);
          delete scan.games[key];
        } else if (!scan.duplicates.has(key)) {
          scan.games[key] = id;
        }
      } else if (!scan.heroicAppId && isHeroicLauncherShortcut(detail)) {
        scan.heroicAppId = id;
      }
    }
  }
  return scan;
}

export async function applyShortcutArtwork(
  host: Host,
  shortcutId: number,
  artwork: ArtworkBundle,
  signal?: AbortSignal,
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
    signal?.throwIfAborted();
    const asset = artwork[slot];
    if (!asset?.base64 || (asset.ext !== "jpg" && asset.ext !== "png"))
      continue;
    try {
      await fn.call(
        host.SteamClient.Apps,
        shortcutId,
        asset.base64,
        asset.ext,
        assetType,
      );
      applied.push(slot);
    } catch {
      // Fail closed per artwork slot so partial success or Steam API changes stay safe
    }
  }
  return { supported: true, applied };
}

export type ShortcutResult = { shortcutId: number; created: boolean };

export async function syncManagedOptions(
  host: Host,
  game: Game,
  id: number,
  ownsShortcut: () => boolean,
): Promise<void> {
  if (!ownsShortcut()) return;
  const current = await verifiedShortcutOptions(host, id, game);
  // Only change the exact command we generated for the opposite install state.
  if (
    current ===
      buildHeroicLaunchOptions({ ...game, installed: !game.installed }) &&
    ownsShortcut()
  ) {
    host.SteamClient.Apps.SetShortcutLaunchOptions(
      id,
      buildHeroicLaunchOptions(game),
    );
  }
}

export async function removeManagedShortcut(
  host: Host,
  game: Game,
  id: number,
  ownsShortcut: () => boolean,
): Promise<boolean> {
  const apps = host.SteamClient?.Apps;
  if (!apps?.RemoveShortcut || !ownsShortcut()) return false;
  const current = await verifiedShortcutOptions(host, id, game);
  if (
    !ownsShortcut() ||
    ![true, false].some(
      (installed) =>
        current === buildHeroicLaunchOptions({ ...game, installed }),
    )
  )
    return false;
  await apps.RemoveShortcut(id);
  return true;
}

// Single entry point for lookup/creation in Quick Access, Details and bulk sync.
// A partial scan can confirm an existing shortcut, never that one is absent.
const pending = new Set<string>();

function inventoryChanged(host: Host, scan: ShortcutScan) {
  const all = host.appStore?.allApps;
  return (
    !Array.isArray(all) ||
    !all.length ||
    all.some((app) => !scan.knownIds.has(app.appid))
  );
}

export async function resolveShortcut(
  host: Host,
  game: Game,
  options: {
    create: boolean;
    allowUninstalled?: boolean;
    scan?: ShortcutScan;
    canCreate?: (scan: ShortcutScan) => boolean;
    signal?: AbortSignal;
  },
): Promise<ShortcutResult | null> {
  const key = heroicKeyOf(game);
  if (
    !/^(legendary|gog|nile)$/.test(game.runner) ||
    !/^[\w.-]{1,200}$/.test(game.id) ||
    key !== `${game.runner}:${game.id}` ||
    (!game.installed && !options.allowUninstalled)
  ) {
    throw Error("Game unavailable. Refresh the library.");
  }
  if (pending.has(key)) throw Error("Another shortcut check is running.");
  pending.add(key);
  try {
    const scan =
      options.scan ?? (await scanHeroicShortcuts(host, options.signal));
    options.signal?.throwIfAborted();
    // A bulk scan can be minutes old. Reuse it for our own additions, but
    // inspect new IDs from Steam or another tool before claiming a game.
    if (options.create && scan.complete && inventoryChanged(host, scan)) {
      Object.assign(scan, await scanHeroicShortcuts(host, options.signal));
      options.signal?.throwIfAborted();
      if (scan.complete && inventoryChanged(host, scan)) scan.complete = false;
    }
    if (scan.duplicates.has(key))
      throw Error(
        "Multiple shortcuts match this game. Check Steam before syncing.",
      );
    const id = scan.games[key];
    if (id) {
      await verifiedShortcutOptions(host, id, game);
      return { shortcutId: id, created: false };
    }
    if (!scan.complete)
      throw Error(
        "Steam shortcut scan incomplete. Refresh before adding games.",
      );
    // Evaluate bulk exclusions after any rescan, immediately before creation.
    if (!options.create || options.canCreate?.(scan) === false) return null;
    const apps = host.SteamClient.Apps;
    if (
      !apps.AddShortcut ||
      !apps.SetShortcutName ||
      !apps.SetShortcutLaunchOptions ||
      !host.appStore.GetAppOverviewByAppID
    )
      throw Error("Steam cannot create shortcuts on this client.");
    const opts = buildHeroicLaunchOptions(game);
    const createdId = await apps.AddShortcut(
      game.title,
      "/usr/bin/flatpak",
      "/usr/bin",
      opts,
    );
    if (!validId(createdId)) throw Error("Steam declined the shortcut.");
    if (scan.knownIds.has(createdId))
      throw Error(
        "Steam returned an existing shortcut. Check it before retrying.",
      );
    scan.knownIds.add(createdId);
    options.signal?.throwIfAborted();
    apps.SetShortcutName(createdId, game.title);
    apps.SetShortcutLaunchOptions(createdId, opts);
    const deadline = Date.now() + 3000;
    for (let i = 0; i < 30 && Date.now() < deadline; i++) {
      options.signal?.throwIfAborted();
      if (
        host.appStore.GetAppOverviewByAppID(createdId) &&
        host.appStore.allApps.some(
          (a) => a.appid === createdId && isShortcutAppEntry(a),
        )
      ) {
        // Steam can publish the overview before its launch options. Only an
        // empty value is provisional. Never claim a conflicting shortcut.
        const details = await inspect(
          apps,
          createdId,
          deadline - Date.now(),
          true,
        );
        options.signal?.throwIfAborted();
        if (launchOptions(details) === "") continue;
        if (!matches(details, game) || launchOptions(details) !== opts)
          throw Error("Steam shortcut changed. Sync the library again.");
        scan.games[key] = createdId;
        return { shortcutId: createdId, created: true };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("Check the new shortcut in Steam before retrying.");
  } finally {
    pending.delete(key);
  }
}

export async function openHeroicLauncher(
  host: Host,
  heroicAppId?: number | null,
  signal?: AbortSignal,
): Promise<{ launched: boolean; message: string }> {
  const apps = host?.SteamClient?.Apps;
  if (!apps?.RunGame) {
    return {
      launched: false,
      message:
        "Steam launch API unavailable. Open Heroic Games Launcher directly.",
    };
  }
  let targetId = heroicAppId ?? null;
  if (targetId && !host.appStore?.GetAppOverviewByAppID?.(targetId)) {
    targetId = null;
  }
  if (!targetId) {
    const scan = await scanHeroicShortcuts(host, signal);
    targetId = scan.heroicAppId;
  }
  if (targetId) {
    if (!isHeroicLauncherShortcut(await inspect(apps, targetId)))
      throw Error("Heroic launcher shortcut changed. Refresh your library.");
    signal?.throwIfAborted();
    await apps.RunGame(shortcutGameId(host, targetId), "", -1, 200);
    return {
      launched: true,
      message: "Opened Heroic Games Launcher via Steam.",
    };
  }
  return {
    launched: false,
    message:
      "Add Heroic Games Launcher as a non-Steam app or open it in Desktop Mode to install/manage games.",
  };
}
