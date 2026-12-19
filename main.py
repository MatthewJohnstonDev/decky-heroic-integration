"""Decky backend for Heroic library, installer, identity matching and metadata."""
from __future__ import annotations

import asyncio
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

_PLUGIN_DIR = str(Path(__file__).resolve().parent)
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)

try:
    import decky  # type: ignore
except ImportError:  # pragma: no cover - local test environment outside Decky Loader
    decky = None

from py_modules.heroic import (  # noqa: E402
    FLATPAK_CACHE,
    NATIVE_CACHE,
    detect_capabilities,
    installation_state,
    snapshot,
)
from py_modules.matcher import (  # noqa: E402
    evaluate_matches,
    parse_steam_app_id,
    search_queries_for_title,
    search_query_for_title,
)
from py_modules.metadata import (  # noqa: E402
    RateLimited,
    fetch_app_basics,
    fetch_app_candidate,
    fetch_deck_compat,
    fetch_image_base64,
    fetch_steam_metadata,
    search_steam_store,
)
from py_modules.library_match import LibraryMatch, check_cancelled  # noqa: E402
from py_modules.storage import Storage  # noqa: E402
from py_modules.downloads import Downloads, capture  # noqa: E402
from py_modules.installers import APP, InstallError  # noqa: E402
from py_modules.system import flatpak_version, steam_build  # noqa: E402
from py_modules.backups import CollectionBackups, MatchBackups, match_backup  # noqa: E402
from py_modules.updates import UpdateChecker, available_updates  # noqa: E402

CACHE = FLATPAK_CACHE
HEROIC_KEY_RE = re.compile(r"^(legendary|gog|nile):[A-Za-z0-9_.-]{1,200}$")
LANGUAGE_RE = re.compile(r"^[A-Za-z0-9_-]{1,20}$")
BASICS_TTL_SECONDS = 24 * 3600
MAX_BASICS = 500
# Automatic match backups wait for a quiet minute, so a burst of edits makes one file.
MATCH_BACKUP_DELAY = 60.0


def _resolve_user_home() -> Path:
    env_home = os.environ.get("DECKY_USER_HOME")
    if env_home:
        return Path(env_home)
    if decky is not None and getattr(decky, "DECKY_USER_HOME", None):
        return Path(decky.DECKY_USER_HOME)
    return Path.home()


def _known_user_home() -> Optional[Path]:
    """The home Decky reports, without guessing. Automatic backups need one."""
    env_home = os.environ.get("DECKY_USER_HOME")
    if env_home:
        return Path(env_home)
    if decky is not None and getattr(decky, "DECKY_USER_HOME", None):
        return Path(decky.DECKY_USER_HOME)
    return None


def _resolve_db_path() -> Path:
    env_dir = os.environ.get("DECKY_PLUGIN_SETTINGS_DIR") or os.environ.get("DECKY_PLUGIN_RUNTIME_DIR")
    if env_dir:
        return Path(env_dir) / "heroic_integration.db"
    if decky is not None:
        base = getattr(decky, "DECKY_PLUGIN_SETTINGS_DIR", None) or getattr(
            decky, "DECKY_PLUGIN_RUNTIME_DIR", None
        )
        if base:
            return Path(base) / "heroic_integration.db"
    return _resolve_user_home() / ".local/share/decky-heroic-integration/heroic_integration.db"


def _validate_heroic_key(heroic_key: Any) -> str:
    if not isinstance(heroic_key, str) or not HEROIC_KEY_RE.fullmatch(heroic_key):
        raise ValueError("Invalid Heroic game key")
    return heroic_key


def _is_shortcut_id(value: Any) -> bool:
    return type(value) is int and 0 < value <= 0xFFFFFFFF


class Plugin:
    def __init__(self, db_path: Optional[Path] = None) -> None:
        self._storage: Optional[Storage] = Storage(db_path) if db_path else None
        self._downloads: Optional[Downloads] = None
        self._match_job: Optional[LibraryMatch] = None
        self._updates: Optional[UpdateChecker] = None
        self._match_backup_due = False
        self._match_backup_timer: Optional[asyncio.TimerHandle] = None
        self._match_backup_task: Optional[asyncio.Future] = None
        # Developer and year of Steam candidates, for ambiguous matches only.
        self._basics: Dict[int, Tuple[float, Optional[Dict[str, Any]]]] = {}
        self._basics_lock = threading.Lock()

    def _installer(self) -> Downloads:
        if self._downloads is None:
            self._downloads = Downloads(_resolve_user_home(), self._get_storage().db_path.parent)
        return self._downloads

    def _get_storage(self) -> Storage:
        storage = getattr(self, "_storage", None)
        if storage is None:
            storage = Storage(_resolve_db_path())
            self._storage = storage
        return storage

    @staticmethod
    def _log(level: str, msg: str) -> None:
        if decky is not None and getattr(decky, "logger", None) is not None:
            fn = getattr(decky.logger, level, None)
            if callable(fn):
                try:
                    fn(msg)
                except Exception:
                    pass

    def _active_cache_dir(self) -> Path:
        home = _resolve_user_home().resolve()
        flatpak_dir = home / FLATPAK_CACHE
        if flatpak_dir.is_dir():
            return flatpak_dir
        native_dir = home / NATIVE_CACHE
        if native_dir.is_dir():
            return native_dir
        return flatpak_dir

    def _blocked_installs(self, cache: Path) -> dict:
        service = self._downloads
        return service.blocked.copy() if service and cache == service.cache else {}

    def _update_checker(self) -> UpdateChecker:
        checker = getattr(self, "_updates", None)
        if checker is None:
            checker = self._updates = UpdateChecker()
        return checker

    def _updates_for(self, cache: Path) -> Dict[str, str]:
        if cache != _resolve_user_home().resolve() / FLATPAK_CACHE:
            return {}
        updates = available_updates(cache.parent, self._update_checker())
        # A failed fresh install must never offer Update as a repair path.
        blocked = self._blocked_installs(cache)
        fresh_installs = {key for key in updates if key in blocked and not isinstance(blocked[key], dict)}
        if fresh_installs:
            installed = installation_state(cache, blocked=blocked)["installed"]
            for key in fresh_installs.difference(installed):
                updates.pop(key)
        return updates

    def _read_library_sync(self) -> Dict[str, Any]:
        home = _resolve_user_home()
        caps = detect_capabilities(home)
        cache = Path(caps["cacheDirectory"])
        snap = snapshot(cache, blocked=self._blocked_installs(cache))
        updates = self._updates_for(cache)
        for game in snap["games"]:
            if (game["installed"] or game["needsRepair"]) and game["key"] in updates:
                game["update"] = updates[game["key"]]
        storage = self._get_storage()
        mappings = storage.get_all_mappings()
        summaries = storage.get_all_cached_metadata_summaries()
        return {
            "games": snap["games"],
            "warnings": snap["warnings"],
            "capabilities": caps,
            "mappings": mappings,
            "metadataSummaries": {str(k): v for k, v in summaries.items()},
        }

    def _find_game_sync(self, heroic_key: str) -> Optional[Dict[str, Any]]:
        cache = self._active_cache_dir()
        snap = snapshot(cache, blocked=self._blocked_installs(cache))
        for g in snap["games"]:
            if g.get("key") == heroic_key:
                return g
        return None

    def _search_candidates_cached(
        self, query: str, *, refresh: bool = False, stop: Optional[threading.Event] = None,
    ) -> List[Dict[str, Any]]:
        storage = self._get_storage()
        cleaned = " ".join(query.split())
        if not cleaned:
            return []
        # Versioned key avoids stale empty results cached before separator cleanup.
        cache_key = f"v2:{cleaned.casefold()}"
        cached = None if refresh else storage.get_search_cache(cache_key)
        if cached is not None:
            return cached
        results = search_steam_store(cleaned)
        check_cancelled(stop)
        storage.put_search_cache(cache_key, results)
        return results

    def _ensure_metadata_sync(
        self, steam_app_id: int, force_refresh: bool = False, background: bool = False
    ) -> Dict[str, Any]:
        """Cached or fresh Steam details. In the background, network errors are raised."""
        storage = self._get_storage()
        if not force_refresh:
            cached = storage.get_metadata(steam_app_id)
            if cached is not None:
                # Older entries cached only the Deck portion of Valve's report.
                compat = cached.get("deckCompat")
                if compat and "platforms" not in compat:
                    report = fetch_deck_compat(steam_app_id, background)
                    if report is None:
                        return {"metadata": cached, "offline": True}
                    storage.update_deck_compat(steam_app_id, report)
                    cached["deckCompat"] = report
                return {"metadata": cached, "offline": False}
        try:
            fresh = fetch_steam_metadata(steam_app_id, strict=background)
            if fresh is not None:
                storage.put_metadata(steam_app_id, fresh)
                return {"metadata": fresh, "offline": False, "error": None}
        except (OSError, ValueError, urllib.error.URLError) as exc:
            if background:
                raise
            self._log("warning", f"Metadata fetch failed for app {steam_app_id}: {exc}")
            stale = storage.get_metadata(steam_app_id, max_age=0)
            return {"metadata": stale, "offline": True, "error": str(exc)}
        return {"metadata": None, "offline": False, "error": None}

    def _candidate_basics(self, app_id: int, strict: bool) -> Optional[Dict[str, Any]]:
        now = time.monotonic()
        with self._basics_lock:
            cached = self._basics.get(app_id)
        if cached and now - cached[0] < BASICS_TTL_SECONDS:
            return cached[1]
        try:
            basics = fetch_app_basics(app_id)
        except (OSError, ValueError, urllib.error.URLError) as exc:
            if strict and isinstance(exc, RateLimited):
                raise
            return None
        with self._basics_lock:
            while len(self._basics) >= MAX_BASICS:
                self._basics.pop(next(iter(self._basics)))
            self._basics[app_id] = (now, basics)
        return basics

    def _enrich_ambiguous(
        self, game: Dict[str, Any], raw_candidates: List[Dict[str, Any]], decision: Dict[str, Any],
        strict: bool, stop: Optional[threading.Event] = None,
    ) -> Dict[str, Any]:
        """Look up developer and year for the closest candidates, then decide again.

        Search results carry neither. Only a result whose developer matches is
        accepted automatically. Otherwise the richer candidates help a manual pick.
        """
        if not game.get("developer") and not game.get("releaseYear"):
            return decision
        closest = [c["steamAppId"] for c in decision["candidates"] if not c.get("blocked")][:3]
        enriched = []
        changed = False
        for raw in raw_candidates:
            cand = dict(raw)
            if cand.get("steamAppId") in closest and not cand.get("developers"):
                check_cancelled(stop)
                basics = self._candidate_basics(cand["steamAppId"], strict)
                if basics:
                    cand["developers"] = basics["developers"]
                    cand["releaseYear"] = basics["releaseYear"]
                    changed = True
            enriched.append(cand)
        if not changed:
            return decision
        second = evaluate_matches(
            game["title"], enriched,
            source_developer=game.get("developer"), source_year=game.get("releaseYear"),
        )
        best = second["candidates"][0] if second["candidates"] else None
        if second["status"] == "auto" and best and "Developer matches" in best["reasons"]:
            return second
        return {**decision, "candidates": second["candidates"]}

    def _refreshed_searches(self, stop: threading.Event) -> Set[str]:
        """Searches already refreshed by the job that owns `stop`."""
        current = getattr(self, "_refreshed", None)
        if current is None or current[0] is not stop:
            current = self._refreshed = (stop, set())
        return current[1]

    def _match_game_sync(
        self, heroic_key: str, force: bool = False, background: bool = False,
        *, loop: Optional[asyncio.AbstractEventLoop] = None, stop: Optional[threading.Event] = None,
    ) -> Dict[str, Any]:
        """Decide a Steam match. In the background, skip details and raise network errors."""
        key = _validate_heroic_key(heroic_key)
        storage = self._get_storage()
        existing = storage.get_mapping(key)
        if existing and (
            existing["matchSource"] in ("manual", "manual_unmatched")
            or (not force and existing["matchSource"] in ("auto", "ambiguous", "unmatched"))
        ):
            # The background job fetches details in its own paced phase.
            meta_res = (
                self._ensure_metadata_sync(existing["steamAppId"])
                if existing.get("steamAppId") and not background
                else {"metadata": None, "offline": False}
            )
            return {
                "mapping": existing,
                "candidates": existing.get("candidates") or [],
                "metadata": meta_res["metadata"],
                "offline": meta_res["offline"],
            }

        game = self._find_game_sync(key)
        if not game:
            raise ValueError("Game not found in local Heroic cache")

        queries = search_queries_for_title(game["title"])
        query = queries[0] if queries else game["title"]
        offline = False
        err_msg: Optional[str] = None
        raw_candidates: List[Dict[str, Any]] = []
        # A review refreshes each search once per job, not on every rate-limit retry.
        refreshed = self._refreshed_searches(stop) if force and background and stop is not None else None
        try:
            for candidate_query in queries:
                check_cancelled(stop)
                query = candidate_query
                norm = " ".join(candidate_query.split()).casefold()
                refresh = refreshed is not None and norm not in refreshed
                raw_candidates = self._search_candidates_cached(candidate_query, refresh=refresh, stop=stop)
                if refreshed is not None:
                    refreshed.add(norm)
                if raw_candidates:
                    break
        except (OSError, ValueError, urllib.error.URLError) as exc:
            if background:
                raise
            self._log("warning", f"Steam search failed for {key} ({query}): {exc}")
            raw_candidates = []
            offline = True
            err_msg = str(exc)

        # Enrich top candidate with developer/year from cached metadata when already present
        for cand in raw_candidates[:5]:
            cached_meta = storage.get_metadata(cand["steamAppId"], max_age=0)
            if cached_meta:
                cand["developers"] = cached_meta.get("developers") or []
                cand["releaseYear"] = cached_meta.get("releaseYear")

        decision = evaluate_matches(
            game["title"],
            raw_candidates,
            source_developer=game.get("developer"),
            source_year=game.get("releaseYear"),
        )
        if decision["status"] == "ambiguous":
            decision = self._enrich_ambiguous(game, raw_candidates, decision, strict=background, stop=stop)

        # If offline and no search results, do not persist an authoritative miss
        if offline and not raw_candidates:
            return {
                "mapping": existing,
                "candidates": [],
                "metadata": None,
                "offline": True,
                "error": err_msg,
            }

        # Developer and year lookups can still be in flight when Stop is pressed.
        check_cancelled(stop)
        saved = storage.save_auto_match(
            key,
            decision["steamAppId"],
            decision["status"],
            decision["confidence"],
            decision["steamTitle"],
            decision["candidates"],
            review_only=background and force,
        )
        if background:
            return {"mapping": saved, "candidates": decision["candidates"], "metadata": None, "offline": False}
        if loop is not None and saved.get("steamAppId") != (existing or {}).get("steamAppId"):
            loop.call_soon_threadsafe(self._matches_changed)
        meta_res = (
            self._ensure_metadata_sync(saved["steamAppId"])
            if saved.get("steamAppId")
            else {"metadata": None, "offline": offline, "error": err_msg}
        )
        return {
            "mapping": saved,
            "candidates": decision["candidates"],
            "metadata": meta_res["metadata"],
            "offline": offline or meta_res["offline"],
            "error": err_msg or meta_res.get("error"),
        }

    def _get_game_metadata_sync(
        self, heroic_key: str, force_refresh: bool = False, *, loop: Optional[asyncio.AbstractEventLoop] = None,
    ) -> Dict[str, Any]:
        key = _validate_heroic_key(heroic_key)
        game = self._find_game_sync(key)
        storage = self._get_storage()
        mapping = storage.get_mapping(key)
        settings = storage.get_settings()

        if (mapping is None or mapping["matchSource"] == "unresolved") and settings.get("autoMatchOnView", True):
            if game is not None:
                matched = self._match_game_sync(key, force=False, loop=loop)
                mapping = matched["mapping"]
                if not force_refresh:
                    return {
                        "game": game,
                        "mapping": mapping,
                        "metadata": matched["metadata"],
                        "offline": matched["offline"],
                        "error": matched.get("error"),
                    }

        steam_app_id = mapping.get("steamAppId") if mapping else None
        if steam_app_id:
            meta_res = self._ensure_metadata_sync(int(steam_app_id), force_refresh=force_refresh)
            return {
                "game": game,
                "mapping": mapping,
                "metadata": meta_res["metadata"],
                "offline": meta_res["offline"],
                "error": meta_res.get("error"),
            }
        return {
            "game": game,
            "mapping": mapping,
            "metadata": None,
            "offline": False,
            "error": None,
        }

    def _search_steam_candidates_sync(self, query: str, heroic_key: Optional[str] = None) -> Dict[str, Any]:
        cleaned = str(query or "").strip()
        if not cleaned:
            return {"candidates": [], "offline": False, "error": None}
        game = self._find_game_sync(_validate_heroic_key(heroic_key)) if heroic_key else None
        direct_id = parse_steam_app_id(cleaned)
        # A bare number may be a title ("140", "2048"), so it searches by title too.
        bare_number = cleaned.isdigit()
        if direct_id is not None and not bare_number:
            try:
                candidate = fetch_app_candidate(direct_id)
            except (OSError, ValueError, urllib.error.URLError) as exc:
                self._log("warning", f"Direct Steam AppID lookup failed for {direct_id}: {exc}")
                return {"candidates": [], "offline": True, "error": str(exc)}
            if not candidate:
                return {"candidates": [], "offline": False, "error": None}
            raw = [candidate]
            target_title = game["title"] if game else candidate["title"]
            decision = evaluate_matches(
                target_title,
                raw,
                source_developer=game.get("developer") if game else None,
                source_year=game.get("releaseYear") if game else None,
                limit=15,
            )
            return {"candidates": decision["candidates"], "offline": False, "error": None}

        queries = search_queries_for_title(cleaned)
        raw: List[Dict[str, Any]] = []
        seen_ids = set()
        try:
            for candidate_query in queries:
                hits = self._search_candidates_cached(candidate_query)
                for item in hits:
                    aid = item.get("steamAppId")
                    if aid not in seen_ids:
                        seen_ids.add(aid)
                        raw.append(item)
                if len(raw) >= 5:
                    break
        except (OSError, ValueError, urllib.error.URLError) as exc:
            self._log("warning", f"Manual Steam search failed for '{cleaned}': {exc}")
            return {"candidates": [], "offline": True, "error": str(exc)}
        if bare_number and direct_id is not None and direct_id not in seen_ids:
            try:
                candidate = fetch_app_candidate(direct_id)
            except (OSError, ValueError, urllib.error.URLError) as exc:
                self._log("warning", f"Direct Steam AppID lookup failed for {direct_id}: {exc}")
                candidate = None
            if candidate:
                raw.append(candidate)

        storage = self._get_storage()
        for cand in raw[:10]:
            cached_meta = storage.get_metadata(cand["steamAppId"], max_age=0)
            if cached_meta:
                cand["developers"] = cached_meta.get("developers") or []
                cand["releaseYear"] = cached_meta.get("releaseYear")

        # Score against the user's query when they changed it away from the Heroic title.
        same_as_game = game and search_query_for_title(cleaned).casefold() == search_query_for_title(game["title"]).casefold()
        # A typed AppID says nothing about the title, so score against the game.
        target_title = game["title"] if (game and (same_as_game or bare_number)) else cleaned
        decision = evaluate_matches(
            target_title,
            raw,
            source_developer=game.get("developer") if game else None,
            source_year=game.get("releaseYear") if game else None,
            limit=15,
        )
        return {"candidates": decision["candidates"], "offline": False, "error": None}

    def _library_keys(self) -> List[str]:
        cache = self._active_cache_dir()
        return [g["key"] for g in snapshot(cache, blocked=self._blocked_installs(cache))["games"]]

    def _unmatched_keys(self) -> List[str]:
        """Installed games first, then by title, as the library lists them."""
        mappings = self._get_storage().get_all_mappings()
        return [
            key for key in self._library_keys()
            if (key not in mappings or mappings[key]["matchSource"] == "unresolved")
            and not (mappings.get(key) or {}).get("skipSync")
        ]

    def _review_keys(self) -> List[str]:
        mappings = self._get_storage().get_all_mappings()
        return [
            key for key in self._library_keys()
            if (row := mappings.get(key)) and row["matchSource"] in ("unmatched", "ambiguous")
            and not row.get("skipSync")
        ]

    def _match_in_background(self, key: str, review: bool, stop: threading.Event) -> Optional[str]:
        if review:
            current = self._get_storage().get_mapping(key)
            if not current or current.get("skipSync") or current["matchSource"] not in ("unmatched", "ambiguous"):
                return None
        result = self._match_game_sync(key, force=review, background=True, stop=stop)
        mapping = result.get("mapping")
        if review and mapping and mapping.get("skipSync"):
            return None
        if not mapping or mapping["matchSource"] == "unresolved":
            raise OSError("No Steam search result was saved")
        return mapping["matchSource"]

    def _missing_details(self, keys: Optional[List[str]] = None) -> List[Tuple[str, int]]:
        storage = self._get_storage()
        mappings = storage.get_all_mappings()
        seen = set()
        pairs = []
        for key in self._library_keys() if keys is None else keys:
            mapping = mappings.get(key)
            if keys is not None and mapping and mapping.get("skipSync"):
                continue
            app_id = mapping.get("steamAppId") if mapping else None
            if (mapping and mapping["matchSource"] in ("auto", "manual") and isinstance(app_id, int)
                    and app_id not in seen and storage.get_metadata(app_id) is None):
                seen.add(app_id)
                pairs.append((key, app_id))
        return pairs

    def _details_in_background(self, key: str, app_id: int, review: bool) -> bool:
        # An earlier game or a rate-limit wait can delay this request.
        if review:
            current = self._get_storage().get_mapping(key)
            if not current or current.get("skipSync") or current.get("steamAppId") != app_id:
                return False
        return bool(self._ensure_metadata_sync(app_id, background=True).get("metadata"))

    def _library_match(self) -> LibraryMatch:
        job = getattr(self, "_match_job", None)
        if job is None:
            job = self._match_job = LibraryMatch(
                unmatched=self._unmatched_keys,
                match=self._match_in_background,
                missing_details=self._missing_details,
                details=self._details_in_background,
                on_finish=self._auto_backup_matches_sync,
                log=self._log,
            )
        return job

    def _library_match_status_sync(self, job_id: str, cursor: int) -> Dict[str, Any]:
        state, keys, next_cursor = self._library_match().status(job_id, cursor)
        storage = self._get_storage()
        mappings: Dict[str, Any] = {}
        summaries: Dict[str, Any] = {}
        for key in dict.fromkeys(keys):
            mapping = storage.get_mapping(key)
            if not mapping:
                continue
            mappings[key] = mapping
            app_id = mapping.get("steamAppId")
            summary = storage.get_metadata_summary(app_id) if app_id else None
            if summary:
                summaries[str(app_id)] = summary
        return {**state, "cursor": next_cursor, "mappings": mappings, "metadataSummaries": summaries}

    def _set_manual_match_sync(
        self,
        heroic_key: str,
        steam_app_id: Optional[int] = None,
        steam_title: Optional[str] = None,
    ) -> Dict[str, Any]:
        key = _validate_heroic_key(heroic_key)
        app_id: Optional[int] = None
        if steam_app_id is not None:
            if isinstance(steam_app_id, bool) or not isinstance(steam_app_id, int) or steam_app_id <= 0:
                raise ValueError("Invalid Steam AppID")
            app_id = steam_app_id

        storage = self._get_storage()
        title_clean = str(steam_title).strip()[:240] if isinstance(steam_title, str) and steam_title.strip() else None
        mapping = storage.save_manual_match(key, app_id, title_clean)
        meta_res = (
            self._ensure_metadata_sync(app_id, force_refresh=False)
            if app_id is not None
            else {"metadata": None, "offline": False}
        )
        if app_id is not None and meta_res["metadata"] and not mapping.get("steamTitle"):
            mapping = storage.save_manual_match(key, app_id, meta_res["metadata"].get("title"))
        return {
            "mapping": mapping,
            "metadata": meta_res["metadata"],
            "offline": meta_res["offline"],
        }

    def _get_artwork_data_sync(self, heroic_key: str) -> Dict[str, Any]:
        key = _validate_heroic_key(heroic_key)
        game = self._find_game_sync(key) or {}
        storage = self._get_storage()
        mapping = storage.get_mapping(key)
        meta = (
            storage.get_metadata(int(mapping["steamAppId"]), max_age=0)
            if mapping and mapping.get("steamAppId")
            else None
        )
        grid = fetch_image_base64(
            [
                meta.get("gridImage") if meta else None,
                game.get("artSquare"),
                game.get("artCover"),
                meta.get("headerImage") if meta else None,
            ]
        )
        hero = fetch_image_base64(
            [
                meta.get("heroImage") if meta else None,
                game.get("artBackground"),
                game.get("artCover"),
                meta.get("headerImage") if meta else None,
            ]
        )
        logo = fetch_image_base64(
            [
                meta.get("logoImage") if meta else None,
                game.get("artLogo"),
            ]
        )
        header = fetch_image_base64(
            [
                meta.get("headerImage") if meta else None,
                meta.get("capsuleImage") if meta else None,
                game.get("artCover"),
                game.get("artSquare"),
            ]
        )
        return {"grid": grid, "hero": hero, "logo": logo, "header": header}

    def _get_interop_mappings_sync(self) -> Dict[str, Dict[str, Any]]:
        storage = self._get_storage()
        mappings = storage.get_all_mappings()
        out: Dict[str, Dict[str, Any]] = {}
        for key, item in mappings.items():
            shortcut_id = item.get("shortcutId")
            if not _is_shortcut_id(shortcut_id):
                continue
            runner, _, app_name = key.partition(":")
            out[str(shortcut_id)] = {
                "heroicKey": key,
                "runner": runner,
                "appName": app_name,
                "steamAppId": item.get("steamAppId"),
                "matchSource": item.get("matchSource"),
                "confidence": item.get("confidence", 0.0),
            }
        return out

    # ---- Decky lifecycle & RPC methods ----

    async def _main(self):
        self._installer()
        self._log("info", "Heroic Integration backend initialized.")
        # Catches changes from the last session that missed their timer.
        await asyncio.to_thread(self._auto_backup_matches_sync)

    async def _unload(self):
        job = getattr(self, "_match_job", None)
        if job is not None:
            await asyncio.to_thread(job.close)
        task = self._match_backup_task
        if task is not None and not task.done():
            await asyncio.wait({task}, timeout=10)  # Still reading the database.
        await self._flush_match_backup()
        if self._downloads:
            await self._downloads.close()
        storage = getattr(self, "_storage", None)
        if storage is not None:
            # A match worker still waiting on Steam must not reopen the database.
            storage.close(final=True)

    async def start_library_match(self):
        return self._library_match().start()

    async def rematch_review(self):
        job = self._library_match()
        # Keep existing decisions until a fresh lookup succeeds. Clearing them
        # first would mix the requested games with every unchecked library row.
        keys = await asyncio.to_thread(self._review_keys)
        current = job.status("", 0)[0]
        if job.running:
            return {"error": "Library matching is already running. Stop it in Heroic Library first."}
        return {"count": len(keys), "job": job.start(keys) if keys else current}

    async def library_match_status(self, job_id: str = "", cursor: int = 0):
        if not isinstance(job_id, str) or type(cursor) is not int:
            raise ValueError("Invalid match status request")
        return await asyncio.to_thread(self._library_match_status_sync, job_id, cursor)

    async def cancel_library_match(self):
        return self._library_match().cancel()

    async def library(self):
        await self._installer().reconcile_updates()
        return await asyncio.to_thread(self._read_library_sync)

    async def installation_state(self):
        await self._installer().reconcile_updates()
        cache = await asyncio.to_thread(self._active_cache_dir)
        state = await asyncio.to_thread(installation_state, cache, blocked=self._blocked_installs(cache))
        state["updates"] = await asyncio.to_thread(self._updates_for, cache)
        return state

    async def check_updates(self):
        cache = await asyncio.to_thread(self._active_cache_dir)
        if cache == _resolve_user_home().resolve() / FLATPAK_CACHE:
            await asyncio.to_thread(self._update_checker().check, cache.parent)
        return {"updates": await asyncio.to_thread(self._updates_for, cache)}

    async def prepare_update(self, heroic_key: str):
        return await self._installer().prepare_update(_validate_heroic_key(heroic_key))

    async def start_update(self, heroic_key: str, token: str):
        return await self._installer().start_update(_validate_heroic_key(heroic_key), token)

    async def prepare_install(self, heroic_key: str, language: Optional[str] = None):
        if not isinstance(language, str) or not LANGUAGE_RE.fullmatch(language):
            language = None
        return await self._installer().prepare(_validate_heroic_key(heroic_key), language)

    async def start_install(self, heroic_key: str, token: str, drive: str):
        return await self._installer().start(_validate_heroic_key(heroic_key), token, drive)

    async def prepare_uninstall(self, heroic_key: str):
        return await self._installer().prepare_uninstall(_validate_heroic_key(heroic_key))

    async def start_uninstall(self, heroic_key: str, token: str):
        return await self._installer().start_uninstall(_validate_heroic_key(heroic_key), token)

    async def download_status(self):
        return self._installer().job

    async def download_queue(self):
        return self._installer().queue_status()

    async def list_drives(self, heroic_key: str):
        return await asyncio.to_thread(self._installer().queue_drives, _validate_heroic_key(heroic_key))

    async def queue_install(self, heroic_key: str, drive: str, language: Optional[str] = None):
        if not isinstance(language, str) or not LANGUAGE_RE.fullmatch(language):
            language = None
        if not isinstance(drive, str) or not drive or len(drive) > 200:
            return {"error": "Invalid storage selection."}
        return await self._installer().queue_install(_validate_heroic_key(heroic_key), drive, language)

    async def remove_queued(self, item_id: str):
        if not isinstance(item_id, str) or not item_id:
            return self._installer().queue_status()
        return self._installer().remove_queued(item_id)

    async def clear_skipped_queue(self):
        return self._installer().clear_skipped()

    async def partial_download(self, heroic_key: str):
        return await asyncio.to_thread(self._installer().partial, _validate_heroic_key(heroic_key))

    async def delete_partial_download(self, heroic_key: str):
        return await self._installer().delete_partial(_validate_heroic_key(heroic_key))

    async def cancel_install(self, token: str):
        return await self._installer().cancel(token)

    async def dismiss_download(self, token: str):
        return await self._installer().dismiss(token)

    async def get_capabilities(self):
        return await asyncio.to_thread(detect_capabilities, _resolve_user_home())

    async def diagnostics(self):
        """Versions for the settings screen. Each one is optional."""
        home = _resolve_user_home()
        heroic = ""
        try:
            listed = await capture(["flatpak", "list", "--app", "--columns=application,version"], 10)
            heroic = flatpak_version(listed, APP)
        except (InstallError, OSError, asyncio.TimeoutError):
            pass
        return {
            "plugin": str(getattr(decky, "DECKY_PLUGIN_VERSION", "") or ""),
            "decky": str(getattr(decky, "DECKY_VERSION", "") or ""),
            "steam": await asyncio.to_thread(steam_build, home),
            "heroic": heroic,
        }

    async def get_settings(self):
        return await asyncio.to_thread(self._get_storage().get_settings)

    async def save_settings(self, patch: Dict[str, Any]):
        return await asyncio.to_thread(self._get_storage().save_settings, patch)

    async def match_game(self, heroic_key: str, force: bool = False):
        return await asyncio.to_thread(self._match_game_sync, heroic_key, bool(force), loop=asyncio.get_running_loop())

    async def search_steam_candidates(self, query: str, heroic_key: Optional[str] = None):
        return await asyncio.to_thread(self._search_steam_candidates_sync, query, heroic_key)

    async def set_manual_match(
        self,
        heroic_key: str,
        steam_app_id: Optional[int] = None,
        steam_title: Optional[str] = None,
    ):
        result = await asyncio.to_thread(
            self._set_manual_match_sync, heroic_key, steam_app_id, steam_title
        )
        self._matches_changed()
        return result

    async def set_skip_sync(self, heroic_keys: List[str], skip: bool = True):
        if not isinstance(heroic_keys, list) or len(heroic_keys) > 500:
            raise ValueError("Invalid game list")
        valid = [_validate_heroic_key(k) for k in heroic_keys]
        mappings = await asyncio.to_thread(self._get_storage().set_skip_sync, valid, bool(skip))
        self._matches_changed()
        return {"mappings": mappings}

    async def get_game_metadata(self, heroic_key: str, force_refresh: bool = False):
        return await asyncio.to_thread(
            self._get_game_metadata_sync, heroic_key, bool(force_refresh), loop=asyncio.get_running_loop()
        )

    async def record_shortcut_mapping(
        self,
        heroic_key: str,
        shortcut_id: Optional[int],
        managed_by_plugin: Optional[bool] = None,
    ):
        key = _validate_heroic_key(heroic_key)
        sid: Optional[int] = None
        if shortcut_id is not None:
            if not _is_shortcut_id(shortcut_id):
                raise ValueError("Invalid shortcut ID")
            sid = shortcut_id
        managed = bool(managed_by_plugin) if isinstance(managed_by_plugin, bool) else None
        return await asyncio.to_thread(self._get_storage().record_shortcut_id, key, sid, managed)

    async def sync_shortcut_mappings(self, pairs: Dict[str, Optional[int]]):
        if not isinstance(pairs, dict):
            return 0
        valid = {
            key: sid for key, sid in pairs.items()
            if isinstance(key, str) and HEROIC_KEY_RE.fullmatch(key)
            and (sid is None or _is_shortcut_id(sid))
        }
        return await asyncio.to_thread(self._get_storage().sync_shortcut_ids, valid)

    async def get_artwork_data(self, heroic_key: str):
        return await asyncio.to_thread(self._get_artwork_data_sync, heroic_key)

    async def get_interop_mappings(self):
        return await asyncio.to_thread(self._get_interop_mappings_sync)

    def _backups(self) -> CollectionBackups:
        return CollectionBackups(_resolve_user_home())

    async def _backup_call(self, fn, *args, label: str = "Collection backup"):
        try:
            return await asyncio.to_thread(fn, *args)
        except (OSError, ValueError) as exc:
            self._log("warning", f"{label} failed: {type(exc).__name__}")
            return {"error": str(exc) if isinstance(exc, ValueError) else "Could not access the backup folder"}
        except sqlite3.Error as exc:
            self._log("warning", f"{label} failed: {type(exc).__name__}")
            return {"error": "Could not update the plugin database. Try again."}

    # ---- Match backups ----
    # Choices only: shortcut IDs and ownership are never written or restored.

    def _current_match_backup(self) -> Dict[str, Any]:
        mappings = self._get_storage().get_all_mappings()
        try:
            titles = {g["key"]: g["title"] for g in snapshot(self._active_cache_dir())["games"]}
        except Exception:  # Titles only make the file readable.
            titles = {}
        return match_backup(mappings, titles)

    def _save_match_backup_sync(self, automatic: bool, home: Optional[Path] = None) -> Dict[str, Any]:
        return MatchBackups(home or _resolve_user_home()).save(self._current_match_backup(), automatic)

    def _auto_backup_matches_sync(self) -> None:
        home = _known_user_home()
        if home is None:
            return
        try:
            saved = self._save_match_backup_sync(True, home)
            if not saved.get("skipped"):
                self._log("info", f"Saved automatic match backup {saved['name']}.")
        except Exception as exc:  # Never let a backup break the plugin.
            self._log("warning", f"Automatic match backup failed: {type(exc).__name__}")

    def _matches_changed(self) -> None:
        self._match_backup_due = True
        if self._match_backup_timer is not None:
            self._match_backup_timer.cancel()
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._match_backup_timer = loop.call_later(MATCH_BACKUP_DELAY, self._start_match_backup)

    def _start_match_backup(self) -> None:
        self._match_backup_timer = None
        # Keep a reference: the loop holds tasks weakly.
        self._match_backup_task = asyncio.ensure_future(self._flush_match_backup())

    async def _flush_match_backup(self) -> None:
        """Write a pending automatic backup now. Unloading calls this too."""
        if self._match_backup_timer is not None:
            self._match_backup_timer.cancel()
            self._match_backup_timer = None
        if not self._match_backup_due:
            return
        self._match_backup_due = False
        await asyncio.to_thread(self._auto_backup_matches_sync)

    def _restore_match_backup_sync(self, location: str) -> Dict[str, Any]:
        home = _known_user_home()
        if home is None:
            raise ValueError("Restore stopped. Decky did not supply a home folder for the safety backup.")
        loaded = MatchBackups(home).read(location)
        # Empty and unchanged saves are safe. A write failure must stop the restore.
        try:
            saved = self._save_match_backup_sync(True, home)
            if not saved["skipped"]:
                MatchBackups(home).read(saved["name"])
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise ValueError("Restore stopped. Could not save a safety backup of your current matches.") from exc
        storage = self._get_storage()
        result = storage.restore_matches(loaded["backup"]["games"])
        app_ids = set(result.pop("appIds"))
        result["needDetails"] = sum(1 for app_id in app_ids if storage.get_metadata_summary(app_id) is None)
        return result

    async def save_match_backup(self, automatic: bool = False):
        return await self._backup_call(self._save_match_backup_sync, automatic is True, label="Match backup")

    async def list_match_backups(self):
        return await self._backup_call(lambda: MatchBackups(_resolve_user_home()).list(), label="Match backup")

    async def restore_match_backup(self, location: str):
        result = await self._backup_call(self._restore_match_backup_sync, location, label="Match restore")
        if any(result.get(k) for k in ("manual", "noMatch", "auto", "syncSkips", "syncAllows")):
            self._matches_changed()
        return result

    async def save_collection_backup(self, payload: Dict[str, Any], automatic: bool = False):
        return await self._backup_call(self._backups().save, payload, automatic is True)

    async def list_collection_backups(self):
        return await self._backup_call(self._backups().list)

    async def read_collection_backup(self, location: str):
        return await self._backup_call(self._backups().read, location)

    async def clear_metadata_cache(self):
        await asyncio.to_thread(self._get_storage().clear_caches)
        return {"ok": True}

    async def log_diagnostic(self, message: str):
        clean = str(message or "")[:1000]
        self._log("info", f"[frontend] {clean}")
        return {"ok": True}
