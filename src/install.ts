import { toaster } from "@decky/api";
import { findInstallManager } from "./native/discovery";
import { api } from "./api";
import { showInstaller } from "./InstallDialog";
import { showUninstaller } from "./UninstallDialog";
import { activeDownload } from "./downloads";
import { applyInstallationState, getSession } from "./session";
import { updateManagedOptions } from "./shortcuts";
import {
  getHeroicGameByShortcutId,
  getNativeRegistrySnapshot,
  installNativeInstallWizardPatch,
  type NativeSteamHost,
} from "./nativeSteam";
import {
  shortcutGameId,
  heroicKeyOf,
  verifiedShortcutOptions,
  type Game,
} from "./steam";

function notify(game: Game, message: string) {
  void api
    .logDiagnostic(`Heroic ${heroicKeyOf(game)}: ${message}`)
    .catch(() => {});
  try {
    toaster?.toast?.({ title: game.title, body: message, playSound: false });
  } catch {
    // Toast availability must not affect the request.
  }
}

export function installHeroicHandoff(host: NativeSteamHost) {
  const manager = findInstallManager();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const requests = new Set<number>();
  const pending = new Map<string, number>();

  let reading: ReturnType<typeof api.installationState> | undefined;
  function refresh() {
    reading ??= readState().finally(() => {
      reading = undefined;
    });
    return reading;
  }

  async function readState() {
    const state = await api.installationState();
    if (disposed || !getNativeRegistrySnapshot().enabled) return state;
    const changed = applyInstallationState(state);
    for (const game of changed) {
      const key = heroicKeyOf(game);
      const id = getSession().liveShortcuts[key];
      if (id)
        void updateManagedOptions(host, game, id).catch(() => {
          if (!disposed)
            notify(
              game,
              "Could not update launch options. Sync shortcuts again.",
            );
        });
      if (game.installed && pending.delete(key))
        notify(game, "Installed in Heroic. Ready to play.");
    }
    for (const [key, deadline] of pending) {
      if (state.queued.includes(key)) {
        pending.set(key, Date.now() + 60000);
      } else if (state.installed[key]) {
        pending.delete(key);
        // A manual refresh may already have flipped game.installed before this poll ran.
        const game = getSession().games.find((g) => heroicKeyOf(g) === key);
        if (game && !changed.includes(game)) {
          const id = getSession().liveShortcuts[key];
          if (id)
            void updateManagedOptions(host, game, id).catch(() => {
              if (!disposed)
                notify(
                  game,
                  "Could not update launch options. Sync shortcuts again.",
                );
            });
          notify(game, "Installed in Heroic. Ready to play.");
        }
      } else if (Date.now() > deadline) {
        pending.delete(key);
      }
    }
    return state;
  }

  function schedule() {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(
      async () => {
        try {
          const session = getSession();
          if (!session.settings.injectIntoNativeLibrary) pending.clear();
          else if (
            !activeDownload() &&
            (pending.size || Object.keys(session.liveShortcuts).length)
          )
            await refresh();
        } catch {
          // A transient Decky error should not change the last known state.
        } finally {
          schedule();
        }
      },
      pending.size ? 4000 : 30000,
    );
  }

  async function request(id: number, game: Game) {
    if (requests.has(id) || disposed) return;
    requests.add(id);
    const key = heroicKeyOf(game);
    try {
      const verify = async () => {
        await verifiedShortcutOptions(host, id, game);
        const live = getHeroicGameByShortcutId(id);
        if (
          disposed ||
          !live ||
          heroicKeyOf(live) !== key ||
          getSession().liveShortcuts[key] !== id ||
          live.installed
        )
          throw Error("Shortcut changed. Refresh your library.");
      };
      if (activeDownload()) {
        await verify();
        return showInstaller({ host, game, verify });
      }
      const state = await refresh();
      if (disposed || !getNativeRegistrySnapshot().enabled) return;
      let current = getHeroicGameByShortcutId(id);
      if (!current || heroicKeyOf(current) !== key)
        throw Error("Shortcut changed. Refresh your library.");
      if (state.queued.includes(key)) {
        pending.set(key, Date.now() + 60000);
        return notify(game, "Already in Heroic’s download queue.");
      }
      if (!state.runners.includes(current.runner)) {
        // A runner may have no manifest yet. Recheck Heroic's store cache.
        const fresh = (await api.library()).games.find(
          (g) => heroicKeyOf(g) === key,
        );
        if (disposed) return;
        if (!fresh || fresh.installed)
          throw Error("Installation changed. Refresh your Heroic library.");
        current = fresh;
      }
      if (current.installed || state.installed[key])
        return notify(game, "Already installed. Select Play.");
      if (getSession().capabilities?.installMode !== "flatpak")
        throw Error("Open Heroic to install this game.");
      await verify();
      showInstaller({
        host,
        game: current,
        verify,
        fallback: async () => {
          const latest = await refresh();
          if (latest.repair?.includes(key))
            throw Error("Open Heroic to repair or uninstall this game.");
          if (latest.installed[key] || latest.queued.includes(key))
            throw Error("Installation changed. Refresh your Heroic library.");
          await verify();
          await host.SteamClient.Apps.RunGame(
            shortcutGameId(host, id),
            "",
            -1,
            200,
          );
          if (disposed) return;
          pending.set(key, Date.now() + 5 * 60000);
          schedule();
          notify(game, "Confirm installation and choose storage in Heroic.");
        },
      });
    } catch (error) {
      if (!disposed)
        notify(
          game,
          error instanceof Error ? error.message : "Could not open Heroic.",
        );
    } finally {
      requests.delete(id);
      schedule();
    }
  }

  // Steam has already asked for confirmation. The dialog then shows which
  // folder Heroic uses, checks it and starts the uninstall.
  function requestUninstall(id: number, game: Game) {
    if (disposed) return;
    const live = getHeroicGameByShortcutId(id);
    if (!live || heroicKeyOf(live) !== heroicKeyOf(game))
      return notify(game, "Shortcut changed. Refresh your library.");
    if (!live.installed) return notify(game, "Already uninstalled.");
    if (getSession().capabilities?.installMode !== "flatpak")
      return notify(game, "Open Heroic to uninstall this game.");
    showUninstaller({ host, game: live });
  }

  const remove = installNativeInstallWizardPatch(
    host,
    manager,
    request,
    requestUninstall,
  );
  schedule();
  return () => {
    disposed = true;
    clearTimeout(timer);
    remove();
  };
}
