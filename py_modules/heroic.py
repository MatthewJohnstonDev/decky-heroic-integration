"""Read Heroic's local library caches safely without touching credentials or tokens."""
from __future__ import annotations

import html
import json
import os
import re
import stat
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

FLATPAK_CACHE = ".var/app/com.heroicgameslauncher.hgl/config/heroic/store_cache"
NATIVE_CACHE = ".config/heroic/store_cache"
FLATPAK_CONFIG = ".var/app/com.heroicgameslauncher.hgl/config/heroic"
NATIVE_CONFIG = ".config/heroic"

INSTALLED_MANIFESTS: Dict[str, str] = {
    "legendary": "legendaryConfig/legendary/installed.json",
    "gog": "gog_store/installed.json",
    "nile": "nile_config/nile/installed.json",
}

SOURCES: Dict[str, Tuple[str, str]] = {
    "legendary": ("Epic", "library"),
    "gog": ("GOG", "games"),
    "nile": ("Amazon", "library"),
}

MAX_CACHE_BYTES = 96 * 1024 * 1024
APP_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,200}$")
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")


def _clean_text(value: Any, max_len: int = 800) -> str:
    if not isinstance(value, str) or not value.strip():
        return ""
    text = html.unescape(value)
    text = TAG_RE.sub(" ", text)
    text = WS_RE.sub(" ", text).strip()
    if len(text) > max_len:
        text = text[: max_len - 1].rstrip() + "…"
    return text


def _safe_https_url(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        parsed = urlsplit(raw)
        if (
            parsed.scheme == "https"
            and parsed.hostname
            and not parsed.username
            and not parsed.password
            and len(raw) <= 2048
        ):
            return raw
    except ValueError:
        pass
    return None


def _parse_size_bytes(value: Any) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and value > 0:
        return int(value)
    if isinstance(value, str):
        s = value.strip()
        if s.isdigit():
            val = int(s)
            return val if val > 0 else None
        m = re.match(r"^(\d+(?:\.\d+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)$", s, re.I)
        if m:
            num = float(m.group(1))
            unit = m.group(2).upper()
            mult = {
                "B": 1,
                "KB": 1024,
                "KIB": 1024,
                "MB": 1024**2,
                "MIB": 1024**2,
                "GB": 1024**3,
                "GIB": 1024**3,
                "TB": 1024**4,
                "TIB": 1024**4,
            }.get(unit, 1)
            return int(num * mult)
    return None


def _format_size(value: Any) -> Optional[str]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and value > 0:
        size = float(value)
        for unit in ("B", "KB", "MB", "GB", "TB"):
            if size < 1024.0 or unit == "TB":
                return f"{size:.1f} {unit}" if unit != "B" else f"{int(size)} B"
            size /= 1024.0
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned and len(cleaned) <= 40:
            if cleaned.isdigit():
                return _format_size(int(cleaned))
            return cleaned
    return None


def _extract_year(value: Any) -> Optional[int]:
    if isinstance(value, int) and 1970 <= value <= 2100:
        return value
    if isinstance(value, str):
        m = re.search(r"\b(19[7-9]\d|20\d\d)\b", value)
        if m:
            return int(m.group(1))
    return None


def _read_regular_json(path: Path) -> Tuple[Any, int]:
    """Read a regular JSON file safely (reject symlinks, pipes, devices, oversized files)."""
    os.lstat(path)
    if path.resolve() != path:
        raise ValueError("Refusing to read symlinked cache file")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_CACHE_BYTES:
            raise ValueError("Invalid cache file")
        raw = stream.read(MAX_CACHE_BYTES + 1)
        if len(raw) > MAX_CACHE_BYTES:
            raise ValueError("Cache file exceeds size limit")
        return json.loads(raw), int(info.st_mtime)


def _extract_description(row: Dict[str, Any]) -> str:
    extra = row.get("extra")
    if isinstance(extra, dict):
        about = extra.get("about")
        if isinstance(about, dict):
            desc = _clean_text(about.get("shortDescription") or about.get("description"))
            if desc:
                return desc
    return _clean_text(row.get("description"))


def _extract_genres(row: Dict[str, Any]) -> List[str]:
    extra = row.get("extra")
    raw_genres = extra.get("genres") if isinstance(extra, dict) else None
    if not isinstance(raw_genres, list):
        return []
    out: List[str] = []
    for item in raw_genres:
        name = item.get("name") if isinstance(item, dict) else item
        cleaned = _clean_text(name, max_len=60)
        if cleaned and cleaned not in out:
            out.append(cleaned)
        if len(out) >= 8:
            break
    return out


def detect_capabilities(home: Path) -> Dict[str, Any]:
    """Inspect Heroic installation and cache freshness without modifying anything."""
    base = Path(home).resolve()
    flatpak_dir = base / FLATPAK_CACHE
    native_dir = base / NATIVE_CACHE
    flatpak_cfg = base / FLATPAK_CONFIG
    native_cfg = base / NATIVE_CONFIG

    flatpak_detected = flatpak_dir.is_dir() or flatpak_cfg.is_dir()
    native_detected = native_dir.is_dir() or native_cfg.is_dir()

    active_mode = "flatpak" if flatpak_detected else ("native" if native_detected else "missing")
    active_cache = flatpak_dir if flatpak_detected else (native_dir if native_detected else flatpak_dir)

    stores: Dict[str, Dict[str, Any]] = {}
    for runner, (store, _) in SOURCES.items():
        fp = active_cache / f"{runner}_library.json"
        if fp.is_file() and fp.resolve() == fp:
            try:
                mtime = int(fp.stat().st_mtime)
                stores[store] = {"available": True, "modified": mtime}
            except OSError:
                stores[store] = {"available": False, "modified": None}
        else:
            stores[store] = {"available": False, "modified": None}

    return {
        "installMode": active_mode,
        "flatpakDetected": flatpak_detected,
        "nativeDetected": native_detected,
        "cacheDirectory": str(active_cache),
        "stores": stores,
        "capabilities": {
            "readLibrary": flatpak_detected or native_detected,
            "launchViaSteamShortcut": flatpak_detected,
            "installControl": "heroic-handoff",
            "uninstallControl": "heroic-handoff",
            "downloadProgress": False,
        },
    }


def _read_installed_manifests(cache_root: Path) -> Dict[str, Dict[str, Tuple[Optional[str], Optional[int]]]]:
    """Read Heroic's live per-runner installed.json manifests if present beside store_cache."""
    config_root = cache_root.parent
    result: Dict[str, Dict[str, Tuple[Optional[str], Optional[int]]]] = {}
    for runner, rel_path in INSTALLED_MANIFESTS.items():
        fp = config_root / rel_path
        try:
            data, _ = _read_regular_json(fp)
        except (FileNotFoundError, OSError, ValueError, TypeError, RecursionError):
            continue

        installed_map: Dict[str, Tuple[Optional[str], Optional[int]]] = {}
        if runner == "legendary" and isinstance(data, dict):
            for app_name, entry in data.items():
                if isinstance(app_name, str) and APP_KEY_RE.fullmatch(app_name) and isinstance(entry, dict):
                    if entry.get("is_dlc"):
                        continue
                    raw_sz = entry.get("install_size")
                    installed_map[app_name] = (_format_size(raw_sz), _parse_size_bytes(raw_sz))
        elif runner == "gog" and isinstance(data, dict):
            entries = data.get("installed")
            if isinstance(entries, list):
                for entry in entries:
                    if not isinstance(entry, dict) or entry.get("is_dlc"):
                        continue
                    app_name = entry.get("appName") or entry.get("app_name")
                    if isinstance(app_name, str) and APP_KEY_RE.fullmatch(app_name):
                        raw_sz = entry.get("install_size")
                        installed_map[app_name] = (_format_size(raw_sz), _parse_size_bytes(raw_sz))
        elif runner == "nile" and isinstance(data, list):
            for entry in data:
                if not isinstance(entry, dict):
                    continue
                app_name = entry.get("id") or entry.get("app_name") or entry.get("appName")
                if isinstance(app_name, str) and APP_KEY_RE.fullmatch(app_name):
                    raw_sz = entry.get("size") or entry.get("install_size")
                    installed_map[app_name] = (_format_size(raw_sz), _parse_size_bytes(raw_sz))
        result[runner] = installed_map
    return result


def snapshot(directory: Path) -> Dict[str, Any]:
    """Read Heroic store_cache snapshots and live installed manifests from a directory."""
    root = Path(directory).resolve()
    live_installed = _read_installed_manifests(root)
    games: Dict[Tuple[str, str], Dict[str, Any]] = {}
    warnings: List[str] = []

    for runner, (store, field) in SOURCES.items():
        path = root / f"{runner}_library.json"
        try:
            data, modified = _read_regular_json(path)
            if not isinstance(data, dict):
                raise TypeError("Library root must be an object")
            records = data[field]
            if not isinstance(records, list):
                raise TypeError("Library records must be a list")
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            warnings.append(f"Could not read the {store} cache.")
            continue

        for row in records:
            if not isinstance(row, dict) or row.get("is_dlc") or row.get("isDlc"):
                continue
            install = row.get("install")
            if isinstance(install, dict) and install.get("is_dlc"):
                continue
            key, title = row.get("app_name"), row.get("title")
            if not isinstance(key, str) or not APP_KEY_RE.fullmatch(key):
                continue
            if key == "gog-redist" or not isinstance(title, str) or not title.strip():
                continue

            extra = row.get("extra") if isinstance(row.get("extra"), dict) else {}
            runner_live = live_installed.get(runner)
            cache_raw_sz = install.get("install_size") if isinstance(install, dict) else None
            if runner_live is not None:
                is_installed = key in runner_live
                live_sz, live_bytes = runner_live.get(key, (None, None))
                install_size = live_sz or _format_size(cache_raw_sz)
                install_size_bytes = live_bytes or _parse_size_bytes(cache_raw_sz)
            else:
                is_installed = row.get("is_installed") is True
                install_size = _format_size(cache_raw_sz)
                install_size_bytes = _parse_size_bytes(cache_raw_sz)
            release_raw = extra.get("releaseDate") or row.get("release_date")
            release_date = _clean_text(release_raw, max_len=40) if isinstance(release_raw, str) else None
            release_year = _extract_year(release_raw)

            record: Dict[str, Any] = {
                "key": f"{runner}:{key}",
                "runner": runner,
                "store": store,
                "id": key,
                "title": title.strip(),
                "installed": is_installed,
                "modified": modified,
                "developer": _clean_text(row.get("developer"), max_len=160) or None,
                "installSize": install_size,
                "installSizeBytes": install_size_bytes if is_installed else None,
                "canRunOffline": row.get("canRunOffline") is True if isinstance(row.get("canRunOffline"), bool) else None,
                "artCover": _safe_https_url(row.get("art_cover")),
                "artSquare": _safe_https_url(row.get("art_square")),
                "artLogo": _safe_https_url(row.get("art_logo")),
                "artBackground": _safe_https_url(row.get("art_background")),
                "description": _extract_description(row) or None,
                "genres": _extract_genres(row),
                "releaseDate": release_date,
                "releaseYear": release_year,
            }
            games[(runner, key)] = record

    ordered = sorted(games.values(), key=lambda g: (not g["installed"], g["title"].casefold()))
    return {"games": ordered, "warnings": warnings}
