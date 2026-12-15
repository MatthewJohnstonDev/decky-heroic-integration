import { Browser, defaults } from "./browser";
import { callable, definePlugin } from "@decky/api";
import {
  ButtonItem,
  PanelSection,
  PanelSectionRow,
  Navigation,
} from "@decky/ui";
import { useState, useEffect } from "react";
import { prepare, type Game, type Host } from "./steam";

const read = callable<[], { games: Game[]; warnings: string[] }>("library");
const host = window as unknown as Host;
function Library() {
  const [games, setGames] = useState<Game[]>([]),
    [warnings, warn] = useState<string[]>([]);
  const [filters, update] = useState(defaults);
  const [game, select] = useState<Game>(),
    [busy, setBusy] = useState(true),
    [message, status] = useState("");
  const [checked, check] = useState<number | null | undefined>();

  async function refresh() {
    setBusy(true);
    check(undefined);
    status("");
    try {
      const data = await read();
      select(undefined);
      update({ ...filters, page: 0 });
      setGames(data.games);
      warn(data.warnings);
      if (!data.games.length)
        status(
          "No games found. Open the Heroic Flatpak, refresh your library, then retry.",
        );
    } catch {
      select(undefined);
      setGames([]);
      status("Could not load the Heroic library.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  async function action(mode: "find" | "create" | "play" | "page") {
    if (!game) return;
    setBusy(true);
    status("");
    try {
      const current = (await read()).games.find(
        (g) => g.runner === game.runner && g.id === game.id,
      );
      if (!current?.installed)
        throw Error("Installation changed. Refresh the library.");
      const id = await prepare(host, current, mode === "create");
      check(id);
      if (!id && (mode === "play" || mode === "page"))
        status("Shortcut missing. Check Steam before adding another.");
      if (id && mode === "play") {
        host.SteamClient.Apps.RunGame(String(id), "", -1, 200);
        status("Launch requested through Steam.");
      } else if (id && mode === "page") {
        Navigation.Navigate("/library/app/" + id);
        Navigation.CloseSideMenus();
      }
    } catch (e) {
      check(undefined);
      status(e instanceof Error ? e.message : "Steam action unavailable.");
    } finally {
      setBusy(false);
    }
  }
  const button = (label: string, click: () => void) => (
    <PanelSectionRow>
      <ButtonItem layout="below" disabled={busy} onClick={click}>
        {label}
      </ButtonItem>
    </PanelSectionRow>
  );
  function show(next?: Game) {
    check(undefined);
    status("");
    select(next);
  }
  return (
    <PanelSection title="Heroic Integration">
      {!game && games.length > 0 && (
        <Browser
          games={games}
          filters={filters}
          update={update}
          open={show}
          busy={busy}
        />
      )}
      {game && (
        <>
          <PanelSectionRow>
            <div
              style={{
                background: "#192735",
                padding: 14,
                borderLeft: "3px solid #65d6ca",
                overflowWrap: "anywhere",
              }}
            >
              <small>{game.store}</small>
              <div style={{ fontSize: 19, fontWeight: 600, margin: "6px 0" }}>
                {game.title}
              </div>
              <div>{game.installed ? "Installed" : "Not installed"}</div>
              <small>
                Cached {new Date(game.modified * 1000).toLocaleDateString()}
              </small>
            </div>
          </PanelSectionRow>
          {game.installed ? (
            checked === undefined ? (
              button("Find Steam shortcut", () => action("find"))
            ) : checked === null ? (
              button("Add non-Steam shortcut", () => action("create"))
            ) : (
              <>
                {button("Play through Heroic", () => action("play"))}
                {button("Open Steam game page", () => action("page"))}
              </>
            )
          ) : (
            <p>Install in Heroic, then refresh.</p>
          )}
          {button("Back to library", () => show())}
        </>
      )}
      <div aria-live="polite">{busy ? "Checking library…" : message}</div>
      {warnings.map((w) => (
        <p key={w}>{w}</p>
      ))}
      {button("Refresh local cache", refresh)}
    </PanelSection>
  );
}
export default definePlugin(() => ({
  name: "Heroic Integration",
  icon: (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <path d="M3 3h5v7h8V3h5v18h-5v-7H8v7H3z" />
    </svg>
  ),
  content: <Library />,
}));
