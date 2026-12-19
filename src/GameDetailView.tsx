import { performShortcutAction, syncShortcutArt } from "./shortcuts";
import { DownloadRow, PartialFiles, showInstaller } from "./InstallDialog";
import { showUninstaller } from "./UninstallDialog";
import { showUpdater } from "./UpdateDialog";
import { useUpdating } from "./downloadState";
import { api } from "./api";
import { DialogButton, Focusable, Navigation, showModal } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { getSession, sessionSignal, updateMappingInSession } from "./session";
import { MatchModal } from "./MatchModal";
import { skippedInBulkSync } from "./sync";
import { heroicKeyOf, openHeroicLauncher, type Host } from "./steam";
import { deckCompatColor, protonTierColor, storeAccent } from "./styles";
import type { Game, IdentityMapping, SteamMetadata } from "./types";

function matchLabel(mapping: IdentityMapping | null): string {
  if (!mapping || mapping.matchSource === "unresolved") return "Not checked";
  switch (mapping.matchSource) {
    case "auto":
      return `Auto-matched to Steam #${mapping.steamAppId} (${Math.round(mapping.confidence * 100)}%)`;
    case "manual":
      return `Manual Steam match #${mapping.steamAppId}`;
    case "ambiguous":
      return "Multiple candidates — pick manually";
    case "manual_unmatched":
      return "Unmatched (manual override)";
    case "unmatched":
      return "No confident Steam match";
    default:
      return "Unresolved";
  }
}

export function GameDetailView({
  host,
  game,
  mapping,
  shortcutId,
  onBack,
  onLibraryRefresh,
}: {
  host: Host;
  game: Game;
  mapping: IdentityMapping | null;
  shortcutId: number | null;
  onBack: () => void;
  onLibraryRefresh: () => Promise<void>;
}) {
  const key = heroicKeyOf(game);
  const updating = useUpdating(key);
  const skipped = skippedInBulkSync(game, mapping, !!shortcutId);
  const [metadata, setMetadata] = useState<SteamMetadata | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [offline, setOffline] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const loadRequestRef = useRef(0);

  async function loadMetadata(forceRefresh = false) {
    const requestId = ++loadRequestRef.current;
    setLoadingMeta(true);
    setMetaError(null);
    try {
      const res = await api.getGameMetadata(key, forceRefresh);
      if (requestId !== loadRequestRef.current) return;
      setMetadata(res.metadata);
      setOffline(Boolean(res.offline));
      setMetaError(res.error ?? null);
      if (res.mapping) {
        updateMappingInSession(res.mapping, res.metadata);
      }
    } catch (e) {
      if (requestId !== loadRequestRef.current) return;
      setOffline(true);
      setMetaError(
        e instanceof Error
          ? e.message
          : "Could not reach backend metadata service.",
      );
    } finally {
      if (requestId === loadRequestRef.current) setLoadingMeta(false);
    }
  }

  useEffect(() => {
    void loadMetadata(false);
    return () => {
      loadRequestRef.current++;
    };
  }, [key]);

  async function syncArt(sid: number): Promise<void> {
    try {
      const res = await syncShortcutArt(host, game, sid);
      if (!res.supported) {
        setStatusMessage(
          "Steam custom artwork API is unavailable on this client.",
        );
      } else if (res.applied.length > 0) {
        setStatusMessage(
          `Applied Steam shortcut artwork (${res.applied.join(", ")}).`,
        );
      } else {
        setStatusMessage("No downloadable artwork available right now.");
      }
    } catch {
      setStatusMessage("Could not sync artwork to Steam shortcut.");
    }
  }

  async function handleSteamAction(mode: "create" | "play" | "page") {
    setBusy(true);
    setStatusMessage("");
    try {
      const id = await performShortcutAction(
        host,
        game,
        mode === "play" && !shortcutId ? "createAndPlay" : mode,
      );
      if (!id) {
        setStatusMessage("Shortcut missing. Refresh the library.");
        return;
      }
      if (mode === "play") {
        setStatusMessage("Launch requested through Steam + Heroic.");
      } else if (mode === "page") {
        Navigation.Navigate(`/library/app/${id}`);
        Navigation.CloseSideMenus();
      } else {
        setStatusMessage(`Steam shortcut ready (AppID ${id}).`);
      }
    } catch (e) {
      setStatusMessage(
        e instanceof Error ? e.message : "Steam shortcut action failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenHeroic() {
    setBusy(true);
    setStatusMessage("");
    try {
      const res = await openHeroicLauncher(
        host,
        getSession().heroicLauncherAppId,
        sessionSignal(),
      );
      setStatusMessage(res.message);
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : "Could not open Heroic.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function toggleSkipSync() {
    setBusy(true);
    setStatusMessage("");
    const nextSkip = !skipped;
    try {
      const res = await api.setSkipSync([key], nextSkip);
      const updated = res.mappings[key];
      if (updated) updateMappingInSession(updated, metadata, "sync");
      setStatusMessage(
        nextSkip
          ? "Skipped from future bulk Steam syncs."
          : "Allowed in bulk Steam syncs again.",
      );
    } catch {
      setStatusMessage("Could not update sync exclusion.");
    } finally {
      setBusy(false);
    }
  }

  function openMatchPicker() {
    showModal(
      <MatchModal
        game={game}
        initialMapping={mapping}
        onMatched={(nextMap, nextMeta) => {
          // Skipping sync keeps the match, so keep its details too.
          if (nextMeta !== undefined) {
            loadRequestRef.current++;
            setLoadingMeta(false);
            setMetadata(nextMeta);
            setOffline(false);
            setMetaError(null);
          }
          setStatusMessage(
            nextMap.skipSync
              ? "Skipped from future bulk Steam syncs."
              : nextMap.steamAppId
                ? `Saved manual Steam match #${nextMap.steamAppId}.`
                : "Cleared Steam match. Showing Heroic information only.",
          );
        }}
      />,
    );
  }

  const heroArt =
    metadata?.heroImage ||
    game.artBackground ||
    metadata?.headerImage ||
    game.artCover;
  const coverArt =
    metadata?.gridImage ||
    game.artSquare ||
    game.artCover ||
    metadata?.capsuleImage;
  const description = metadata?.shortDescription || game.description;
  const genres =
    (metadata?.genres?.length ? metadata.genres : game.genres) ?? [];

  return (
    <Focusable onCancel={onBack}>
      <Focusable
        flow-children="row"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 10,
          marginBottom: 14,
        }}
      >
        <DialogButton className="dhi-btn-secondary" onClick={onBack}>
          ← Back to Heroic Library
        </DialogButton>
        <div style={{ display: "flex", gap: 8 }}>
          <DialogButton
            className="dhi-btn-secondary"
            disabled={busy || loadingMeta}
            onClick={() => void loadMetadata(true)}
          >
            Refresh Metadata
          </DialogButton>
          <DialogButton
            className="dhi-btn-secondary"
            disabled={busy}
            onClick={() => void toggleSkipSync()}
          >
            {skipped ? "Allow in Steam Sync" : "Skip in Steam Sync"}
          </DialogButton>
          <DialogButton
            className="dhi-btn-secondary"
            disabled={busy}
            onClick={openMatchPicker}
          >
            Change Steam Match
          </DialogButton>
        </div>
      </Focusable>

      {statusMessage && (
        <div className="dhi-status-banner">{statusMessage}</div>
      )}
      {!game.installed && game.needsRepair && (
        <div className="dhi-warning-banner">
          {game.update === "plugin"
            ? "Update incomplete. Retry the update or repair the game in Heroic."
            : "The last install didn’t finish, and Heroic still lists it. Open Heroic to repair or uninstall the game, then select Re-check Local Cache."}
        </div>
      )}
      {offline && (
        <div className="dhi-warning-banner">
          Offline or Steam metadata unreachable — showing cached and Heroic
          local info.
          {metaError ? ` (${metaError})` : ""}
        </div>
      )}

      <div className="dhi-detail-hero">
        {heroArt && (
          <img className="dhi-detail-backdrop" src={heroArt} alt="" />
        )}
        <div className="dhi-detail-hero-inner">
          <div className="dhi-detail-cover">
            {coverArt ? (
              <img src={coverArt} alt={game.title} />
            ) : (
              <div className="dhi-card-art-fallback">{game.title}</div>
            )}
          </div>
          <div className="dhi-detail-main">
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 8,
                alignItems: "center",
              }}
            >
              <span
                className="dhi-badge"
                style={{
                  borderColor: storeAccent(game.store),
                  color: storeAccent(game.store),
                }}
              >
                {game.store} (Heroic)
              </span>
              <span
                className={`dhi-badge ${game.installed ? "dhi-badge-installed" : ""}`}
              >
                {game.installed ? "Installed" : "Not installed"}
              </span>
              {game.installed && game.update && (
                <span className="dhi-badge" style={{ color: "#ffd28a" }}>
                  Update available
                </span>
              )}
              {skipped && (
                <span className="dhi-badge" style={{ color: "#a5bfd6" }}>
                  Skipped from sync
                </span>
              )}
              {shortcutId && (
                <span className="dhi-badge dhi-badge-shortcut">
                  Steam Shortcut #{shortcutId}
                </span>
              )}
              {game.installSize && (
                <span className="dhi-badge">{game.installSize}</span>
              )}
              {game.canRunOffline && (
                <span className="dhi-badge">Offline Ready</span>
              )}
            </div>

            <div style={{ fontSize: 28, fontWeight: 700, color: "#ffffff" }}>
              {game.title}
            </div>

            <div style={{ fontSize: 13, color: "#a5bfd6" }}>
              Heroic Key: <code>{key}</code> · Cache updated{" "}
              {new Date(game.modified * 1000).toLocaleDateString()}
              {game.developer ? ` · ${game.developer}` : ""}
            </div>

            <DownloadRow gameKey={key} activeOnly />
            {!game.installed && !game.needsRepair && (
              <PartialFiles
                gameKey={key}
                onDeleted={() =>
                  setStatusMessage("Partial files deleted. Install starts over.")
                }
              />
            )}
            <Focusable flow-children="row" className="dhi-detail-actions">
              {game.installed ? (
                <>
                  <DialogButton
                    className="dhi-btn-primary"
                    disabled={busy || updating}
                    onClick={() => void handleSteamAction("play")}
                  >
                    {shortcutId ? "Play through Heroic" : "Add Shortcut & Play"}
                  </DialogButton>
                  {!shortcutId ? (
                    <DialogButton
                      className="dhi-btn-secondary"
                      disabled={busy}
                      onClick={() => void handleSteamAction("create")}
                    >
                      Add Non-Steam Shortcut
                    </DialogButton>
                  ) : (
                    <>
                      <DialogButton
                        className="dhi-btn-secondary"
                        disabled={busy}
                        onClick={() => void handleSteamAction("page")}
                      >
                        Open Steam Game Page
                      </DialogButton>
                      <DialogButton
                        className="dhi-btn-secondary"
                        disabled={busy}
                        onClick={() => void syncArt(shortcutId)}
                      >
                        Sync Artwork to Steam
                      </DialogButton>
                    </>
                  )}
                  {game.update === "plugin" ? (
                    <DialogButton
                      className="dhi-btn-secondary"
                      disabled={busy}
                      onClick={() => showUpdater({ host, game })}
                    >
                      Update
                    </DialogButton>
                  ) : game.update === "heroic" ? (
                    <DialogButton
                      className="dhi-btn-secondary"
                      disabled={busy}
                      onClick={() => void handleOpenHeroic()}
                    >
                      Update in Heroic
                    </DialogButton>
                  ) : null}
                  <DialogButton
                    className="dhi-btn-secondary"
                    disabled={busy}
                    onClick={() => showUninstaller({ host, game })}
                  >
                    Uninstall
                  </DialogButton>
                </>
              ) : (
                <>
                  <DialogButton
                    className="dhi-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      game.needsRepair
                        ? void handleOpenHeroic()
                        : showInstaller({ host, game })
                    }
                  >
                    {game.needsRepair ? "Open Heroic to Repair" : "Install"}
                  </DialogButton>
                  {game.needsRepair && game.update === "plugin" && (
                    <DialogButton
                      className="dhi-btn-secondary"
                      disabled={busy || updating}
                      onClick={() => showUpdater({ host, game })}
                    >
                      Retry update
                    </DialogButton>
                  )}
                  {shortcutId &&
                    getSession().settings.injectIntoNativeLibrary && (
                      <DialogButton
                        className="dhi-btn-secondary"
                        disabled={busy}
                        onClick={() =>
                          Navigation.Navigate(`/library/app/${shortcutId}`)
                        }
                      >
                        Open Steam game page
                      </DialogButton>
                    )}
                  {!game.needsRepair && (
                    <DialogButton
                      className="dhi-btn-secondary"
                      disabled={busy}
                      onClick={() => void handleOpenHeroic()}
                    >
                      Open Heroic to Install
                    </DialogButton>
                  )}
                  <DialogButton
                    className="dhi-btn-secondary"
                    disabled={busy}
                    onClick={() => void onLibraryRefresh()}
                  >
                    Re-check Local Cache
                  </DialogButton>
                </>
              )}
            </Focusable>
          </div>
        </div>
      </div>

      {/* Steam Release Metadata Section — strictly separated from Heroic local ownership */}
      <div className="dhi-section">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
            marginBottom: 8,
          }}
        >
          <div className="dhi-section-title" style={{ marginBottom: 0 }}>
            Steam Catalogue Metadata
          </div>
          <div style={{ fontSize: 12, color: "#9eb8cf" }}>
            {loadingMeta ? "Checking Steam match…" : matchLabel(mapping)}
          </div>
        </div>

        {metadata ? (
          <>
            <div className="dhi-provenance-banner">
              {metadata.provenanceNote ||
                "Metadata, reviews, and compatibility reflect the Steam release and may differ from your Epic, GOG, or Amazon build."}
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 10,
                marginBottom: 12,
              }}
            >
              {metadata.deckCompat && (
                <span
                  className="dhi-badge"
                  style={{
                    borderColor: deckCompatColor(metadata.deckCompat.category),
                    color: deckCompatColor(metadata.deckCompat.category),
                    fontSize: 12,
                    padding: "5px 10px",
                  }}
                >
                  Steam Deck (Steam release): {metadata.deckCompat.label}
                </span>
              )}
              {metadata.protonDb && (
                <span
                  className="dhi-badge"
                  style={{
                    borderColor: protonTierColor(metadata.protonDb.tier),
                    color: protonTierColor(metadata.protonDb.tier),
                    fontSize: 12,
                    padding: "5px 10px",
                  }}
                >
                  ProtonDB: {metadata.protonDb.tier}
                  {metadata.protonDb.total
                    ? ` (${metadata.protonDb.total})`
                    : ""}
                </span>
              )}
              {metadata.reviews && (
                <span
                  className="dhi-badge"
                  style={{ fontSize: 12, padding: "5px 10px" }}
                >
                  Steam Reviews: {metadata.reviews.scoreDesc} (
                  {metadata.reviews.percent}% of{" "}
                  {metadata.reviews.total.toLocaleString()})
                </span>
              )}
              {typeof metadata.metacritic === "number" && (
                <span
                  className="dhi-badge"
                  style={{ fontSize: 12, padding: "5px 10px" }}
                >
                  Metacritic: {metadata.metacritic}
                </span>
              )}
            </div>

            {description && (
              <p
                style={{
                  fontSize: 14,
                  lineHeight: 1.5,
                  color: "#dce8f4",
                  margin: "0 0 12px",
                }}
              >
                {description}
              </p>
            )}

            <div
              style={{
                fontSize: 13,
                color: "#a4bed4",
                display: "flex",
                flexWrap: "wrap",
                gap: 14,
              }}
            >
              {metadata.developers && metadata.developers.length > 0 && (
                <span>Developer: {metadata.developers.join(", ")}</span>
              )}
              {metadata.publishers && metadata.publishers.length > 0 && (
                <span>Publisher: {metadata.publishers.join(", ")}</span>
              )}
              {metadata.releaseDate && (
                <span>Release: {metadata.releaseDate}</span>
              )}
              {genres.length > 0 && <span>Genres: {genres.join(", ")}</span>}
              {metadata.features && metadata.features.length > 0 && (
                <span>Features: {metadata.features.join(", ")}</span>
              )}
            </div>

            {metadata.deckCompat && metadata.deckCompat.checks.length > 0 && (
              <div style={{ marginTop: 12, fontSize: 12, color: "#b6cde0" }}>
                <strong>Deck compatibility notes (Steam release):</strong>{" "}
                {metadata.deckCompat.checks.map((c) => c.text).join(" · ")}
              </div>
            )}

            {metadata.screenshots && metadata.screenshots.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div className="dhi-section-title">Screenshots</div>
                <div className="dhi-shots">
                  {metadata.screenshots.map((shot) => (
                    <img key={shot.thumbnail} src={shot.thumbnail} alt="" />
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <div style={{ fontSize: 13, color: "#aec4d8" }}>
            {description ? (
              <p style={{ margin: "0 0 10px", color: "#dce8f4" }}>
                {description}
              </p>
            ) : null}
            {mapping?.matchSource === "ambiguous"
              ? "Several Steam titles look similar, so none was picked automatically. Choose the right one."
              : "No Steam catalogue metadata linked for this title. You can still launch it normally or link a Steam counterpart with Change Steam Match."}
            {(mapping?.matchSource === "ambiguous" ||
              mapping?.matchSource === "unmatched") && (
              <Focusable flow-children="row" style={{ marginTop: 10 }}>
                <DialogButton
                  className="dhi-btn-primary"
                  style={{ width: "auto" }}
                  disabled={busy}
                  onClick={openMatchPicker}
                >
                  Choose Steam Match
                </DialogButton>
              </Focusable>
            )}
          </div>
        )}
      </div>
    </Focusable>
  );
}
