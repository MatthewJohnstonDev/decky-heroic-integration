import json
import tempfile
import unittest
from pathlib import Path

from main import snapshot


class CacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, runner, rows):
        field = "games" if runner == "gog" else "library"
        (self.root / f"{runner}_library.json").write_text(json.dumps({field: rows}))

    def test_stores_and_duplicates(self):
        for runner in ("gog", "legendary", "nile"):
            row = dict(title="Same", app_name="123", is_installed=runner == "nile")
            self.write(runner, [row, row])
        games = snapshot(self.root)["games"]
        self.assertEqual([g["store"] for g in games], ["Amazon", "Epic", "GOG"])

    def test_invalid_and_untrusted_data(self):
        row = dict(title="Game", app_name="Safe", is_installed="false", secret="private")
        self.write("gog", [None, row, dict(row, app_name="a&b"),
                           dict(row, app_name="extra", install={"is_dlc": True})])
        games = snapshot(self.root)["games"]
        self.assertEqual(len(games), 1)
        self.assertFalse(games[0]["installed"])
        self.assertNotIn("secret", games[0])

    def test_partial_cache(self):
        self.assertEqual(snapshot(self.root)["games"], [])
        (self.root / "nile_library.json").write_text("{")
        self.write("legendary", [dict(title="Offline", app_name="X")])
        data = snapshot(self.root)
        self.assertEqual(len(data["warnings"]), 1)
        self.assertEqual(data["games"][0]["title"], "Offline")
