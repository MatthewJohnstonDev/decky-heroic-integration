import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path

from main import Plugin, snapshot
from py_modules.heroic import FLATPAK_CACHE, detect_capabilities


class CacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, runner, rows):
        field = "games" if runner == "gog" else "library"
        (self.root / f"{runner}_library.json").write_text(json.dumps({field: rows}))

    def test_installation_state_only_returns_safe_live_fields(self):
        config = self.root / "heroic"
        def write(path, data):
            file = config / path
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_text(json.dumps(data))
        write("legendaryConfig/legendary/installed.json", {"Test": {"install_size": 2048}})
        write("gog_store/installed.json", {"installed": [{"appName": "100"}]})
        write("nile_config/nile/installed.json", [{"id": "100", "size": 4096}])
        write("store/download-manager.json", {"queue": [
            {"type": "install", "params": {"runner": "gog", "appName": "100", "path": "/private"}},
            {"type": "update", "params": {"runner": "legendary", "appName": "Test"}},
            {"type": "install", "params": {"runner": "gog", "appName": "gog-redist"}},
            {"type": "install", "params": {"runner": "nile", "appName": "../bad"}},
        ]})
        plugin = Plugin(db_path=self.root / "plugin.db")
        plugin._active_cache_dir = lambda: config / "store_cache"
        state = asyncio.run(plugin.installation_state())
        self.assertEqual(state["queued"], ["gog:100"])
        self.assertNotIn("private", str(state))
        self.assertEqual(state["installed"]["legendary:Test"]["installSizeBytes"], 2048)
        self.assertEqual(state["installed"]["nile:100"]["installSizeBytes"], 4096)
        self.assertIn("gog:100", state["installed"])
        write("store_cache/gog_library.json", {"games": [{"app_name": "100", "title": "Test"}]})
        self.assertFalse(snapshot(config / "store_cache")["games"][0]["installed"])
        write("store/download-manager.json", {"queue": []})
        self.assertTrue(snapshot(config / "store_cache")["games"][0]["installed"])
        write("gog_store/installed.json", {})
        write("nile_config/nile/installed.json", {})
        self.assertEqual(asyncio.run(plugin.installation_state())["runners"], ["legendary"])

    def test_stores_and_duplicates(self):
        for runner in ("gog", "legendary", "nile"):
            row = dict(title="Same", app_name="123", is_installed=runner == "nile")
            self.write(runner, [row, row])
        games = snapshot(self.root)["games"]
        self.assertEqual([g["store"] for g in games], ["Amazon", "Epic", "GOG"])
        self.assertEqual(games[0]["key"], "nile:123")

    def test_invalid_and_untrusted_data(self):
        row = dict(
            title="Game",
            app_name="Safe",
            is_installed="false",
            secret="private",
            art_cover="http://insecure.example/cover.jpg",
            art_square="https://cdn.example.com/square.jpg",
            developer="Studio <b>One</b>",
            canRunOffline=True,
            install={"install_size": 2 * 1024 * 1024 * 1024, "is_dlc": False},
            extra={"genres": ["RPG", "Action"], "releaseDate": "2023-05-12"},
        )
        self.write(
            "gog",
            [
                None,
                row,
                dict(row, app_name="a&b"),
                dict(row, app_name="extra", install={"is_dlc": True}),
            ],
        )
        games = snapshot(self.root)["games"]
        self.assertEqual(len(games), 1)
        g = games[0]
        self.assertFalse(g["installed"])
        self.assertNotIn("secret", g)
        self.assertIsNone(g["artCover"])
        self.assertEqual(g["artSquare"], "https://cdn.example.com/square.jpg")
        self.assertEqual(g["developer"], "Studio One")
        self.assertEqual(g["installSize"], "2.0 GB")
        self.assertTrue(g["canRunOffline"])
        self.assertEqual(g["genres"], ["RPG", "Action"])
        self.assertEqual(g["releaseYear"], 2023)

    def test_partial_cache(self):
        self.assertEqual(snapshot(self.root)["games"], [])
        (self.root / "nile_library.json").write_text("{")
        self.write("legendary", [dict(title="Offline", app_name="X")])
        data = snapshot(self.root)
        self.assertEqual(len(data["warnings"]), 1)
        self.assertEqual(data["games"][0]["title"], "Offline")

    def test_symlink_cache_rejected(self):
        real = self.root / "real.json"
        real.write_text(json.dumps({"library": [dict(title="Secret", app_name="S1")]}))
        os.symlink(real, self.root / "legendary_library.json")
        data = snapshot(self.root)
        self.assertEqual(data["games"], [])
        self.assertEqual(len(data["warnings"]), 1)

    def test_detect_capabilities_flatpak(self):
        cache = self.root / FLATPAK_CACHE
        cache.mkdir(parents=True)
        (cache / "gog_library.json").write_text(json.dumps({"games": []}))
        caps = detect_capabilities(self.root)
        self.assertEqual(caps["installMode"], "flatpak")
        self.assertTrue(caps["flatpakDetected"])
        self.assertTrue(caps["stores"]["GOG"]["available"])
        self.assertFalse(caps["stores"]["Epic"]["available"])
        self.assertEqual(caps["capabilities"]["installControl"], "flatpak-runners")
        self.assertTrue(caps["capabilities"]["downloadProgress"])

    def test_live_installed_manifests_override_stale_store_cache(self):
        cfg = self.root / "heroic"
        cache = cfg / "store_cache"
        cache.mkdir(parents=True)
        # Stale store_cache claims Epic game is NOT installed and GOG game IS installed
        (cache / "legendary_library.json").write_text(
            json.dumps({"library": [dict(title="Epic Title", app_name="Epic1", is_installed=False)]})
        )
        (cache / "gog_library.json").write_text(
            json.dumps({"games": [dict(title="GOG Title", app_name="Gog1", is_installed=True)]})
        )
        # Live installed.json manifests say the opposite (authoritative!)
        leg_dir = cfg / "legendaryConfig" / "legendary"
        leg_dir.mkdir(parents=True)
        (leg_dir / "installed.json").write_text(
            json.dumps({"Epic1": {"install_size": 5 * 1024 * 1024 * 1024, "is_dlc": False}})
        )
        gog_dir = cfg / "gog_store"
        gog_dir.mkdir(parents=True)
        (gog_dir / "installed.json").write_text(json.dumps({"installed": []}))

        games = {g["key"]: g for g in snapshot(cache)["games"]}
        self.assertTrue(games["legendary:Epic1"]["installed"])
        self.assertEqual(games["legendary:Epic1"]["installSize"], "5.0 GB")
        self.assertFalse(games["gog:Gog1"]["installed"])
