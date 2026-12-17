import asyncio
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from main import Plugin
from py_modules.downloads import Downloads, require_idle, spawn
from py_modules.heroic import FLATPAK_CACHE, INSTALLED_MANIFESTS, installation_state, snapshot
from py_modules.installers import APP, MIB, Amazon, Epic, GOG, InstallError, progress


GOG_MANIFEST = {
    "baseProductId": "101", "installDirectory": "My Game", "HGLdlcs": [], "platform": "windows",
    "version": 2, "buildId": "12345", "HGLInstallLanguage": "en-US",
}


class InstallTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.cache = self.home / FLATPAK_CACHE
        self.root = self.cache.parent
        self.base = self.home / "Games/Heroic"
        self.cache.mkdir(parents=True)
        for runner, file in INSTALLED_MANIFESTS.items():
            manifest = self.root / file
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"legendary": {}, "nile": [], "gog": {"installed": []}}[runner]))
            field = "games" if runner == "gog" else "library"
            (self.cache / f"{runner}_library.json").write_text(json.dumps({
                field: [{"title": "Test", "app_name": "101"},
                        {"title": "External", "app_name": "102", "isEAManaged": True}]}))
        (self.root / "gogdlConfig/heroic_gogdl/manifests").mkdir(parents=True)
        self.service = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(self.service.close)
        self.storage = {"name": "Test", "path": str(self.base), "id": "card", "free": 500 * MIB}
        self.mock("drives", lambda _: [self.storage])
        self.idle = self.mock("require_idle", AsyncMock())
        self.info = self.mock("capture", AsyncMock(return_value=json.dumps({
            "manifest": {"disk_size": 100 * MIB, "download_size": 80 * MIB},
            "download_size": 80 * MIB,
            "size": {"*": {"disk_size": 100 * MIB, "download_size": 70 * MIB}},
            "buildId": "12345", "languages": ["en-US"], "folder_name": "My Game",
            "builds": {"items": [{"generation": 2, "build_id": "12345"}]},
        }).encode()))

    def mock(self, name, value):
        obj = patch(f"py_modules.downloads.{name}", value)
        self.addCleanup(obj.stop)
        return obj.start()

    async def start(self, key):
        plan = await self.service.prepare(key)
        self.assertNotIn("error", plan)
        result = await self.service.start(key, plan["token"], "card")
        self.assertIn("job", result)
        return result["job"]

    async def test_symlinked_home_and_settings_keep_inner_symlink_checks(self):
        home = self.home / "home-link"
        home.symlink_to(self.home)
        settings = self.home / "settings-link"
        (self.home / "plugin").mkdir()
        settings.symlink_to(self.home / "plugin")
        service = Downloads(home, settings)
        self.assertEqual(service.cache, self.cache)
        self.assertEqual(service.journal, self.home / "plugin/downloads.json")
        self.assertIn("token", await service.prepare("legendary:101"))
        self.assertIn("nile", installation_state(home / FLATPAK_CACHE)["runners"])
        service.partials = {"nile:101": {"path": "Café’s files"}}
        service.save()
        self.assertIn("Café’s files".encode("utf-8"), service.journal.read_bytes())
        self.assertEqual(Downloads(home, settings).partials, service.partials)
        nile = self.root / "nile_config"
        nile.rename(self.root / "original")
        nile.symlink_to(self.root / "original")
        self.assertNotIn("nile", installation_state(home / FLATPAK_CACHE)["runners"])
        self.assertIn("error", await service.prepare("nile:101"))

    async def test_journal_failure_rolls_back_only_new_empty_folder_and_allows_retry(self):
        key = "legendary:101"
        plan = await self.service.prepare(key)
        folder = self.base / plan["folder"]
        loop_thread = threading.get_ident()
        def slow_drive(_):
            self.assertNotEqual(threading.get_ident(), loop_thread)
            yield self.storage
        self.mock("drives", slow_drive)
        with patch.object(self.service, "save", side_effect=OSError("disk full")):
            self.assertIn("error", await self.service.start(key, plan["token"], "card"))
        self.assertFalse(folder.exists())
        self.assertNotIn(key, self.service.partials)
        self.assertNotIn(key, self.service.blocked)
        self.assertIsNone(self.service.task)
        self.service = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(self.service.close)
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        await self.start(key)
        await self.service.task
        self.assertTrue(folder.exists())
        plan = await self.service.prepare(key)
        with patch.object(self.service, "save", side_effect=OSError("disk full")):
            self.assertIn("error", await self.service.start(key, plan["token"], "card"))
        self.assertTrue(folder.exists(), "keep pre-existing partials")

    async def test_rollback_never_removes_replaced_or_populated_folders(self):
        key = "nile:101"
        plan = await self.service.prepare(key)
        folder = self.base / plan["folder"]
        def replaced():
            folder.rename(self.base / "old")
            folder.mkdir()
            raise OSError("disk full")
        def populated():
            (folder / "keep").touch()
            raise OSError("disk full")
        for fail in (replaced, populated):
            with patch.object(self.service, "save", side_effect=fail):
                self.assertIn("error", await self.service.start(key, plan["token"], "card"))
            self.assertTrue(folder.exists())
            folder.rename(self.base / fail.__name__)

    async def test_failed_runner_registration_stays_unplayable_until_repaired(self):
        for runner, folder_name in (("nile", "Amazon-101"), ("legendary", "Epic-101")):
            key = f"{runner}:101"
            path = self.root / INSTALLED_MANIFESTS[runner]
            folder = self.base / folder_name
            row = {"id": "101", "path": str(folder)} if runner == "nile" else {"install_path": str(folder)}
            def write(row):
                data = [row, {"id": "200"}] if runner == "nile" else {"101": row, "200": {}}
                path.write_text(json.dumps(data))
            async def runner_process(command):
                (folder / "unfinished").touch()
                write(row)
                self.assertNotIn(key, installation_state(self.cache, blocked=self.service.blocked)["installed"])
                return await spawn([sys.executable, "-c", "raise SystemExit(1)"])
            self.mock("spawn", runner_process)
            job = await self.start(key)
            self.assertFalse(await self.service.dismiss(job["id"]))
            await self.service.task
            self.assertEqual(self.service.job["status"], "failed")
            self.assertIn("repair", (await self.service.prepare(key))["error"])
            self.assertFalse(await self.service.dismiss("stale"))
            self.assertTrue(await self.service.dismiss(job["id"]))
            self.assertIsNone(self.service.job)
            with patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
                plugin = Plugin(db_path=self.home / "plugin/plugin.db")
                self.addAsyncCleanup(plugin._unload)
                self.assertIsNone(await plugin.download_status())
                state = await plugin.installation_state()
                self.assertNotIn(key, state["installed"])
                self.assertIn(f"{runner}:200", state["installed"])
                game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
                self.assertFalse(game["installed"])
                self.assertIn(key, plugin._installer().partials)
                write({**row, "version": "repaired"})
                self.assertIn(key, (await plugin.installation_state())["installed"])
                game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
                self.assertTrue(game["installed"])

    async def test_interrupted_registration_stays_hidden_across_restarts_and_dismissal(self):
        key = "nile:101"
        folder = self.base / "Amazon-101"
        folder.mkdir(parents=True)
        (folder / "partial").touch()
        manifest = self.root / INSTALLED_MANIFESTS["nile"]
        row = {"id": "101", "path": str(folder)}
        manifest.write_text(json.dumps([row]))
        self.service.job = {"key": key, "status": "running", "id": "job"}
        self.service.partials[key] = {"path": str(folder)}
        self.service.blocked[key] = ""
        self.service.save()
        recovered = Downloads(self.home, self.home / "plugin")
        self.assertEqual(recovered.job["status"], "interrupted")
        self.assertNotIn(key, installation_state(self.cache, blocked=recovered.blocked)["installed"])
        manifest.write_text(json.dumps([row, {"id": "other"}]))
        reloaded = Downloads(self.home, self.home / "plugin")
        self.assertNotIn(key, installation_state(self.cache, blocked=reloaded.blocked)["installed"])
        self.assertTrue(await reloaded.dismiss("job"))
        manifest.write_text(json.dumps([{**row, "version": "repaired"}]))
        repaired = Downloads(self.home, self.home / "plugin")
        self.assertIsNone(repaired.job)
        self.assertIn(key, installation_state(self.cache, blocked=repaired.blocked)["installed"])

    async def test_unreadable_failed_manifest_allows_later_live_repair(self):
        for runner in ("legendary", "nile"):
            key = f"{runner}:101"
            manifest = self.root / INSTALLED_MANIFESTS[runner]
            cache = self.cache / f"{runner}_library.json"

            async def fail(_command):
                manifest.write_text('{"incomplete":')
                return await spawn([sys.executable, "-c", "raise SystemExit(1)"])

            self.mock("spawn", fail)
            job = await self.start(key)
            await self.service.task
            self.assertEqual(self.service.job["status"], "failed")
            self.assertTrue(await self.service.dismiss(job["id"]))
            recovered = Downloads(self.home, self.home / "plugin")
            # Heroic's cached flag alone must not revive a failed download.
            library = json.loads(cache.read_text())
            library["library"][0]["is_installed"] = True
            cache.write_text(json.dumps(library))

            def installed():
                games = snapshot(self.cache, blocked=recovered.blocked)["games"]
                return next(g["installed"] for g in games if g["key"] == key)

            self.assertFalse(installed())
            manifest.write_text('{"101":{}}' if runner == "legendary" else '[{"id":"101"}]')
            self.assertFalse(installed())
            folder = Path(job["path"])
            (folder / "game.exe").touch()
            row = {"install_path": str(folder)} if runner == "legendary" else {"id": "101", "path": str(folder)}
            manifest.write_text(json.dumps({"101": row} if runner == "legendary" else [row]))
            self.assertTrue(installed())
            self.assertIn(key, installation_state(self.cache, blocked=recovered.blocked)["installed"])

    async def test_epic_verified_completion_and_no_cli_output_leak(self):
        path = self.root / INSTALLED_MANIFESTS["legendary"]
        async def runner(command):
            self.assertIn("--skip-dlcs", command)
            self.assertIn("--skip-sdl", command)
            self.assertIn("Epic-101", command)
            (self.base / "Epic-101/game.exe").touch()
            path.write_text(json.dumps({"101": {"install_size": 104857600, "install_path": str(self.base / "Epic-101")}}))
            return await spawn([sys.executable, "-c", "print('private log')"])
        self.mock("spawn", runner)
        await self.start("legendary:101")
        await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        self.assertNotIn("private", self.service.journal.read_text())
        self.assertIn("error", await self.service.prepare("legendary:101"))

    async def test_zero_exit_does_not_imply_an_install(self):
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        await self.start("nile:101")
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        self.assertNotIn("nile:101", installation_state(self.cache)["installed"])

    async def test_nile_requires_the_selected_location(self):
        path = self.root / INSTALLED_MANIFESTS["nile"]
        self.info.return_value = json.dumps({"download_size": 67 * MIB}).encode()
        async def runner(command):
            folder = Path(command[command.index("--path") + 1])
            (folder / "game.exe").touch()
            path.write_text(json.dumps([{"id": "101", "path": str(folder), "size": 80 * MIB}]))
            return await spawn([sys.executable, "-c", "pass"])
        self.mock("spawn", runner)
        plan = await self.service.prepare("nile:101")
        self.assertEqual((plan["download"], plan["disk"]), (67 * MIB, 67 * MIB))
        await self.service.start("nile:101", plan["token"], "card")
        await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        # Nile's installed size supersedes the download-only estimate after restart.
        library = {game["key"]: game for game in snapshot(self.cache)["games"]}
        self.assertEqual(library["nile:101"]["installSizeBytes"], 80 * MIB)
        self.assertFalse(library["gog:101"]["installed"])
        with self.assertRaises(InstallError):
            Amazon(self.root, "101").verify(self.base / "Other")

    async def test_nile_does_not_accept_an_empty_target_as_a_completed_download(self):
        async def runner(command):
            folder = command[command.index("--path") + 1]
            path = self.root / INSTALLED_MANIFESTS["nile"]
            path.write_text(json.dumps([{"id": "101", "path": folder, "size": 80 * MIB}]))
            return await spawn([sys.executable, "-c", "pass"])

        self.mock("spawn", runner)
        await self.start("nile:101")
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        self.assertNotIn("nile:101", installation_state(self.cache)["installed"])
        game = next(g for g in snapshot(self.cache)["games"] if g["key"] == "nile:101")
        self.assertFalse(game["installed"])
        # Nile reuses a registered path even if a different drive is selected.
        self.assertIn("error", await self.service.prepare("nile:101"))
        self.assertEqual(json.loads((self.root / INSTALLED_MANIFESTS["nile"]).read_text())[0]["id"], "101")

    async def test_cancel_only_our_process_and_recover_after_interruption(self):
        async def runner(command):
            self.assertIn("--path", command)
            dest = Path(command[command.index("--path") + 1])
            (dest / "partial").write_text("keep")
            return await spawn([sys.executable, "-u", "-c",
                                "import time; print('Progress: 23.5 %'); time.sleep(60)"])
        self.mock("spawn", runner)
        job = await self.start("nile:101")
        async def started():
            while self.service.job["percent"] == 0:
                await asyncio.sleep(0.01)
        await asyncio.wait_for(started(), 3)
        self.assertIn("error", await self.service.prepare("gog:101"))
        self.assertEqual((await self.service.cancel("stale"))["status"], "running")
        recovered = Downloads(self.home, self.home / "plugin")
        self.assertEqual(recovered.job["status"], "interrupted")
        self.assertEqual((await self.service.cancel(job["id"]))["status"], "cancelled")
        self.assertTrue(self.service.task.done())
        self.assertEqual((Path(job["path"]) / "partial").read_text(), "keep")
        self.assertEqual((await recovered.prepare("nile:101"))["previous"], job["path"])
        # A replacement with exactly the same name isn't our partial download.
        Path(job["path"]).rename(self.base / "old")
        Path(job["path"]).mkdir()
        result = await recovered.start("nile:101", recovered.plan[0], "card")
        self.assertIn("in use", result["error"])

    async def test_revalidate_drive_space_game_and_plan_before_start(self):
        key = "legendary:101"
        plan = await self.service.prepare(key)
        token = plan["token"]
        for other, other_token, drive in [(key, token, "/tmp"), ("nile:101", token, "card"),
                                           (key, "expired", "card")]:
            self.assertIn("error", await self.service.start(other, other_token, drive))
        with patch("py_modules.downloads.drives", return_value=[]):
            self.assertIn("Reconnect", (await self.service.start(key, token, "card"))["error"])
        self.storage["free"] = MIB
        self.assertIn("space", (await self.service.start(key, token, "card"))["error"])
        self.storage["free"] = 500 * MIB
        (self.base / plan["folder"]).mkdir(parents=True)
        self.assertIn("in use", (await self.service.start(key, token, "card"))["error"])
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text('{"101":{}}')
        self.assertIn("error", await self.service.start(key, token, "card"))
        self.assertIsNone(self.service.task)

    async def test_retry_credits_only_the_recorded_partial_and_rechecks_at_start(self):
        key = "legendary:101"
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "raise SystemExit(1)"]))
        job = await self.start(key)
        await self.service.task
        folder = Path(job["path"])
        (folder / "data").mkdir()
        part = folder / "data/part"
        part.write_bytes(os.urandom(2 * MIB))
        unrelated = self.home / "unrelated"
        unrelated.write_bytes(os.urandom(MIB))
        (folder / "link").symlink_to(unrelated)
        (folder / "hardlink").hardlink_to(unrelated)
        with (folder / "sparse").open("wb") as sparse:
            sparse.truncate(100 * MIB)
        self.storage["free"] = (98 + 256) * MIB
        other = {**self.storage, "id": "other", "path": str(self.home / "other")}
        self.mock("drives", lambda _: [self.storage, other])
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        plan = await recovered.prepare(key)
        self.assertEqual([d["spaceNeeded"] for d in plan["drives"]], [98 * MIB, 100 * MIB])
        self.assertIn("space", (await recovered.start(key, plan["token"], "other"))["error"])
        part.unlink()
        self.assertIn("space", (await recovered.start(key, plan["token"], "card"))["error"])
        part.write_bytes(os.urandom(2 * MIB))
        self.storage["free"] -= 1
        self.assertIn("space", (await recovered.start(key, plan["token"], "card"))["error"])
        self.storage["free"] += 1
        self.assertIn("job", await recovered.start(key, plan["token"], "card"))
        await recovered.task
        folder.rename(self.base / "old")
        folder.mkdir()
        (folder / "unrelated").write_bytes(os.urandom(MIB))
        plan = await recovered.prepare(key)
        self.assertEqual(plan["drives"][0]["spaceNeeded"], 100 * MIB)

    async def test_missing_game_external_launcher_queue_and_invalid_info(self):
        for key in ["legendary:999", "legendary:102", "legendary:--help", "nile:../../bad"]:
            self.assertIn("error", await self.service.prepare(key))
        self.info.assert_not_awaited()
        self.info.return_value = b"private failure"
        result = await self.service.prepare("legendary:101")
        self.assertNotIn("private", result["error"])
        (self.root / "store").mkdir()
        (self.root / "store/download-manager.json").write_text(json.dumps({"queue": [
            {"type": "install", "params": {"runner": "nile", "appName": "101"}}]}))
        self.assertIn("queue", (await self.service.prepare("legendary:101"))["error"])

    async def test_gog_registration_preserves_existing_games_and_backup(self):
        index = self.root / INSTALLED_MANIFESTS["gog"]
        old = {"installed": [{"appName": "42", "version": "old"}], "extra": True}
        index.write_text(json.dumps(old))
        async def runner(command):
            self.assertIn("--skip-dlcs", command)
            self.assertIn("--build", command)
            folder = self.base / "My Game"
            (folder / "game.exe").touch()
            (self.root / "gogdlConfig/heroic_gogdl/manifests/101").write_text(json.dumps(GOG_MANIFEST))
            return await spawn([sys.executable, "-c", "pass"])
        self.mock("spawn", runner)
        await self.start("gog:101")
        await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        data = json.loads(index.read_text())
        self.assertEqual(data["installed"][0], old["installed"][0])
        self.assertEqual(data["installed"][1]["install_path"], str(self.base / "My Game"))
        self.assertEqual(json.loads((self.home / "plugin/gog-installed.backup.json").read_text()), old)
        library = {game["key"]: game for game in snapshot(self.cache)["games"]}
        self.assertEqual(library["gog:101"]["installSizeBytes"], 100 * MIB)
        self.assertFalse(library["nile:101"]["installed"])

    async def test_gog_accepts_an_identical_rewrite_during_download(self):
        tool = GOG(self.root, "101")
        tool.check()
        package = tool.package(json.loads(self.info.return_value))
        folder = self.base / package.folder
        folder.mkdir(parents=True)
        (folder / "game.exe").touch()
        (tool.data / "manifests/101").write_text(json.dumps(GOG_MANIFEST))
        # Launching another store's game can replace this file during download.
        replacement = tool.index.with_suffix(".new")
        replacement.write_text('{"installed":[]}')
        replacement.replace(tool.index)
        backup = self.home / "backup"
        tool.finish(package, self.base, backup)
        self.assertEqual(json.loads(backup.read_text()), {"installed": []})
        self.assertEqual(json.loads(tool.index.read_text())["installed"][0]["appName"], "101")

    async def test_gog_never_overwrites_an_edit_during_backup(self):
        from py_modules.installers import atomic_json
        tool = GOG(self.root, "101")
        tool.check()
        package = tool.package(json.loads(self.info.return_value))
        folder = self.base / package.folder
        folder.mkdir(parents=True)
        (folder / "game.exe").touch()
        (tool.data / "manifests/101").write_text(json.dumps(GOG_MANIFEST))
        backup = self.home / "backup"
        changed = '{"installed":[{"appName":"203"}]}'

        def save(path, *args, **kwargs):
            atomic_json(path, *args, **kwargs)
            if path == backup:
                tool.index.write_text(changed)

        with patch("py_modules.installers.atomic_json", side_effect=save):
            with self.assertRaises(InstallError):
                tool.finish(package, self.base, backup)
        self.assertEqual(tool.index.read_text(), changed)

    async def test_gog_retry_registers_verified_download_without_redownloading(self):
        key = "gog:101"
        tool = GOG(self.root, "101")
        manifest = tool.data / "manifests/101"

        async def runner(command):
            (self.base / "My Game/game.exe").touch()
            (self.base / "My Game/goggame-101.info").write_text('{"gameId":"101","buildId":"12345"}')
            manifest.write_text(json.dumps(GOG_MANIFEST))
            tool.index.write_text('{"installed":[{"appName":"42"}]}')
            return await spawn([sys.executable, "-c", "pass"])

        spawned = self.mock("spawn", AsyncMock(side_effect=runner))
        await self.start(key)
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        # This is already on disk. The drive need not have room for another copy.
        self.storage["free"] = MIB
        recovered = Downloads(self.home, self.home / "plugin")
        manifest.write_text(json.dumps(dict(GOG_MANIFEST, buildId="999")))
        self.assertIn("error", await recovered.prepare(key))
        manifest.write_text(json.dumps(GOG_MANIFEST))
        self.assertIn("error", await Downloads(self.home, self.home / "other").prepare(key))
        info = self.base / "My Game/goggame-101.info"
        content = info.read_bytes()
        info.unlink()
        self.assertIn("local GOG", (await recovered.prepare(key))["error"])
        info.write_text("invalid")
        self.assertIn("local GOG", (await recovered.prepare(key))["error"])
        info.write_bytes(content)
        plan = await recovered.prepare(key)
        self.assertTrue(plan["registerOnly"])
        self.assertEqual(plan["download"], 0)
        self.assertEqual(len(plan["drives"]), 1)
        manifest.unlink()
        self.assertIn("error", await recovered.start(key, plan["token"], "card"))
        manifest.write_text(json.dumps(GOG_MANIFEST))
        plan = await recovered.prepare(key)
        result = await recovered.start(key, plan["token"], "card")
        self.assertIn("job", result)
        await recovered.task
        self.assertEqual(recovered.job["status"], "done")
        self.assertEqual(spawned.await_count, 1)
        self.assertNotIn(key, recovered.partials)
        self.assertEqual([g["appName"] for g in json.loads(tool.index.read_text())["installed"]], ["42", "101"])

    async def test_gog_base_game_counts_only_shared_and_selected_language_depots(self):
        info = json.loads(self.info.return_value)
        del info["download_size"]
        info["languages"] = ["fr-FR", "en-US"]
        info["size"]["en-US"] = {"disk_size": 12 * MIB, "download_size": 8 * MIB}
        info["size"]["fr-FR"] = {"disk_size": 25 * MIB, "download_size": 18 * MIB}
        info["dlcs"] = [{"id": "987", "size": info["size"]}]
        self.info.return_value = json.dumps(info).encode()
        plan = await self.service.prepare("gog:101")
        self.assertEqual(plan["language"], "en-US")
        self.assertEqual((plan["download"], plan["disk"]), (78 * MIB, 112 * MIB))

    async def test_gog_incomplete_or_mismatched_download_never_changes_the_index(self):
        tool = GOG(self.root, "101")
        tool.check()
        package = tool.package(json.loads(self.info.return_value))
        target = self.base / package.folder
        target.mkdir(parents=True)
        (target / "game.exe").touch()
        backup = self.home / "backup"
        original = tool.index.read_bytes()
        for case in ({"baseProductId": "999"}, {"installDirectory": "Other"}, {"HGLdlcs": ["202"]},
                     {"buildId": "67890"}, {"buildId": None}, {"platform": "osx"}, {"version": 1},
                     {"HGLInstallLanguage": "fr-FR"}, {}):
            with self.subTest(case=case):
                (tool.data / "manifests/101").write_text(json.dumps({**GOG_MANIFEST, **case}))
                if not case:
                    (target / ".gogdl-resume").touch()
                with self.assertRaises(InstallError):
                    tool.finish(package, self.base, backup)
                self.assertEqual(tool.index.read_bytes(), original)
                self.assertFalse(backup.exists())

    async def test_gog_registration_refuses_concurrent_edits_and_traversal(self):
        runner = GOG(self.root, "101")
        runner.check()
        info = json.loads(self.info.return_value)
        package = runner.package(info)
        folder = self.base / package.folder
        folder.mkdir(parents=True)
        (folder / "game.exe").touch()
        (runner.data / "manifests/101").write_text(json.dumps(GOG_MANIFEST))
        changed = '{"installed":[{"appName":"42"}]}'
        runner.index.write_text(changed)
        with self.assertRaises(InstallError):
            runner.finish(package, self.base, self.home / "backup")
        self.assertEqual(runner.index.read_text(), changed)
        with self.assertRaises(InstallError):
            runner.package(dict(info, folder_name="../danger"))
        with self.assertRaises(InstallError):
            runner.package(dict(info, builds={"items": [{"build_id": "12345", "generation": 1}]}))

    async def test_live_and_expired_flatpak_instances(self):
        with patch("os.getuid", return_value=1000):
            self.info.return_value = f"{APP}\t99999998\t99999999\n".encode()
            await require_idle(self.cache)
            self.info.return_value = f"{APP}\t{os.getpid()}\t1\n".encode()
            with self.assertRaises(InstallError):
                await require_idle(self.cache)

    async def test_gaming_mode_allows_a_playing_game_and_its_runtime_not_a_second_installer(self):
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text('{"Quail":{"install_size":123}}')
        game = (["/app/bin/heroic-run", "--no-gui", "heroic://launch?appName=Quail&runner=legendary"], False)
        helper = (["/app/bin/umu-run", "game.exe"], True)
        self.info.return_value = f"{APP}\t10\t11\n{APP}\t20\t21\n".encode()
        with patch("os.getuid", return_value=1000), patch("py_modules.downloads._flatpak_command") as command:
            for order in ((game, helper), (helper, game)):
                command.side_effect = order
                await require_idle(self.cache)
            for conflict in [
                (["heroic-run"], False),
                (["heroic-run", "--no-gui", "heroic://launch?appName=101&runner=legendary"], False),
                (["/app/bin/legendary", "install", "101"], True),
                (["/app/bin/gogdl", "download", "101"], False),
                (["/app/bin/nile", "install", "101"], False),
                (["/usr/bin/sh"], False),
                ([], False),
            ]:
                with self.subTest(conflict=conflict):
                    command.side_effect = [game, conflict]
                    with self.assertRaises(InstallError):
                        await require_idle(self.cache)
            command.side_effect = [None, helper]
            with self.assertRaises(InstallError):
                await require_idle(self.cache)

    async def test_playing_game_is_allowed_at_prepare_start_and_gog_registration(self):
        from py_modules import downloads
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text('{"Quail":{}}')
        game = (["heroic-run", "--no-gui", "heroic://launch?appName=Quail&runner=legendary"], False)
        metadata = self.info.return_value
        self.info.side_effect = lambda cmd, *args: f"{APP}\t10\t11\n".encode() if cmd[1] == "ps" else metadata

        async def runner(command):
            (self.base / "My Game/game.exe").touch()
            (self.root / "gogdlConfig/heroic_gogdl/manifests/101").write_text(json.dumps(GOG_MANIFEST))
            return await spawn([sys.executable, "-c", "pass"])

        self.mock("spawn", runner)
        with patch("os.getuid", return_value=1000), patch.object(downloads, "require_idle", require_idle), \
                patch.object(downloads, "_flatpak_command", return_value=game):
            await self.start("gog:101")
            await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        self.assertIn("gog:101", installation_state(self.cache)["installed"])

    def test_runner_environment_and_progress(self):
        for runner, config in [(Epic, "legendaryConfig/legendary"), (Amazon, "nile_config"), (GOG, "gogdlConfig")]:
            tool = runner(self.root, "101")
            self.assertIn(f"--env={runner.config_var}={self.root/config}", tool.info())
            self.assertIn("--die-with-parent", tool.info())
        job = {}
        progress("= Progress: 42.55% ETA: 01:02:03", job)
        progress("Downloaded: 12.5 MiB", job)
        progress("Download\t- 4.25 MiB/s", job)
        self.assertEqual(job, {"percent": 42.55, "speed": 4.25*MIB, "received": 12.5*MIB, "eta": "01:02:03"})

    async def test_missing_gog_installed_list_reports_clear_error(self):
        (self.root / INSTALLED_MANIFESTS["gog"]).unlink()
        result = await self.service.prepare("gog:101")
        self.assertEqual(result["error"], "Check your GOG installation list in Heroic.")

    async def test_terminal_status_waits_for_failure_recording(self):
        for mode, runner_name, folder_name in (
            ("failed", "nile", "Amazon-101"),
            ("cancelled", "legendary", "Epic-101"),
        ):
            with self.subTest(mode=mode):
                key = f"{runner_name}:101"
                folder = self.base / folder_name
                manifest = self.root / INSTALLED_MANIFESTS[runner_name]
                manifest.write_text("[]" if runner_name == "nile" else "{}")
                self.service = Downloads(self.home, self.home / f"plugin-{mode}")
                self.addAsyncCleanup(self.service.close)
                started_recording = threading.Event()
                allow_finish = threading.Event()
                real_record = self.service._record_failure

                def slow_record(recorded_key):
                    started_recording.set()
                    allow_finish.wait(5)
                    return real_record(recorded_key)

                async def runner(_command):
                    (folder / "partial").touch()
                    row = [{"id": "101", "path": str(folder)}] if runner_name == "nile" else {"101": {"install_path": str(folder)}}
                    manifest.write_text(json.dumps(row))
                    script = ("import time; print('Progress: 10 % ETA: 00:05:00\\nDownload - 2.0 MiB/s', flush=True); "
                              + ("time.sleep(60)" if mode == "cancelled" else "raise SystemExit(1)"))
                    return await spawn([sys.executable, "-u", "-c", script])

                self.mock("spawn", runner)
                with patch.object(self.service, "_record_failure", side_effect=slow_record):
                    job = await self.start(key)
                    if mode == "cancelled":
                        while self.service.job["percent"] == 0:
                            await asyncio.sleep(0.01)
                        cancel_task = asyncio.create_task(self.service.cancel(job["id"]))
                    while not started_recording.is_set():
                        await asyncio.sleep(0.01)
                    self.assertEqual(self.service.job["status"], "cancelling" if mode == "cancelled" else "running")
                    self.assertFalse(await self.service.dismiss(job["id"]))
                    allow_finish.set()
                    await (cancel_task if mode == "cancelled" else self.service.task)
                self.assertEqual(self.service.job["status"], mode)
                self.assertIn("Installation incomplete", self.service.job["message"])
                self.assertEqual((self.service.job["speed"], self.service.job["eta"]), (0, ""))
