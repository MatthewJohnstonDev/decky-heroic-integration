import { heroicKeyOf, type ShortcutScan } from "./steam.ts";
import type { Game, IdentityMapping } from "./types";

// Only use titles to avoid creating shortcuts. Keep edition words, numbers,
// diacritics and meaningful punctuation (e.g. a trailing "+" or "#").
export function titleKey(title: string) {
  return title
    .normalize("NFC")
    .replace(/[™®©]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/:|[–—]|\s+-\s+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function releaseId(mapping?: IdentityMapping) {
  return mapping?.matchSource === "auto" || mapping?.matchSource === "manual"
    ? (mapping.steamAppId ?? undefined)
    : undefined;
}

const storeOrder = ["legendary", "gog", "nile"];
export function compareCopies(a: Game, b: Game) {
  return (
    Number(b.installed) - Number(a.installed) ||
    storeOrder.indexOf(a.runner) - storeOrder.indexOf(b.runner) ||
    a.title.localeCompare(b.title) ||
    heroicKeyOf(a).localeCompare(heroicKeyOf(b))
  );
}

// Seed from the whole live inventory, even for an installed-only sync.
// A local shortcut ID always remains exclusive to its own Heroic key.
export function indexHeroicCopies(
  games: Game[],
  mappings: Record<string, IdentityMapping>,
  scan: ShortcutScan,
) {
  const ids = new Set<number>();
  const titles = new Map<string, { id?: number; year?: number | null }[]>();

  function record(game: Game, mapping?: IdentityMapping) {
    const id = releaseId(mapping);
    if (id) ids.add(id);
    if (mapping?.matchSource === "manual_unmatched") return;
    const title = titleKey(game.title);
    const copies = titles.get(title) ?? [];
    copies.push({ id, year: game.releaseYear });
    titles.set(title, copies);
  }

  const byKey = new Map(games.map((game) => [heroicKeyOf(game), game]));
  for (const key of [...Object.keys(scan.games), ...scan.duplicates]) {
    const game = byKey.get(key);
    if (game) record(game, mappings[key]);
    else {
      // A temporarily unavailable store can still have a live Steam shortcut.
      const id = releaseId(mappings[key]);
      if (id) ids.add(id);
    }
  }

  function includes(game: Game, mapping?: IdentityMapping) {
    const id = releaseId(mapping);
    if (id && ids.has(id)) return true;
    if (mapping?.matchSource === "manual_unmatched") return false;
    const title = titleKey(game.title);
    return (
      !!title &&
      !!titles
        .get(title)
        ?.some(
          (copy) =>
            !(copy.id && id && copy.id !== id) &&
            !(
              copy.year &&
              game.releaseYear &&
              Math.abs(copy.year - game.releaseYear) > 1
            ),
        )
    );
  }
  return { includes, record };
}
