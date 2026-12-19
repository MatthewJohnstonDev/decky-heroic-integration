import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from main import Plugin
from py_modules.heroic import FLATPAK_CACHE, INSTALLED_MANIFESTS
from py_modules.metadata import RateLimited
from py_modules.updates import (
    CHECK_TTL,
    EPIC_ASSETS,
    RETRY_TTL,
    UpdateChecker,
    available_updates,
    epic_updates,
    gog_installed,
    latest_gog_build,
)


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.cache = self.home / FLATPAK_CACHE
        self.root = self.cache.parent
        self.cache.mkdir(parents=True)
        for runner, file in INSTALLED_MANIFESTS.items():
            path = self.root / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"legendary": {}, "nile": [], "gog": {"installed": []}}[runner]))

    def write_json(self, rel, value):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    def test_epic_updates_and_dlc_handling(self):
        self.write_json(INSTALLED_MANIFESTS["legendary"], {
            "base": {"version": "1.0", "platform": "Windows", "install_path": "/games/base"},
            "same": {"version": "2.0", "platform": "Windows", "install_path": "/games/same"},
            "withdlc": {"version": "1.0", "platform": "Windows", "install_path": "/games/dlc"},
            "dlc1": {"version": "1.0", "platform": "Windows", "install_path": "/games/dlc", "is_dlc": True},
            "mac": {"version": "1.0", "platform": "Mac", "install_path": "/games/mac"},
        })
        self.write_json(EPIC_ASSETS, {
            "Windows": [
                {"app_name": "base", "build_version": "1.1"},
                {"app_name": "same", "build_version": "2.0"},
                {"app_name": "withdlc", "build_version": "1.2"},
                {"app_name": "dlc1", "build_version": "2.0"},
            ],
            "Mac": [{"app_name": "mac", "build_version": "1.5"}],
        })
        found = epic_updates(self.root)
        self.assertEqual(set(found), {"legendary:base", "legendary:withdlc", "legendary:mac"})
        self.assertFalse(found["legendary:base"]["dlc"])
        self.assertTrue(found["legendary:withdlc"]["dlc"])
        self.assertEqual(available_updates(self.root), {
            "legendary:base": "plugin",
            "legendary:withdlc": "heroic",
            "legendary:mac": "heroic",
        })

    def test_gog_installed_and_latest_build(self):
        self.write_json(INSTALLED_MANIFESTS["gog"], {"installed": [
            {"appName": "101", "buildId": "10", "platform": "windows"},
            {"appName": "102", "buildId": "10", "platform": "windows", "pinnedVersion": True},
            {"appName": "103", "buildId": "10", "platform": "windows", "branch": "beta"},
            {"appName": "104", "buildId": "10", "platform": "linux"},
            {"appName": "105", "buildId": "10", "platform": "windows", "is_dlc": True},
        ]})
        self.assertEqual(gog_installed(self.root), {"101": "10"})
        latest, ids = latest_gog_build({"items": [
            {"build_id": "10", "branch": None, "date_published": "2024-01-01T00:00:00+00:00"},
            {"build_id": "12", "branch": "beta", "date_published": "2026-01-01T00:00:00+00:00"},
            {"build_id": "11", "branch": None, "date_published": "2025-01-01T00:00:00+00:00"},
        ]})
        self.assertEqual(latest, "11")
        self.assertEqual(ids, {"10", "11"})

    def test_update_checker_ttl_retry_rate_limit_and_unknown_build(self):
        now = 1000.0
        calls = []
        responses = {
            "101": {"items": [
                {"build_id": "10", "branch": None, "date_published": "2024-01-01"},
                {"build_id": "20", "branch": None, "date_published": "2025-01-01"},
            ]},
            "102": {"items": [
                {"build_id": "99", "branch": None, "date_published": "2025-01-01"},
            ]},
        }
        self.write_json(INSTALLED_MANIFESTS["gog"], {"installed": [
            {"appName": "101", "buildId": "10", "platform": "windows"},
            {"appName": "102", "buildId": "50", "platform": "windows"},
        ]})

        def fetch(url):
            calls.append(url)
            app_id = url.split("/products/")[1].split("/")[0]
            result = responses[app_id]
            if isinstance(result, Exception):
                raise result
            return result

        checker = UpdateChecker(fetch=fetch, clock=lambda: now)
        checker.check(self.root)
        # 102's build 50 isn't in GOG's public list, so don't flag it.
        self.assertEqual(checker.known(self.root), {"gog:101"})
        self.assertEqual(available_updates(self.root, checker), {"gog:101": "heroic"})
        self.assertEqual(len(calls), 2)

        # Within CHECK_TTL, nothing is fetched again.
        now += CHECK_TTL - 10
        checker.check(self.root)
        self.assertEqual(len(calls), 2)

        # After CHECK_TTL, a failure retries after RETRY_TTL.
        now += 20
        responses["101"] = OSError("offline")
        checker.check(self.root)
        self.assertEqual(len(calls), 4)
        now += RETRY_TTL - 10
        checker.check(self.root)
        self.assertEqual(len(calls), 4)

        # RateLimited stops the sweep early.
        now += 20
        responses["101"] = RateLimited("content-system.gog.com", 60)
        checker.check(self.root)
        self.assertEqual(len(calls), 5)

        # Changing the installed build drops the stale cached result.
        self.write_json(INSTALLED_MANIFESTS["gog"], {"installed": [
            {"appName": "101", "buildId": "20", "platform": "windows"},
        ]})
        self.assertEqual(checker.known(self.root), set())

    def test_plugin_library_and_check_updates_rpc(self):
        game_dir = self.home / "Games/Heroic/Epic-101"
        game_dir.mkdir(parents=True)
        (game_dir / "game.exe").write_text("ok")
        (self.cache / "legendary_library.json").write_text(json.dumps({
            "library": [{"app_name": "101", "title": "Epic Game"}],
        }))
        self.write_json(INSTALLED_MANIFESTS["legendary"], {
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(game_dir)},
        })
        self.write_json(EPIC_ASSETS, {
            "Windows": [{"app_name": "101", "build_version": "2.0"}],
        })
        plugin = Plugin(self.home / "plugin.db")
        self.addCleanup(plugin._get_storage().close)
        with patch.dict("os.environ", {"DECKY_USER_HOME": str(self.home)}):
            lib = asyncio.run(plugin.library())
            state = asyncio.run(plugin.installation_state())
            checked = asyncio.run(plugin.check_updates())
        self.assertEqual(lib["games"][0]["update"], "plugin")
        self.assertEqual(state["updates"], {"legendary:101": "plugin"})
        self.assertEqual(checked["updates"], {"legendary:101": "plugin"})


if __name__ == "__main__":
    unittest.main()
