import unittest

from py_modules.matcher import evaluate_matches, normalize_title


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
