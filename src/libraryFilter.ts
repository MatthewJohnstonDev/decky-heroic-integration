import type { Game } from "./types";

export type LibraryOrder = "installed" | "az" | "za" | "reviews" | "protondb";
const fold = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function filterLibrary(
  games: Game[],
  filters: {
    query: string;
    store?: string;
    installed?: boolean;
    order: LibraryOrder;
    rank?: (game: Game) => number;
    /** Extra conditions, such as the Steam match or Deck rating. */
    include?: (game: Game) => boolean;
  },
) {
  const { query, store, installed, order, rank, include } = filters;
  const words = fold(query.trim()).split(/\s+/).filter(Boolean);
  return games
    .filter((game) => {
      if (store && game.store !== store) return false;
      if (installed !== undefined && game.installed !== installed) return false;
      if (include && !include(game)) return false;
      if (!words.length) return true;
      const fields = fold(
        `${game.title} ${game.developer ?? ""} ${game.store}`,
      );
      return words.every((word) => fields.includes(word));
    })
    .sort((a, b) => {
      if (order === "installed" && a.installed !== b.installed)
        return a.installed ? -1 : 1;
      const diff = rank ? rank(b) - rank(a) : 0;
      return (
        diff ||
        collator.compare(a.title, b.title) * (order === "za" ? -1 : 1) ||
        a.store.localeCompare(b.store)
      );
    });
}
