"""One background transfer at a time, independent of Steam's page lifetime."""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
import signal
import stat
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .heroic import (
    FLATPAK_CACHE, INSTALLED_MANIFESTS, INSTALL_IN_PROGRESS, UNREADABLE_REGISTRATION,
    _read_regular_json, failed_registration, installation_state, snapshot,
)
from .installers import APP, GOG, MIB, RUNNERS, InstallError, atomic_json, progress


def drives(home: Path):
    """Only offer Heroic's standard Flatpak grants, never a path supplied by the UI."""
    roots = [home]
    for parent in [Path("/run/media") / home.name, Path("/run/media")]:
        try:
            roots.extend(p for p in parent.iterdir() if p.is_mount() and p.is_dir())
        except OSError:
            continue
    for root in roots:
        base = root / "Games/Heroic"
        try:
            probe = next(p for p in (base, base.parent, root) if p.exists())
            if base.resolve() != base or not probe.is_dir() or not os.access(probe, os.W_OK):
                continue
            yield {
                "id": f"{root.stat().st_dev}:{root.name}",
                "name": "Internal storage" if root == home else root.name,
                "path": str(base),
                "free": shutil.disk_usage(probe).free,
            }
        except (OSError, RuntimeError):
            continue


def validate_game(cache: Path, key: str, blocked: dict | None = None):
    runner, _, app_id = key.partition(":")
    if not cache.is_dir() or cache.resolve() != cache or runner not in RUNNERS:
        raise InstallError("Background installation requires the Heroic Flatpak.")
    game = next((g for g in snapshot(cache, blocked=blocked)["games"] if g["key"] == key), None)
    if not game or game["installed"]:
        raise InstallError("Library changed. Refresh before installing.")
    if game["externalInstaller"]:
        raise InstallError("This title needs another launcher. Use Heroic to install it.")
    # A stale entry isn't playable, but the runner can still reuse its path.
    state = installation_state(cache, include_empty=True)
    if key in state["installed"]:
        raise InstallError("An installation is already registered. Check or repair it in Heroic.")
    try:
        manager, _ = _read_regular_json(cache.parent / "store/download-manager.json")
    except FileNotFoundError:
        manager = {}
    if not isinstance(manager, dict) or manager.get("queue", []) != []:
        raise InstallError("Check Heroic’s download queue before starting another installation.")
    if runner not in state["runners"] and (cache.parent / INSTALLED_MANIFESTS[runner]).exists():
        raise InstallError("Could not verify Heroic’s installed games. Refresh Heroic first.")
    tool = RUNNERS[runner](cache.parent, app_id)
    tool.check()
    return game, tool


def folder_identity(folder: Path):
    stat = folder.stat()
    return {"path": str(folder), "device": stat.st_dev, "inode": stat.st_ino}


def remaining_space(folder: Path, previous: dict, disk: int) -> int:
    """Estimate additional storage only for this game's recorded partial folder."""
    if previous.get("path") != str(folder):
        return disk
    try:
        if folder.resolve() != folder or folder_identity(folder) != previous:
            return disk
        remaining = disk
        for _, dirs, files, fd in os.fwalk(folder, follow_symlinks=False):
            if os.fstat(fd).st_dev != previous["device"]:
                dirs.clear()
                continue
            for name in files:
                if name == ".gogdl-resume":
                    continue
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                        and info.st_dev == previous["device"]):
                    # Sparse files may reserve a large logical size before download.
                    remaining -= min(info.st_size, info.st_blocks * 512)
                    if remaining <= 0:
                        return 0
        return remaining
    except (OSError, RuntimeError):
        return disk


async def stop_process(proc):
    if not proc or proc.returncode is not None:
        return
    # Only signal the session we spawned, never other instances of Heroic.
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(proc.wait(), timeout=3)
            return
        except asyncio.TimeoutError:
            continue


async def spawn(command, *, capture=False):
    env = os.environ.copy()
    env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={env['XDG_RUNTIME_DIR']}/bus")
    return await asyncio.create_subprocess_exec(
        *command, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL if capture else asyncio.subprocess.STDOUT,
        start_new_session=True, env=env,
    )


async def capture(command, timeout=30):
    proc = await spawn(command, capture=True)
    try:
        output, _ = await asyncio.wait_for(proc.communicate(), timeout)
        if proc.returncode:
            raise InstallError("Could not contact the store. Check your network and sign-in in Heroic.")
        return output
    finally:
        await stop_process(proc)


def _flatpak_command(wrapper: str, child: str):
    """Inspect the sandbox entry point, not every process launched by Proton."""
    for pid in (wrapper, child):
        proc = Path("/proc", pid)
        try:
            argv = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
            if not argv[0]:  # A zombie waiting to be reaped.
                continue
            if argv[0].split(b"/")[-1] != b"bwrap" or b"--" not in argv:
                return [], False
            command = [os.fsdecode(arg) for arg in argv[argv.index(b"--") + 1:]]
            # A game can spawn additional sandboxes under the same Flatpak ID.
            # Only the outer wrapper's parent identifies a portal launch.
            portal = False
            if pid == wrapper:
                ppid = (proc / "stat").read_text().rsplit(")", 1)[1].split()[1]
                try:
                    portal = Path("/proc", ppid, "comm").read_text().strip() == "flatpak-portal"
                except (FileNotFoundError, ProcessLookupError):
                    pass
            return command, portal
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, IndexError):
            return [], False
    return None


def _launched_game(args: list[str]) -> str | None:
    if "--no-gui" not in args:
        return None
    urls = [arg for arg in args if arg.startswith("heroic://")]
    if len(urls) != 1 or not urls[0].startswith("heroic://launch?"):
        return None
    query = parse_qs(urlsplit(urls[0]).query)
    runner, app_id = query.get("runner", []), query.get("appName", [])
    if len(runner) == len(app_id) == 1:
        return f"{runner[0]}:{app_id[0]}"
    return None


async def require_idle(cache: Path, blocked: dict | None = None):
    if os.getuid() == 0:
        raise InstallError("Background installs require Decky to run this plugin as your desktop user.")
    # Flatpak retains the rows for recently exited probes even after both
    # processes are gone. Do not confuse those with a live Heroic window.
    rows = await capture(["flatpak", "ps", "--columns=application,pid,child-pid"], 5)
    playing = set()
    helpers = False
    unknown = "Could not identify a Heroic process. Exit the Heroic game or launcher and retry."
    for line in rows.splitlines():
        fields = line.decode(errors="replace").split()
        if fields[:1] != [APP]:
            continue
        if len(fields) != 3 or not all(pid.isdecimal() for pid in fields[1:]):
            raise InstallError(unknown)
        instance = _flatpak_command(fields[1], fields[2])
        if instance is None:
            continue
        command, portal = instance
        if not command:
            raise InstallError(unknown)
        name = Path(command[0]).name
        if name in ("heroic-run", "heroic") and not any(arg.startswith("--type=") for arg in command):
            game = _launched_game(command[1:])
            if not game:
                raise InstallError("Close the Heroic launcher, including its tray window, then retry.")
            playing.add(game)
        elif name in ("legendary", "gogdl", "nile"):
            raise InstallError("A Heroic store tool is busy. Wait for it to finish, then retry.")
        elif portal:
            helpers = True
        else:
            raise InstallError(unknown)
    if helpers and not playing:
        raise InstallError(unknown)
    if playing:
        # --no-gui can still open the installer for an uninstalled title.
        state = await asyncio.to_thread(installation_state, cache, blocked=blocked)
        if not playing.issubset(state["installed"]) or state["queued"]:
            raise InstallError("Check the running Heroic game and its download queue, then retry.")


class Downloads:
    def __init__(self, home: Path, settings: Path):
        self.home = home.resolve()
        self.cache = self.home / FLATPAK_CACHE
        self.journal = settings.resolve() / "downloads.json"
        self.lock = asyncio.Lock()
        self.plan = None
        self.proc = self.task = self.job = None
        self.partials = {}
        self.blocked = {}
        self.closed = False
        try:
            saved, _ = _read_regular_json(self.journal)
            if isinstance(saved, dict) and isinstance(saved.get("partials"), dict):
                self.partials = saved["partials"]
                if isinstance(saved.get("blocked"), dict):
                    self.blocked = saved["blocked"]
                job = saved.get("job")
                if isinstance(job, dict) and job.get("status") in ("running", "cancelling", "interrupted"):
                    key = job.get("key")
                    if not isinstance(key, str) or not isinstance(job.get("id"), str):
                        return
                    interrupted = job["status"] != "interrupted"
                    if interrupted and key.startswith(("legendary:", "nile:")) and key in self.partials:
                        self._record_failure(key)
                    if key not in installation_state(self.cache, blocked=self.blocked)["installed"]:
                        self.job = dict(job, status="interrupted", speed=0, eta="",
                                        message="Download interrupted. Retry on the same drive to reuse partial files.")
                    if interrupted:
                        # Keep the original failure fingerprint across restarts, even after a repair.
                        self.save()
        except (OSError, ValueError, RecursionError):
            pass

    def save(self):
        self.journal.parent.mkdir(parents=True, exist_ok=True)
        atomic_json(self.journal, {"job": self.job, "partials": self.partials, "blocked": self.blocked})

    def _record_failure(self, key):
        fingerprint = failed_registration(self.cache, key)
        if fingerprint == UNREADABLE_REGISTRATION:
            # Retry a transient read before giving up on a per-game fingerprint.
            fingerprint = failed_registration(self.cache, key)
        if fingerprint is None:
            self.blocked.pop(key, None)
        else:
            self.blocked[key] = fingerprint

    async def dismiss(self, token):
        async with self.lock:
            if not self.job or self.job["id"] != token or self.job["status"] in ("running", "cancelling"):
                return False
            if self.busy:
                await self.task  # The transfer may still be recording a failed registration.
            previous, self.job = self.job, None
            try:
                self.save()
            except (OSError, ValueError):
                self.job = previous
                return False
            return True

    @property
    def busy(self):
        return self.task is not None and not self.task.done()

    async def prepare(self, key):
        if self.lock.locked() or self.busy or self.closed:
            return {"error": "Another installation is in progress. Check Quick Access."}
        async with self.lock:
            self.plan = None
            try:
                _, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                previous = self.partials.get(key, {})
                if tool.register_only and not previous:
                    raise InstallError("Existing GOG manifest. Use Heroic to import this game.")
                await require_idle(self.cache, self.blocked)
                info = json.loads(await capture(tool.info()))
                package = tool.package(info)

                def storage_options():
                    options = []
                    for drive in drives(self.home):
                        folder = Path(drive["path"]) / package.folder
                        needed = 0 if tool.register_only else remaining_space(folder, previous, package.disk)
                        options.append({**drive, "spaceNeeded": needed})
                    return options

                locations = await asyncio.to_thread(storage_options)
                if tool.register_only:
                    locations = [d for d in locations if str(Path(d["path"]) / package.folder) == previous.get("path")]
                    if not locations:
                        raise InstallError("Reconnect the original drive or import the game in Heroic.")
                    folder = Path(locations[0]["path"]) / package.folder
                    if not folder.is_dir() or folder_identity(folder) != previous:
                        raise InstallError("The downloaded GOG folder changed. Check it in Heroic.")
                    await asyncio.to_thread(tool.verify_download, package, folder)
                if not locations:
                    raise InstallError("No writable Heroic storage found.")
                token = secrets.token_hex(16)
                self.plan = (token, time.monotonic(), key, package, locations, tool.register_only)
                return {"token": token, "download": 0 if tool.register_only else package.download,
                        "registerOnly": tool.register_only, "disk": package.disk,
                        "language": package.language, "drives": locations, "folder": package.folder,
                        "previous": previous.get("path")}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
                return {"error": "Could not read install details. Check your connection and refresh Heroic."}

    def _reserve(self, key, drive, offered, package, register_only):
        location = next((d for d in drives(self.home) if d["id"] == drive), None)
        if not location or not any(d["id"] == drive and d["path"] == location["path"] for d in offered):
            raise InstallError("Storage changed. Reconnect the drive and retry.")
        base = Path(location["path"])
        folder = base / package.folder
        created = not folder.exists()
        if folder.resolve() != folder or (register_only and created) or (not created and not folder.is_dir()):
            raise InstallError("That folder is already in use. Choose another drive or use Heroic.")
        if not register_only:
            needed = remaining_space(folder, self.partials.get(key, {}), package.disk)
            if location["free"] < needed + 256 * MIB:
                raise InstallError("Not enough space. Leave at least 256 MiB free after installation.")
        if self.closed:
            raise InstallError("Plugin is unloading.")
        if created:
            folder.mkdir(parents=True)
        identity = folder_identity(folder)
        if not created and identity != self.partials.get(key):
            raise InstallError("That folder is already in use. Choose another drive or use Heroic.")
        return folder, identity, created

    @staticmethod
    def _rollback_folder(folder, identity):
        try:
            if folder.resolve() == folder and folder_identity(folder) == identity:
                folder.rmdir()  # Only the new directory, and only if still empty.
        except (OSError, RuntimeError):
            pass

    async def start(self, key, token, drive):
        async with self.lock:
            if self.busy or self.closed:
                return {"error": "Another installation is in progress."}
            if not self.plan or self.plan[0] != token or self.plan[2] != key or time.monotonic() - self.plan[1] > 300:
                return {"error": "Installation details expired. Retry to get current sizes."}
            _, _, _, package, offered, register_only = self.plan
            try:
                game, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                if register_only != tool.register_only:
                    raise InstallError("GOG installation changed. Retry to refresh the details.")
                await require_idle(self.cache, self.blocked)
                folder, identity, created = await asyncio.to_thread(
                    self._reserve, key, drive, offered, package, register_only)
                previous = self.job, self.partials, self.blocked
                self.job = {"id": token, "key": key, "title": game["title"], "path": str(folder),
                            "download": 0 if register_only else package.download,
                            "percent": 0, "received": 0, "speed": 0,
                            "eta": "", "status": "running", "message": ""}
                self.partials = {**self.partials, key: identity}
                if not isinstance(tool, GOG):
                    self.blocked = {**self.blocked, key: INSTALL_IN_PROGRESS}
                try:
                    if self.closed:
                        raise InstallError("Plugin is unloading.")
                    self.save()
                except Exception:
                    self.job, self.partials, self.blocked = previous
                    if created:
                        await asyncio.to_thread(self._rollback_folder, folder, identity)
                    raise
                self.plan = None
                self.task = asyncio.create_task(self.transfer(tool, package, folder.parent))
                return {"job": self.job.copy()}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, ValueError, RuntimeError, asyncio.TimeoutError):
                return {"error": "Could not start the installation. Check storage and Heroic."}

    async def _download(self, command):
        self.proc = await spawn(command)
        if self.job["status"] == "cancelling":
            await stop_process(self.proc)
        line = b""
        while chunk := await self.proc.stdout.read(8192):
            lines = (line + chunk).replace(b"\r", b"\n").split(b"\n")
            line = lines.pop()[-4096:]
            for part in lines:
                progress(part.decode(errors="replace"), self.job)
        return await self.proc.wait()

    async def transfer(self, tool, package, base):
        job = self.job
        status, message = "cancelled", "Download cancelled. Partial files were kept for retry."
        try:
            if job["status"] == "cancelling":
                return
            if not tool.register_only:
                code = await self._download(tool.install(package, base))
                if job["status"] == "cancelling":
                    return
                if code:
                    raise InstallError("Download failed. Check storage, network and your sign-in, then retry.")
            if isinstance(tool, GOG):
                await require_idle(self.cache, self.blocked)
                if job["status"] == "cancelling":
                    return
                if folder_identity(base / package.folder) != self.partials[job["key"]]:
                    raise InstallError("The downloaded GOG folder changed. Check it in Heroic.")
                await asyncio.to_thread(tool.finish, package, base, self.journal.with_name("gog-installed.backup.json"))
            else:
                await asyncio.to_thread(tool.verify, base / package.folder)
            status, message = "done", "Installed. Ready to play."
        except InstallError as error:
            status, message = "failed", str(error)
        except Exception:
            status, message = "failed", "Could not finish the install. Check the game folder in Heroic."
        finally:
            await stop_process(self.proc)
            if status != "done":
                if job["status"] == "cancelling":
                    status, message = "cancelled", "Download cancelled. Partial files were kept for retry."
                if not isinstance(tool, GOG):
                    await asyncio.to_thread(self._record_failure, job["key"])
                    if job["key"] in self.blocked:
                        message = "Installation incomplete. Check or repair the registered game in Heroic."
            else:
                self.partials.pop(job["key"], None)
                self.blocked.pop(job["key"], None)
                job["percent"] = 100
            self.proc = None
            job.update(status=status, message=message, speed=0, eta="")
            try:
                self.save()
            except OSError:
                pass  # The next startup still reconciles the original journal with the manifests.

    async def cancel(self, token):
        if self.busy and self.job["id"] == token:
            if self.job["status"] == "running" and (self.proc is None or self.proc.returncode is None):
                self.job["status"] = "cancelling"
                await stop_process(self.proc)
            await self.task
        return self.job

    async def close(self):
        self.closed = True
        if self.busy:
            await self.cancel(self.job["id"])
