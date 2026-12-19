import { api } from "./api";
import { installHeroicHandoff } from "./install";
import { watchDownloads } from "./downloads";
import { watchLibraryMatch } from "./libraryMatch";
import { closeDialog } from "./modal";
import { installDownloadsPage } from "./native/downloadsPage";
import { definePlugin, routerHook } from "@decky/api";
import { Navigation } from "@decky/ui";
import { refreshLibrarySession, startLibrarySession } from "./session";
import { QuickAccess } from "./QuickAccess";
import { HeroicLibraryPage } from "./HeroicLibraryPage";
import { installInteropBridge } from "./interop";
import {
  installNativeAppPagePatch,
  installGameInfoStorePatch,
} from "./NativeGameInfo";
import {
  installNativeAppDetailsPatch,
  installNativeCollectionPatch,
  installNativeStoreLinkPatch,
  setNativeDiagnosticLogger,
  type NativeSteamHost,
} from "./nativeSteam";
import { HEROIC_LIBRARY_ROUTE } from "./types";
import { autoBackupCollections } from "./backupActions";
import { clearHooks, forgetHook, hookReported, reportHook } from "./health";

const host = window as unknown as NativeSteamHost;

export default definePlugin(() => {
  const stopSession = startLibrarySession();
  setNativeDiagnosticLogger((msg) => {
    void api.logDiagnostic(msg).catch(() => {});
  });
  const cleanups: (() => void)[] = [];
  function install(label: string, init: () => () => void) {
    forgetHook(label);
    try {
      const remove = init();
      // A hook may already have reported a missing Steam interface.
      if (!hookReported(label)) reportHook(label, "ok");
      cleanups.push(() => {
        try {
          remove();
        } catch {
          void api
            .logDiagnostic(`Could not remove ${label} hook`)
            .catch(() => {});
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reportHook(label, "failed", message.slice(0, 200));
      void api
        .logDiagnostic(`Skipping ${label} hook: ${message}`)
        .catch(() => {});
    }
  }

  install("interop", () => installInteropBridge());
  install("collections", () => installNativeCollectionPatch(host));
  install("downloadStatus", () => watchDownloads(host));
  install("libraryMatch", watchLibraryMatch);
  install("downloadsPage", installDownloadsPage);
  install("installer", () => closeDialog);
  install("installWizard", () => installHeroicHandoff(host));
  install("storeLink", () => installNativeStoreLinkPatch(host, Navigation));
  install("appDetails", () => installNativeAppDetailsPatch(host));
  install("appPage", installNativeAppPagePatch);
  install("gameInfoStore", installGameInfoStorePatch);
  install("libraryRoute", () => {
    routerHook.addRoute(HEROIC_LIBRARY_ROUTE, () => (
      <HeroicLibraryPage host={host} />
    ));
    return () => routerHook.removeRoute(HEROIC_LIBRARY_ROUTE);
  });

  // Hydrate Heroic library + scan existing Steam shortcuts on boot so native
  // Steam All Games / Installed & Game Pages work immediately without opening QAM.
  void refreshLibrarySession(host);

  // Give Steam time to load collections from local storage before taking an
  // automatic backup. Nothing is written if assignments are unchanged.
  const backupTimer = setTimeout(
    () => void autoBackupCollections(host),
    90_000,
  );
  cleanups.push(() => clearTimeout(backupTimer));

  return {
    name: "Heroic Integration",
    icon: (
      <svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor">
        <path d="M3 3h5v7h8V3h5v18h-5v-7H8v7H3z" />
      </svg>
    ),
    content: <QuickAccess host={host} />,
    onDismount() {
      stopSession();
      for (const remove of cleanups.splice(0).reverse()) remove();
      setNativeDiagnosticLogger(null);
      clearHooks();
    },
  };
});
