"""Decky backend for Heroic library, installer, identity matching and metadata."""
from __future__ import annotations

import asyncio
import os
import re
import sys
import urllib.error
from pathlib import Path
from typing import Any, Dict, List, Optional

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
    normalize_title,
    search_query_for_title,
)
from py_modules.metadata import (  # noqa: E402
    fetch_deck_compat,
    fetch_image_base64,
    fetch_steam_metadata,
    search_steam_store,
)
from py_modules.storage import Storage  # noqa: E402
from py_modules.downloads import Downloads  # noqa: E402
from py_modules.backups import CollectionBackups  # noqa: E402

CACHE = FLATPAK_CACHE
HEROIC_KEY_RE = re.compile(r"^(legendary|gog|nile):[A-Za-z0-9_.-]{1,200}$")


def _resolve_user_home() -> Path:
    env_home = os.environ.get("DECKY_USER_HOME")
    if env_home:
        return Path(env_home)
    if decky is not None and getattr(decky, "DECKY_USER_HOME", None):
        return Path(decky.DECKY_USER_HOME)
    return Path.home()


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

    def _read_library_sync(self) -> Dict[str, Any]:
        home = _resolve_user_home()
        caps = detect_capabilities(home)
        cache = Path(caps["cacheDirectory"])
        snap = snapshot(cache, blocked=self._blocked_installs(cache))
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

    def _search_candidates_cached(self, query: str) -> List[Dict[str, Any]]:
        storage = self._get_storage()
        norm = normalize_title(query)
        if not norm:
            return []
        cached = storage.get_search_cache(norm)
        if cached is not None:
            return cached
        results = search_steam_store(query)
        storage.put_search_cache(norm, results)
        return results

    def _ensure_metadata_sync(self, steam_app_id: int, force_refresh: bool = False) -> Dict[str, Any]:
        storage = self._get_storage()
        if not force_refresh:
            cached = storage.get_metadata(steam_app_id)
            if cached is not None:
                # Older entries cached only the Deck portion of Valve's report.
                compat = cached.get("deckCompat")
                if compat and "platforms" not in compat:
                    report = fetch_deck_compat(steam_app_id)
                    if report is None:
                        return {"metadata": cached, "offline": True}
                    storage.update_deck_compat(steam_app_id, report)
                    cached["deckCompat"] = report
                return {"metadata": cached, "offline": False}
        try:
            fresh = fetch_steam_metadata(steam_app_id)
            if fresh is not None:
                storage.put_metadata(steam_app_id, fresh)
                return {"metadata": fresh, "offline": False, "error": None}
        except (OSError, ValueError, urllib.error.URLError) as exc:
            self._log("warning", f"Metadata fetch failed for app {steam_app_id}: {exc}")
            stale = storage.get_metadata(steam_app_id, max_age=0)
            return {"metadata": stale, "offline": True, "error": str(exc)}
        return {"metadata": None, "offline": False, "error": None}

    def _match_game_sync(self, heroic_key: str, force: bool = False) -> Dict[str, Any]:
        key = _validate_heroic_key(heroic_key)
        storage = self._get_storage()
        existing = storage.get_mapping(key)
        if existing and existing["matchSource"] in ("manual", "manual_unmatched"):
            meta_res = (
                self._ensure_metadata_sync(existing["steamAppId"])
                if existing.get("steamAppId")
                else {"metadata": None, "offline": False}
            )
            return {
                "mapping": existing,
                "candidates": existing.get("candidates") or [],
                "metadata": meta_res["metadata"],
                "offline": meta_res["offline"],
            }
        if not force and existing and existing["matchSource"] in ("auto", "ambiguous", "unmatched"):
            meta_res = (
                self._ensure_metadata_sync(existing["steamAppId"])
                if existing.get("steamAppId")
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

        query = search_query_for_title(game["title"])
        offline = False
        err_msg: Optional[str] = None
        try:
            raw_candidates = self._search_candidates_cached(query)
        except (OSError, ValueError, urllib.error.URLError) as exc:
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

        # If offline and no search results, do not persist an authoritative miss
        if offline and not raw_candidates:
            return {
                "mapping": existing,
                "candidates": [],
                "metadata": None,
                "offline": True,
                "error": err_msg,
            }

        saved = storage.save_auto_match(
            key,
            decision["steamAppId"],
            decision["status"],
            decision["confidence"],
            decision["steamTitle"],
            decision["candidates"],
        )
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

    def _get_game_metadata_sync(self, heroic_key: str, force_refresh: bool = False) -> Dict[str, Any]:
        key = _validate_heroic_key(heroic_key)
        game = self._find_game_sync(key)
        storage = self._get_storage()
        mapping = storage.get_mapping(key)
        settings = storage.get_settings()

        if (mapping is None or mapping["matchSource"] == "unresolved") and settings.get("autoMatchOnView", True):
            if game is not None:
                matched = self._match_game_sync(key, force=False)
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
        try:
            raw = self._search_candidates_cached(cleaned)
        except (OSError, ValueError, urllib.error.URLError) as exc:
            self._log("warning", f"Manual Steam search failed for '{cleaned}': {exc}")
            return {"candidates": [], "offline": True, "error": str(exc)}

        target_title = game["title"] if game else cleaned
        decision = evaluate_matches(
            target_title,
            raw,
            source_developer=game.get("developer") if game else None,
            source_year=game.get("releaseYear") if game else None,
        )
        return {"candidates": decision["candidates"], "offline": False, "error": None}

    def _match_batch_sync(self, heroic_keys: List[str]) -> Dict[str, Any]:
        matched = 0
        ambiguous = 0
        failed = 0
        results: Dict[str, Any] = {}
        summaries: Dict[str, Any] = {}
        for raw_key in (heroic_keys or [])[:20]:
            try:
                key = _validate_heroic_key(raw_key)
                res = self._match_game_sync(key, force=False)
                if res.get("mapping"):
                    results[key] = res["mapping"]
                    src = res["mapping"].get("matchSource")
                    if src in ("auto", "manual"):
                        matched += 1
                    elif src == "ambiguous":
                        ambiguous += 1
                if res.get("metadata") and isinstance(res["metadata"].get("steamAppId"), int):
                    m = res["metadata"]
                    summaries[str(m["steamAppId"])] = {
                        "steamAppId": m["steamAppId"],
                        "title": m.get("title"),
                        "shortDescription": m.get("shortDescription"),
                        "headerImage": m.get("headerImage"),
                        "capsuleImage": m.get("capsuleImage"),
                        "gridImage": m.get("gridImage"),
                        "reviews": m.get("reviews"),
                        "deckCompat": m.get("deckCompat"),
                        "protonDb": m.get("protonDb"),
                        "metacritic": m.get("metacritic"),
                        "genres": m.get("genres") or [],
                        "features": m.get("features") or [],
                        "developers": m.get("developers") or [],
                        "publishers": m.get("publishers") or [],
                        "releaseDate": m.get("releaseDate"),
                        "releaseYear": m.get("releaseYear"),
                        "releaseTimestamp": m.get("releaseTimestamp"),
                    }
            except Exception as exc:
                self._log("warning", f"Batch match error for {raw_key}: {exc}")
                failed += 1
        return {
            "matched": matched,
            "ambiguous": ambiguous,
            "failed": failed,
            "mappings": results,
            "metadataSummaries": summaries,
        }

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

    async def _unload(self):
        if self._downloads:
            await self._downloads.close()
        storage = getattr(self, "_storage", None)
        if storage is not None:
            storage.close()

    async def match_batch(self, heroic_keys: List[str]):
        return await asyncio.to_thread(self._match_batch_sync, heroic_keys)

    async def library(self):
        self._installer()
        return await asyncio.to_thread(self._read_library_sync)

    async def installation_state(self):
        self._installer()
        cache = await asyncio.to_thread(self._active_cache_dir)
        return await asyncio.to_thread(installation_state, cache, blocked=self._blocked_installs(cache))

    async def prepare_install(self, heroic_key: str):
        return await self._installer().prepare(_validate_heroic_key(heroic_key))

    async def start_install(self, heroic_key: str, token: str, drive: str):
        return await self._installer().start(_validate_heroic_key(heroic_key), token, drive)

    async def prepare_uninstall(self, heroic_key: str):
        return await self._installer().prepare_uninstall(_validate_heroic_key(heroic_key))

    async def start_uninstall(self, heroic_key: str, token: str):
        return await self._installer().start_uninstall(_validate_heroic_key(heroic_key), token)

    async def download_status(self):
        return self._installer().job

    async def cancel_install(self, token: str):
        return await self._installer().cancel(token)

    async def dismiss_download(self, token: str):
        return await self._installer().dismiss(token)

    async def get_capabilities(self):
        return await asyncio.to_thread(detect_capabilities, _resolve_user_home())

    async def get_settings(self):
        return await asyncio.to_thread(self._get_storage().get_settings)

    async def save_settings(self, patch: Dict[str, Any]):
        return await asyncio.to_thread(self._get_storage().save_settings, patch)

    async def match_game(self, heroic_key: str, force: bool = False):
        return await asyncio.to_thread(self._match_game_sync, heroic_key, bool(force))

    async def search_steam_candidates(self, query: str, heroic_key: Optional[str] = None):
        return await asyncio.to_thread(self._search_steam_candidates_sync, query, heroic_key)

    async def set_manual_match(
        self,
        heroic_key: str,
        steam_app_id: Optional[int] = None,
        steam_title: Optional[str] = None,
    ):
        return await asyncio.to_thread(
            self._set_manual_match_sync, heroic_key, steam_app_id, steam_title
        )

    async def get_game_metadata(self, heroic_key: str, force_refresh: bool = False):
        return await asyncio.to_thread(
            self._get_game_metadata_sync, heroic_key, bool(force_refresh)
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

    async def _backup_call(self, fn, *args):
        try:
            return await asyncio.to_thread(fn, *args)
        except (OSError, ValueError) as exc:
            self._log("warning", f"Collection backup failed: {exc}")
            return {"error": str(exc) if isinstance(exc, ValueError) else "Could not access the backup folder"}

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
