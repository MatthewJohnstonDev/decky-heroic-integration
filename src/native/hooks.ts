import type { Game } from "../types";
import { reportHook } from "../health.ts";
import type { NativeSteamHost } from "./host";
import { optionalHostObject, safeWrapMethod } from "./patch.ts";
import {
  injectionEnabled,
  shortcutToSteamAppId,
  shortcutToSummary,
  shortcutToGame,
  emitDiag,
} from "./registry.ts";

export function runningAppId(host: NativeSteamHost): number | undefined {
  try {
    const ui = host.SteamUIStore;
    const id = ui?.MainRunningAppID;
    if (id && typeof ui?.NavigateToRunningApp === "function") return id;
  } catch {
    // Steam's main window may still be loading.
  }
}

// ExternalWeb's Back action can move through the sign-in history. Replace
// that route with the running game instead, without reading any browser data.
export function returnToRunningApp(host: NativeSteamHost, id: number): boolean {
  try {
    const ui = host.SteamUIStore;
    if (
      ui?.MainRunningAppID !== id ||
      typeof ui.NavigateToRunningApp !== "function"
    )
      return false;
    ui.NavigateToRunningApp(true);
    return true;
  } catch {
    return false;
  }
}

function rewriteStoreUrlIfHeroic(url: string): string {
  if (typeof url !== "string") return url;
  // Matches https://store.steampowered.com/app/<id>..., steam://store/<id>, /steamweb?.../app/<id>
  return url.replace(
    /((?:store\.steampowered\.com\/app\/|steam:\/\/(?:store|url\/StoreAppPage)\/))(\d+)/gi,
    (full, prefix: string, rawId: string) => {
      const sid = Number.parseInt(rawId, 10);
      const steamAppId = shortcutToSteamAppId.get(sid);
      return steamAppId ? `${prefix}${steamAppId}` : full;
    },
  );
}

export function installStoreBuilderPatch(
  builder: object | undefined,
): () => void {
  const cleanup = safeWrapMethod(
    builder,
    "BuildStoreAppURL",
    (original) =>
      function (this: unknown, id: number, ...args: unknown[]) {
        const mapped = injectionEnabled && shortcutToSteamAppId.get(id);
        if (mapped)
          emitDiag(`Game Info Store URL shortcut=${id} steam=${mapped}`);
        return original.call(this, mapped || id, ...args);
      },
  );
  emitDiag(
    `Game Info Store URL builder: ${cleanup ? "patched" : "unavailable"}`,
  );
  if (!cleanup)
    reportHook(
      "gameInfoStore",
      "failed",
      "Steam's store link builder was not found. Game Info links open the shortcut.",
    );
  return cleanup ?? (() => {});
}

// Store navigation accepts either a numeric AppID or an embedded Steam URL.
// Pass the original receiver, extra arguments and return value through once.
export function installNativeStoreLinkPatch(
  host: NativeSteamHost,
  navigation?: {
    Navigate?: (route: string, ...args: unknown[]) => unknown;
    NavigateToExternalWeb?: (url: string, ...args: unknown[]) => unknown;
  },
): () => void {
  const urlPatch = (obj: object | undefined, method: string) =>
    safeWrapMethod(
      obj,
      method,
      (original) =>
        function (this: unknown, url: string, ...rest: unknown[]) {
          return original.call(this, rewriteStoreUrlIfHeroic(url), ...rest);
        },
    );
  const cleanups = [
    urlPatch(navigation, "NavigateToExternalWeb"),
    urlPatch(navigation, "Navigate"),
    urlPatch(
      optionalHostObject(() => host.SteamUIStore),
      "Navigate",
    ),
    urlPatch(
      optionalHostObject(() => host.SteamClient?.URL),
      "ExecuteSteamURL",
    ),
    safeWrapMethod(
      optionalHostObject(() => host.SteamClient?.Apps),
      "ShowStore",
      (original) =>
        function (this: unknown, id: number, ...args: unknown[]) {
          return original.call(
            this,
            shortcutToSteamAppId.get(id) ?? id,
            ...args,
          );
        },
    ),
    safeWrapMethod(
      optionalHostObject(() => host.appStore),
      "GetStorePageURLForApp",
      (original) =>
        function (
          this: unknown,
          app: number | { appid?: number },
          ...rest: unknown[]
        ) {
          const id = typeof app === "number" ? app : app?.appid;
          const steamId = id && shortcutToSteamAppId.get(id);
          return steamId
            ? `https://store.steampowered.com/app/${steamId}/`
            : original.call(this, app, ...rest);
        },
    ),
  ];
  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]?.();
  };
}

/**
 * Supply Game Info descriptions and associations for synced Heroic shortcuts.
 */
export function installNativeAppDetailsPatch(
  host: NativeSteamHost,
): () => void {
  const ds = optionalHostObject(() => host?.appDetailsStore);
  if (!ds) {
    reportHook("appDetails", "failed", "Steam's game details store was not found.");
    return () => {};
  }
  const cleanups: (() => void)[] = [];

  const uDesc = safeWrapMethod(
    ds,
    "GetDescriptions",
    (orig) =>
      function patchedGetDescriptions(
        this: unknown,
        appId: number,
        ...rest: unknown[]
      ) {
        const base = orig.call(this, appId, ...rest);
        try {
          const game = shortcutToGame.get(appId);
          if (!game) return base;
          const summary = shortcutToSummary.get(appId);
          const text = summary?.shortDescription || game.description;
          if (!text) return base;
          if (base?.strSnippet || base?.strFullDescription) return base;
          const note = summary
            ? `\n\n[${game.store} via Heroic — Steam release metadata]`
            : `\n\n[${game.store} via Heroic]`;
          return {
            strFullDescription: `${text}${note}`,
            strSnippet: text,
          };
        } catch {
          return base;
        }
      },
  );
  if (uDesc) cleanups.push(uDesc);

  const uAssoc = safeWrapMethod(
    ds,
    "GetAssociations",
    (orig) =>
      function patchedGetAssociations(
        this: unknown,
        appId: number,
        ...rest: unknown[]
      ) {
        const base = orig.call(this, appId, ...rest);
        try {
          const game = shortcutToGame.get(appId);
          if (!game) return base;
          if (base?.rgDevelopers?.length || base?.rgPublishers?.length)
            return base;
          const summary = shortcutToSummary.get(appId);
          const devs = summary?.developers?.length
            ? summary.developers
            : game.developer
              ? [game.developer]
              : [];
          const pubs = summary?.publishers ?? [];
          if (!devs.length && !pubs.length) return base;
          return {
            rgDevelopers: devs.map((strName) => ({ strName, strURL: "" })),
            rgPublishers: pubs.map((strName) => ({ strName, strURL: "" })),
            rgFranchises: [],
          };
        } catch {
          return base;
        }
      },
  );
  if (uAssoc) cleanups.push(uAssoc);
  if (!uDesc || !uAssoc) {
    const missing = [!uDesc && "descriptions", !uAssoc && "developers"]
      .filter(Boolean)
      .join(" and ");
    reportHook(
      "appDetails",
      uDesc || uAssoc ? "degraded" : "failed",
      `Steam's game details changed. Heroic ${missing} are unavailable.`,
    );
  }

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

let installAvailable = false;
export function hasNativeInstallHandoff() {
  return installAvailable;
}

// Steam's game page uses the JS install manager. The lower-level CEF
// Installs object is usually frozen, so it can only be a secondary hook.
export function installNativeInstallWizardPatch(
  host: NativeSteamHost,
  manager: object | undefined,
  requestInstall: (id: number, game: Game) => void,
  requestUninstall: (id: number, game: Game) => void,
): () => void {
  function intercept(id: number, uninstall = false) {
    const game = injectionEnabled && shortcutToGame.get(id);
    if (!game) return false;
    (uninstall ? requestUninstall : requestInstall)(id, game);
    return true;
  }
  const app = safeWrapMethod(
    manager,
    "InstallApp",
    (original) =>
      function (this: unknown, id: number, ...args: unknown[]) {
        if (!intercept(id)) return original.call(this, id, ...args);
      },
  );
  const installs = optionalHostObject(() => host.SteamClient?.Installs);
  const wizard = (name: string, uninstall: boolean) =>
    safeWrapMethod(
      installs,
      name,
      (original) =>
        function (this: unknown, ids: number[], ...args: unknown[]) {
          if (
            Array.isArray(ids) &&
            ids.length === 1 &&
            intercept(ids[0], uninstall)
          )
            return;
          return original.call(this, ids, ...args);
        },
    );
  let active = true;
  const install = wizard("OpenInstallWizard", false);
  const uninstall = wizard("OpenUninstallWizard", true);
  installAvailable = !!(app || install);
  emitDiag(`Install hooks manager=${!!app} wizard=${!!install}`);
  if (!installAvailable)
    reportHook(
      "installWizard",
      "failed",
      "Steam's Install button can't open the Heroic installer. Install from Quick Access.",
    );
  return () => {
    if (!active) return;
    active = false;
    installAvailable = false;
    uninstall?.();
    install?.();
    app?.();
  };
}
