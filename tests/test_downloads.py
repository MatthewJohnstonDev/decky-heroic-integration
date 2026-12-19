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
from py_modules.downloads import BUSY, PARTIAL_MARKER, Downloads, require_idle, spawn
from py_modules.heroic import FLATPAK_CACHE, INSTALLED_MANIFESTS, installation_state, snapshot
from py_modules.installers import APP, MIB, Amazon, Epic, GOG, InstallError, progress
from py_modules.updates import available_updates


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

    async def test_epic_install_needing_verification_cannot_report_success(self):
        key = "legendary:101"
        folder = self.base / "Epic-101"
        manifest = self.root / INSTALLED_MANIFESTS["legendary"]
        row = {"install_path": str(folder), "needs_verification": True}

        async def incomplete(_):
            (folder / "game.exe").touch()
            manifest.write_text(json.dumps({"101": row}))
            return 0

        with patch.object(self.service, "_download", side_effect=incomplete):
            await self.start(key)
            await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        self.assertIn("repair", self.service.job["message"])
        self.assertIn(key, self.service.partials)
        self.assertEqual(installation_state(self.cache, blocked=self.service.blocked)["repair"], [key])
        manifest.write_text(json.dumps({"101": {**row, "needs_verification": False}}))
        self.assertIn(key, installation_state(self.cache, blocked=self.service.blocked)["installed"])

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
                running = installation_state(self.cache, blocked=self.service.blocked)
                self.assertNotIn(key, running["installed"])
                self.assertEqual(running["repair"], [])
                game = next(g for g in snapshot(self.cache, blocked=self.service.blocked)["games"] if g["key"] == key)
                self.assertFalse(game["needsRepair"])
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
                self.assertEqual(state["repair"], [key])
                game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
                self.assertFalse(game["installed"])
                self.assertTrue(game["needsRepair"])
                self.assertIn(key, plugin._installer().partials)
                write({**row, "version": "repaired"})
                state = await plugin.installation_state()
                self.assertIn(key, state["installed"])
                self.assertEqual(state["repair"], [])
                game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
                self.assertTrue(game["installed"])
                self.assertFalse(game["needsRepair"])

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

    async def cancelled_partial(self, key, files=("data.pak",)):
        async def runner(command):
            folder = Path(command[command.index("--base-path") + 1]) / command[command.index("--game-folder") + 1] \
                if "--base-path" in command else Path(command[command.index("--path") + 1])
            if key.startswith("gog:"):
                folder = folder / "My Game"
            for name in files:
                (folder / name).write_bytes(b"x" * 8192)
            return await spawn([sys.executable, "-c", "raise SystemExit(1)"])
        self.mock("spawn", runner)
        job = await self.start(key)
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        return job, Path(job["path"])

    async def test_delete_partial_download_removes_only_the_recorded_folder(self):
        key = "legendary:101"
        job, folder = await self.cancelled_partial(key)
        kept = self.base / "Epic-kept"
        kept.mkdir()
        (kept / "save").write_text("keep")
        nested = folder / "nested"
        nested.mkdir()
        (nested / "data").touch()
        (nested / "link").symlink_to(kept)
        (folder / "link").symlink_to(kept)
        self.service.kept["legendary:102"] = {"path": str(kept)}
        info = self.service.partial(key)
        self.assertEqual(info["path"], str(folder))
        self.assertGreaterEqual(info["bytes"], 8192)
        self.assertIsNone(self.service.partial("legendary:102"), "files kept by an uninstall are never offered")
        self.idle.side_effect = InstallError("Close the Heroic launcher, including its tray window, then retry.")
        self.assertIn("Close the Heroic launcher", (await self.service.delete_partial(key))["error"])
        self.assertTrue(folder.is_dir())
        self.idle.side_effect = None
        self.assertEqual(await self.service.delete_partial(key), {"ok": True})
        self.assertFalse(folder.exists())
        self.assertTrue(kept.is_dir())
        self.assertEqual((kept / "save").read_text(), "keep")
        self.assertNotIn(key, self.service.partials)
        self.assertNotIn(key, self.service.blocked)
        self.assertIsNone(self.service.job)
        saved = json.loads(self.service.journal.read_text())
        self.assertNotIn(key, saved["partials"])
        self.assertIn("legendary:102", saved["kept"])
        self.assertIsNone(self.service.partial(key))
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertIsNone((await self.service.prepare(key))["previous"])

    async def test_reused_inode_and_unmarked_legacy_partials_never_authorize_cleanup(self):
        key = "legendary:101"
        _, folder = await self.cancelled_partial(key)
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        self.assertIsNotNone(recovered.partial(key))
        (folder / "data.pak").unlink()
        folder.rmdir()
        folder.mkdir()
        (folder / "save").write_text("keep")
        # Force inode reuse on filesystems whose allocator does not reuse it immediately.
        record = recovered.partials[key]
        record["inode"] = folder.stat().st_ino
        self.assertIsNone(recovered.partial(key))
        self.assertIn("error", await recovered.delete_partial(key))
        os.setxattr(folder, PARTIAL_MARKER, b"x" * 16)
        self.assertIn("error", await recovered.delete_partial(key))
        os.removexattr(folder, PARTIAL_MARKER)
        record.pop("marker")
        self.assertIn("error", await recovered.delete_partial(key))
        self.assertEqual((folder / "save").read_text(), "keep")

    async def test_drive_without_xattrs_can_retry_but_cannot_delete(self):
        key = "nile:101"
        with patch("os.setxattr", side_effect=OSError("unsupported")):
            _, folder = await self.cancelled_partial(key)
        self.assertEqual((await self.service.prepare(key))["previous"], str(folder))
        self.assertIsNone(self.service.partial(key))
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((folder / "data.pak").is_file())

    async def test_nested_bind_mount_refused_before_any_partial_files_are_removed(self):
        from io import BytesIO
        key = "legendary:101"
        _, folder = await self.cancelled_partial(key)
        nested = folder / "data/other drive"
        nested.mkdir(parents=True)
        (nested / "keep").touch()
        mount = os.fsencode(nested).replace(b" ", b"\\040")
        original = open

        def mounted(path, *args, **kwargs):
            if path == "/proc/self/mountinfo":
                return BytesIO(b"1 2 8:1 / " + mount + b" rw - ext4 /dev/sda1 rw\n")
            return original(path, *args, **kwargs)

        with patch("builtins.open", side_effect=mounted):
            self.assertIsNone(self.service.partial(key))
            self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((folder / "data.pak").is_file())
        # A mount appearing after preflight is also refused at the open directory.
        with patch("py_modules.installers._mount_id", side_effect=[1, 1, 1, 2]):
            self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((nested / "keep").is_file())

    async def test_delete_partial_download_refuses_changed_or_registered_folders(self):
        key = "nile:101"
        job, folder = await self.cancelled_partial(key)
        manifest = self.root / INSTALLED_MANIFESTS["nile"]
        # Heroic lists the game: only Heroic may repair or remove it.
        manifest.write_text(json.dumps([{"id": "101", "path": str(folder)}]))
        self.assertIsNone(self.service.partial(key))
        manifest.write_text("[]")
        self.assertIsNotNone(self.service.partial(key))
        self.service.queue.append({"id": "retry", "key": key})
        self.assertIsNone(self.service.partial(key))
        self.assertIn("error", await self.service.delete_partial(key))
        self.service.remove_queued("retry")
        # Heroic queued it, so it may start writing there.
        queue = self.root / "store/download-manager.json"
        queue.parent.mkdir(parents=True, exist_ok=True)
        queue.write_text(json.dumps({"queue": [{"type": "install", "params": {"runner": "nile", "appName": "101"}}]}))
        self.assertIsNone(self.service.partial(key))
        queue.unlink()
        # Another game's install inside the folder.
        other = self.root / INSTALLED_MANIFESTS["legendary"]
        other.write_text(json.dumps({"200": {"install_path": str(folder / "Other")}}))
        self.assertIsNone(self.service.partial(key))
        other.write_text("{}")
        # A tampered journal entry outside Heroic's storage.
        record = self.service.partials[key]
        self.service.partials[key] = {**record, "path": str(self.home), "inode": self.home.stat().st_ino,
                                      "device": self.home.stat().st_dev}
        self.assertIsNone(self.service.partial(key))
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue(self.home.is_dir())
        # A replacement folder with the same name.
        self.service.partials[key] = record
        folder.rename(self.base / "moved")
        folder.mkdir()
        self.assertIsNone(self.service.partial(key))
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((self.base / "moved/data.pak").exists())

    async def test_delete_rechecks_identity_and_registration_after_idle_probe(self):
        key = "nile:101"
        _, folder = await self.cancelled_partial(key)
        manifest = self.root / INSTALLED_MANIFESTS["nile"]

        async def register(*_):
            manifest.write_text(json.dumps([{"id": "101", "path": str(folder)}]))
            return set()

        self.idle.side_effect = register
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((folder / "data.pak").is_file())
        manifest.write_text("[]")

        async def replace(*_):
            folder.rename(self.base / "old")
            folder.mkdir()
            (folder / "mod.pak").touch()
            return set()

        self.idle.side_effect = replace
        self.assertIn("error", await self.service.delete_partial(key))
        self.assertTrue((folder / "mod.pak").is_file())
        self.assertTrue((self.base / "old/data.pak").is_file())
        self.assertIn(key, self.service.partials)

    async def test_delete_partial_download_is_refused_during_a_transfer(self):
        job, folder = await self.cancelled_partial("nile:101")

        async def slow(command):
            return await spawn([sys.executable, "-c", "import time; time.sleep(60)"])
        self.mock("spawn", slow)
        await self.start("legendary:101")
        self.assertEqual((await self.service.delete_partial("nile:101"))["error"], BUSY)
        self.assertIsNone(self.service.partial("legendary:101"))
        await self.service.cancel(self.service.job["id"])
        self.assertEqual(await self.service.delete_partial("nile:101"), {"ok": True})

    async def test_delete_partial_gog_download_also_removes_its_gogdl_records(self):
        key = "gog:101"
        tool = GOG(self.root, "101")
        support = tool.data / "gog-support/101"
        manifest = tool.data / "manifests/101"
        for directory, removed in (("My Game", True), ("Another Folder", False)):
            _, folder = await self.cancelled_partial(key)
            self.assertTrue(support.is_dir())
            self.assertEqual(len(os.getxattr(support, PARTIAL_MARKER)), 16)
            (support / "redist").write_text("x")
            manifest.write_text(json.dumps(dict(GOG_MANIFEST, installDirectory=directory)))
            self.service = Downloads(self.home, self.home / "plugin")
            self.addAsyncCleanup(self.service.close)
            self.assertEqual(await self.service.delete_partial(key), {"ok": True})
            self.assertFalse(folder.exists())
            self.assertFalse(support.exists())
            self.assertEqual(manifest.exists(), not removed, "a manifest for another folder stays")

    async def test_partial_cleanup_preserves_preexisting_and_replaced_gog_support(self):
        key = "gog:101"
        support = GOG(self.root, "101").data / "gog-support/101"
        for replacement in (False, True):
            if not replacement:
                support.mkdir(parents=True)
                (support / "keep").write_text("unrelated")
            _, folder = await self.cancelled_partial(key)
            if replacement:
                support.rename(support.with_name("old"))
                support.mkdir()
                (support / "keep").write_text("unrelated")
            self.assertEqual(await self.service.delete_partial(key), {"ok": True})
            self.assertFalse(folder.exists())
            self.assertEqual((support / "keep").read_text(), "unrelated")
            support.rename(support.with_name(f"kept-{replacement}"))

    async def test_partial_cleanup_rechecks_gog_support_registrations_after_idle_probe(self):
        key = "gog:101"
        _, folder = await self.cancelled_partial(key)
        support = GOG(self.root, "101").data / "gog-support/101"
        nested = support / "other"
        nested.mkdir(parents=True)
        (nested / "game.exe").touch()
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        self.assertIsNotNone(recovered.partial(key))

        async def register(*_):
            (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(
                json.dumps({"other": {"install_path": str(nested)}}))
            return set()

        self.idle.side_effect = register
        self.assertIn("error", await recovered.delete_partial(key))
        self.assertIsNone(recovered.partial(key))
        self.assertTrue((nested / "game.exe").is_file())
        self.assertTrue((folder / "data.pak").is_file())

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

    def steam_language(self, name):
        (self.home / ".steam").mkdir(exist_ok=True)
        (self.home / ".steam/registry.vdf").write_text(
            '"Registry"\n{\n\t"HKCU"\n\t{\n\t\t"Software"\n\t\t{\n\t\t\t"Valve"\n\t\t\t{\n'
            '\t\t\t\t"Steam"\n\t\t\t\t{\n\t\t\t\t\t"Apps"\n\t\t\t\t\t{\n'
            '\t\t\t\t\t\t"10"\t{ "language"\t"french" }\n\t\t\t\t\t}\n'
            f'\t\t\t\t\t"language"\t\t"{name}"\n\t\t\t\t}}\n\t\t\t}}\n\t\t}}\n\t}}\n}}\n')

    async def test_gog_language_follows_steam_then_the_dialog_choice(self):
        info = json.loads(self.info.return_value)
        del info["download_size"]
        info["languages"] = ["en-US", "de-DE", "fr-FR", "bad lang"]
        for language, megabytes in (("en-US", 8), ("de-DE", 9), ("fr-FR", 18)):
            info["size"][language] = {"disk_size": 2 * megabytes * MIB, "download_size": megabytes * MIB}
        info["dlcs"] = [{"id": "987"}, {"id": "988"}]
        self.info.return_value = json.dumps(info).encode()
        plan = await self.service.prepare("gog:101")
        self.assertEqual((plan["language"], plan["languages"]), ("en-US", ["en-US", "de-DE", "fr-FR"]))
        self.assertEqual(plan["dlcs"], 2)
        self.steam_language("german")
        plan = await self.service.prepare("gog:101")
        self.assertEqual(plan["language"], "de-DE")
        self.assertEqual(plan["download"], 79 * MIB)
        self.assertEqual((await self.service.prepare("gog:101", "pt-BR"))["language"], "de-DE")
        plan = await self.service.prepare("gog:101", "fr-FR")
        self.assertEqual((plan["language"], plan["download"]), ("fr-FR", 88 * MIB))

        async def runner(command):
            self.assertEqual(command[command.index("--lang") + 1], "fr-FR")
            return await spawn([sys.executable, "-c", "raise SystemExit(1)"])
        self.mock("spawn", runner)
        result = await self.service.start("gog:101", plan["token"], "card")
        self.assertIn("job", result)
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")

    async def test_gog_recovery_registers_the_language_that_was_downloaded(self):
        info = json.loads(self.info.return_value)
        info["languages"] = ["en-US", "fr-FR"]
        self.info.return_value = json.dumps(info).encode()
        tool = GOG(self.root, "101")
        manifest = tool.data / "manifests/101"

        async def runner(command):
            (self.base / "My Game/game.exe").touch()
            (self.base / "My Game/goggame-101.info").write_text('{"gameId":"101","buildId":"12345"}')
            manifest.write_text(json.dumps(dict(GOG_MANIFEST, HGLInstallLanguage="fr-FR")))
            tool.index.write_text('{"installed":[{"appName":"42"}]}')
            return await spawn([sys.executable, "-c", "pass"])

        self.mock("spawn", runner)
        plan = await self.service.prepare("gog:101", "fr-FR")
        await self.service.start("gog:101", plan["token"], "card")
        await self.service.task
        self.assertIn("library changed", self.service.job["message"])
        self.steam_language("english")
        plan = await self.service.prepare("gog:101", "en-US")
        self.assertTrue(plan["registerOnly"])
        self.assertEqual((plan["language"], plan["languages"]), ("fr-FR", []))
        await self.service.start("gog:101", plan["token"], "card")
        await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        row = json.loads(tool.index.read_text())["installed"][-1]
        self.assertEqual(row["language"], "fr-FR")

    async def test_dlc_notice_counts_owned_epic_dlc_only(self):
        info = json.loads(self.info.return_value)
        info["game"] = {"owned_dlc": [{"app_name": "dlc1"}, {"app_name": "dlc2"}]}
        self.info.return_value = json.dumps(info).encode()
        plan = await self.service.prepare("legendary:101")
        self.assertEqual((plan["dlcs"], plan["languages"]), (2, []))
        self.assertEqual((await self.service.prepare("nile:101"))["dlcs"], 0)
        info["game"] = {"owned_dlc": "not a list"}
        self.info.return_value = json.dumps(info).encode()
        self.assertEqual((await self.service.prepare("legendary:101"))["dlcs"], 0)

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

    def update_info(self, command):
        self.assertEqual(command[-5:], ["info", "101", "--platform", "Windows", "--json"])
        assets = (self.root / INSTALLED_MANIFESTS["legendary"]).with_name("assets.json")
        version = json.loads(assets.read_text())["Windows"][0]["build_version"]
        return json.dumps({"game": {"app_name": "101", "version": version},
                           "manifest": {"build_version": version, "build_id": "build-" + version}}).encode()

    def setup_update(self):
        folder = self.base / "Epic-101"
        folder.mkdir(parents=True)
        (folder / "game.exe").write_text("1.0")
        (folder / "data").write_text("1.0")
        manifest = self.root / INSTALLED_MANIFESTS["legendary"]
        manifest.write_text(json.dumps({"101": {"version": "1.0", "install_path": str(folder)}}))
        manifest.with_name("assets.json").write_text(json.dumps({
            "Windows": [{"app_name": "101", "build_version": "1.1"}],
        }))
        self.idle.return_value = set()
        self.info.side_effect = self.update_info
        return folder, manifest

    async def test_cancelled_update_stays_unplayable_until_verified_retry(self):
        key = "legendary:101"
        folder, manifest = self.setup_update()
        plan = await self.service.prepare_update(key)
        started = asyncio.Event()

        async def patch_one_file(command):
            (folder / "data").write_text("1.1")
            started.set()
            return await spawn([sys.executable, "-c", "import time; time.sleep(30)"])

        self.mock("spawn", patch_one_file)
        await self.service.start_update(key, plan["token"])
        await asyncio.wait_for(started.wait(), 5)
        # Even a crash before cancellation is recorded must leave a repair marker.
        on_disk = json.loads(self.service.journal.read_text())
        self.assertEqual(installation_state(self.cache, blocked=on_disk["blocked"])["repair"], [key])
        await self.service.cancel(plan["token"])
        self.assertEqual(self.service.job["status"], "cancelled")
        self.assertTrue(await self.service.dismiss(plan["token"]))
        row = json.loads(manifest.read_text())["101"]
        manifest.write_text(json.dumps({"101": {**row, "title": "Renamed"}}))
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        self.assertNotIn(key, installation_state(self.cache, blocked=recovered.blocked)["installed"])
        self.assertIn(key, installation_state(self.cache, include_empty=True)["installed"])
        self.assertIn("error", await recovered.prepare(key))
        with patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(self.home / "plugin/plugin.db")
            self.addCleanup(plugin._get_storage().close)
            game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
            self.assertFalse(game["installed"])
            self.assertTrue(game["needsRepair"])
            self.assertEqual(game["update"], "plugin")
            self.assertIn(key, (await plugin.installation_state())["repair"])

        async def finish(_):
            (folder / "game.exe").write_text("1.1")
            manifest.write_text(json.dumps({"101": {**row, "version": "1.1"}}))
            return 0

        with patch.object(recovered, "_download", side_effect=finish):
            retry = await recovered.prepare_update(key)
            await recovered.start_update(key, retry["token"])
            await recovered.task
        self.assertEqual(recovered.job["status"], "done")
        self.assertNotIn(key, json.loads(recovered.journal.read_text())["blocked"])
        self.assertIn(key, installation_state(self.cache, blocked=recovered.blocked)["installed"])

    async def test_live_update_manifest_must_match_confirmed_build_before_writes(self):
        key = "legendary:101"
        folder, manifest = self.setup_update()
        assets = manifest.with_name("assets.json")

        def fresh(command):
            assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.2"}]}))
            return self.update_info(command)

        self.info.side_effect = fresh
        plan = await self.service.prepare_update(key)
        self.assertEqual(plan["latest"], "1.2")
        # Run the actual Flatpak adapter with a disposable Legendary module.
        # Its downloader writes only if the adapter returns the CDN response.
        package = self.home / "legendary"
        package.mkdir()
        (package / "__init__.py").write_text('__version__ = "0.21.1"')
        (package / "cli.py").write_text("""
import os
from types import SimpleNamespace as Item
from pathlib import Path
class LegendaryCore:
    def get_installed_game(self, app, skip_sync):
        return Item(install_path=os.environ["FOLDER"], version="1.0", needs_verification=False, is_dlc=False)
    def get_cdn_manifest(self, *args, **kwargs):
        return (b"manifest",)
    def load_manifest(self, data):
        return Item(meta=Item(build_version=os.environ["VERSION"], build_id=os.environ["BUILD"]))
def main():
    LegendaryCore().get_cdn_manifest(Item(app_name="101"))
    (Path(os.environ["FOLDER"]) / "data").write_text("download started")
""")
        async def runner(cmd):
            args = cmd[cmd.index("-I"):]
            args[3] = str(self.home)
            return await spawn([sys.executable, *args])

        self.mock("spawn", runner)
        for version, build in [("1.3", "build-1.3"), ("1.2", "other-build"), ("1.2", "build-1.2")]:
            with patch.dict(os.environ, {"XDG_CACHE_HOME": str(self.home), "FOLDER": str(folder),
                                        "VERSION": version, "BUILD": build}):
                await self.service.start_update(key, plan["token"])
                await self.service.task
            if build == "build-1.2":
                self.assertEqual((folder / "data").read_text(), "download started")
            else:
                self.assertEqual(self.service.job["status"], "failed")
                self.assertIn("changed", self.service.job["message"])
                self.assertEqual((folder / "data").read_text(), "1.0")
                self.assertNotIn(key, self.service.blocked)
                plan = await self.service.prepare_update(key)

    async def test_external_update_retires_marker_before_a_later_move(self):
        key = "legendary:101"
        folder, manifest = self.setup_update()
        plan = await self.service.prepare_update(key)
        with patch.object(self.service, "_download", return_value=1):
            await self.service.start_update(key, plan["token"])
            await self.service.task
        self.assertIn(key, self.service.blocked)  # Unknown failure could have patched files.
        await self.service.dismiss(plan["token"])
        for file in folder.iterdir():
            file.write_text("1.1")
        row = {"version": "1.1", "install_path": str(folder)}
        manifest.write_text(json.dumps({"101": row}))
        with patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(self.home / "plugin/plugin.db")
            self.addCleanup(plugin._get_storage().close)
            self.assertIn(key, (await plugin.installation_state())["installed"])
            self.assertNotIn(key, json.loads(self.service.journal.read_text())["blocked"])
            moved = folder.rename(self.base / "Moved")
            manifest.write_text(json.dumps({"101": {**row, "install_path": str(moved)}}))
            self.assertIn(key, (await plugin.installation_state())["installed"])

    async def test_external_reinstall_requires_a_healthy_current_replacement(self):
        key = "legendary:101"
        folder, manifest = self.setup_update()
        info = folder.stat()
        self.service.blocked[key] = {"update": "1.0", "path": str(folder),
                                     "directory": [info.st_dev, info.st_ino]}
        self.service.save()
        folder.rename(self.base / "interrupted")
        folder.mkdir()
        row = {"version": "1.1", "install_path": str(folder)}
        with patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(self.home / "plugin/plugin.db")
            self.addCleanup(plugin._get_storage().close)
            manifest.write_text(json.dumps({"101": row}))
            self.assertIn(key, (await plugin.installation_state())["repair"])
            (folder / "game.exe").write_text("1.1")
            linked = self.base / "linked"
            linked.symlink_to(folder)
            for change in [{"needs_verification": True}, {"version": "1.0"}, {"version": "0.9"},
                           {"install_path": str(linked)}]:
                manifest.write_text(json.dumps({"101": {**row, **change}}))
                self.assertIn(key, (await plugin.installation_state())["repair"])
            manifest.write_text(json.dumps({"101": row}))
            game = next(g for g in (await plugin.library())["games"] if g["key"] == key)
            self.assertTrue(game["installed"])
            self.assertFalse(game["needsRepair"])
            self.assertNotIn(key, json.loads(self.service.journal.read_text())["blocked"])

    async def test_update_spawn_failure_restores_previous_state(self):
        key = "legendary:101"
        self.setup_update()
        self.mock("spawn", AsyncMock(side_effect=FileNotFoundError()))
        plan = await self.service.prepare_update(key)
        await self.service.start_update(key, plan["token"])
        await self.service.task
        self.assertEqual(self.service.job["status"], "failed")
        self.assertNotIn(key, json.loads(self.service.journal.read_text())["blocked"])

    async def test_update_adapter_distinguishes_preflight_from_possible_writes(self):
        key = "legendary:101"
        folder, _ = self.setup_update()
        package = self.home / "legendary"
        package.mkdir()
        (package / "__init__.py").write_text('__version__ = "0.21.1"')
        (package / "cli.py").write_text("""
import os
from types import SimpleNamespace
mode = os.environ["PHASE"]
class LegendaryCore:
    def prepare_download(self):
        if mode == "network":
            raise OSError()
        return None, SimpleNamespace(dl_size=0 if mode == "zero" else 10), None
    def check_installation_conditions(self):
        return SimpleNamespace(failures=["space"] if mode == "space" else [])
def main():
    if mode == "login":
        raise SystemExit(1)
    core = LegendaryCore()
    _, analysis, _ = core.prepare_download()
    if analysis.dl_size and core.check_installation_conditions().failures:
        raise SystemExit(1)
    raise SystemExit(1)  # An error once files may have changed.
""")
        async def runner(cmd):
            args = cmd[cmd.index("-I"):]
            args[3] = str(self.home)
            return await spawn([sys.executable, *args])

        self.mock("spawn", runner)
        for phase in ("login", "network", "space", "download", "login", "zero"):
            with self.subTest(phase=phase), patch.dict(os.environ, {
                "XDG_CACHE_HOME": str(self.home), "PHASE": phase,
            }):
                if phase == "zero":
                    self.service.blocked.clear()
                before = self.service.blocked.copy()
                plan = await self.service.prepare_update(key)
                await self.service.start_update(key, plan["token"])
                await self.service.task
                saved = json.loads(self.service.journal.read_text())["blocked"]
                if phase in ("download", "zero"):
                    self.assertIn(key, saved)
                else:
                    self.assertEqual(saved, before)
                self.assertEqual(self.service.job["status"], "failed")
        self.assertEqual((folder / "game.exe").read_text(), "1.0")

    async def test_same_mount_path_on_another_device_cannot_replace_partial(self):
        key = "legendary:101"
        _, folder = await self.cancelled_partial(key)
        original = self.service.partials[key].copy()
        other = {**self.storage, "id": "internal", "path": str(self.home / "other")}
        self.mock("drives", lambda _: [other, self.storage])
        plan = await self.service.prepare(key)
        ejected = self.base.rename(self.home / "ejected")
        self.base.mkdir(parents=True)
        real_stat = Path.stat

        def swapped(path, *args, **kwargs):
            result = real_stat(path, *args, **kwargs)
            if path == self.base:
                return os.stat_result((*result[:2], original["device"] + 1, *result[3:]))
            return result

        with patch.object(Path, "stat", swapped):
            self.assertEqual(self.service.queue_drives(key), [])
            self.service.queue = [{"id": "waiting", "key": "nile:101"}]
            self.assertIn("error", await self.service.queue_install(key, "internal"))
            self.service.queue.clear()
            for drive in ("card", "internal"):
                self.assertIn("error", await self.service.start(key, plan["token"], drive))
            self.assertFalse(folder.exists())
            self.assertEqual(json.loads(self.service.journal.read_text())["partials"][key], original)
        # Device numbers can be reused after an eject. The filesystem differs.
        with patch("os.statvfs") as statvfs:
            statvfs.return_value.f_fsid = original["filesystem"] + 1
            self.assertEqual(self.service.queue_drives(key), [])
            self.assertIn("error", await self.service.start(key, plan["token"], "internal"))
            self.assertNotIn(self.storage["id"], [d["id"] for d in (await self.service.prepare(key))["drives"]])
        self.base.rmdir()
        ejected.rename(self.base)
        self.assertEqual(self.service.partial(key)["path"], str(folder))
        (folder / "data.pak").unlink()
        folder.rmdir()
        self.assertEqual(self.service.queue_drives(key), [other, self.storage])

    async def test_legacy_partial_gains_filesystem_identity_on_retry(self):
        key = "legendary:101"
        _, folder = await self.cancelled_partial(key)
        self.service.partials[key].pop("filesystem")
        self.service.save()
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        self.assertEqual(recovered.partial(key)["path"], str(folder))
        plan = await recovered.prepare(key)
        self.assertIn("job", await recovered.start(key, plan["token"], "card"))
        await recovered.task
        self.assertEqual(recovered.partials[key]["filesystem"], os.statvfs(folder).f_fsid)

    async def test_queued_retry_preserves_original_partial_across_drives_and_reload(self):
        key = "legendary:101"
        _, folder = await self.cancelled_partial(key)
        other = {**self.storage, "id": "internal", "path": str(self.home / "other")}
        self.mock("drives", lambda _: [other, self.storage])
        self.mock("QUEUE_DELAY", 0)
        self.assertEqual(self.service.queue_drives(key), [self.storage])
        self.assertEqual(self.service.queue_drives("nile:101"), [other, self.storage])
        self.service.queue = [{"id": "waiting", "key": "nile:101"}]
        self.assertIn("error", await self.service.queue_install(key, "internal"))
        # A stale queue item must fail the final reservation too.
        self.service.queue = [{"id": "old", "key": key, "title": "Test", "drive": "internal"}]
        await self.service._advance_queue()
        self.assertIn("original drive", self.service.skipped[0]["reason"])
        self.assertFalse(Path(other["path"]).exists())
        recovered = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(recovered.close)
        self.assertEqual(recovered.partial(key)["path"], str(folder))
        self.assertTrue((folder / "data.pak").is_file())
        with patch("py_modules.downloads.drives", return_value=[other]):
            self.assertEqual(recovered.queue_drives(key), [])
        plan = await recovered.prepare(key)
        self.assertIn("error", await recovered.start(key, plan["token"], "internal"))
        self.assertIn("job", await recovered.start(key, plan["token"], "card"))
        await recovered.task
        self.assertEqual(recovered.partial(key)["path"], str(folder))

    async def test_epic_update_flow_and_safety_checks(self):
        self.info.side_effect = self.update_info
        folder = self.base / "Epic-101"
        folder.mkdir(parents=True)
        (folder / "game.exe").write_text("ok")
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(folder)},
        }))
        assets = self.root / "legendaryConfig/legendary/assets.json"
        assets.parent.mkdir(parents=True, exist_ok=True)
        assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.1"}]}))

        # Non-Epic games are handed off to Heroic.
        self.assertIn("Open Heroic", (await self.service.prepare_update("gog:101"))["error"])

        # Running game is refused.
        self.idle.return_value = {"legendary:101"}
        self.assertIn("Exit the game", (await self.service.prepare_update("legendary:101"))["error"])
        self.idle.return_value = set()

        # Shared DLC folder is refused.
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(folder)},
            "dlc": {"version": "1.0", "platform": "Windows", "install_path": str(folder), "is_dlc": True},
        }))
        self.assertIn("DLC", (await self.service.prepare_update("legendary:101"))["error"])

        # A folder registered through a link is handed off with an accurate reason.
        linked = self.home / "linked-drive"
        linked.symlink_to(self.base)
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(linked / "Epic-101")},
        }))
        error = (await self.service.prepare_update("legendary:101"))["error"]
        self.assertIn("linked folder", error)
        self.assertNotIn("not found", error)

        # Clean base-game update succeeds and never touches partials/blocked/kept.
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(folder)},
        }))
        plan = await self.service.prepare_update("legendary:101")
        self.assertEqual((plan["installed"], plan["latest"], plan["path"]), ("1.0", "1.1", str(folder)))
        commands = []

        async def runner(cmd):
            commands.append(cmd)
            (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
                "101": {"version": "1.1", "platform": "Windows", "install_path": str(folder)},
            }))
            return await spawn([sys.executable, "-u", "-c", "print('Progress: 50% ETA: 00:01:00', flush=True)"])

        self.mock("spawn", runner)
        started = await self.service.start_update("legendary:101", plan["token"])
        self.assertEqual(started["job"]["action"], "update")
        await self.service.task
        self.assertEqual(self.service.job["status"], "done")
        self.assertEqual(self.service.partials, {})
        self.assertEqual(self.service.blocked, {})
        self.assertEqual(self.service.kept, {})
        self.assertIn("update", commands[0])
        self.assertIn("--update-only", commands[0])
        self.assertIn("--skip-dlcs", commands[0])
        self.assertIn("--skip-sdl", commands[0])

    async def test_update_requires_the_confirmed_build_in_the_live_manifest(self):
        self.info.side_effect = self.update_info
        key = "legendary:101"
        folder = self.base / "Epic-101"
        folder.mkdir(parents=True)
        (folder / "game.exe").touch()
        manifest = self.root / INSTALLED_MANIFESTS["legendary"]
        assets = manifest.with_name("assets.json")
        initial = {"version": "1.0", "platform": "Windows", "install_path": str(folder)}
        manifest.write_text(json.dumps({"101": initial}))
        assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.1"}]}))
        self.idle.return_value = set()
        plan = await self.service.prepare_update(key)
        assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.2"}]}))
        with patch.object(self.service, "_download", new_callable=AsyncMock, return_value=0) as run:
            self.assertIn("error", await self.service.start_update(key, plan["token"]))
            run.assert_not_called()

        for result in ({}, {"version": "1.1"}, {"version": "1.2", "needs_verification": True}):
            with self.subTest(result=result):
                manifest.write_text(json.dumps({"101": initial}))
                plan = await self.service.prepare_update(key)

                async def noop(_):
                    manifest.write_text(json.dumps({"101": {**initial, **result}}))
                    return 0

                with patch.object(self.service, "_download", side_effect=noop):
                    self.assertIn("job", await self.service.start_update(key, plan["token"]))
                    await self.service.task
                self.assertEqual(self.service.job["status"], "failed")
                self.assertNotEqual(self.service.job["percent"], 100)
                if result.get("needs_verification"):
                    state = installation_state(self.cache, blocked=self.service.blocked)
                    self.assertNotIn(key, state["installed"])
                    self.assertEqual(state["repair"], [key])
                    self.assertIn(key, installation_state(self.cache, include_empty=True)["installed"])
                    self.assertIn("error", await self.service.prepare(key))
                    self.assertNotIn(key, available_updates(self.root))
                    recovered = Downloads(self.home, self.home / "plugin")
                    self.addAsyncCleanup(recovered.close)
                    game = next(g for g in snapshot(self.cache, blocked=recovered.blocked)["games"] if g["key"] == key)
                    self.assertFalse(game["installed"])
                    self.assertTrue(game["needsRepair"])
                    manifest.write_text(json.dumps({"101": {**initial, "version": "1.2"}}))
                    self.assertIn(key, installation_state(self.cache)["installed"])
                    self.assertEqual(installation_state(self.cache)["repair"], [])

    async def test_update_rechecks_registration_after_idle_probe(self):
        self.info.side_effect = self.update_info
        key = "legendary:101"
        folder = self.base / "Epic-101"
        other = self.base / "Moved"
        for path in (folder, other):
            path.mkdir(parents=True)
            (path / "game.exe").touch()
        manifest = self.root / INSTALLED_MANIFESTS["legendary"]
        assets = manifest.with_name("assets.json")
        assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.1"}]}))
        initial = {"version": "1.0", "platform": "Windows", "install_path": str(folder)}
        for change in ({"install_path": str(other)}, {"version": "0.9"}, {"needs_verification": True}):
            with self.subTest(change=change):
                manifest.write_text(json.dumps({"101": initial}))
                self.idle.side_effect = None
                plan = await self.service.prepare_update(key)

                async def change_during_probe(*_):
                    manifest.write_text(json.dumps({"101": {**initial, **change}}))
                    return set()

                self.idle.side_effect = change_during_probe
                with patch.object(self.service, "_download", return_value=0) as run:
                    result = await self.service.start_update(key, plan["token"])
                    if self.service.task:
                        await self.service.task
                    run.assert_not_called()
                    self.assertIn("error", result)

        # The journal write separates the start RPC from the runner task.
        self.idle.side_effect = None
        manifest.write_text(json.dumps({"101": initial}))
        plan = await self.service.prepare_update(key)
        with patch.object(self.service, "_download", return_value=0) as run:
            self.assertIn("job", await self.service.start_update(key, plan["token"]))
            assets.write_text(json.dumps({"Windows": [{"app_name": "101", "build_version": "1.2"}]}))
            await self.service.task
            run.assert_not_called()
            self.assertEqual(self.service.job["status"], "failed")

    async def test_update_refuses_folder_replacements_before_start_and_launch(self):
        self.info.side_effect = self.update_info
        key = "legendary:101"
        manifest = self.root / INSTALLED_MANIFESTS["legendary"]
        manifest.with_name("assets.json").write_text(json.dumps({
            "Windows": [{"app_name": "101", "build_version": "1.1"}],
        }))
        self.idle.return_value = set()
        for stage in ("before confirmation", "before launch", "linked before launch"):
            with self.subTest(stage=stage), patch.object(self.service, "_download", return_value=0) as run:
                folder = self.base / stage / "Epic-101"
                original = folder.with_name("original")
                folder.mkdir(parents=True)
                (folder / "game.exe").touch()
                manifest.write_text(json.dumps({"101": {"version": "1.0", "install_path": str(folder)}}))
                plan = await self.service.prepare_update(key)
                if stage != "before confirmation":
                    self.assertIn("job", await self.service.start_update(key, plan["token"]))
                folder.rename(original)
                if stage == "linked before launch":
                    folder.symlink_to(original)
                else:
                    folder.mkdir()
                    (folder / "unrelated").touch()
                if stage == "before confirmation":
                    result = await self.service.start_update(key, plan["token"])
                    if self.service.busy:
                        await self.service.task
                    self.assertIn("error", result)
                else:
                    await self.service.task
                    self.assertEqual(self.service.job["status"], "failed")
                run.assert_not_called()

    async def test_interrupted_update_recovers_without_blocking(self):
        folder = self.base / "Epic-101"
        folder.mkdir(parents=True)
        (folder / "game.exe").write_text("ok")
        (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
            "101": {"version": "1.0", "platform": "Windows", "install_path": str(folder)},
        }))
        self.service.job = {"id": "u1", "key": "legendary:101", "action": "update", "status": "running"}
        self.service.save()
        restarted = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(restarted.close)
        self.assertEqual(restarted.job["status"], "interrupted")
        self.assertIn("Update interrupted", restarted.job["message"])
        self.assertEqual(restarted.blocked, {})

    async def test_last_queued_game_stays_visible_and_removable_during_preparation(self):
        service = self.service
        service.job = {"id": "old", "status": "done", "key": "legendary:101"}
        self.mock("QUEUE_DELAY", 0)
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        for remove in (True, False):
            item = {"id": "new", "key": "nile:101", "title": "Test", "drive": "card"}
            service.queue = [item]
            entered, release = asyncio.Event(), asyncio.Event()

            async def slow_info(_):
                entered.set()
                await release.wait()
                return self.info.return_value

            self.info.side_effect = slow_info
            service._schedule_queue()
            await asyncio.wait_for(entered.wait(), 5)
            state = service.queue_status()
            self.assertEqual(state["queue"], [item])
            self.assertEqual(state["job"]["id"], "old")
            if remove:
                service.remove_queued("new")
            release.set()
            await service._queue_task
            self.assertEqual(service.queue_status()["queue"], [])
            self.assertEqual(service.skipped, [])
            if remove:
                self.assertIsNone(service.task)
                self.assertFalse(self.base.exists())
            else:
                self.assertEqual(service.queue_status()["job"]["key"], item["key"])
                await service.task

    async def test_queue_accepts_games_while_handing_over_to_the_next_download(self):
        service = self.service
        service.job = {"id": "old", "status": "done", "key": "legendary:101"}
        self.mock("QUEUE_DELAY", 0)
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        service.queue = [{"id": "next", "key": "nile:101", "title": "Test", "drive": "card"}]
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow_info(_):
            entered.set()
            await release.wait()
            return self.info.return_value

        self.info.side_effect = slow_info
        service._schedule_queue()
        await asyncio.wait_for(entered.wait(), 5)
        self.assertFalse(service.busy)
        added = await service.queue_install("gog:101", "card")
        self.assertIn("item", added)
        self.assertEqual([item["key"] for item in added["queue"]], ["nile:101", "gog:101"])
        release.set()
        await service._queue_task
        self.assertEqual(service.job["key"], "nile:101")
        await service.task

    async def test_shutdown_during_queue_reservation_allows_retry_after_reload(self):
        key = "nile:101"
        self.mock("QUEUE_DELAY", 0)
        self.service.queue = [{"id": "queued", "key": key, "drive": "card"}]
        reserved, release = threading.Event(), threading.Event()
        reserve = self.service._reserve

        def pause_after_creation(*args):
            result = reserve(*args)
            reserved.set()
            release.wait(5)
            return result

        with patch.object(self.service, "_reserve", side_effect=pause_after_creation):
            self.service._schedule_queue()
            self.assertTrue(await asyncio.to_thread(reserved.wait, 5))
            closing = asyncio.create_task(self.service.close())
            await asyncio.sleep(0)  # Let close request cancellation while the worker owns the folder.
            release.set()
            await asyncio.wait_for(closing, 5)
        self.assertIsNone(self.service.task)
        self.assertFalse((self.base / "Amazon-101").exists())
        self.service = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(self.service.close)
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        await self.start(key)
        await self.service.task

    async def test_concurrent_additions_cannot_queue_a_game_twice_or_exceed_capacity(self):
        service = self.service
        done = asyncio.Event()
        service.task = asyncio.create_task(done.wait())
        service.job = {"id": "old", "status": "running", "key": "legendary:101"}
        try:
            for key, message in (("nile:101", "already in"), ("gog:101", "full")):
                barrier = threading.Barrier(2, timeout=5)

                def together(_):
                    barrier.wait()
                    return [self.storage]

                self.mock("drives", together)
                with patch("py_modules.downloads.MAX_QUEUE", 1):
                    results = await asyncio.gather(service.queue_install("nile:101", "card"),
                                                   service.queue_install(key, "card"))
                self.assertEqual(len(service.queue), 1)
                self.assertEqual(sum("item" in r for r in results), 1)
                self.assertIn(message, next(r["error"] for r in results if "error" in r))
                service.remove_queued(service.queue[0]["id"])
        finally:
            done.set()
            await service.task

    async def test_queue_request_that_finishes_validation_after_transfer_still_starts(self):
        service = self.service
        done = asyncio.Event()
        service.task = asyncio.create_task(done.wait())
        service.job = {"id": "old", "status": "running", "key": "legendary:101"}
        entered, release = threading.Event(), threading.Event()

        def slow_drives(_):
            entered.set()
            release.wait(5)
            return [self.storage]

        self.mock("QUEUE_DELAY", 0)
        self.mock("drives", slow_drives)
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        pending = asyncio.create_task(service.queue_install("nile:101", "card"))
        self.assertTrue(await asyncio.to_thread(entered.wait, 5))
        done.set()
        await service.task
        service.job["status"] = "done"
        service._schedule_queue()
        release.set()
        self.assertIn("item", await pending)
        self.assertIsNotNone(service._queue_task)
        await service._queue_task
        self.assertEqual(service.job["key"], "nile:101")
        await service.task

    async def test_download_queue_advances_revalidates_and_skips_bad_items(self):
        (self.cache / "legendary_library.json").write_text(json.dumps({"library": [
            {"title": "One", "app_name": "101"},
            {"title": "Two", "app_name": "102"},
            {"title": "Three", "app_name": "103"},
        ]}))
        # Idle queue request is refused.
        self.assertIn("Nothing is downloading", (await self.service.queue_install("legendary:102", "card"))["error"])

        gate = asyncio.Event()
        ran = []

        async def runner(cmd):
            ran.append(cmd)
            app_id = cmd[cmd.index("install") + 1]
            folder = self.base / f"Epic-{app_id}"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "game.bin").write_text("ok")
            manifest = self.root / INSTALLED_MANIFESTS["legendary"]
            data = json.loads(manifest.read_text())
            data[app_id] = {"install_path": str(folder)}
            manifest.write_text(json.dumps(data))
            if app_id == "101":
                await gate.wait()
            return await spawn([sys.executable, "-c", "pass"])

        self.mock("spawn", runner)
        with patch("py_modules.downloads.QUEUE_DELAY", 0):
            await self.start("legendary:101")
            # Duplicate active game and unknown drive are refused.
            self.assertIn("already downloading", (await self.service.queue_install("legendary:101", "card"))["error"])
            self.assertIn("Storage changed", (await self.service.queue_install("legendary:102", "missing"))["error"])
            added_two = await self.service.queue_install("legendary:102", "card")
            added_three = await self.service.queue_install("legendary:103", "card")
            self.assertEqual(len(added_three["queue"]), 2)
            # Duplicate queued game is refused.
            self.assertIn("already in the download queue", (await self.service.queue_install("legendary:102", "card"))["error"])
            # Mark 102 as already installed before it reaches the front -> must be skipped!
            (self.root / INSTALLED_MANIFESTS["legendary"]).write_text(json.dumps({
                "102": {"install_path": str(self.base / "Epic-102")},
            }))
            gate.set()
            await self.service.task
            await self.service._queue_task
            if self.service.task:
                await self.service.task
            status = self.service.queue_status()
            self.assertEqual(status["queue"], [])
            self.assertEqual(len(status["skipped"]), 1)
            self.assertEqual(status["skipped"][0]["key"], "legendary:102")
            self.assertEqual(self.service.job["key"], "legendary:103")
            self.assertEqual(self.service.job["status"], "done")
            self.assertEqual(self.service.clear_skipped()["skipped"], [])
            self.assertIsNotNone(added_two["item"]["id"])
