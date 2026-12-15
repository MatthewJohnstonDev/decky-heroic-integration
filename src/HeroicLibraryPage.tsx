import {
  DialogBody,
  DialogButton,
  DialogHeader,
  DropdownItem,
  Focusable,
  ModalRoot,
  Navigation,
  showModal,
  TextField,
  ToggleField,
} from "@decky/ui";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  mergeBatchMappingsInSession,
  refreshLibrarySession,
  setPendingGameKey,
  updateSettingsInSession,
  useLibrarySession,
} from "./api";
import { GameDetailView } from "./GameDetailView";
import { heroicKeyOf, type Host } from "./steam";
import {
  deckCompatColor,
  HEROIC_PAGE_CSS,
  protonTierColor,
  storeAccent,
} from "./styles";
import type {
  Game,
  HeroicCapabilities,
  PluginSettings,
  SteamMetadataSummary,
} from "./types";

type TabFilter = "all" | "installed" | "uninstalled";
type StoreFilter = "All" | "Epic" | "GOG" | "Amazon";
type SortOrder = "installed" | "az" | "za" | "reviews" | "protondb";

const PROTON_RANK: Record<string, number> = {
  Native: 6,
  Platinum: 5,
  Gold: 4,
  Silver: 3,
  Bronze: 2,
  Borked: 1,
};

const fold = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    rows.push(items.slice(i, i + size));
  }
  return rows;
}

function SettingsModal({
  settings,
  capabilities,
  onSave,
  onClearCache,
  closeModal,
}: {
  settings: PluginSettings;
  capabilities: HeroicCapabilities | null;
  onSave: (patch: Partial<PluginSettings>) => Promise<void>;
  onClearCache: () => Promise<void>;
  closeModal?: () => void;
}) {
  const [local, setLocal] = useState<PluginSettings>(settings);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  async function apply(patch: Partial<PluginSettings>) {
    const next = { ...local, ...patch };
    setLocal(next);
    setBusy(true);
    setNote("");
    try {
      await onSave(patch);
      setNote("Settings saved.");
    } catch {
      setNote("Could not save settings.");
    } finally {
      setBusy(false);
    }
  }

  async function clearCache() {
    setBusy(true);
    setNote("");
    try {
      await onClearCache();
      setNote("Metadata cache cleared. Manual Steam matches were preserved.");
    } catch {
      setNote("Could not clear metadata cache.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalRoot closeModal={closeModal} onCancel={closeModal}>
      <DialogHeader>Heroic Integration Settings & Diagnostics</DialogHeader>
      <DialogBody>
        {note && (
          <div style={{ fontSize: 13, color: "#9ee2b5", marginBottom: 10 }}>
            {note}
          </div>
        )}
        <ToggleField
          label="Auto-match Steam metadata on game view"
          description="Only high-confidence unique matches are accepted automatically."
          checked={local.autoMatchOnView}
          disabled={busy}
          onChange={(v) => void apply({ autoMatchOnView: v })}
        />
        <ToggleField
          label="Apply artwork when creating Steam shortcuts"
          description="Syncs grid capsule, hero banner, and logo to new non-Steam shortcuts."
          checked={local.autoApplyArtwork}
          disabled={busy}
          onChange={(v) => void apply({ autoApplyArtwork: v })}
        />
        <DropdownItem
          label="Cards per row"
          disabled={busy}
          selectedOption={local.cardsPerRow}
          rgOptions={[3, 4, 5].map((n) => ({ label: `${n} cards`, data: n }))}
          onChange={(opt) => void apply({ cardsPerRow: Number(opt.data) })}
        />

        {capabilities && (
          <div
            style={{
              marginTop: 12,
              padding: 10,
              borderRadius: 6,
              background: "rgba(255,255,255,0.05)",
              fontSize: 12,
              color: "#b8cfe3",
              lineHeight: 1.5,
            }}
          >
            <div>
              <strong>Heroic mode:</strong> {capabilities.installMode} (Flatpak:{" "}
              {capabilities.flatpakDetected ? "Yes" : "No"}, Native:{" "}
              {capabilities.nativeDetected ? "Yes" : "No"})
            </div>
            <div>
              <strong>Install management:</strong> Delegated to Heroic (no direct DB
              writes)
            </div>
            <div>
              <strong>Stores cached:</strong>{" "}
              {Object.entries(capabilities.stores)
                .map(([name, st]) => `${name}: ${st.available ? "Ready" : "Missing"}`)
                .join(" · ")}
            </div>
          </div>
        )}

        <Focusable
          flow-children="row"
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 10,
            marginTop: 14,
          }}
        >
          <DialogButton
            style={{ width: "auto" }}
            disabled={busy}
            onClick={() => void clearCache()}
          >
            Clear Metadata Cache
          </DialogButton>
          <DialogButton
            style={{ width: "auto" }}
            onClick={() => closeModal?.()}
          >
            Close
          </DialogButton>
        </Focusable>
      </DialogBody>
    </ModalRoot>
  );
}

export function HeroicLibraryPage({ host }: { host: Host }) {
  const session = useLibrarySession();
  const [tab, setTab] = useState<TabFilter>(session.settings.defaultTab || "all");
  const [store, setStore] = useState<StoreFilter>("All");
  const [order, setOrder] = useState<SortOrder>("installed");
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(32);
  const [selected, setSelected] = useState<Game | null>(null);
  const [matchingBatch, setMatchingBatch] = useState(false);
  const [batchNote, setBatchNote] = useState("");

  useEffect(() => {
    if (!session.loaded && !session.loading) {
      void refreshLibrarySession(host, { scanShortcuts: true, loadSettings: true });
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

  const filtered = useMemo(() => {
    const words = fold(query.trim()).split(/\s+/).filter(Boolean);
    return session.games
      .filter((g) => {
        if (tab === "installed" && !g.installed) return false;
        if (tab === "uninstalled" && g.installed) return false;
        if (store !== "All" && g.store !== store) return false;
        if (words.length > 0) {
          const hay = fold(`${g.title} ${g.developer || ""} ${g.store}`);
          if (!words.every((w) => hay.includes(w))) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (order === "installed" && a.installed !== b.installed) {
          return a.installed ? -1 : 1;
        }
        if (order === "reviews") {
          const ra = summaryFor(a)?.reviews?.percent ?? -1;
          const rb = summaryFor(b)?.reviews?.percent ?? -1;
          if (ra !== rb) return rb - ra;
        }
        if (order === "protondb") {
          const pa = PROTON_RANK[summaryFor(a)?.protonDb?.tier || ""] ?? 0;
          const pb = PROTON_RANK[summaryFor(b)?.protonDb?.tier || ""] ?? 0;
          if (pa !== pb) return pb - pa;
        }
        return (
          collator.compare(a.title, b.title) * (order === "za" ? -1 : 1) ||
          a.store.localeCompare(b.store)
        );
      });
  }, [session.games, session.mappings, session.metadataSummaries, tab, store, order, query]);

  const columns = Math.max(2, Math.min(6, session.settings.cardsPerRow || 4));
  const visibleGames = filtered.slice(0, visibleCount);
  const rows = useMemo(() => chunk(visibleGames, columns), [visibleGames, columns]);

  async function handleRefresh() {
    setBatchNote("");
    await refreshLibrarySession(host, { scanShortcuts: true, loadSettings: true });
  }

  async function handleMatchVisible() {
    const unresolved = visibleGames
      .map((g) => heroicKeyOf(g))
      .filter((k) => {
        const m = session.mappings[k];
        return !m || m.matchSource === "unresolved";
      })
      .slice(0, 12);
    if (!unresolved.length) {
      setBatchNote("All visible games on this page have already been checked.");
      return;
    }
    setMatchingBatch(true);
    setBatchNote(`Matching ${unresolved.length} visible games against Steam…`);
    try {
      const res = await api.matchBatch(unresolved);
      mergeBatchMappingsInSession(res);
      setBatchNote(
        `Matched ${res.matched} game${res.matched === 1 ? "" : "s"}` +
          (res.ambiguous ? `, ${res.ambiguous} need manual selection` : "") +
          (res.failed ? `, ${res.failed} failed` : "") +
          ".",
      );
    } catch {
      setBatchNote("Batch Steam matching failed. Try again shortly.");
    } finally {
      setMatchingBatch(false);
    }
  }

  function openSettingsModal() {
    showModal(
      <SettingsModal
        settings={session.settings}
        capabilities={session.capabilities}
        onSave={async (patch) => {
          await updateSettingsInSession(patch);
        }}
        onClearCache={async () => {
          await api.clearMetadataCache();
          await handleRefresh();
        }}
      />,
    );
  }

  function resetFilters() {
    setTab("all");
    setStore("All");
    setOrder("installed");
    setQuery("");
    setVisibleCount(32);
  }

  return (
    <div className="dhi-page">
      <style>{HEROIC_PAGE_CSS}</style>

      {selected ? (
        <GameDetailView
          host={host}
          game={selected}
          initialMapping={session.mappings[heroicKeyOf(selected)] ?? null}
          initialShortcutId={session.liveShortcuts[heroicKeyOf(selected)] ?? null}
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
                disabled={session.loading || matchingBatch || !visibleGames.length}
                onClick={() => void handleMatchVisible()}
              >
                {matchingBatch ? "Matching…" : "Match Visible"}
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
                onClick={openSettingsModal}
              >
                Settings
              </DialogButton>
            </div>
          </Focusable>

          {batchNote && <div className="dhi-status-banner">{batchNote}</div>}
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
                  onClick={() => {
                    setTab(id);
                    setVisibleCount(32);
                  }}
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
                onChange={(opt) => setOrder(opt.data as SortOrder)}
              />
            </div>
            {(query || store !== "All" || tab !== "all" || order !== "installed") && (
              <DialogButton className="dhi-btn-secondary" onClick={resetFilters}>
                Reset
              </DialogButton>
            )}
          </Focusable>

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
                  session.liveShortcuts[key] ?? session.mappings[key]?.shortcutId ?? null;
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
