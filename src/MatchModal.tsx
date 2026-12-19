import {
  DialogBody,
  DialogButton,
  DialogHeader,
  Focusable,
  ModalRoot,
  TextField,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { api } from "./api";
import { updateMappingInSession } from "./session";
import { heroicKeyOf } from "./steam";
import type { Game, IdentityMapping, MatchCandidate, SteamMetadata } from "./types";

export function MatchModal({
  game,
  initialMapping,
  onMatched,
  closeModal,
}: {
  game: Game;
  initialMapping: IdentityMapping | null;
  /** `metadata` is undefined when the Steam match, and so its details, did not change. */
  onMatched: (mapping: IdentityMapping, metadata?: SteamMetadata | null) => void;
  closeModal?: () => void;
}) {
  const key = heroicKeyOf(game);
  const [query, setQuery] = useState(game.title);
  const [candidates, setCandidates] = useState<MatchCandidate[]>(
    initialMapping?.candidates ?? [],
  );
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(
    initialMapping?.matchSource === "ambiguous"
      ? "Multiple Steam candidates matched. Pick the right release or mark unmatched."
      : "Search the Steam catalogue to override metadata matching. Ownership remains in Heroic.",
  );

  async function runSearch(searchTerm = query) {
    const q = searchTerm.trim();
    if (!q) return;
    setBusy(true);
    setNote("Searching Steam Store…");
    try {
      const res = await api.searchSteamCandidates(q, key);
      setCandidates(res.candidates);
      if (res.offline) {
        setNote(
          res.error
            ? `Steam Store search failed: ${res.error}`
            : "Offline or Steam Store unreachable. Try again when connected.",
        );
      } else if (!res.candidates.length) {
        setNote("No Steam catalogue matches found for that query.");
      } else {
        setNote(`Found ${res.candidates.length} Steam candidates. Pick one below.`);
      }
    } catch (e) {
      setNote(e instanceof Error ? `Search failed: ${e.message}` : "Search failed. Retry in a moment.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!candidates.length && game.title.trim()) {
      void runSearch(game.title);
    }
  }, []);

  async function selectCandidate(cand: MatchCandidate) {
    setBusy(true);
    setNote(`Applying Steam match #${cand.steamAppId}…`);
    try {
      const res = await api.setManualMatch(key, cand.steamAppId, cand.title);
      updateMappingInSession(res.mapping, res.metadata, "manual");
      onMatched(res.mapping, res.metadata);
      closeModal?.();
    } catch {
      setNote("Could not save manual match.");
    } finally {
      setBusy(false);
    }
  }

  async function clearMatch() {
    setBusy(true);
    setNote("Clearing Steam catalogue match…");
    try {
      const res = await api.setManualMatch(key, null, null);
      updateMappingInSession(res.mapping, null, "manual");
      onMatched(res.mapping, null);
      closeModal?.();
    } catch {
      setNote("Could not clear Steam match.");
    } finally {
      setBusy(false);
    }
  }

  async function skipFromSync() {
    setBusy(true);
    setNote("Skipping from Steam sync…");
    try {
      const res = await api.setSkipSync([key], true);
      const updated = res.mappings[key];
      if (updated) {
        updateMappingInSession(updated, null, "sync");
        onMatched(updated);
      }
      closeModal?.();
    } catch {
      setNote("Could not update sync exclusion.");
    } finally {
      setBusy(false);
    }
  }

  const cancel = () => {
    if (!busy) closeModal?.();
  };

  return (
    <ModalRoot
      closeModal={cancel}
      onCancel={cancel}
      bCancelDisabled={busy}
      bDisableBackgroundDismiss={busy}
    >
      <DialogHeader>Steam Metadata Match — {game.title}</DialogHeader>
      <DialogBody>
        <div style={{ fontSize: 13, color: "#a9c4dc", marginBottom: 10 }}>
          {note}
        </div>
        <Focusable
          flow-children="row"
          style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}
        >
          <div style={{ flex: 1 }}>
            <TextField
              placeholder="Search title, Steam AppID, or Store URL…"
              value={query}
              disabled={busy}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <DialogButton
            style={{ width: "auto", minWidth: 100 }}
            disabled={busy}
            onClick={() => void runSearch()}
          >
            Search
          </DialogButton>
        </Focusable>

        <Focusable
          flow-children="column"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            maxHeight: "46vh",
            overflowY: "auto",
            marginBottom: 12,
          }}
        >
          {candidates.map((c) => (
            <DialogButton
              key={c.steamAppId}
              disabled={busy}
              onClick={() => void selectCandidate(c)}
              style={{ textAlign: "left", padding: "8px 12px" }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                {c.capsuleImage ? (
                  <img
                    src={c.capsuleImage}
                    alt=""
                    loading="lazy"
                    style={{
                      width: 96,
                      height: 45,
                      objectFit: "cover",
                      borderRadius: 4,
                      flexShrink: 0,
                      background: "#182735",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: 96,
                      height: 45,
                      borderRadius: 4,
                      flexShrink: 0,
                      background: "#182735",
                    }}
                  />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <strong>{c.title}</strong>
                    <span style={{ fontSize: 12, opacity: 0.85, flexShrink: 0 }}>
                      AppID {c.steamAppId} · {Math.round(c.score * 100)}%
                    </span>
                  </div>
                  {((c.developers && c.developers.length > 0) || c.releaseYear) && (
                    <div style={{ fontSize: 11, color: "#a9c4dc", marginTop: 2 }}>
                      {[
                        c.developers?.join(", "),
                        c.releaseYear ? String(c.releaseYear) : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                  {c.warnings && c.warnings.length > 0 && (
                    <div style={{ fontSize: 11, color: "#ffd28a", marginTop: 4 }}>
                      Note: {c.warnings.join(" · ")}
                    </div>
                  )}
                  {c.reasons && c.reasons.length > 0 && (
                    <div style={{ fontSize: 11, color: "#9ee2b5", marginTop: 2 }}>
                      {c.reasons.join(" · ")}
                    </div>
                  )}
                </div>
              </div>
            </DialogButton>
          ))}
        </Focusable>

        <Focusable
          flow-children="row"
          style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}
        >
          <DialogButton
            disabled={busy}
            onClick={() => void clearMatch()}
            style={{ width: "auto" }}
          >
            Use Heroic info only (Unmatch)
          </DialogButton>
          <DialogButton
            disabled={busy}
            onClick={() => void skipFromSync()}
            style={{ width: "auto" }}
          >
            Not a game (Skip sync)
          </DialogButton>
          <DialogButton
            disabled={busy}
            onClick={cancel}
            style={{ width: "auto" }}
          >
            Close
          </DialogButton>
        </Focusable>
      </DialogBody>
    </ModalRoot>
  );
}
