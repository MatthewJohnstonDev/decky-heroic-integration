"""Read only the three Flatpak library snapshots. Steam handles launching."""
import asyncio
import json
import os
import re
from pathlib import Path

CACHE = ".var/app/com.heroicgameslauncher.hgl/config/heroic/store_cache"
SOURCES = {
    "legendary": ("Epic", "library"),
    "gog": ("GOG", "games"),
    "nile": ("Amazon", "library"),
}


def snapshot(directory):
    games = {}
    warnings = []
    for runner, (store, field) in SOURCES.items():
        path = directory / f"{runner}_library.json"
        try:
            data = json.loads(path.read_bytes())
            records = data[field]
            if not isinstance(records, list):
                raise TypeError
            modified = int(path.stat().st_mtime)
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            warnings.append(f"Could not read the {store} cache.")
            continue

        for row in records:
            if not isinstance(row, dict) or row.get("is_dlc"):
                continue
            if isinstance(row.get("install"), dict) and row["install"].get("is_dlc"):
                continue
            key, title = row.get("app_name"), row.get("title")
            if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,200}", key):
                continue
            if key == "gog-redist" or not isinstance(title, str) or not title.strip():
                continue
            games[runner, key] = dict(
                runner=runner, store=store, id=key, title=title.strip(),
                installed=row.get("is_installed") is True, modified=modified,
            )
    ordered = sorted(games.values(), key=lambda g: (not g["installed"], g["title"].casefold()))
    return dict(games=ordered, warnings=warnings)


class Plugin:
    async def _main(self):
        pass

    async def _unload(self):
        pass

    async def library(self):
        home = Path(os.environ.get("DECKY_USER_HOME") or Path.home())
        return await asyncio.to_thread(snapshot, home / CACHE)
