import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from py_modules.downloads import Downloads, spawn
from py_modules.heroic import FLATPAK_CACHE, INSTALLED_MANIFESTS, installation_state
from py_modules.installers import GOG, MIB, atomic_json


class UninstallTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.cache = self.home / FLATPAK_CACHE
        self.root = self.cache.parent
        self.base = self.home / "Games/Heroic"
        self.cache.mkdir(parents=True)
        self.base.mkdir(parents=True)
        for runner, file in INSTALLED_MANIFESTS.items():
            (self.root / file).parent.mkdir(parents=True)
            field = "games" if runner == "gog" else "library"
            (self.cache / f"{runner}_library.json").write_text(json.dumps({
                field: [{"title": "Test", "app_name": "101"},
                        {"title": "External", "app_name": "102", "isEAManaged": True}]}))
        self.gogdl = self.root / "gogdlConfig/heroic_gogdl"
        (self.gogdl / "manifests").mkdir(parents=True)
        self.folders = {}
        for runner, name in (("legendary", "Epic-101"), ("nile", "Amazon-101"), ("gog", "My Game")):
            folder = self.folders[runner] = self.base / name
            (folder / "data").mkdir(parents=True)
            (folder / "data/game.pak").write_text("game")
        (self.folders["gog"] / "goggame-101.info").write_text("{}")
        (self.gogdl / "manifests/101").write_text("{}")
        self.write("legendary", {"101": {"install_path": str(self.folders["legendary"])},
                                 "200": {"install_path": str(self.base / "Other Epic")}})
        self.write("nile", [{"id": "101", "path": str(self.folders["nile"])},
                            {"id": "200", "path": str(self.base / "Other Amazon")}])
        self.write("gog", {"extra": True, "installed": [
            {"appName": "101", "install_path": str(self.folders["gog"])},
            {"appName": "200", "install_path": str(self.base / "Other GOG")}]})
        self.service = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(self.service.close)
        self.idle = self.mock("require_idle", AsyncMock(return_value=set()))
        self.mock("drives", lambda _: [{"name": "Test", "path": str(self.base), "id": "card", "free": 900 * MIB}])
        self.commands = []

    def mock(self, name, value):
        obj = patch(f"py_modules.downloads.{name}", value)
        self.addCleanup(obj.stop)
        return obj.start()

    def write(self, runner, value):
        (self.root / INSTALLED_MANIFESTS[runner]).write_text(json.dumps(value))

    def read(self, runner):
        return json.loads((self.root / INSTALLED_MANIFESTS[runner]).read_text())

    def store_tool(self, runner, *, files=True, listed=True, script="pass"):
        """Stand in for Legendary and Nile without touching a real installation."""
        async def run(command):
            self.commands.append(command)
            if files:
                (self.folders[runner] / "data/game.pak").unlink()
                (self.folders[runner] / "data").rmdir()
                if not any(self.folders[runner].iterdir()):
                    self.folders[runner].rmdir()
            if listed:
                data = self.read(runner)
                self.write(runner, [r for r in data if r["id"] != "101"] if runner == "nile"
                           else {k: v for k, v in data.items() if k != "101"})
            return await spawn([sys.executable, "-c", script])
        self.mock("spawn", run)

    def installed(self):
        return installation_state(self.cache, blocked=self.service.blocked)["installed"]

    async def uninstall(self, key):
        plan = await self.service.prepare_uninstall(key)
        self.assertNotIn("error", plan)
        result = await self.service.start_uninstall(key, plan["token"])
        self.assertIn("job", result)
        await self.service.task
        return self.service.job

    async def refused(self, key, text):
        result = await self.service.prepare_uninstall(key)
        self.assertIn(text, result.get("error", ""))
        self.assertIsNone(self.service.task)

    async def test_store_tools_remove_only_the_requested_game(self):
        for runner, args in (("legendary", ["-y", "uninstall", "101"]), ("nile", ["uninstall", "101"])):
            with self.subTest(runner=runner):
                self.store_tool(runner)
                key = f"{runner}:101"
                plan = await self.service.prepare_uninstall(key)
                self.assertEqual((plan["path"], plan["missing"]), (str(self.folders[runner]), False))
                self.assertIn(key, self.installed())
                job = await self.uninstall(key)
                self.assertEqual((job["status"], job["message"], job["action"]), ("done", "Uninstalled.", "uninstall"))
                self.assertEqual(self.commands[-1][-len(args):], args)
                self.assertNotIn(key, self.installed())
                self.assertIn(f"{runner}:200", self.installed())
                self.assertTrue(await self.service.dismiss(job["id"]))

    async def test_exit_code_never_decides_the_result(self):
        self.store_tool("nile", files=False, listed=False)
        self.assertEqual((await self.uninstall("nile:101"))["status"], "failed")
        self.assertIn("nile:101", self.installed())
        self.store_tool("legendary", script="raise SystemExit(1)")
        self.assertEqual((await self.uninstall("legendary:101"))["status"], "done")

    async def test_kept_files_do_not_block_a_reinstall(self):
        folder = self.folders["legendary"]
        (folder / "mod.pak").write_text("mod")
        self.store_tool("legendary")
        job = await self.uninstall("legendary:101")
        self.assertEqual(job["status"], "done")
        self.assertIn(str(folder), job["message"])
        self.service = Downloads(self.home, self.home / "plugin")
        self.addAsyncCleanup(self.service.close)
        self.mock("capture", AsyncMock(return_value=json.dumps(
            {"manifest": {"disk_size": 100 * MIB, "download_size": 80 * MIB}}).encode()))
        self.mock("spawn", lambda _: spawn([sys.executable, "-c", "pass"]))
        plan = await self.service.prepare("legendary:101")
        self.assertIsNone(plan["previous"], "leftovers are not a partial download")
        self.assertEqual(plan["drives"][0]["spaceNeeded"], 100 * MIB)
        self.assertIn("job", await self.service.start("legendary:101", plan["token"], "card"))
        await self.service.task
        self.assertTrue((folder / "mod.pak").exists())
        # The runner exited without re-registering the game. The failed retry
        # must never turn leftovers into a disposable partial, even after reload.
        self.assertEqual(self.service.job["status"], "failed")
        for service in (self.service, Downloads(self.home, self.home / "plugin")):
            self.assertIsNone(service.partial("legendary:101"))
            self.assertIn("error", await service.delete_partial("legendary:101"))
            self.assertTrue((folder / "mod.pak").exists())
            self.assertIsNone((await service.prepare("legendary:101"))["previous"])

    async def test_gog_removes_folder_manifest_and_only_its_own_row(self):
        support = self.gogdl / "gog-support/101"
        support.mkdir(parents=True)
        outside = self.home / "saves"
        outside.mkdir()
        (outside / "save.dat").touch()
        (self.folders["gog"] / "link").symlink_to(outside)
        before = self.read("gog")
        job = await self.uninstall("gog:101")
        self.assertEqual((job["status"], job["message"]), ("done", "Uninstalled."))
        self.assertFalse(self.folders["gog"].exists())
        self.assertFalse((self.gogdl / "manifests/101").exists())
        self.assertFalse(support.exists())
        self.assertTrue((outside / "save.dat").exists())
        self.assertEqual(self.read("gog"), {"extra": True, "installed": before["installed"][1:]})
        self.assertEqual(json.loads((self.home / "plugin/gog-installed.backup.json").read_text()), before)

    async def test_gog_refuses_folders_that_could_hold_anything_else(self):
        folder = self.folders["gog"]
        marker = folder / "goggame-101.info"
        marker.unlink()
        await self.refused("gog:101", "Could not identify")
        marker.touch()
        rows = self.read("legendary")
        self.write("legendary", {**rows, "300": {"install_path": str(folder / "Nested")}})
        await self.refused("gog:101", "other files")
        self.write("legendary", rows)
        real = self.base / "Real"
        folder.rename(real)
        folder.symlink_to(real)
        await self.refused("gog:101", "other files")
        for path in (self.home, self.home.parent, self.base, self.base.parent):
            self.write("gog", {"installed": [{"appName": "101", "install_path": str(path)}]})
            if path != self.home.parent:
                (path / "goggame-101.info").touch()
            await self.refused("gog:101", "other files")
        self.write("gog", {"installed": [{"appName": "101", "install_path": "relative"}]})
        await self.refused("gog:101", "Could not find")
        self.assertTrue((real / "data/game.pak").exists())

    async def test_interrupted_gog_removal_can_be_retried(self):
        with patch.object(Path, "rmdir", side_effect=PermissionError):
            job = await self.uninstall("gog:101")
        self.assertEqual(job["status"], "failed")
        self.assertIn("gog:101", self.installed())
        self.assertEqual((await self.uninstall("gog:101"))["status"], "done")
        self.assertNotIn("gog:101", self.installed())

    async def test_gog_uninstall_checks_support_and_game_mounts_before_deleting(self):
        folder = self.folders["gog"]
        support = self.gogdl / "gog-support/101"
        support.mkdir(parents=True)
        (support / "keep").touch()
        with patch("py_modules.installers.check_mounts", side_effect=OSError("unreadable")) as check:
            self.assertIn("error", await self.service.prepare_uninstall("gog:101"))
            check.assert_called_with(folder, support)
        self.assertTrue((support / "keep").is_file())
        self.assertTrue((folder / "data/game.pak").is_file())
        self.assertIn("gog:101", self.installed())

    async def test_gog_keeps_rows_heroic_writes_during_removal(self):
        tool = GOG(self.root, "101")
        calls = []
        def save(path, value, **kwargs):
            if path == tool.index and not calls:
                calls.append(1)
                data = self.read("gog")
                data["installed"].append({"appName": "300"})
                self.write("gog", data)
            return atomic_json(path, value, **kwargs)
        backup = self.home / "backup.json"
        with patch("py_modules.installers.atomic_json", side_effect=save):
            tool.remove(self.folders["gog"], backup)
        self.assertEqual([r["appName"] for r in self.read("gog")["installed"]], ["200", "300"])

    async def test_unplugged_drive_is_refused_but_a_deleted_folder_is_cleaned_up(self):
        drive = self.home / "drive"
        for runner, row in (("legendary", {"101": {"install_path": str(drive / "legendary")}}),
                            ("nile", [{"id": "101", "path": str(drive / "nile")}]),
                            ("gog", {"installed": [{"appName": "101", "install_path": str(drive / "gog")}]})):
            self.write(runner, row)
            await self.refused(f"{runner}:101", "Reconnect")
            drive.mkdir()  # An empty mount point.
            await self.refused(f"{runner}:101", "Reconnect")
            (drive / "Another Game").mkdir()
            self.assertTrue((await self.service.prepare_uninstall(f"{runner}:101"))["missing"])
            shutil.rmtree(drive)
        (drive / "Another Game").mkdir(parents=True)
        self.assertEqual((await self.uninstall("gog:101"))["status"], "done")

    async def test_running_game_queue_external_and_unknown_games_are_refused(self):
        self.idle.return_value = {"nile:101"}
        await self.refused("nile:101", "Exit the game")
        self.assertIn("token", await self.service.prepare_uninstall("gog:101"))
        self.idle.return_value = set()
        await self.refused("nile:999", "Library changed")
        self.write("legendary", {"102": {"install_path": str(self.base)}})
        await self.refused("legendary:102", "another launcher")
        await self.refused("legendary:101", "Library changed")
        (self.root / "store").mkdir()
        (self.root / "store/download-manager.json").write_text('{"queue": [{"type": "update"}]}')
        await self.refused("nile:101", "queue")

    async def test_start_rechecks_what_was_confirmed(self):
        plan = await self.service.prepare_uninstall("gog:101")
        for key, token in (("nile:101", plan["token"]), ("gog:101", "stale")):
            self.assertIn("expired", (await self.service.start_uninstall(key, token))["error"])
        self.idle.return_value = {"gog:101"}
        self.assertIn("Exit", (await self.service.start_uninstall("gog:101", plan["token"]))["error"])
        self.idle.return_value = set()
        moved = self.base / "Moved"
        self.folders["gog"].rename(moved)
        self.write("gog", {"installed": [{"appName": "101", "install_path": str(moved)}]})
        self.assertIn("folder changed", (await self.service.start_uninstall("gog:101", plan["token"]))["error"])
        plan = await self.service.prepare_uninstall("gog:101")
        with patch.object(self.service, "save", side_effect=OSError("disk full")):
            self.assertIn("error", await self.service.start_uninstall("gog:101", plan["token"]))
        self.assertIsNone(self.service.job)
        self.assertTrue((moved / "data/game.pak").exists())

    async def test_one_operation_at_a_time_and_no_cancelling_halfway(self):
        self.store_tool("nile", script="import time; time.sleep(0.5)")
        plan = await self.service.prepare_uninstall("nile:101")
        job = (await self.service.start_uninstall("nile:101", plan["token"]))["job"]
        self.assertEqual((await self.service.cancel(job["id"]))["status"], "running")
        self.assertIn("in progress", (await self.service.prepare("legendary:101"))["error"])
        self.assertIn("in progress", (await self.service.prepare_uninstall("gog:101"))["error"])
        await self.service.close()
        self.assertEqual(self.service.job["status"], "done", "unloading lets a short uninstall finish")

    async def test_restart_reports_only_an_unfinished_uninstall(self):
        self.service.job = {"id": "job", "key": "nile:101", "action": "uninstall", "status": "running", "path": "x"}
        self.service.save()
        for _ in range(2):
            recovered = Downloads(self.home, self.home / "plugin")
            self.assertEqual(recovered.job["status"], "interrupted")
            self.assertIn("Uninstall", recovered.job["message"])
            self.assertEqual(recovered.blocked, {})
        self.write("nile", [])
        self.assertIsNone(Downloads(self.home, self.home / "plugin").job)


if __name__ == "__main__":
    unittest.main()
