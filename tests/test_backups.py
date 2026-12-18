import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from main import Plugin
from py_modules.backups import FORMAT, KEEP_AUTOMATIC, CollectionBackups, validate_backup


def backup(**games):
    return {
        "format": FORMAT,
        "version": 1,
        "createdAt": "2026-12-18T10:00:00Z",
        "collections": [{"id": "uc-1", "name": "RPGs"}, {"id": "uc-2", "name": "Couch"}],
        "games": games,
    }


class CollectionBackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.backups = CollectionBackups(self.home)

    def test_validation_drops_bad_keys_unknown_collections_and_empty_games(self):
        clean = validate_backup(backup(**{
            "legendary:Witcher": {"title": "Witcher", "collections": ["uc-1", "uc-9", 3], "favorite": True},
            "gog:1": {"collections": []},
            "steam:42": {"collections": ["uc-1"]},
            "nile:Hidden": {"collections": [], "hidden": True},
        }))
        self.assertEqual(clean["games"], {
            "legendary:Witcher": {"collections": ["uc-1"], "title": "Witcher", "favorite": True},
            "nile:Hidden": {"collections": [], "hidden": True},
        })
        for bad in ({}, {"format": "other"}, {**backup(), "version": 99}, {**backup(), "games": []}):
            with self.assertRaises(ValueError):
                validate_backup(bad)

    def test_manual_save_list_and_read_round_trip(self):
        saved = self.backups.save(backup(**{"gog:1": {"title": "One", "collections": ["uc-1", "uc-2"]}}))
        self.assertFalse(saved["skipped"])
        self.assertFalse(saved["automatic"])
        path = Path(saved["path"])
        self.assertEqual(path.parent, self.home / "Documents" / "Heroic Collection Backups")
        self.assertEqual(json.loads(path.read_text())["games"]["gog:1"]["collections"], ["uc-1", "uc-2"])
        listed = self.backups.list()["backups"]
        self.assertEqual([(b["name"], b["games"], b["collections"]) for b in listed], [(path.name, 1, 2)])
        self.assertEqual(self.backups.read(path.name)["backup"]["games"]["gog:1"]["title"], "One")
        self.assertEqual(self.backups.read(str(path))["games"], 1)
        self.assertEqual(list(path.parent.glob(".collections-*")), [])

    def test_read_rejects_unknown_names_non_json_and_foreign_files(self):
        other = self.home / "notes.txt"
        other.write_text("{}")
        foreign = self.home / "x.json"
        foreign.write_text(json.dumps({"hello": 1}))
        for location in ("../secret.json", "", str(other), str(foreign), str(self.home / "gone.json")):
            with self.assertRaises(ValueError):
                self.backups.read(location)

    def test_automatic_skips_empty_and_unchanged_and_prunes_old_automatic_files(self):
        self.assertTrue(self.backups.save(backup(), automatic=True)["skipped"])
        first = backup(**{"gog:1": {"title": "One", "collections": ["uc-1"]}})
        self.assertFalse(self.backups.save(first, automatic=True)["skipped"])
        # A changed title or timestamp does not change what a restore does.
        same = backup(**{"gog:1": {"title": "Renamed", "collections": ["uc-1"]}})
        same["createdAt"] = "2027-01-01T00:00:00Z"
        self.assertTrue(self.backups.save(same, automatic=True)["skipped"])

        manual = self.backups.save(first)
        stamps = iter(f"20261218-{n:06d}" for n in range(100, 200))
        with mock.patch("py_modules.backups.time.strftime", side_effect=lambda fmt, *_: next(stamps)):
            for n in range(KEEP_AUTOMATIC + 3):
                self.backups.save(backup(**{f"gog:{n + 2}": {"collections": ["uc-2"]}}), automatic=True)
        names = [p.name for p in self.backups.directory.iterdir()]
        self.assertEqual(sum(n.startswith("auto-") for n in names), KEEP_AUTOMATIC)
        self.assertIn(manual["name"], names)

    def test_plugin_rpc_reports_errors_instead_of_raising(self):
        with mock.patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(self.home / "state.db")
            self.addCleanup(lambda: asyncio.run(plugin._unload()))
            self.assertIn("error", asyncio.run(plugin.save_collection_backup({"format": "nope"})))
            saved = asyncio.run(plugin.save_collection_backup(backup(**{"gog:1": {"collections": ["uc-1"]}})))
            self.assertEqual(asyncio.run(plugin.list_collection_backups())["backups"][0]["name"], saved["name"])
            self.assertEqual(asyncio.run(plugin.read_collection_backup(saved["name"]))["games"], 1)
            self.assertIn("error", asyncio.run(plugin.read_collection_backup("missing.json")))


if __name__ == "__main__":
    unittest.main()
