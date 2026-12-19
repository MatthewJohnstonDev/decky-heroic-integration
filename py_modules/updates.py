"""Find updates for installed Heroic games without running a store tool.

Epic: legendary compares an installed build with its cached asset list, which
Heroic refreshes with the library. GOG: GOG's public build list, checked at most
every few hours. Amazon: Nile keeps no version data, so updates are Heroic's.
"""
from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Set, Tuple

from .heroic import INSTALLED_MANIFESTS, _read_regular_json, _updated_registration
from .metadata import RateLimited, _http_get_json

EPIC_ASSETS = "legendaryConfig/legendary/assets.json"
GOG_BUILDS = "https://content-system.gog.com/products/{}/os/windows/builds?generation=2"
CHECK_TTL = 6 * 3600
RETRY_TTL = 30 * 60
READ_ERRORS = (FileNotFoundError, OSError, ValueError, TypeError, RecursionError)


def _epic_latest(config_root: Path) -> Dict[str, Dict[str, str]]:
    """The latest build per platform and game, from legendary's asset cache."""
    try:
        data, _ = _read_regular_json(config_root / EPIC_ASSETS)
    except READ_ERRORS:
        return {}
    latest: Dict[str, Dict[str, str]] = {}
    for platform, rows in data.items() if isinstance(data, dict) else ():
        if not isinstance(rows, list):
            continue
        latest[platform] = {
            row["app_name"]: row["build_version"] for row in rows
            if isinstance(row, dict) and isinstance(row.get("app_name"), str)
            and isinstance(row.get("build_version"), str) and row["build_version"]
        }
    return latest


def completed_updates(config_root: Path, pending: dict) -> set[str]:
    """Check interrupted patches against live Legendary registrations only."""
    try:
        rows, _ = _read_regular_json(config_root / INSTALLED_MANIFESTS["legendary"])
    except READ_ERRORS:
        return set()
    if not isinstance(rows, dict):
        return set()
    latest = _epic_latest(config_root).get("Windows", {})
    completed = set()
    for key, marker in pending.items():
        app_id = key.partition(":")[2]
        row = rows.get(app_id)
        if isinstance(row, dict) and _updated_registration(row, marker, latest.get(app_id)):
            completed.add(key)
    return completed


def epic_updates(config_root: Path) -> Dict[str, Dict[str, Any]]:
    """Installed Epic base games whose build differs from the latest one legendary knows."""
    try:
        rows, _ = _read_regular_json(config_root / INSTALLED_MANIFESTS["legendary"])
    except READ_ERRORS:
        return {}
    if not isinstance(rows, dict) or not rows:
        return {}
    latest = _epic_latest(config_root)
    found = {}
    for app_id, row in rows.items():
        if not isinstance(row, dict) or row.get("is_dlc") or row.get("needs_verification"):
            continue
        platform = row.get("platform") or "Windows"
        installed = row.get("version")
        build = latest.get(platform, {}).get(app_id) if isinstance(platform, str) else None
        if isinstance(installed, str) and installed and build and build != installed:
            path = row.get("install_path")
            found[f"legendary:{app_id}"] = {
                "installed": installed, "latest": build, "platform": platform,
                "path": path if isinstance(path, str) else "",
                # The plugin updates only the base game. DLC shares its folder.
                "dlc": any(isinstance(other, dict) and other.get("is_dlc") and path
                           and other.get("install_path") == path for other in rows.values()),
            }
    return found


def gog_installed(config_root: Path) -> Dict[str, str]:
    """Installed Windows GOG games that follow the public build, with their build ID."""
    try:
        data, _ = _read_regular_json(config_root / INSTALLED_MANIFESTS["gog"])
    except READ_ERRORS:
        return {}
    rows = data.get("installed") if isinstance(data, dict) else None
    builds = {}
    for row in rows if isinstance(rows, list) else []:
        # A pinned build or a beta branch is the player's choice. Heroic handles those.
        if (not isinstance(row, dict) or row.get("is_dlc") or row.get("pinnedVersion") is True
                or row.get("branch") or row.get("platform") != "windows"):
            continue
        app_id, build = row.get("appName"), row.get("buildId")
        if isinstance(app_id, str) and app_id.isdigit() and isinstance(build, str) and build.isdigit():
            builds[app_id] = build
    return builds


def latest_gog_build(data: Any) -> Tuple[Optional[str], Set[str]]:
    """The newest public build and every public build ID in GOG's list."""
    items = data.get("items") if isinstance(data, dict) else None
    public = [item for item in items if isinstance(item, dict) and item.get("branch") is None
              and str(item.get("build_id", "")).isdigit()] if isinstance(items, list) else []
    public.sort(key=lambda item: str(item.get("date_published") or ""), reverse=True)
    ids = [str(item["build_id"]) for item in public]
    return (ids[0] if ids else None), set(ids)


class UpdateChecker:
    """GOG build checks, kept in memory. One check runs at a time."""

    def __init__(self, fetch: Callable[[str], Any] = _http_get_json, clock: Callable[[], float] = time.time):
        self._fetch = fetch
        self._clock = clock
        self._lock = threading.Lock()
        # GOG ID -> (checked at, installed build, newest build or None if unknown, succeeded)
        self._results: Dict[str, Tuple[float, str, Optional[str], bool]] = {}

    def known(self, config_root: Path) -> Set[str]:
        """Games with a newer public build, while the checked build is still installed."""
        found = set()
        for app_id, build in gog_installed(config_root).items():
            result = self._results.get(app_id)
            if result and result[1] == build and result[2] and result[2] != build:
                found.add(f"gog:{app_id}")
        return found

    def check(self, config_root: Path) -> None:
        if not self._lock.acquire(blocking=False):
            return
        try:
            for app_id, build in gog_installed(config_root).items():
                result = self._results.get(app_id)
                if result and result[1] == build and self._clock() - result[0] < (CHECK_TTL if result[3] else RETRY_TTL):
                    continue
                try:
                    latest, builds = latest_gog_build(self._fetch(GOG_BUILDS.format(app_id)))
                except RateLimited:
                    return  # Try the rest next time.
                except (OSError, ValueError, TypeError, RecursionError):
                    self._results[app_id] = (self._clock(), build, None, False)
                    continue
                # A build GOG doesn't list may be private or legacy. Don't guess.
                self._results[app_id] = (self._clock(), build, latest if build in builds else None, True)
        finally:
            self._lock.release()


def available_updates(config_root: Path, checker: Optional[UpdateChecker] = None) -> Dict[str, str]:
    """Return {heroic_key: 'plugin' | 'heroic'} for installed games with a newer build."""
    updates: Dict[str, str] = {}
    for key, info in epic_updates(config_root).items():
        updates[key] = "plugin" if info["platform"] == "Windows" and not info["dlc"] else "heroic"
    if checker is not None:
        for key in checker.known(config_root):
            updates[key] = "heroic"
    return updates
