"""JSON backups of the Steam collections that synced Heroic games belong to.

Steam keeps a shortcut's collection membership in local storage only, so it
does not roam with the account and is lost when a shortcut is removed. Backups
key each game by its Heroic identity, which survives a shortcut being recreated
with a new ID.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

FORMAT = "decky-heroic-integration.collections"
VERSION = 1
BACKUP_DIR = Path("Documents") / "Heroic Collection Backups"
MAX_BYTES = 4 * 1024 * 1024
MAX_GAMES = 20000
MAX_COLLECTIONS = 1000
KEEP_AUTOMATIC = 10
LISTED = 20

HEROIC_KEY_RE = re.compile(r"^(legendary|gog|nile):[A-Za-z0-9_.-]{1,200}$")
FILE_RE = re.compile(r"^(auto-)?collections-\d{8}-\d{6}(-\d+)?\.json$")


def _text(value: Any, limit: int) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned[:limit] if cleaned else None


def validate_backup(raw: Any) -> Dict[str, Any]:
    """Return a normalised backup or raise ValueError."""
    if not isinstance(raw, dict) or raw.get("format") != FORMAT:
        raise ValueError("Not a Heroic Integration collection backup")
    if not isinstance(raw.get("version"), int) or raw["version"] > VERSION:
        raise ValueError("This backup was made by a newer plugin version")
    cols_raw = raw.get("collections")
    games_raw = raw.get("games")
    if not isinstance(cols_raw, list) or not isinstance(games_raw, dict):
        raise ValueError("Backup is missing collections or games")
    if len(cols_raw) > MAX_COLLECTIONS or len(games_raw) > MAX_GAMES:
        raise ValueError("Backup is too large")

    collections: List[Dict[str, str]] = []
    known = set()
    for item in cols_raw:
        if not isinstance(item, dict):
            continue
        cid = _text(item.get("id"), 200)
        name = _text(item.get("name"), 200)
        if cid and name and cid not in known:
            known.add(cid)
            collections.append({"id": cid, "name": name})

    games: Dict[str, Dict[str, Any]] = {}
    for key, entry in games_raw.items():
        if not isinstance(key, str) or not HEROIC_KEY_RE.fullmatch(key) or not isinstance(entry, dict):
            continue
        ids = entry.get("collections")
        refs = sorted({c for c in ids if isinstance(c, str) and c in known}) if isinstance(ids, list) else []
        favorite = entry.get("favorite") is True
        hidden = entry.get("hidden") is True
        if not refs and not favorite and not hidden:
            continue
        game: Dict[str, Any] = {"collections": refs}
        title = _text(entry.get("title"), 300)
        if title:
            game["title"] = title
        if favorite:
            game["favorite"] = True
        if hidden:
            game["hidden"] = True
        games[key] = game

    created = _text(raw.get("createdAt"), 40) or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {
        "format": FORMAT,
        "version": VERSION,
        "createdAt": created,
        "collections": collections,
        "games": games,
    }


def _content(backup: Dict[str, Any]) -> Any:
    """What a restore would do, ignoring titles and timestamps."""
    names = {c["id"]: c["name"] for c in backup["collections"]}
    return sorted(
        (
            key,
            tuple(sorted(names[c] for c in game["collections"])),
            bool(game.get("favorite")),
            bool(game.get("hidden")),
        )
        for key, game in backup["games"].items()
    )


def _summary(path: Path, backup: Dict[str, Any]) -> Dict[str, Any]:
    used = {c for game in backup["games"].values() for c in game["collections"]}
    return {
        "name": path.name,
        "path": str(path),
        "createdAt": backup["createdAt"],
        "automatic": path.name.startswith("auto-"),
        "games": len(backup["games"]),
        "collections": len(used),
    }


class CollectionBackups:
    def __init__(self, home: Path) -> None:
        self.home = Path(home)
        self.directory = self.home / BACKUP_DIR

    def _files(self) -> List[Path]:
        if not self.directory.is_dir():
            return []
        files = [p for p in self.directory.iterdir() if p.is_file() and FILE_RE.fullmatch(p.name)]
        # The timestamp in the name sorts in creation order across both kinds.
        return sorted(files, key=lambda p: p.name.removeprefix("auto-"), reverse=True)

    def _load(self, path: Path) -> Dict[str, Any]:
        if path.suffix.lower() != ".json":
            raise ValueError("Choose a .json backup file")
        if path.stat().st_size > MAX_BYTES:
            raise ValueError("Backup file is too large")
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("Backup file is not valid JSON") from exc
        return validate_backup(raw)

    def _latest(self) -> Optional[Dict[str, Any]]:
        for path in self._files():
            try:
                return self._load(path)
            except (OSError, ValueError):
                continue
        return None

    def save(self, payload: Any, automatic: bool = False) -> Dict[str, Any]:
        backup = validate_backup(payload)
        if automatic:
            if not backup["games"]:
                return {"skipped": True, "reason": "empty"}
            latest = self._latest()
            if latest is not None and _content(latest) == _content(backup):
                return {"skipped": True, "reason": "unchanged"}
        self.directory.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
        prefix = "auto-" if automatic else ""
        path = self.directory / f"{prefix}collections-{stamp}.json"
        n = 1
        while path.exists():
            n += 1
            path = self.directory / f"{prefix}collections-{stamp}-{n}.json"
        with tempfile.NamedTemporaryFile(
            "w", dir=self.directory, prefix=".collections-", suffix=".tmp", delete=False, encoding="utf-8"
        ) as tmp:
            json.dump(backup, tmp, indent=2, ensure_ascii=False)
            tmp.flush()
            os.fsync(tmp.fileno())
        try:
            os.replace(tmp.name, path)
        except OSError:
            os.unlink(tmp.name)
            raise
        if automatic:
            self._prune()
        return {"skipped": False, **_summary(path, backup)}

    def _prune(self) -> None:
        autos = [p for p in self._files() if p.name.startswith("auto-")]
        for old in autos[KEEP_AUTOMATIC:]:
            try:
                old.unlink()
            except OSError:
                pass

    def list(self) -> Dict[str, Any]:
        items = []
        for path in self._files():
            if len(items) >= LISTED:
                break
            try:
                items.append(_summary(path, self._load(path)))
            except (OSError, ValueError):
                continue
        return {"directory": str(self.directory), "backups": items}

    def read(self, location: Any) -> Dict[str, Any]:
        if not isinstance(location, str) or not location.strip():
            raise ValueError("No backup selected")
        path = Path(location)
        if not path.is_absolute():
            if not FILE_RE.fullmatch(location):
                raise ValueError("Unknown backup")
            path = self.directory / location
        try:
            backup = self._load(path.resolve(strict=True))
        except FileNotFoundError as exc:
            raise ValueError("Backup file not found") from exc
        return {"backup": backup, **_summary(path, backup)}
