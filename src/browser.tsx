import {
  ButtonItem,
  DropdownItem,
  PanelSectionRow,
  TextField,
} from "@decky/ui";
import { useMemo } from "react";
import type { Game } from "./steam";

export const defaults = {
  query: "",
  store: "All stores",
  state: "All games",
  order: "Installed first",
  page: 0,
};
type Filters = typeof defaults;
const size = 8;
const fold = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function Browser({
  games,
  filters,
  update,
  open,
  busy,
}: {
  games: Game[];
  filters: Filters;
  update: (filters: Filters) => void;
  open: (game: Game) => void;
  busy: boolean;
}) {
  const { query, store, state, order, page } = filters;
  const results = useMemo(() => {
    const words = fold(query.trim()).split(/\s+/);
    return games
      .filter((g) => {
        if (store !== "All stores" && g.store !== store) return false;
        if (state !== "All games" && g.installed !== (state === "Installed"))
          return false;
        const title = fold(g.title);
        return words.every((w) => title.includes(w));
      })
      .sort((a, b) => {
        if (order === "Installed first" && a.installed !== b.installed)
          return a.installed ? -1 : 1;
        return (
          collator.compare(a.title, b.title) * (order === "Z–A" ? -1 : 1) ||
          a.store.localeCompare(b.store)
        );
      });
  }, [games, query, store, state, order]);
  function change(values: Partial<Filters>) {
    update({ ...filters, page: 0, ...values });
  }
  function menu(
    field: "store" | "state" | "order",
    label: string,
    values: string[],
  ) {
    return (
      <PanelSectionRow>
        <DropdownItem
          label={label}
          disabled={busy}
          selectedOption={filters[field]}
          rgOptions={values.map((data) => ({ label: data, data }))}
          onChange={(option) => change({ [field]: option.data })}
        />
      </PanelSectionRow>
    );
  }
  function button(label: string, click: () => void) {
    return (
      <PanelSectionRow>
        <ButtonItem disabled={busy} layout="below" onClick={click}>
          {label}
        </ButtonItem>
      </PanelSectionRow>
    );
  }
  const start = page * size;
  const end = Math.min(start + size, results.length);
  return (
    <>
      <PanelSectionRow>
        <TextField
          aria-label="Search games"
          placeholder="Search games"
          value={query}
          disabled={busy}
          onChange={(e) => change({ query: e.target.value })}
        />
      </PanelSectionRow>
      {menu("store", "Store", ["All stores", "Epic", "GOG", "Amazon"])}
      {menu("state", "Show", ["All games", "Installed", "Not installed"])}
      {menu("order", "Sort", ["Installed first", "A–Z", "Z–A"])}
      {(query ||
        store !== defaults.store ||
        state !== defaults.state ||
        order !== defaults.order) &&
        button("Reset filters", () => update(defaults))}
      <div aria-live="polite" style={{ margin: "10px 0", color: "#b7cddd" }}>
        {results.length
          ? `${start + 1}–${end} of ${results.length} games`
          : "No games match these filters."}
      </div>
      {page > 0 && button("Previous page", () => change({ page: page - 1 }))}
      {results.slice(start, end).map((g) => (
        <PanelSectionRow key={g.runner + ":" + g.id}>
          <ButtonItem layout="below" disabled={busy} onClick={() => open(g)}>
            <div
              style={{
                textAlign: "left",
                whiteSpace: "normal",
                overflowWrap: "anywhere",
                lineHeight: 1.35,
                padding: "4px 0",
              }}
            >
              {g.title}
              <div style={{ fontSize: 12, fontWeight: 400, opacity: 0.85 }}>
                {g.store} · {g.installed ? "Installed" : "Not installed"}
              </div>
            </div>
          </ButtonItem>
        </PanelSectionRow>
      ))}
      {end < results.length &&
        button("Next page", () => change({ page: page + 1 }))}
    </>
  );
}
