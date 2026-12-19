import { refreshUpdates } from "./downloads";
import { filterLibrary, type LibraryOrder } from "./libraryFilter";
import {
  startLibraryMatch,
  stopLibraryMatch,
  useLibraryMatch,
} from "./libraryMatch";
import {
  DialogButton,
  DropdownItem,
  Focusable,
  Navigation,
  TextField,
} from "@decky/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import {
  mergeBatchMappingsInSession,
  refreshLibrarySession,
  setPendingGameKey,
  updateSettingsInSession,
  useLibrarySession,
} from "./session";
import { isNonGameExtra, skippedInBulkSync } from "./sync";
import { GameDetailView } from "./GameDetailView";
import { showSettings } from "./SettingsModal";
import { heroicKeyOf, type Host } from "./steam";
import {
  deckCompatColor,
  HEROIC_PAGE_CSS,
  protonTierColor,
  storeAccent,
} from "./styles";
import type {
  Game,
  IdentityMapping,
  LibraryMatchState,
  SteamMetadataSummary,
} from "./types";

type TabFilter = "all" | "installed" | "uninstalled";
type StoreFilter = "All" | "Epic" | "GOG" | "Amazon";
type MatchFilter = "any" | "review" | "unchecked" | "matched" | "skipped";
type DeckFilter = "any" | "verified" | "playable";

// Skipped as bulk sync, the detail view and Quick Access decide it.
function matchState(
  game: Game,
  mapping: IdentityMapping | undefined,
  hasShortcut: boolean,
): MatchFilter {
  if (skippedInBulkSync(game, mapping, hasShortcut)) return "skipped";
  if (!mapping || mapping.matchSource === "unresolved") return "unchecked";
  if (mapping.matchSource === "ambiguous" || mapping.matchSource === "unmatched")
    return "review";
  // A user's "no Steam match" choice needs no review.
  return mapping.steamAppId ? "matched" : "any";
}

function matchProgress(job: LibraryMatchState) {
  if (job.status !== "running" && job.status !== "stopping")
    return job.message ?? "";
  const step =
    job.phase === "details"
      ? `Getting Steam details: ${job.done ?? 0}/${job.total ?? 0}`
      : `Matching with Steam: ${job.done ?? 0}/${job.total ?? 0}`;
  return [
    job.status === "stopping" ? `Stopping… ${step}` : step,
    `${job.matched ?? 0} matched`,
    `${job.review ?? 0} need review`,
    job.waiting
      ? `Steam asked for fewer requests. Resuming in ${job.waiting} s`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const PROTON_RANK: Record<string, number> = {
  Native: 6,
  Platinum: 5,
  Gold: 4,
  Silver: 3,
  Bronze: 2,
  Borked: 1,
};

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    rows.push(items.slice(i, i + size));
  }
  return rows;
}

export function HeroicLibraryPage({ host }: { host: Host }) {
  const session = useLibrarySession();
  const [tab, setTab] = useState<TabFilter>(session.settings.defaultTab || "all");
  // Settings may arrive after the page opens. Don't override a tab already chosen.
  const tabChosen = useRef(session.loaded);
  useEffect(() => {
    if (session.loaded && !tabChosen.current) {
      tabChosen.current = true;
      setTab(session.settings.defaultTab || "all");
    }
  }, [session.loaded]);

  function chooseTab(next: TabFilter) {
    tabChosen.current = true;
    setTab(next);
    setVisibleCount(32);
    if (session.loaded && session.settings.defaultTab !== next)
      void updateSettingsInSession({ defaultTab: next }).catch(() => {});
  }
  const [store, setStore] = useState<StoreFilter>("All");
  const [order, setOrder] = useState<LibraryOrder>("installed");
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(32);
  const [selected, setSelected] = useState<Game | null>(null);
  const [matchFilter, setMatchFilter] = useState<MatchFilter>("any");
  const [deckFilter, setDeckFilter] = useState<DeckFilter>("any");
  const [matchError, setMatchError] = useState("");
  const job = useLibraryMatch();
  const matching = job?.status === "running" || job?.status === "stopping";
  // Show a finished job's result only if it ran while this page was open.
  const [watchedJob, setWatchedJob] = useState(() => (matching ? job.id : ""));
  useEffect(() => {
    if (matching && job.id !== watchedJob) setWatchedJob(job.id);
  }, [matching, job?.id]);

  useEffect(() => {
    if (!session.loaded && !session.loading) {
      void refreshLibrarySession(host);
    }
  }, [session.loaded, session.loading]);

  useEffect(() => {
    if (session.pendingGameKey && session.games.length > 0) {
      const target = session.games.find(
        (g) => heroicKeyOf(g) === session.pendingGameKey,
      );
      if (target) setSelected(target);
      setPendingGameKey(null);
    }
  }, [session.pendingGameKey, session.games]);

  const counts = useMemo(() => {
    let installed = 0;
    for (const g of session.games) {
      if (g.installed) installed++;
    }
    return {
      all: session.games.length,
      installed,
      uninstalled: session.games.length - installed,
    };
  }, [session.games]);

  function summaryFor(game: Game): SteamMetadataSummary | null {
    const key = heroicKeyOf(game);
    const mapping = session.mappings[key];
    if (!mapping?.steamAppId) return null;
    return session.metadataSummaries[String(mapping.steamAppId)] ?? null;
  }

  function stateOf(game: Game) {
    const key = heroicKeyOf(game);
    return matchState(game, session.mappings[key], !!session.liveShortcuts[key]);
  }

  const matchCounts = useMemo(() => {
    const totals = { review: 0, unchecked: 0, matched: 0, skipped: 0, any: 0 };
    for (const g of session.games) totals[stateOf(g)]++;
    return totals;
  }, [session.games, session.mappings, session.liveShortcuts]);

  const reviewExtras = useMemo(
    () =>
      session.games.filter((g) => {
        const key = heroicKeyOf(g);
        return (
          !g.installed &&
          !session.mappings[key]?.allowSync &&
          stateOf(g) === "review" &&
          isNonGameExtra(g)
        );
      }),
    [session.games, session.mappings, session.liveShortcuts],
  );

  async function skipReviewExtras() {
    if (!reviewExtras.length) return;
    setMatchError("");
    try {
      const keys = reviewExtras.map(heroicKeyOf);
      const res = await api.setSkipSync(keys, true);
      mergeBatchMappingsInSession({ mappings: res.mappings, metadataSummaries: {} }, "sync");
    } catch {
      setMatchError("Could not update sync exclusions. Try again.");
    }
  }

  const filtered = useMemo(() => filterLibrary(session.games, {
    query,
    store: store === "All" ? undefined : store,
    installed: tab === "all" ? undefined : tab === "installed",
    order,
    rank: order === "reviews" ? game => summaryFor(game)?.reviews?.percent ?? -1
      : order === "protondb" ? game => PROTON_RANK[summaryFor(game)?.protonDb?.tier || ""] ?? 0
      : undefined,
    include: matchFilter === "any" && deckFilter === "any" ? undefined : (game) => {
      if (matchFilter !== "any" && stateOf(game) !== matchFilter) return false;
      const deck = summaryFor(game)?.deckCompat?.category ?? 0;
      return deckFilter === "any" || deck === 3 || (deckFilter === "playable" && deck === 2);
    },
  }), [session.games, session.mappings, session.liveShortcuts, session.metadataSummaries, tab, store, order, query, matchFilter, deckFilter]);

  const columns = Math.max(2, Math.min(6, session.settings.cardsPerRow || 4));
  const visibleGames = filtered.slice(0, visibleCount);
  const rows = useMemo(() => chunk(visibleGames, columns), [visibleGames, columns]);

  async function handleRefresh() {
    await refreshLibrarySession(host);
    refreshUpdates();
  }

  async function toggleLibraryMatch() {
    setMatchError("");
    try {
      if (matching) await stopLibraryMatch();
      else await startLibraryMatch();
    } catch {
      setMatchError("Could not reach the plugin backend. Try again.");
    }
  }

  function resetFilters() {
    chooseTab("all");
    setStore("All");
    setOrder("installed");
    setQuery("");
    setMatchFilter("any");
    setDeckFilter("any");
    setVisibleCount(32);
  }

  return (
    <div className="dhi-page">
      <style>{HEROIC_PAGE_CSS}</style>

      {selected ? (
        <GameDetailView
          key={heroicKeyOf(selected)}
          host={host}
          game={session.games.find(g => heroicKeyOf(g) === heroicKeyOf(selected)) ?? selected}
          mapping={session.mappings[heroicKeyOf(selected)] ?? null}
          shortcutId={session.liveShortcuts[heroicKeyOf(selected)] ?? null}
          onBack={() => setSelected(null)}
          onLibraryRefresh={handleRefresh}
        />
      ) : (
        <>
          <Focusable flow-children="row" className="dhi-header">
            <div className="dhi-title-group">
              <DialogButton
                className="dhi-btn-secondary"
                onClick={() => Navigation.NavigateBack()}
              >
                ← Back
              </DialogButton>
              <div>
                <div className="dhi-title">Heroic Library</div>
                <div className="dhi-subtitle">
                  {counts.installed} installed · {counts.all} total across Epic, GOG &
                  Amazon
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <DialogButton
                className="dhi-btn-secondary"
                disabled={
                  job?.status === "stopping" ||
                  (!matching && (session.loading || !session.games.length))
                }
                onClick={() => void toggleLibraryMatch()}
              >
                {job?.status === "stopping"
                  ? "Stopping…"
                  : matching
                    ? "Stop Matching"
                    : "Match Library"}
              </DialogButton>
              <DialogButton
                className="dhi-btn-secondary"
                disabled={session.loading}
                onClick={() => void handleRefresh()}
              >
                {session.loading ? "Refreshing…" : "Refresh"}
              </DialogButton>
              <DialogButton
                className="dhi-btn-secondary"
                onClick={() => showSettings(host)}
              >
                Settings
              </DialogButton>
            </div>
          </Focusable>

          {job && job.id === watchedJob && matchProgress(job) && (
            <div className="dhi-status-banner" aria-live="polite">
              {matchProgress(job)}
            </div>
          )}
          {matchError && <div className="dhi-warning-banner">{matchError}</div>}
          {session.error && <div className="dhi-warning-banner">{session.error}</div>}
          {session.warnings.map((w) => (
            <div key={w} className="dhi-warning-banner">
              {w}
            </div>
          ))}

          {/* Installed / Uninstalled / All tabs */}
          <Focusable flow-children="row" className="dhi-toolbar">
            <div className="dhi-pill-row">
              {(
                [
                  ["all", `All (${counts.all})`],
                  ["installed", `Installed (${counts.installed})`],
                  ["uninstalled", `Not Installed (${counts.uninstalled})`],
                ] as [TabFilter, string][]
              ).map(([id, label]) => (
                <DialogButton
                  key={id}
                  className={`dhi-pill ${tab === id ? "dhi-pill-active" : ""}`}
                  onClick={() => chooseTab(id)}
                >
                  {label}
                </DialogButton>
              ))}
            </div>

            <div className="dhi-pill-row">
              {(["All", "Epic", "GOG", "Amazon"] as StoreFilter[]).map((s) => (
                <DialogButton
                  key={s}
                  className={`dhi-pill ${store === s ? "dhi-pill-active" : ""}`}
                  onClick={() => {
                    setStore(s);
                    setVisibleCount(32);
                  }}
                >
                  {s === "All" ? "All Stores" : s}
                </DialogButton>
              ))}
            </div>
          </Focusable>

          {/* Search & Sort toolbar */}
          <Focusable flow-children="row" className="dhi-toolbar">
            <div className="dhi-search-wrap">
              <TextField
                aria-label="Filter Heroic library"
                placeholder="Search title or developer…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setVisibleCount(32);
                }}
              />
            </div>
            <div style={{ minWidth: 200 }}>
              <DropdownItem
                label="Sort"
                selectedOption={order}
                rgOptions={[
                  { label: "Installed first", data: "installed" },
                  { label: "Title A–Z", data: "az" },
                  { label: "Title Z–A", data: "za" },
                  { label: "Steam Reviews", data: "reviews" },
                  { label: "ProtonDB Tier", data: "protondb" },
                ]}
                onChange={(opt) => setOrder(opt.data as LibraryOrder)}
              />
            </div>
            {(query || store !== "All" || tab !== "all" || order !== "installed" ||
              matchFilter !== "any" || deckFilter !== "any") && (
              <DialogButton className="dhi-btn-secondary" onClick={resetFilters}>
                Reset
              </DialogButton>
            )}
          </Focusable>

          <Focusable flow-children="row" className="dhi-toolbar">
            <div style={{ minWidth: 240 }}>
              <DropdownItem
                label="Steam match"
                selectedOption={matchFilter}
                rgOptions={[
                  { label: "Any", data: "any" },
                  { label: `Needs review (${matchCounts.review})`, data: "review" },
                  { label: `Not checked (${matchCounts.unchecked})`, data: "unchecked" },
                  { label: `Matched (${matchCounts.matched})`, data: "matched" },
                  { label: `Skipped from sync (${matchCounts.skipped})`, data: "skipped" },
                ]}
                onChange={(opt) => {
                  setMatchFilter(opt.data as MatchFilter);
                  setVisibleCount(32);
                }}
              />
            </div>
            <div style={{ minWidth: 240 }}>
              <DropdownItem
                label="Steam Deck"
                selectedOption={deckFilter}
                rgOptions={[
                  { label: "Any", data: "any" },
                  { label: "Verified", data: "verified" },
                  { label: "Verified or Playable", data: "playable" },
                ]}
                onChange={(opt) => {
                  setDeckFilter(opt.data as DeckFilter);
                  setVisibleCount(32);
                }}
              />
            </div>
          </Focusable>

          {matchFilter === "review" && reviewExtras.length > 0 && (
            <Focusable
              flow-children="row"
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                marginBottom: 12,
                padding: "8px 12px",
                background: "#182735",
                borderRadius: 6,
              }}
            >
              <span style={{ fontSize: 13, color: "#dce8f4" }}>
                {reviewExtras.length} tool/beta/soundtrack item
                {reviewExtras.length === 1 ? "" : "s"} in Needs review.
              </span>
              <DialogButton
                className="dhi-btn-secondary"
                style={{ width: "auto" }}
                onClick={() => void skipReviewExtras()}
              >
                Skip non-games from sync ({reviewExtras.length})
              </DialogButton>
            </Focusable>
          )}

          <div style={{ fontSize: 12, color: "#9eb8cf", marginBottom: 12 }}>
            {session.loading && !session.games.length
              ? "Reading Heroic local library cache…"
              : filtered.length
                ? `Showing ${visibleGames.length} of ${filtered.length} games`
                : "No games match these filters."}
          </div>

          {/* Native-style focusable portrait card grid */}
          {rows.map((row, rowIndex) => (
            <Focusable
              key={rowIndex}
              flow-children="row"
              className="dhi-grid-row"
              style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            >
              {row.map((g) => {
                const key = heroicKeyOf(g);
                const summary = summaryFor(g);
                const shortcutId =
                  session.liveShortcuts[key] ?? null;
                const art =
                  summary?.gridImage ||
                  g.artSquare ||
                  g.artCover ||
                  summary?.capsuleImage ||
                  summary?.headerImage;
                return (
                  <Focusable
                    key={key}
                    className="dhi-card"
                    focusClassName="gpfocus"
                    onActivate={() => setSelected(g)}
                    onClick={() => setSelected(g)}
                  >
                    <div className="dhi-card-art">
                      {art ? (
                        <img src={art} alt={g.title} loading="lazy" />
                      ) : (
                        <div className="dhi-card-art-fallback">{g.title}</div>
                      )}
                      <div className="dhi-card-badges">
                        <span
                          className="dhi-badge"
                          style={{ color: storeAccent(g.store) }}
                        >
                          {g.store}
                        </span>
                        {g.installed && (
                          <span className="dhi-badge dhi-badge-installed">
                            Installed
                          </span>
                        )}
                        {g.installed && g.update && (
                          <span className="dhi-badge" style={{ color: "#ffd28a" }}>
                            Update
                          </span>
                        )}
                        {stateOf(g) === "review" && (
                          <span className="dhi-badge" style={{ color: "#ffd28a" }}>
                            Review match
                          </span>
                        )}
                        {stateOf(g) === "skipped" && (
                          <span className="dhi-badge" style={{ color: "#a5bfd6" }}>
                            Skipped
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="dhi-card-body">
                      <div className="dhi-card-title">{g.title}</div>
                      <div className="dhi-card-meta">
                        {shortcutId && (
                          <span className="dhi-badge dhi-badge-shortcut">Steam</span>
                        )}
                        {summary?.deckCompat && (
                          <span
                            className="dhi-badge"
                            style={{ color: deckCompatColor(summary.deckCompat.category) }}
                          >
                            Deck: {summary.deckCompat.label}
                          </span>
                        )}
                        {summary?.protonDb && (
                          <span
                            className="dhi-badge"
                            style={{ color: protonTierColor(summary.protonDb.tier) }}
                          >
                            {summary.protonDb.tier}
                          </span>
                        )}
                        {summary?.reviews && (
                          <span>{summary.reviews.percent}% Steam</span>
                        )}
                        {!summary && g.installSize && <span>{g.installSize}</span>}
                      </div>
                    </div>
                  </Focusable>
                );
              })}
            </Focusable>
          ))}

          {visibleGames.length < filtered.length && (
            <Focusable
              flow-children="row"
              style={{ display: "flex", justifyContent: "center", marginTop: 12 }}
            >
              <DialogButton
                className="dhi-btn-secondary"
                onClick={() => setVisibleCount((c) => c + 32)}
              >
                Load more ({filtered.length - visibleGames.length} remaining)
              </DialogButton>
            </Focusable>
          )}
        </>
      )}
    </div>
  );
}
