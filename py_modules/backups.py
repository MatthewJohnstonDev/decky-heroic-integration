"""JSON backups of Steam collections and Steam matches for Heroic games.

Steam keeps a shortcut's collection membership in local storage only, so it
does not roam with the account and is lost when a shortcut is removed. Steam
matches and sync choices live in the plugin's database, which a reinstall can
lose. Backups key each game by its Heroic identity, which survives a shortcut
being recreated with a new ID.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

FORMAT = "decky-heroic-integration.collections"
MATCH_FORMAT = "decky-heroic-integration.matches"
VERSION = 1
BACKUP_DIR = Path("Documents") / "Heroic Collection Backups"
MATCH_BACKUP_DIR = Path("Documents") / "Heroic Match Backups"
MAX_BYTES = 4 * 1024 * 1024
MAX_GAMES = 20000
MAX_COLLECTIONS = 1000
KEEP_AUTOMATIC = 10
LISTED = 20

HEROIC_KEY_RE = re.compile(r"^(legendary|gog|nile):[A-Za-z0-9_.-]{1,200}$")
FILE_RE = re.compile(r"^(auto-)?collections-\d{8}-\d{6}(-\d+)?\.json$")
MATCH_FILE_RE = re.compile(r"^(auto-)?matches-\d{8}-\d{6}(-\d+)?\.json$")
STAMP_RE = re.compile(r"-(\d{8}-\d{6})(?:-(\d+))?\.json$")
# Decisions a match backup can restore. Ambiguous and unmatched results are
# recomputed, so only their sync choice is kept.
MATCH_KINDS = ("manual", "manual_unmatched", "auto")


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


def _collection_content(backup: Dict[str, Any]) -> Any:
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


def _app_id(value: Any) -> Optional[int]:
    return value if type(value) is int and 0 < value <= 0xFFFFFFFF else None


def validate_match_backup(raw: Any) -> Dict[str, Any]:
    """Return a normalised match backup or raise ValueError.

    It holds choices only. Shortcut IDs and plugin ownership never come from a
    file: only creating and verifying a shortcut may record them.
    """
    if not isinstance(raw, dict) or raw.get("format") != MATCH_FORMAT:
        raise ValueError("Not a Heroic Integration match backup")
    if not isinstance(raw.get("version"), int) or raw["version"] > VERSION:
        raise ValueError("This backup was made by a newer plugin version")
    games_raw = raw.get("games")
    if not isinstance(games_raw, dict):
        raise ValueError("Backup is missing games")
    if len(games_raw) > MAX_GAMES:
        raise ValueError("Backup is too large")

    games: Dict[str, Dict[str, Any]] = {}
    for key, entry in games_raw.items():
        if not isinstance(key, str) or not HEROIC_KEY_RE.fullmatch(key) or not isinstance(entry, dict):
            continue
        game: Dict[str, Any] = {}
        kind = entry.get("match")
        app_id = _app_id(entry.get("steamAppId"))
        if kind == "manual_unmatched":
            game["match"] = kind
        elif kind in ("manual", "auto") and app_id:
            game["match"] = kind
            game["steamAppId"] = app_id
            steam_title = _text(entry.get("steamTitle"), 300)
            if steam_title:
                game["steamTitle"] = steam_title
            confidence = entry.get("confidence")
            # NaN and infinity fail the range check.
            if kind == "auto" and type(confidence) in (int, float) and 0 <= confidence <= 1:
                game["confidence"] = round(float(confidence), 3)
        if entry.get("skipSync") is True:
            game["skipSync"] = True
        elif entry.get("allowSync") is True:
            game["allowSync"] = True
        if not game:
            continue
        title = _text(entry.get("title"), 300)
        if title:
            game["title"] = title
        games[key] = game

    created = _text(raw.get("createdAt"), 40) or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {"format": MATCH_FORMAT, "version": VERSION, "createdAt": created, "games": games}


def match_backup(mappings: Dict[str, Dict[str, Any]], titles: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """Build a match backup from stored mappings, keeping choices only."""
    titles = titles or {}
    return validate_match_backup({
        "format": MATCH_FORMAT,
        "version": VERSION,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "games": {
            key: {
                "match": mapping.get("matchSource"),
                "steamAppId": mapping.get("steamAppId"),
                "steamTitle": mapping.get("steamTitle"),
                "confidence": mapping.get("confidence"),
                "skipSync": mapping.get("skipSync") is True,
                "allowSync": mapping.get("allowSync") is True,
                "title": titles.get(key),
            }
            for key, mapping in mappings.items()
            if isinstance(mapping, dict)
        },
    })


def _match_content(backup: Dict[str, Any]) -> Any:
    """What a restore would do, ignoring titles, confidence and timestamps."""
    return sorted(
        (key, game.get("match", ""), game.get("steamAppId", 0),
         bool(game.get("skipSync")), bool(game.get("allowSync")))
        for key, game in backup["games"].items()
    )


def _created_order(path: Path) -> Tuple[str, int]:
    found = STAMP_RE.search(path.name)
    return (found[1], int(found[2] or 1)) if found else ("", 0)


class _BackupFolder:
    """Timestamped JSON files in one folder. Manual files are kept; automatic ones rotate."""

    kind = ""
    folder = BACKUP_DIR
    pattern = FILE_RE
    _write_lock = threading.Lock()

    def __init__(self, home: Path) -> None:
        self.home = Path(home)
        self.directory = self.home / self.folder

    def validate(self, raw: Any) -> Dict[str, Any]:
        raise NotImplementedError

    def content(self, backup: Dict[str, Any]) -> Any:
        raise NotImplementedError

    def counts(self, backup: Dict[str, Any]) -> Dict[str, int]:
        raise NotImplementedError

    def _summary(self, path: Path, backup: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "name": path.name,
            "path": str(path),
            "createdAt": backup["createdAt"],
            "automatic": path.name.startswith("auto-"),
            **self.counts(backup),
        }

    def _files(self) -> List[Path]:
        if not self.directory.is_dir():
            return []
        files = [p for p in self.directory.iterdir() if p.is_file() and self.pattern.fullmatch(p.name)]
        # The timestamp and same-second counter give creation order across both kinds.
        return sorted(files, key=_created_order, reverse=True)

    def _load(self, path: Path) -> Dict[str, Any]:
        if path.suffix.lower() != ".json":
            raise ValueError("Choose a .json backup file")
        if path.stat().st_size > MAX_BYTES:
            raise ValueError("Backup file is too large")
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("Backup file is not valid JSON") from exc
        return self.validate(raw)

    def _latest(self) -> Optional[Dict[str, Any]]:
        for path in self._files():
            try:
                return self._load(path)
            except (OSError, ValueError):
                continue
        return None

    def save(self, payload: Any, automatic: bool = False) -> Dict[str, Any]:
        backup = self.validate(payload)
        # Manual saves, timers and the matching thread can finish together.
        with self._write_lock:
            return self._save(backup, automatic)

    def _save(self, backup: Dict[str, Any], automatic: bool) -> Dict[str, Any]:
        if automatic:
            if not backup["games"]:
                return {"skipped": True, "reason": "empty"}
            latest = self._latest()
            if latest is not None and self.content(latest) == self.content(backup):
                return {"skipped": True, "reason": "unchanged"}
        data = json.dumps(backup, indent=2, ensure_ascii=False).encode("utf-8")
        if len(data) > MAX_BYTES:
            data = json.dumps(backup, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            if len(data) > MAX_BYTES:
                raise ValueError("Backup file is too large")
        self.directory.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
        prefix = "auto-" if automatic else ""
        # Keep the filename order monotonic even when the clock goes backwards.
        # The payload's createdAt still reports the actual time of the save.
        latest_stamp, counter = max(map(_created_order, self._files()), default=("", 0))
        n = 1
        if stamp <= latest_stamp:
            stamp, n = latest_stamp, counter + 1
        suffix = f"-{n}" if n > 1 else ""
        path = self.directory / f"{prefix}{self.kind}-{stamp}{suffix}.json"
        tmp = tempfile.NamedTemporaryFile("wb", dir=self.directory, prefix=f".{self.kind}-", suffix=".tmp", delete=False)
        try:
            with tmp:
                tmp.write(data)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        if automatic:
            self._prune()
        return {"skipped": False, **self._summary(path, backup)}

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
                items.append(self._summary(path, self._load(path)))
            except (OSError, ValueError):
                continue
        return {"directory": str(self.directory), "backups": items}

    def read(self, location: Any) -> Dict[str, Any]:
        if not isinstance(location, str) or not location.strip():
            raise ValueError("No backup selected")
        path = Path(location)
        if not path.is_absolute():
            if not self.pattern.fullmatch(location):
                raise ValueError("Unknown backup")
            path = self.directory / location
        try:
            backup = self._load(path.resolve(strict=True))
        except FileNotFoundError as exc:
            raise ValueError("Backup file not found") from exc
        return {"backup": backup, **self._summary(path, backup)}


class CollectionBackups(_BackupFolder):
    kind = "collections"
    folder = BACKUP_DIR
    pattern = FILE_RE

    def validate(self, raw: Any) -> Dict[str, Any]:
        return validate_backup(raw)

    def content(self, backup: Dict[str, Any]) -> Any:
        return _collection_content(backup)

    def counts(self, backup: Dict[str, Any]) -> Dict[str, int]:
        used = {c for game in backup["games"].values() for c in game["collections"]}
        return {"games": len(backup["games"]), "collections": len(used)}


class MatchBackups(_BackupFolder):
    kind = "matches"
    folder = MATCH_BACKUP_DIR
    pattern = MATCH_FILE_RE

    def validate(self, raw: Any) -> Dict[str, Any]:
        return validate_match_backup(raw)

    def content(self, backup: Dict[str, Any]) -> Any:
        return _match_content(backup)

    def counts(self, backup: Dict[str, Any]) -> Dict[str, int]:
        games = list(backup["games"].values())
        return {
            "games": len(games),
            "manual": sum(g.get("match") == "manual" for g in games),
            "noMatch": sum(g.get("match") == "manual_unmatched" for g in games),
            "auto": sum(g.get("match") == "auto" for g in games),
            "syncSkips": sum(bool(g.get("skipSync")) for g in games),
            "syncAllows": sum(bool(g.get("allowSync")) for g in games),
        }
