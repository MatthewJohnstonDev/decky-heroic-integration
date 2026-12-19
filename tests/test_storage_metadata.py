import asyncio
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from main import Plugin
from py_modules.heroic import FLATPAK_CACHE
from py_modules.metadata import (
    parse_app_details,
    parse_deck_compat,
    parse_protondb,
    parse_reviews_summary,
    parse_store_search,
)
from py_modules.storage import Storage


class StorageAndMetadataTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.storage = Storage(self.root / "state.db")
        self.addCleanup(self.storage.close)

    def test_sync_preference_migration_and_match_writes_preserve_choices(self):
        conn = sqlite3.connect(self.storage.db_path)
        with conn:
            conn.executescript("""
                CREATE TABLE identity_mappings (
                    heroic_key TEXT PRIMARY KEY, steam_app_id INTEGER, match_source TEXT NOT NULL DEFAULT 'unresolved',
                    confidence REAL NOT NULL DEFAULT 0, steam_title TEXT, shortcut_id INTEGER,
                    managed_by_plugin INTEGER NOT NULL DEFAULT 0, skip_sync INTEGER NOT NULL DEFAULT 0,
                    candidates_json TEXT, updated_at INTEGER NOT NULL
                );
                INSERT INTO identity_mappings (heroic_key, skip_sync, shortcut_id, managed_by_plugin, updated_at)
                VALUES ('gog:1', 1, 3000000001, 1, 1), ('gog:2', 0, NULL, 0, 1);
            """)
        conn.close()
        old = self.storage.get_all_mappings()
        self.assertTrue(old["gog:1"]["skipSync"])
        self.assertFalse(old["gog:1"]["allowSync"])
        self.assertFalse(old["gog:2"]["allowSync"])
        self.storage.set_skip_sync(["gog:1"], False)
        auto = self.storage.save_auto_match("gog:1", 220, "auto", 0.94, "Auto", [])
        manual = self.storage.save_manual_match("gog:1", 400, "Manual")
        self.storage.close()
        for row in (auto, manual, self.storage.get_mapping("gog:1")):
            self.assertTrue(row["allowSync"])
            self.assertFalse(row["skipSync"])
            self.assertEqual((row["shortcutId"], row["managedByPlugin"]), (3000000001, True))
        skipped = self.storage.set_skip_sync(["gog:1"], True)["gog:1"]
        self.assertTrue(skipped["skipSync"])
        self.assertFalse(skipped["allowSync"])

    def test_three_identities_and_manual_override_protection(self):
        key = "gog:1207658924"
        # Save auto match
        m1 = self.storage.save_auto_match(key, 292030, "auto", 0.94, "The Witcher 3", [])
        self.assertEqual(m1["steamAppId"], 292030)
        self.assertIsNone(m1["shortcutId"])

        # Attach local Steam shortcut without touching Steam catalogue match
        m2 = self.storage.record_shortcut_id(key, 3001234567, managed_by_plugin=True)
        self.assertEqual(m2["steamAppId"], 292030)
        self.assertEqual(m2["shortcutId"], 3001234567)
        self.assertTrue(m2["managedByPlugin"])

        # Pre-existing shortcut flag stays protected unless explicitly changed
        m2_keep = self.storage.record_shortcut_id(key, 3001234567)
        self.assertTrue(m2_keep["managedByPlugin"])

        # Clearing shortcut resets managedByPlugin
        m2_cleared = self.storage.record_shortcut_id(key, None)
        self.assertIsNone(m2_cleared["shortcutId"])
        self.assertFalse(m2_cleared["managedByPlugin"])
        self.storage.record_shortcut_id(key, 3001234567, managed_by_plugin=False)

        # User sets a manual override
        m3 = self.storage.save_manual_match(key, 499450, "Manual Title")
        self.assertEqual(m3["matchSource"], "manual")
        self.assertEqual(m3["steamAppId"], 499450)
        self.assertEqual(m3["shortcutId"], 3001234567)

        # Future auto-match MUST NOT overwrite manual override
        m4 = self.storage.save_auto_match(key, 292030, "auto", 0.99, "Auto Title", [])
        self.assertEqual(m4["matchSource"], "manual")
        self.assertEqual(m4["steamAppId"], 499450)

        # Clearing metadata cache preserves manual override
        self.storage.put_metadata(499450, {"steamAppId": 499450, "title": "Cached"})
        self.storage.clear_caches()
        self.assertIsNone(self.storage.get_metadata(499450))
        self.assertEqual(self.storage.get_mapping(key)["steamAppId"], 499450)

    def test_scans_cannot_transfer_ownership_to_replacement_shortcuts(self):
        plugin = Plugin()
        plugin._storage = self.storage
        key = "gog:123"
        self.storage.save_manual_match(key, 420, "My release")
        self.storage.record_shortcut_id(key, 101, True)
        for invalid in [True, -1, 2**32, "102"]:
            self.assertEqual(asyncio.run(plugin.sync_shortcut_mappings({key: invalid})), 0)
        asyncio.run(plugin.sync_shortcut_mappings({key: 101}))
        self.assertTrue(self.storage.get_mapping(key)["managedByPlugin"])
        asyncio.run(plugin.sync_shortcut_mappings({key: 102, "nile:123": 103}))
        mapping = self.storage.get_mapping(key)
        self.assertFalse(mapping["managedByPlugin"])
        self.assertFalse(self.storage.get_mapping("nile:123")["managedByPlugin"])
        self.assertEqual(mapping["shortcutId"], 102)
        self.assertEqual(mapping["steamAppId"], 420)
        self.assertEqual(mapping["matchSource"], "manual")
        self.storage.record_shortcut_id(key, 104, True)
        self.assertFalse(self.storage.record_shortcut_id(key, 105)["managedByPlugin"])

    def test_legacy_compat_upgrade_preserves_cached_metadata(self):
        plugin = Plugin()
        legacy = {"category": 2, "checks": [{"text": "Small text", "passed": False}]}
        report = {"category": 2, "platforms": {}, "checks": [{"locToken": "#SteamDeckVerified_TestResult_InterfaceTextIsNotLegible",
                                              "displayType": 3, "passed": False, "text": "Small text"}]}
        self.storage.put_metadata(322110, {"deckCompat": legacy, "reviews": {"percent": 92}})
        with mock.patch.object(plugin, "_get_storage", return_value=self.storage), \
                mock.patch("main.fetch_deck_compat", side_effect=[None, report]) as fetch:
            self.assertTrue(plugin._ensure_metadata_sync(322110)["offline"])
            self.assertEqual(self.storage.get_metadata(322110)["deckCompat"], legacy)
            plugin._ensure_metadata_sync(322110)
            cached = plugin._ensure_metadata_sync(322110)["metadata"]
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual(cached["deckCompat"], report)
            self.assertEqual(cached["reviews"]["percent"], 92)

    def test_independent_device_reports(self):
        results = {"resolved_category": 2, "machine_resolved_category": 3,
                   "steamos_resolved_category": 1, "frame_resolved_category": None,
                   "machine_resolved_items": [
                       {"display_type": 4, "loc_token": "#SteamMachine_TestResult_ControllerGlyphsMatchDevice"},
                       {"display_type": 4, "loc_token": "#SteamFrame_TestResult_InvalidDevice"}],
                   "steamos_resolved_items": [
                       {"display_type": 2, "loc_token": "#SteamOS_TestResult_GameStartupFunctional"}]}
        report = parse_deck_compat({"results": results})
        devices = report["platforms"]
        self.assertEqual(report["category"], 2)
        self.assertEqual(devices["machine"]["category"], 3)
        self.assertEqual(devices["machine"]["checks"], [
            {"displayType": 4, "locToken": "#SteamMachine_TestResult_ControllerGlyphsMatchDevice"}])
        self.assertEqual(devices["steamOS"]["category"], 1)
        self.assertEqual(devices["steamOS"]["checks"][0]["displayType"], 2)
        self.assertEqual(devices["frame"], {"category": 0, "checks": []})

    def test_parsers_strip_steam_ownership_features_and_unsafe_urls(self):
        search = parse_store_search(
            {
                "items": [
                    {
                        "type": "app",
                        "id": 1145360,
                        "name": "Hades",
                        "tiny_image": "https://shared.fastly.steamstatic.com/tiny.jpg",
                    },
                    {"type": "sub", "id": 999, "name": "Bundle"},
                ]
            }
        )
        self.assertEqual(len(search), 1)
        self.assertEqual(search[0]["steamAppId"], 1145360)

        details = parse_app_details(
            1145360,
            {
                "1145360": {
                    "success": True,
                    "data": {
                        "name": "Hades",
                        "short_description": "<p>Defy the god of the dead.</p>",
                        "developers": ["Supergiant Games"],
                        "publishers": ["Supergiant Games"],
                        "release_date": {"date": "17 Sep, 2020"},
                        "genres": [{"description": "Action"}, {"description": "Indie"}],
                        "categories": [
                            {"id": 2, "description": "Single-player"},
                            {"id": 22, "description": "Steam Achievements"},
                            {"id": 23, "description": "Steam Cloud"},
                            {"id": 28, "description": "Full controller support"},
                        ],
                        "screenshots": [
                            {
                                "path_full": "https://shared.fastly.steamstatic.com/shot1.jpg",
                                "path_thumbnail": "https://evil.invalid/shot1.jpg",
                            }
                        ],
                        "metacritic": {"score": 93},
                    },
                }
            },
        )
        self.assertIsNotNone(details)
        self.assertEqual(details["shortDescription"], "Defy the god of the dead.")
        self.assertEqual(details["releaseYear"], 2020)
        self.assertIn("Single-player", details["features"])
        self.assertIn("Full controller support", details["features"])
        self.assertNotIn("Steam Achievements", details["features"])
        self.assertNotIn("Steam Cloud", details["features"])
        # Unsafe thumbnail fell back to allowlisted full URL
        self.assertEqual(
            details["screenshots"][0]["thumbnail"],
            "https://shared.fastly.steamstatic.com/shot1.jpg",
        )

        rev = parse_reviews_summary(
            {"response": {"query_summary": {"review_score_desc": "Overwhelmingly Positive", "total_reviews": 200, "total_positive": 196}}}
        )
        self.assertEqual(rev["percent"], 98)
        self.assertEqual(rev["scoreDesc"], "Overwhelmingly Positive")

        deck = parse_deck_compat(
            {
                "results": {
                    "resolved_category": 3,
                    "resolved_items": [
                        {"loc_token": "#SteamDeckVerified_TestResult_DefaultControllerConfigFullyFunctional", "display_type": 4}
                    ],
                }
            }
        )
        self.assertEqual(deck["label"], "Verified")
        self.assertTrue(deck["checks"][0]["passed"])
        self.assertEqual(deck["checks"][0]["displayType"], 4)
        self.assertEqual(deck["checks"][0]["locToken"],
                         "#SteamDeckVerified_TestResult_DefaultControllerConfigFullyFunctional")

        pdb = parse_protondb({"tier": "platinum", "total": 412})
        self.assertEqual(pdb, {"tier": "Platinum", "total": 412})

    def test_plugin_rpcs_and_interop_export(self):
        cache = self.root / FLATPAK_CACHE
        cache.mkdir(parents=True)
        (cache / "legendary_library.json").write_text(
            json.dumps({"library": [dict(title="Hades", app_name="Minos", is_installed=True)]})
        )
        plugin = Plugin(db_path=self.root / "plugin.db")
        self.addCleanup(plugin._get_storage().close)

        with mock.patch.dict(os.environ, {"DECKY_USER_HOME": str(self.root)}):
            snap = asyncio.run(plugin.library())
            self.assertEqual(len(snap["games"]), 1)
            self.assertEqual(snap["games"][0]["key"], "legendary:Minos")

            with mock.patch("main.fetch_steam_metadata", return_value={"steamAppId": 1145360, "title": "Hades"}):
                res = asyncio.run(plugin.set_manual_match("legendary:Minos", 1145360, "Hades"))
                self.assertEqual(res["mapping"]["matchSource"], "manual")
                self.assertEqual(res["metadata"]["steamAppId"], 1145360)

            asyncio.run(plugin.record_shortcut_mapping("legendary:Minos", 2900001234))
            interop = asyncio.run(plugin.get_interop_mappings())
            self.assertEqual(interop["2900001234"]["steamAppId"], 1145360)
            self.assertEqual(interop["2900001234"]["heroicKey"], "legendary:Minos")

            saved = asyncio.run(plugin.save_settings({"cardsPerRow": 5, "autoMatchOnView": False}))
            self.assertEqual(saved["cardsPerRow"], 5)
            self.assertFalse(saved["autoMatchOnView"])
            self.assertNotIn("skipSteamOwned", saved)
            asyncio.run(plugin.save_settings({"skipSteamOwned": False}))
            self.assertNotIn("skipSteamOwned", asyncio.run(plugin.get_settings()))
