import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import main
from main import Plugin
from py_modules.backups import (
    FORMAT, KEEP_AUTOMATIC, MATCH_FORMAT, CollectionBackups, MatchBackups, match_backup, validate_backup,
    validate_match_backup,
)
from py_modules.heroic import FLATPAK_CACHE
from py_modules.storage import Storage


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

    def test_backups_made_in_the_same_second_list_newest_first(self):
        with mock.patch("py_modules.backups.time.strftime", return_value="20261218-100000"):
            first = self.backups.save(backup(**{"gog:1": {"collections": ["uc-1"]}}))
            second = self.backups.save(backup(**{"gog:1": {"collections": ["uc-2"]}}), automatic=True)
            third = self.backups.save(backup(**{"gog:1": {"collections": ["uc-1", "uc-2"]}}))
        self.assertEqual([first["name"], second["name"], third["name"]], [
            "collections-20261218-100000.json", "auto-collections-20261218-100000-2.json",
            "collections-20261218-100000-3.json"])
        self.assertEqual([b["name"] for b in self.backups.list()["backups"]],
                         [third["name"], second["name"], first["name"]])
        # The newest file decides whether an automatic backup is a repeat.
        repeat = backup(**{"gog:1": {"collections": ["uc-1", "uc-2"]}})
        self.assertTrue(self.backups.save(repeat, automatic=True)["skipped"])

    def test_plugin_rpc_reports_errors_instead_of_raising(self):
        with mock.patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(self.home / "state.db")
            self.addCleanup(lambda: asyncio.run(plugin._unload()))
            self.assertIn("error", asyncio.run(plugin.save_collection_backup({"format": "nope"})))
            saved = asyncio.run(plugin.save_collection_backup(backup(**{"gog:1": {"collections": ["uc-1"]}})))
            self.assertEqual(asyncio.run(plugin.list_collection_backups())["backups"][0]["name"], saved["name"])
            self.assertEqual(asyncio.run(plugin.read_collection_backup(saved["name"]))["games"], 1)
            self.assertIn("error", asyncio.run(plugin.read_collection_backup("missing.json")))


def mapping(source, app_id=None, *, title=None, skip=False, shortcut=None, managed=False, confidence=0.0):
    return {"matchSource": source, "steamAppId": app_id, "steamTitle": title, "skipSync": skip,
            "shortcutId": shortcut, "managedByPlugin": managed, "confidence": confidence, "candidates": [{"x": 1}]}


def match_file(**games):
    return {"format": MATCH_FORMAT, "version": 1, "createdAt": "2026-12-19T08:00:00Z", "games": games}


class MatchBackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.storage = Storage(self.home / "state.db")
        self.addCleanup(self.storage.close)

    def test_backup_keeps_choices_but_never_shortcuts_or_recomputed_results(self):
        backup = match_backup({
            "gog:1": mapping("manual", 220, title="Half-Life 2", shortcut=3000000001, managed=True),
            "gog:2": mapping("manual_unmatched", shortcut=3000000002),
            "legendary:auto": mapping("auto", 400, title="Portal", confidence=0.9412),
            "legendary:tool": mapping("ambiguous", None, skip=True),
            "legendary:review": mapping("unmatched"),
            "nile:new": mapping("unresolved", shortcut=3000000003, managed=True),
        }, {"gog:1": "Half-Life 2", "legendary:tool": "Editor"})
        self.assertEqual(backup["games"], {
            "gog:1": {"match": "manual", "steamAppId": 220, "steamTitle": "Half-Life 2", "title": "Half-Life 2"},
            "gog:2": {"match": "manual_unmatched"},
            "legendary:auto": {"match": "auto", "steamAppId": 400, "steamTitle": "Portal", "confidence": 0.941},
            "legendary:tool": {"skipSync": True, "title": "Editor"},
        })
        self.assertNotIn("shortcut", json.dumps(backup).casefold())

    def test_validation_drops_bad_entries(self):
        clean = validate_match_backup(match_file(**{
            "gog:1": {"match": "manual", "steamAppId": 0},
            "gog:2": {"match": "manual", "steamAppId": 2**32},
            "gog:3": {"match": "auto", "steamAppId": True},
            "gog:4": {"match": "manual", "steamAppId": "220"},
            "gog:5": {"match": "ambiguous", "steamAppId": 220},
            "gog:6": {"match": "auto", "steamAppId": 220, "confidence": float("nan"), "skipSync": "yes"},
            "gog:7": {"match": "manual", "steamAppId": 220, "skipSync": True, "shortcutId": 5, "managedByPlugin": True},
            "steam:8": {"match": "manual", "steamAppId": 220},
            "gog:9": ["manual"],
        }))
        self.assertEqual(clean["games"], {
            "gog:6": {"match": "auto", "steamAppId": 220},
            "gog:7": {"match": "manual", "steamAppId": 220, "skipSync": True},
        })
        for bad in ({}, {"format": FORMAT, "version": 1, "games": {}}, {**match_file(), "version": 9},
                    {**match_file(), "games": []}):
            with self.assertRaises(ValueError):
                validate_match_backup(bad)

    def test_restore_only_adds_and_leaves_shortcuts_alone(self):
        s = self.storage
        s.save_auto_match("gog:a", 10, "auto", 0.95, "Old", [])
        s.record_shortcut_id("gog:a", 3000000101, True)
        s.save_manual_match("gog:b", 30, "Mine")
        s.save_manual_match("gog:c", 40, "Same")
        s.save_auto_match("gog:e", None, "ambiguous", 0.5, None, [])
        s.record_shortcut_id("gog:f", 3000000106, False)
        s.save_auto_match("gog:g", None, "unmatched", 0.0, None, [])
        s.set_skip_sync(["gog:h"], True)
        s.save_manual_match("gog:i", None)
        games = match_file(**{
            "gog:a": {"match": "manual", "steamAppId": 20, "steamTitle": "Right"},
            "gog:b": {"match": "manual", "steamAppId": 31},
            "gog:c": {"match": "manual", "steamAppId": 40},
            "gog:d": {"match": "auto", "steamAppId": 50, "confidence": 0.94},
            "gog:e": {"match": "auto", "steamAppId": 60},
            "gog:f": {"match": "manual_unmatched"},
            "gog:g": {"skipSync": True},
            "gog:h": {"skipSync": True},
            "gog:i": {"match": "manual", "steamAppId": 70},
        })["games"]
        result = s.restore_matches(games)
        self.assertEqual({k: v for k, v in result.items() if k != "appIds"},
                         {"manual": 1, "noMatch": 1, "auto": 1, "syncSkips": 1, "syncAllows": 0,
                          "kept": 2, "unchanged": 3})
        self.assertEqual(sorted(result["appIds"]), [20, 50])
        rows = s.get_all_mappings()
        self.assertEqual((rows["gog:a"]["matchSource"], rows["gog:a"]["steamAppId"], rows["gog:a"]["steamTitle"]),
                         ("manual", 20, "Right"))
        self.assertEqual((rows["gog:a"]["shortcutId"], rows["gog:a"]["managedByPlugin"]), (3000000101, True))
        self.assertEqual(rows["gog:b"]["steamAppId"], 30)
        self.assertEqual((rows["gog:d"]["matchSource"], rows["gog:d"]["confidence"]), ("auto", 0.94))
        self.assertEqual(rows["gog:e"]["matchSource"], "ambiguous")
        self.assertEqual((rows["gog:f"]["matchSource"], rows["gog:f"]["steamAppId"]), ("manual_unmatched", None))
        self.assertEqual((rows["gog:f"]["shortcutId"], rows["gog:f"]["managedByPlugin"]), (3000000106, False))
        self.assertEqual((rows["gog:g"]["matchSource"], rows["gog:g"]["skipSync"]), ("unmatched", True))
        self.assertEqual((rows["gog:i"]["matchSource"], rows["gog:i"]["steamAppId"]), ("manual_unmatched", None))
        again = s.restore_matches(games)
        self.assertEqual((again["kept"], again["unchanged"], again["appIds"]), (2, 7, []))

    def test_explicit_sync_permissions_round_trip_and_never_reverse_new_choices(self):
        s = self.storage
        s.set_skip_sync(["gog:1"], True)
        s.set_skip_sync(["gog:2"], False)
        first = match_backup(s.get_all_mappings())
        self.assertEqual(first["games"], {"gog:1": {"skipSync": True}, "gog:2": {"allowSync": True}})
        backups = MatchBackups(self.home)
        saved = backups.save(first, automatic=True)
        self.assertEqual(saved["syncAllows"], 1)
        s.set_skip_sync(["gog:1"], False)
        s.set_skip_sync(["gog:2"], True)
        self.assertFalse(backups.save(match_backup(s.get_all_mappings()), automatic=True)["skipped"])
        choices = backups.read(saved["name"])["backup"]["games"]
        choices["gog:3"] = {"allowSync": True}
        result = s.restore_matches(choices)
        self.assertEqual((result["syncSkips"], result["syncAllows"], result["kept"]), (0, 1, 2))
        self.assertTrue(s.get_mapping("gog:1")["allowSync"])
        self.assertTrue(s.get_mapping("gog:2")["skipSync"])
        self.assertTrue(s.get_mapping("gog:3")["allowSync"])
        self.assertEqual(s.restore_matches(choices)["unchanged"], 1)

    def test_large_backup_round_trips_and_oversized_writes_do_not_rotate(self):
        backups = MatchBackups(self.home)
        title = "A game with a moderately long title"
        games = {f"gog:{i}": {"match": "auto", "steamAppId": i + 1, "steamTitle": title,
                              "confidence": 0.94, "title": title} for i in range(20000)}
        saved = backups.save(match_file(**games))
        self.assertEqual(backups.read(saved["name"])["backup"]["games"], games)
        small = backups.save(match_file(**{"gog:1": {"skipSync": True}}), automatic=True)
        too_big = match_file(**{"gog:2": {"skipSync": True, "title": "界" * 200}})
        with mock.patch("py_modules.backups.MAX_BYTES", 400), mock.patch("py_modules.backups.KEEP_AUTOMATIC", 1):
            for automatic in (True, False):
                with self.assertRaisesRegex(ValueError, "too large"):
                    backups.save(too_big, automatic)
            self.assertEqual(backups.read(small["name"])["syncSkips"], 1)
        self.assertEqual({p.name for p in backups.directory.iterdir()}, {saved["name"], small["name"]})

    def test_pruning_does_not_reuse_earlier_backup_names_and_failed_writes_leave_no_temp(self):
        backups = MatchBackups(self.home)
        with mock.patch("py_modules.backups.time.strftime", return_value="20261219-081010"), \
                mock.patch("py_modules.backups.KEEP_AUTOMATIC", 2):
            for n in range(5):
                last = backups.save(match_file(**{f"gog:{n}": {"skipSync": True}}), automatic=True)
                self.assertEqual(backups.list()["backups"][0]["name"], last["name"])
            with mock.patch("py_modules.backups.os.fsync", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    backups.save(match_file(**{"gog:other": {"skipSync": True}}), automatic=True)
        self.assertEqual(len(list(backups.directory.iterdir())), 2)
        self.assertEqual(backups.list()["backups"][0]["name"], last["name"])

    def test_automatic_backups_skip_empty_and_unchanged_and_rotate(self):
        backups = MatchBackups(self.home)
        self.assertTrue(backups.save(match_file(), automatic=True)["skipped"])
        first = match_file(**{"gog:1": {"match": "manual", "steamAppId": 220, "title": "One"}})
        saved = backups.save(first, automatic=True)
        self.assertEqual(Path(saved["path"]).parent, self.home / "Documents" / "Heroic Match Backups")
        self.assertFalse(saved["skipped"])
        self.assertEqual((saved["manual"], saved["noMatch"], saved["auto"], saved["syncSkips"]), (1, 0, 0, 0))
        renamed = match_file(**{"gog:1": {"match": "manual", "steamAppId": 220, "title": "Renamed"}})
        self.assertTrue(backups.save(renamed, automatic=True)["skipped"])
        manual = backups.save(first)
        stamps = iter(f"20261219-{n:06d}" for n in range(100, 200))
        with mock.patch("py_modules.backups.time.strftime", side_effect=lambda fmt, *_: next(stamps)):
            for n in range(KEEP_AUTOMATIC + 3):
                backups.save(match_file(**{f"gog:{n + 2}": {"skipSync": True}}), automatic=True)
        names = [p.name for p in backups.directory.iterdir()]
        self.assertEqual(sum(n.startswith("auto-matches-") for n in names), KEEP_AUTOMATIC)
        self.assertIn(manual["name"], names)
        # Collection backups ignore match files and the other way round.
        self.assertEqual(CollectionBackups(self.home).list()["backups"], [])
        with self.assertRaises(ValueError):
            backups.read("collections-20261219-000000.json")


class MatchBackupPluginTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        cache = self.home / FLATPAK_CACHE
        cache.mkdir(parents=True)
        (cache / "gog_library.json").write_text(json.dumps({"games": [
            {"app_name": "1", "title": "Half-Life 2"}, {"app_name": "2", "title": "Editor"}]}))
        env = mock.patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)

    def plugin(self, name="state.db"):
        plugin = Plugin(self.home / name)
        self.addCleanup(lambda: asyncio.run(plugin._unload()))
        return plugin

    def files(self, prefix="auto-matches-"):
        folder = self.home / "Documents" / "Heroic Match Backups"
        return sorted(p for p in folder.glob(f"{prefix}*.json")) if folder.is_dir() else []

    def test_backup_and_restore_after_losing_the_database(self):
        plugin = self.plugin()
        plugin._get_storage().save_manual_match("gog:1", 220, "Half-Life 2")
        plugin._get_storage().set_skip_sync(["gog:2"], True)
        saved = asyncio.run(plugin.save_match_backup())
        self.assertFalse(saved["automatic"])
        self.assertEqual((saved["skipped"], saved["syncSkips"]), (False, 1))
        backup = json.loads(Path(saved["path"]).read_text())
        self.assertEqual(backup["games"]["gog:1"]["title"], "Half-Life 2")
        listed = asyncio.run(plugin.list_match_backups())
        self.assertEqual([b["name"] for b in listed["backups"]], [saved["name"]])

        fresh = self.plugin("reinstalled.db")
        fresh._get_storage().record_shortcut_id("gog:1", 3000000001, True)
        result = asyncio.run(fresh.restore_match_backup(saved["name"]))
        self.assertEqual((result["manual"], result["syncSkips"], result["needDetails"]), (1, 1, 1))
        restored = fresh._get_storage().get_mapping("gog:1")
        self.assertEqual((restored["steamAppId"], restored["shortcutId"], restored["managedByPlugin"]),
                         (220, 3000000001, True))
        self.assertTrue(fresh._get_storage().get_mapping("gog:2")["skipSync"])
        # The pre-restore safety backup was empty, so nothing was written.
        self.assertEqual(self.files(), [])
        self.assertEqual(asyncio.run(fresh.restore_match_backup(saved["name"]))["unchanged"], 2)
        for location in ("missing.json", "../x.json", str(self.home / "nope.json")):
            self.assertIn("error", asyncio.run(fresh.restore_match_backup(location)))

    def test_restore_requires_a_successful_safety_backup(self):
        plugin = self.plugin()
        storage = plugin._get_storage()
        storage.save_auto_match("gog:1", 220, "auto", 0.95, "Half-Life 2", [])
        storage.record_shortcut_id("gog:1", 3000000001, True)
        before = storage.get_all_mappings()
        saved = MatchBackups(self.home).save(match_file(**{"gog:1": {"match": "manual", "steamAppId": 400}}))
        for failure in (mock.patch.object(MatchBackups, "save", side_effect=PermissionError()),
                        mock.patch("main._known_user_home", return_value=None)):
            with failure:
                result = asyncio.run(plugin.restore_match_backup(saved["path"]))
            self.assertIn("backup", result["error"])
            self.assertEqual(storage.get_all_mappings(), before)
        self.assertEqual(asyncio.run(plugin.restore_match_backup(saved["name"]))["manual"], 1)
        self.assertEqual(json.loads(self.files()[0].read_text())["games"]["gog:1"]["steamAppId"], 220)

    def test_safety_backup_survives_clock_rollback_and_next_automatic_save(self):
        plugin = self.plugin()
        storage = plugin._get_storage()
        storage.save_auto_match("gog:1", 220, "auto", 0.95, "Half-Life 2", [])
        backups = MatchBackups(self.home)
        saved = backups.save(match_file(**{"gog:1": {"match": "manual", "steamAppId": 400}}))
        with mock.patch("py_modules.backups.time.strftime", return_value="20991231-230000"):
            for n in range(KEEP_AUTOMATIC):
                backups.save(match_file(**{f"gog:{n + 10}": {"skipSync": True}}), automatic=True)
        self.assertEqual(asyncio.run(plugin.restore_match_backup(saved["name"]))["manual"], 1)
        safety = backups.list()["backups"][0]
        self.assertEqual(backups.read(safety["name"])["backup"]["games"]["gog:1"]["steamAppId"], 220)
        asyncio.run(plugin._flush_match_backup())
        self.assertTrue(Path(safety["path"]).exists())
        self.assertEqual(len(self.files()), KEEP_AUTOMATIC)

    def test_choices_schedule_one_backup_after_a_quiet_minute(self):
        plugin = self.plugin()

        async def burst():
            with mock.patch("main.MATCH_BACKUP_DELAY", 0.05):
                await plugin.set_skip_sync(["gog:1"], True)
                await plugin.set_skip_sync(["gog:2"], True)
                self.assertEqual(self.files(), [])
                await asyncio.sleep(0.3)
        asyncio.run(burst())
        files = self.files()
        self.assertEqual(len(files), 1)
        self.assertEqual(set(json.loads(files[0].read_text())["games"]), {"gog:1", "gog:2"})

        # Unloading writes a backup that is still waiting.
        asyncio.run(plugin.set_skip_sync(["gog:3"], True))
        asyncio.run(plugin._unload())
        self.assertEqual(len(self.files()), 2)
        # Startup takes one only if something changed.
        restarted = self.plugin()
        asyncio.run(restarted._main())
        self.assertEqual(len(self.files()), 2)

    def test_no_automatic_backup_without_a_known_home(self):
        plugin = self.plugin()
        plugin._get_storage().save_manual_match("gog:1", 220, "Half-Life 2")
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(main, "decky", None), \
                mock.patch.object(main, "MatchBackups") as backups:
            plugin._auto_backup_matches_sync()
        backups.assert_not_called()


if __name__ == "__main__":
    unittest.main()
