import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from main import Plugin
from py_modules.matcher import (
    evaluate_matches,
    normalize_title,
    parse_steam_app_id,
    search_queries_for_title,
    search_query_for_title,
)


class MatcherTests(unittest.TestCase):
    def test_exact_unique_match_auto_accepts(self):
        res = evaluate_matches(
            "Hades",
            [
                {"steamAppId": 1145360, "title": "Hades", "developers": ["Supergiant Games"]},
                {"steamAppId": 1145350, "title": "Hades II", "developers": ["Supergiant Games"]},
            ],
            source_developer="Supergiant Games",
        )
        self.assertEqual(res["status"], "auto")
        self.assertEqual(res["steamAppId"], 1145360)
        self.assertGreaterEqual(res["confidence"], 0.94)

    def test_accents_and_roman_numerals(self):
        self.assertEqual(normalize_title("The Witcher® III: Wild Hunt"), "the witcher 3 wild hunt")
        res = evaluate_matches(
            "The Witcher 3: Wild Hunt - Complete Edition",
            [
                {"steamAppId": 292030, "title": "The Witcher 3: Wild Hunt"},
            ],
        )
        self.assertEqual(res["status"], "auto")
        self.assertEqual(res["steamAppId"], 292030)

    def test_never_auto_maps_remaster_or_vr_or_collection(self):
        for source, cand_title in [
            ("BioShock", "BioShock Remastered"),
            ("BioShock", "BioShock: The Collection"),
            ("The Elder Scrolls V: Skyrim", "The Elder Scrolls V: Skyrim VR"),
            ("Resident Evil 4", "Resident Evil 4 Remake"),
        ]:
            res = evaluate_matches(source, [{"steamAppId": 999, "title": cand_title}])
            self.assertNotEqual(res["status"], "auto", msg=f"{source} vs {cand_title}")
            self.assertIsNone(res["steamAppId"])

    def test_rejects_dlc_demo_and_soundtrack(self):
        res = evaluate_matches(
            "Hollow Knight",
            [
                {"steamAppId": 1001, "title": "Hollow Knight - Official Soundtrack"},
                {"steamAppId": 1002, "title": "Hollow Knight Demo"},
                {"steamAppId": 1003, "title": "Hollow Knight Expansion"},
            ],
        )
        self.assertNotEqual(res["status"], "auto")
        self.assertIsNone(res["steamAppId"])

    def test_sequel_mismatch_blocked(self):
        res = evaluate_matches(
            "Subnautica",
            [{"steamAppId": 1962700, "title": "Subnautica 2"}],
        )
        self.assertNotEqual(res["status"], "auto")
        self.assertIsNone(res["steamAppId"])

    def test_ambiguous_candidates_not_auto_accepted(self):
        res = evaluate_matches(
            "Prey",
            [
                {"steamAppId": 480490, "title": "Prey"},
                {"steamAppId": 3970, "title": "Prey"},
            ],
        )
        self.assertEqual(res["status"], "ambiguous")
        self.assertIsNone(res["steamAppId"])
        self.assertEqual(len(res["candidates"]), 2)

    def test_search_query_strips_separators_and_generates_fallbacks(self):
        self.assertEqual(
            search_query_for_title("Alba - A Wildlife Adventure"),
            "Alba A Wildlife Adventure",
        )
        self.assertEqual(
            search_query_for_title("STASIS : BONE TOTEM"),
            "STASIS BONE TOTEM",
        )
        self.assertEqual(
            search_query_for_title("Minabo – A Walk Through Life"),
            "Minabo A Walk Through Life",
        )
        self.assertEqual(
            search_query_for_title("Galactic Civilizations III (Test branch)"),
            "Galactic Civilizations III",
        )
        self.assertEqual(
            search_queries_for_title("BioShock Infinite Complete Edition"),
            ["BioShock Infinite Complete Edition", "BioShock Infinite"],
        )
        self.assertEqual(
            search_queries_for_title("BioShock™ 2 Remastered"),
            ["BioShock 2 Remastered", "BioShock 2"],
        )
        self.assertEqual(
            search_queries_for_title("Deus Ex: Human Revolution - Director’s Cut"),
            ["Deus Ex Human Revolution Director's Cut", "Deus Ex Human Revolution"],
        )

    def test_unique_exact_match_beats_editions_dlc_and_spinoffs(self):
        cases = [
            (
                "Rogue Company",
                [
                    {"steamAppId": 872200, "title": "Rogue Company"},
                    {"steamAppId": 1643380, "title": "Rogue Company - Rogue Edition"},
                    {"steamAppId": 1643390, "title": "Rogue Company - Ultimate Edition"},
                ],
                872200,
            ),
            (
                "Paladins",
                [
                    {"steamAppId": 444090, "title": "Paladins®"},
                    {"steamAppId": 1517481, "title": "Paladins Gold Edition"},
                    {"steamAppId": 1843931, "title": "Paladins Deluxe Edition"},
                ],
                444090,
            ),
            (
                "Suicide Squad: Kill the Justice League",
                [
                    {"steamAppId": 315210, "title": "Suicide Squad: Kill the Justice League"},
                    {"steamAppId": 2716350, "title": "Suicide Squad: Kill the Justice League - Digital Deluxe Edition Upgrade"},
                ],
                315210,
            ),
            (
                "Mordheim: City of the Damned",
                [
                    {"steamAppId": 276810, "title": "Mordheim: City of the Damned"},
                    {"steamAppId": 534990, "title": "Mordheim: City of the Damned - Undead"},
                ],
                276810,
            ),
            (
                "Tales from the Borderlands",
                [
                    {"steamAppId": 330830, "title": "Tales from the Borderlands"},
                    {"steamAppId": 1454970, "title": "New Tales from the Borderlands"},
                ],
                330830,
            ),
        ]
        for title, cands, expected_id in cases:
            with self.subTest(title=title):
                res = evaluate_matches(title, cands)
                self.assertEqual(res["status"], "auto")
                self.assertEqual(res["steamAppId"], expected_id)

    def test_duplicate_exact_titles_remain_ambiguous_without_dev_evidence(self):
        res = evaluate_matches(
            "The Gap",
            [
                {"steamAppId": 1458300, "title": "The Gap"},
                {"steamAppId": 2345630, "title": "The Gap"},
                {"steamAppId": 2972040, "title": "THE GAP"},
            ],
        )
        self.assertEqual(res["status"], "ambiguous")
        self.assertIsNone(res["steamAppId"])

    def test_blocks_upgrades_and_editors(self):
        for source, cand_title in [
            ("Football Manager 2024", "Football Manager 2024 In-game Editor"),
            ("Middle-earth: Shadow of Mordor GOTY Edition", "Middle-earth: Shadow of Mordor - GOTY Edition Upgrade"),
        ]:
            res = evaluate_matches(source, [{"steamAppId": 999, "title": cand_title}])
            self.assertNotEqual(res["status"], "auto")
            self.assertTrue(res["candidates"][0]["blocked"])

    def test_plugin_match_falls_back_when_edition_query_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugin = Plugin(Path(tmp) / "test.db")
            self.addCleanup(plugin._get_storage().close)
            searched = []

            def fake_search(query):
                searched.append(query)
                if query == "BioShock Infinite":
                    return [{"steamAppId": 8870, "title": "BioShock Infinite"}]
                return []

            fake_game = {
                "key": "gog:1752654506",
                "title": "BioShock Infinite Complete Edition",
                "developer": "Irrational Games",
                "releaseYear": None,
            }
            with (
                patch.object(plugin, "_find_game_sync", return_value=fake_game),
                patch.object(plugin, "_ensure_metadata_sync", return_value={"metadata": None, "offline": False}),
                patch("main.search_steam_store", side_effect=fake_search),
            ):
                res = plugin._match_game_sync("gog:1752654506", force=True)

            self.assertEqual(searched, ["BioShock Infinite Complete Edition", "BioShock Infinite"])
            self.assertEqual(res["mapping"]["matchSource"], "auto")
            self.assertEqual(res["mapping"]["steamAppId"], 8870)

    def test_parse_steam_app_id_and_improved_fallbacks(self):
        self.assertEqual(parse_steam_app_id("396900"), 396900)
        self.assertEqual(parse_steam_app_id("#396900"), 396900)
        self.assertEqual(
            parse_steam_app_id("https://store.steampowered.com/app/396900/GRIP_Combat_Racing/"),
            396900,
        )
        self.assertIsNone(parse_steam_app_id("GRIP 2"))
        self.assertIsNone(parse_steam_app_id("0"))
        self.assertIn(
            "Sid Meier's Civilization IV",
            search_queries_for_title("Sid Meier's Civilization IV®: The Complete Edition"),
        )
        self.assertIn(
            "Thief Deadly Shadows",
            search_queries_for_title("Thief™ 3: Deadly Shadows"),
        )

    def test_manual_search_returns_more_than_six_and_supports_direct_appid(self):
        cands = [{"steamAppId": 100 + i, "title": f"Grip Clone {i}"} for i in range(10)]
        cands.append({"steamAppId": 396900, "title": "GRIP: Combat Racing"})
        res = evaluate_matches("GRIP", cands, limit=15)
        self.assertEqual(len(res["candidates"]), 11)
        self.assertIn(396900, [c["steamAppId"] for c in res["candidates"]])

        with tempfile.TemporaryDirectory() as tmp:
            plugin = Plugin(Path(tmp) / "test.db")
            self.addCleanup(plugin._get_storage().close)
            with patch(
                "main.fetch_app_candidate",
                return_value={
                    "steamAppId": 441550,
                    "title": "STAR WARS™ Rebellion",
                    "capsuleImage": None,
                    "developers": ["LucasArts"],
                    "releaseYear": 1998,
                },
            ):
                direct = plugin._search_steam_candidates_sync(
                    "https://store.steampowered.com/app/441550/STAR_WARS_Rebellion/",
                    None,
                )
            self.assertEqual(len(direct["candidates"]), 1)
            self.assertEqual(direct["candidates"][0]["steamAppId"], 441550)
            self.assertEqual(direct["candidates"][0]["developers"], ["LucasArts"])
            self.assertEqual(direct["candidates"][0]["releaseYear"], 1998)

    def test_bare_number_searches_the_title_and_the_appid(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugin = Plugin(Path(tmp) / "test.db")
            self.addCleanup(plugin._get_storage().close)
            by_id = {"steamAppId": 140, "title": "Unrelated App"}
            with (
                patch("main.search_steam_store", return_value=[{"steamAppId": 9140, "title": "140"}]) as search,
                patch("main.fetch_app_candidate", return_value=by_id) as lookup,
            ):
                found = plugin._search_steam_candidates_sync("140", None)
                search.assert_called_once_with("140")
                lookup.assert_called_once_with(140)
                self.assertEqual([c["steamAppId"] for c in found["candidates"]], [9140, 140])

                # '#140' and store links are AppIDs only.
                search.reset_mock()
                found = plugin._search_steam_candidates_sync("#140", None)
                search.assert_not_called()
                self.assertEqual([c["steamAppId"] for c in found["candidates"]], [140])
