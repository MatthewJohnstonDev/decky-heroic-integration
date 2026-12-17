import { isShortcutAppEntry, type Host } from "../steam.ts";
import { releaseId, titleKey } from "../releases.ts";
import { optionalHostObject } from "./patch.ts";
import type { Game, IdentityMapping } from "../types";

type LibraryApp = Host["appStore"]["allApps"][number] & {
  display_name?: string;
  visible_in_game_list?: boolean;
  subscribed_to?: boolean;
  owner_account_id?: number;
  BIsOwned?: () => boolean;
  BIsBorrowed?: () => boolean;
  BIsOwnedByAnotherUser?: () => boolean;
  BIsShared?: () => boolean;
  BIsModOrShortcut?: () => boolean;
};

function inLibrary(app: LibraryApp): boolean {
  // Injected Heroic shortcuts can also report app_type=Game and BIsOwned().
  if (
    app.app_type !== 1 ||
    !Number.isInteger(app.appid) ||
    app.appid <= 0 ||
    isShortcutAppEntry(app) ||
    app.BIsModOrShortcut?.() ||
    app.visible_in_game_list === false
  )
    return false;
  return (
    app.BIsOwned?.() === true ||
    app.BIsBorrowed?.() === true ||
    app.BIsOwnedByAnotherUser?.() === true ||
    app.BIsShared?.() === true ||
    (app.visible_in_game_list === true &&
      (app.subscribed_to === true || Number(app.owner_account_id) > 0))
  );
}

export function indexSteamLibrary(host: Host) {
  const ids = new Set<number>();
  const titles = new Map<string, number | null>();
  const dated = new Map<string, number | null>();

  function add(index: Map<string, number | null>, title: string, id: number) {
    if (title) index.set(title, index.has(title) ? null : id);
  }

  const allApps = optionalHostObject(() => host?.appStore)?.allApps;
  for (const app of Array.isArray(allApps) ? (allApps as LibraryApp[]) : []) {
    try {
      if (!inLibrary(app) || ids.has(app.appid)) continue;
      ids.add(app.appid);
      const title = titleKey(app.display_name ?? "");
      add(titles, title, app.appid);
      // Steam sometimes disambiguates an older release with a trailing year.
      const parts = title.match(/^(.+) \(((?:19|20)\d{2})\)$/);
      if (parts) add(dated, parts[1], app.appid);
    } catch {
      // An unavailable Steam getter isn't evidence of library access.
    }
  }

  function includes(game: Game, mapping?: IdentityMapping): boolean {
    const id = releaseId(mapping);
    if (id && ids.has(id)) return true;
    if (
      mapping?.matchSource === "manual" ||
      mapping?.matchSource === "manual_unmatched"
    )
      return false;
    const title = titleKey(game.title);
    if (titles.has(title)) return !!titles.get(title);
    const alternate = dated.get(title);
    if (!alternate) return false;
    // Avoid conflating two releases solely because their years were stripped.
    return game.releaseYear
      ? titles.get(`${title} (${game.releaseYear})`) === alternate
      : !!mapping?.candidates?.some((c) => c.steamAppId === alternate);
  }

  return { ids, includes };
}
