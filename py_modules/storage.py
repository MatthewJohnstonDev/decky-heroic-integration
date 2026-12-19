"""Bounded SQLite persistence for identity mappings, metadata cache, and plugin settings."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

METADATA_TTL_SECONDS = 7 * 24 * 3600       # 7 days for store details/media
SEARCH_CACHE_TTL_SECONDS = 7 * 24 * 3600   # 7 days for store search results
MAX_METADATA_ROWS = 1500
MAX_SEARCH_ROWS = 1000

DEFAULT_SETTINGS: Dict[str, Any] = {
    "autoMatchOnView": True,
    "autoApplyArtwork": True,
    "injectIntoNativeLibrary": True,
    "treatAsSteamPlatform": True,
    "cardsPerRow": 4,
    "defaultTab": "all",  # The library page reopens on the last tab used.
}

ALLOWED_TABS = ("all", "installed", "uninstalled")


def sanitize_settings(raw: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    merged = dict(DEFAULT_SETTINGS)
    if isinstance(raw, dict):
        merged.update(raw)
    cards = merged.get("cardsPerRow", 4)
    try:
        cards_int = int(cards)
    except (TypeError, ValueError):
        cards_int = 4
    cards_int = max(2, min(6, cards_int))

    tab = str(merged.get("defaultTab") or "all")
    if tab not in ALLOWED_TABS:
        tab = "all"

    return {
        "autoMatchOnView": bool(merged.get("autoMatchOnView", True)),
        "autoApplyArtwork": bool(merged.get("autoApplyArtwork", True)),
        "injectIntoNativeLibrary": bool(merged.get("injectIntoNativeLibrary", True)),
        "treatAsSteamPlatform": bool(merged.get("treatAsSteamPlatform", True)),
        "cardsPerRow": cards_int,
        "defaultTab": tab,
    }


def metadata_summary(app_id: int, data: Dict[str, Any]) -> Dict[str, Any]:
    """The fields library cards and Steam's collections use."""
    return {
        "steamAppId": app_id,
        "title": data.get("title"),
        "shortDescription": data.get("shortDescription"),
        "headerImage": data.get("headerImage"),
        "capsuleImage": data.get("capsuleImage"),
        "gridImage": data.get("gridImage"),
        "reviews": data.get("reviews"),
        "deckCompat": data.get("deckCompat"),
        "protonDb": data.get("protonDb"),
        "metacritic": data.get("metacritic"),
        "genres": data.get("genres") or [],
        "features": data.get("features") or [],
        "developers": data.get("developers") or [],
        "publishers": data.get("publishers") or [],
        "releaseDate": data.get("releaseDate"),
        "releaseYear": data.get("releaseYear"),
        "releaseTimestamp": data.get("releaseTimestamp"),
    }


class Storage:
    """Thread-safe SQLite store keeping Heroic, Shortcut, and Steam Store IDs strictly separate."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self._lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None
        self._closed = False

    def _connect(self) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        if self._closed:
            raise sqlite3.ProgrammingError("Storage is closed")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS identity_mappings (
                heroic_key TEXT PRIMARY KEY,
                steam_app_id INTEGER,
                match_source TEXT NOT NULL DEFAULT 'unresolved',
                confidence REAL NOT NULL DEFAULT 0.0,
                steam_title TEXT,
                shortcut_id INTEGER,
                managed_by_plugin INTEGER NOT NULL DEFAULT 0,
                skip_sync INTEGER NOT NULL DEFAULT 0,
                allow_sync INTEGER NOT NULL DEFAULT 0,
                candidates_json TEXT,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS steam_metadata_cache (
                steam_app_id INTEGER PRIMARY KEY,
                payload_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS search_cache (
                query_norm TEXT PRIMARY KEY,
                results_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );
            """
        )
        # Safe schema migration for existing DBs
        cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(identity_mappings)").fetchall()
        }
        if "managed_by_plugin" not in cols:
            conn.execute(
                "ALTER TABLE identity_mappings ADD COLUMN managed_by_plugin INTEGER NOT NULL DEFAULT 0"
            )
        if "skip_sync" not in cols:
            conn.execute(
                "ALTER TABLE identity_mappings ADD COLUMN skip_sync INTEGER NOT NULL DEFAULT 0"
            )
        # In older databases skip_sync=0 also meant "no preference".
        if "allow_sync" not in cols:
            conn.execute(
                "ALTER TABLE identity_mappings ADD COLUMN allow_sync INTEGER NOT NULL DEFAULT 0"
            )
        conn.commit()
        self._conn = conn
        return conn

    def close(self, final: bool = False) -> None:
        """Close the connection. With `final`, never reopen it (plugin unload)."""
        with self._lock:
            self._closed = self._closed or final
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    # ---- Settings ----

    def get_settings(self) -> Dict[str, Any]:
        with self._lock:
            conn = self._connect()
            row = conn.execute("SELECT value_json FROM settings WHERE key = 'plugin'").fetchone()
        if not row:
            return dict(DEFAULT_SETTINGS)
        try:
            return sanitize_settings(json.loads(row["value_json"]))
        except ValueError:
            return dict(DEFAULT_SETTINGS)

    def save_settings(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        current = self.get_settings()
        if isinstance(patch, dict):
            current.update(patch)
        cleaned = sanitize_settings(current)
        with self._lock:
            conn = self._connect()
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value_json) VALUES ('plugin', ?)",
                (json.dumps(cleaned),),
            )
            conn.commit()
        return cleaned

    # ---- Identity mappings ----

    @staticmethod
    def _row_to_mapping(row: sqlite3.Row) -> Dict[str, Any]:
        candidates: List[Dict[str, Any]] = []
        if row["candidates_json"]:
            try:
                parsed = json.loads(row["candidates_json"])
                if isinstance(parsed, list):
                    candidates = parsed
            except ValueError:
                pass
        return {
            "heroicKey": row["heroic_key"],
            "steamAppId": row["steam_app_id"],
            "matchSource": row["match_source"],
            "confidence": float(row["confidence"]),
            "steamTitle": row["steam_title"],
            "shortcutId": row["shortcut_id"],
            "managedByPlugin": bool(row["managed_by_plugin"]) if "managed_by_plugin" in row.keys() else False,
            "skipSync": bool(row["skip_sync"]),
            "allowSync": bool(row["allow_sync"]),
            "candidates": candidates,
            "updatedAt": int(row["updated_at"]),
        }

    def get_mapping(self, heroic_key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT * FROM identity_mappings WHERE heroic_key = ?",
                (heroic_key,),
            ).fetchone()
        return self._row_to_mapping(row) if row else None

    def get_all_mappings(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            rows = conn.execute("SELECT * FROM identity_mappings").fetchall()
        return {row["heroic_key"]: self._row_to_mapping(row) for row in rows}

    def save_auto_match(
        self,
        heroic_key: str,
        steam_app_id: Optional[int],
        match_source: str,
        confidence: float,
        steam_title: Optional[str],
        candidates: List[Dict[str, Any]],
        *, review_only: bool = False,
    ) -> Dict[str, Any]:
        """Check manual overrides and re-match eligibility atomically with the write."""
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            conn.execute(
                """
                INSERT INTO identity_mappings
                    (heroic_key, steam_app_id, match_source, confidence, steam_title, candidates_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(heroic_key) DO UPDATE SET
                    steam_app_id = excluded.steam_app_id,
                    match_source = excluded.match_source,
                    confidence = excluded.confidence,
                    steam_title = excluded.steam_title,
                    candidates_json = excluded.candidates_json,
                    updated_at = excluded.updated_at
                WHERE match_source NOT IN ('manual', 'manual_unmatched')
                  AND (NOT ? OR (skip_sync = 0 AND match_source IN ('ambiguous', 'unmatched')))
                """,
                (heroic_key, steam_app_id, match_source, float(confidence), steam_title,
                 json.dumps(candidates[:6]), now, review_only),
            )
            conn.commit()
            row = conn.execute(
                "SELECT * FROM identity_mappings WHERE heroic_key = ?",
                (heroic_key,),
            ).fetchone()
        return self._row_to_mapping(row)

    def save_manual_match(
        self,
        heroic_key: str,
        steam_app_id: Optional[int],
        steam_title: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Persist an explicit user override (or explicit 'no Steam match')."""
        now = int(time.time())
        source = "manual" if steam_app_id is not None else "manual_unmatched"
        confidence = 1.0 if steam_app_id is not None else 0.0
        with self._lock:
            conn = self._connect()
            conn.execute(self._WRITE_MATCH, {
                "key": heroic_key, "app": steam_app_id, "source": source, "confidence": confidence,
                "title": steam_title if steam_app_id is not None else None, "now": now,
            })
            conn.commit()
            row = conn.execute(
                "SELECT * FROM identity_mappings WHERE heroic_key = ?",
                (heroic_key,),
            ).fetchone()
        return self._row_to_mapping(row)

    # Only creation can explicitly confer ownership. A scan may retain it for
    # the same ID, but never transfer it to another copy of the same game.
    _RECORD_SHORTCUT = """
        INSERT INTO identity_mappings (heroic_key, shortcut_id, managed_by_plugin, updated_at)
        VALUES (:key, :sid, COALESCE(:managed, 0), :now)
        ON CONFLICT(heroic_key) DO UPDATE SET
            shortcut_id = excluded.shortcut_id,
            managed_by_plugin = CASE
                WHEN excluded.shortcut_id IS NULL THEN 0
                WHEN :managed IS NOT NULL THEN :managed
                WHEN shortcut_id = excluded.shortcut_id THEN managed_by_plugin
                ELSE 0 END,
            updated_at = excluded.updated_at
        WHERE shortcut_id IS NOT excluded.shortcut_id OR :managed IS NOT NULL
    """

    def sync_shortcut_ids(self, pairs: Dict[str, Optional[int]]) -> int:
        """Commit a scan in one transaction, leaving catalogue matches alone."""
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            with conn:
                conn.executemany(self._RECORD_SHORTCUT, (
                    {"key": key, "sid": sid, "managed": None, "now": now}
                    for key, sid in pairs.items()
                ))
        return len(pairs)

    def record_shortcut_id(
        self,
        heroic_key: str,
        shortcut_id: Optional[int],
        managed_by_plugin: Optional[bool] = None,
    ) -> Dict[str, Any]:
        with self._lock:
            conn = self._connect()
            with conn:
                conn.execute(self._RECORD_SHORTCUT, {
                    "key": heroic_key,
                    "sid": shortcut_id,
                    "managed": managed_by_plugin if shortcut_id is not None else False,
                    "now": int(time.time()),
                })
            row = conn.execute(
                "SELECT * FROM identity_mappings WHERE heroic_key = ?", (heroic_key,)
            ).fetchone()
        return self._row_to_mapping(row)

    def get_metadata(self, steam_app_id: int, max_age: int = METADATA_TTL_SECONDS) -> Optional[Dict[str, Any]]:
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT payload_json, updated_at FROM steam_metadata_cache WHERE steam_app_id = ?",
                (int(steam_app_id),),
            ).fetchone()
        if not row:
            return None
        if max_age > 0 and now - int(row["updated_at"]) > max_age:
            return None
        try:
            data = json.loads(row["payload_json"])
            if isinstance(data, dict):
                data["cachedAt"] = int(row["updated_at"])
                return data
        except ValueError:
            pass
        return None

    def get_all_cached_metadata_summaries(self) -> Dict[int, Dict[str, Any]]:
        """Return lightweight summaries (artwork, reviews, compat, protondb) for library cards."""
        with self._lock:
            conn = self._connect()
            rows = conn.execute("SELECT steam_app_id, payload_json, updated_at FROM steam_metadata_cache").fetchall()
        summaries: Dict[int, Dict[str, Any]] = {}
        for row in rows:
            try:
                data = json.loads(row["payload_json"])
                if not isinstance(data, dict):
                    continue
                app_id = int(row["steam_app_id"])
                summaries[app_id] = metadata_summary(app_id, data)
            except ValueError:
                continue
        return summaries

    def get_metadata_summary(self, steam_app_id: int) -> Optional[Dict[str, Any]]:
        data = self.get_metadata(steam_app_id, max_age=0)
        return metadata_summary(int(steam_app_id), data) if data else None

    def update_deck_compat(self, steam_app_id: int, report: Dict[str, Any]) -> None:
        """Upgrade legacy reports without renewing the TTL for unrelated fields."""
        with self._lock:
            conn = self._connect()
            conn.execute(
                "UPDATE steam_metadata_cache SET payload_json = "
                "json_set(payload_json, '$.deckCompat', json(?)) WHERE steam_app_id = ?",
                (json.dumps(report), int(steam_app_id)),
            )
            conn.commit()

    def put_metadata(self, steam_app_id: int, payload: Dict[str, Any]) -> None:
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            conn.execute(
                "INSERT OR REPLACE INTO steam_metadata_cache (steam_app_id, payload_json, updated_at) VALUES (?, ?, ?)",
                (int(steam_app_id), json.dumps(payload), now),
            )
            # Enforce bounded cache size via oldest-entry eviction
            conn.execute(
                """
                DELETE FROM steam_metadata_cache
                WHERE steam_app_id IN (
                    SELECT steam_app_id FROM steam_metadata_cache
                    ORDER BY updated_at DESC
                    LIMIT -1 OFFSET ?
                )
                """,
                (MAX_METADATA_ROWS,),
            )
            conn.commit()

    # ---- Search cache (bounded) ----

    def get_search_cache(self, query_norm: str, max_age: int = SEARCH_CACHE_TTL_SECONDS) -> Optional[List[Dict[str, Any]]]:
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT results_json, updated_at FROM search_cache WHERE query_norm = ?",
                (query_norm,),
            ).fetchone()
        if not row or (max_age > 0 and now - int(row["updated_at"]) > max_age):
            return None
        try:
            parsed = json.loads(row["results_json"])
            return parsed if isinstance(parsed, list) else None
        except ValueError:
            return None

    def put_search_cache(self, query_norm: str, results: List[Dict[str, Any]]) -> None:
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            conn.execute(
                "INSERT OR REPLACE INTO search_cache (query_norm, results_json, updated_at) VALUES (?, ?, ?)",
                (query_norm, json.dumps(results), now),
            )
            conn.execute(
                """
                DELETE FROM search_cache
                WHERE query_norm IN (
                    SELECT query_norm FROM search_cache
                    ORDER BY updated_at DESC
                    LIMIT -1 OFFSET ?
                )
                """,
                (MAX_SEARCH_ROWS,),
            )
            conn.commit()

    _SET_SYNC = """
        INSERT INTO identity_mappings (heroic_key, skip_sync, allow_sync, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(heroic_key) DO UPDATE SET
            skip_sync = excluded.skip_sync,
            allow_sync = excluded.allow_sync,
            updated_at = excluded.updated_at
    """

    def set_skip_sync(self, heroic_keys: List[str], skip: bool) -> Dict[str, Dict[str, Any]]:
        """An explicit allow overrides the automatic exclusion of tools and soundtracks."""
        now = int(time.time())
        updated: Dict[str, Dict[str, Any]] = {}
        with self._lock:
            conn = self._connect()
            with conn:
                for key in heroic_keys:
                    conn.execute(self._SET_SYNC, (key, skip, not skip, now))
                for key in heroic_keys:
                    row = conn.execute(
                        "SELECT * FROM identity_mappings WHERE heroic_key = ?",
                        (key,),
                    ).fetchone()
                    if row is not None:
                        updated[key] = self._row_to_mapping(row)
        return updated

    def reset_review_matches(self) -> int:
        """Reset unmatched and ambiguous rows so the background matcher checks them again.

        Preserves auto, manual, manual_unmatched, skip_sync choices, and shortcut ownership.
        """
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            cursor = conn.execute(
                """
                UPDATE identity_mappings
                SET steam_app_id = NULL,
                    match_source = 'unresolved',
                    confidence = 0.0,
                    steam_title = NULL,
                    candidates_json = '[]',
                    updated_at = ?
                WHERE match_source IN ('ambiguous', 'unmatched') AND skip_sync = 0
                """,
                (now,),
            )
            conn.commit()
            return int(cursor.rowcount or 0)

    _WRITE_MATCH = """
        INSERT INTO identity_mappings
            (heroic_key, steam_app_id, match_source, confidence, steam_title, candidates_json, updated_at)
        VALUES (:key, :app, :source, :confidence, :title, '[]', :now)
        ON CONFLICT(heroic_key) DO UPDATE SET
            steam_app_id = excluded.steam_app_id,
            match_source = excluded.match_source,
            confidence = excluded.confidence,
            steam_title = excluded.steam_title,
            updated_at = excluded.updated_at
    """

    def restore_matches(self, games: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
        """Add saved match choices without overriding newer ones, in one transaction.

        A saved manual choice replaces an automatic, ambiguous or unchecked
        result, never another manual choice. A saved automatic match only fills
        a game that hasn't been checked. Existing sync choices always win.
        Shortcut IDs and ownership are left alone.
        """
        now = int(time.time())
        result: Dict[str, Any] = {
            "manual": 0, "noMatch": 0, "auto": 0, "syncSkips": 0, "syncAllows": 0,
            "kept": 0, "unchanged": 0, "appIds": [],
        }
        counter = {"manual": "manual", "manual_unmatched": "noMatch", "auto": "auto"}
        with self._lock:
            conn = self._connect()
            with conn:
                for key, game in games.items():
                    row = conn.execute(
                        "SELECT match_source, steam_app_id, skip_sync, allow_sync FROM identity_mappings WHERE heroic_key = ?",
                        (key,),
                    ).fetchone()
                    current = row["match_source"] if row else None
                    kind = game.get("match")
                    app_id = game.get("steamAppId") if kind in ("manual", "auto") else None
                    restore = kept = False
                    if kind in ("manual", "manual_unmatched"):
                        if current not in ("manual", "manual_unmatched"):
                            restore = True
                        elif current != kind or row["steam_app_id"] != app_id:
                            kept = True
                    elif kind == "auto":
                        restore = current in (None, "unresolved")
                    if restore:
                        conn.execute(self._WRITE_MATCH, {
                            "key": key,
                            "app": app_id,
                            "source": kind,
                            "confidence": 1.0 if kind == "manual" else float(game.get("confidence", 0.9)) if app_id else 0.0,
                            "title": game.get("steamTitle") if app_id else None,
                            "now": now,
                        })
                        result[counter[kind]] += 1
                        if app_id:
                            result["appIds"].append(app_id)
                    skip = game.get("skipSync") is True
                    if skip or game.get("allowSync") is True:
                        if row and (row["skip_sync"] or row["allow_sync"]):
                            kept = kept or bool(row["skip_sync"]) != skip
                        else:
                            conn.execute(self._SET_SYNC, (key, skip, not skip, now))
                            result["syncSkips" if skip else "syncAllows"] += 1
                            restore = True
                    if kept:
                        result["kept"] += 1
                    elif not restore:
                        result["unchanged"] += 1
        return result

    def clear_caches(self) -> None:
        """Clear metadata and search caches while preserving all user identity mappings."""
        with self._lock:
            conn = self._connect()
            conn.execute("DELETE FROM steam_metadata_cache")
            conn.execute("DELETE FROM search_cache")
            conn.commit()
