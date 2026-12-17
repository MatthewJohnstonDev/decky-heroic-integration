import { routerHook } from "@decky/api";
import { findInReactTree } from "@decky/ui";
import { isValidElement } from "react";
import { DownloadRow } from "../InstallDialog";
import { RoutePatches, safeWrapMethod } from "./patch";

// SteamClient.Downloads controls Steam depot updates only. Keep this transfer
// separate so Steam's queue, pause and remove operations retain their meaning.
export function installDownloadsPage() {
  const path = "/library/downloads";
  const routes = new RoutePatches();
  let active = true;
  const patch = routerHook.addPatch(path, (tree) => {
    if (!active) return tree;
    try {
      const route = findInReactTree(
        tree,
        (node: any) => typeof node?.renderFunc === "function",
      );
      if (!route || routes.has(route)) return tree;
      const remove = safeWrapMethod(
        route,
        "renderFunc",
        (original) =>
          function (this: unknown, ...args: unknown[]) {
            const page = original.apply(this, args);
            if (!active) return page;
            return isValidElement(page) ? (
              <>
                <DownloadRow activeOnly />
                {page}
              </>
            ) : (
              page
            );
          },
      );
      if (remove) routes.set(route, remove);
    } catch {
      // Quick Access and the game page are still available.
    }
    return tree;
  });
  return () => {
    if (!active) return;
    active = false;
    routes.clear();
    routerHook.removePatch(path, patch);
  };
}
