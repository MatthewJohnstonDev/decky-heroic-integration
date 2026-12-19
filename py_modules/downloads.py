"""One background install or uninstall at a time, independent of Steam's page lifetime."""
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
from .installers import (
    APP, DIRECTORY_FLAGS, GOG, MIB, RUNNERS, InstallError, atomic_json, check_mounts, progress, remove_tree,
)
from .system import steam_language
from .updates import completed_updates, epic_updates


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


BUSY = "Another Heroic install or uninstall is in progress. Check Quick Access."
MAX_QUEUE = 20
MAX_SKIPPED = 10
QUEUE_DELAY = 1.5


def find_game(cache: Path, key: str, blocked: dict | None):
    runner = key.partition(":")[0]
    if not cache.is_dir() or cache.resolve() != cache or runner not in RUNNERS:
        raise InstallError("Background installation requires the Heroic Flatpak.")
    return next((g for g in snapshot(cache, blocked=blocked)["games"] if g["key"] == key), None)


def require_empty_queue(cache: Path, action: str):
    try:
        manager, _ = _read_regular_json(cache.parent / "store/download-manager.json")
    except FileNotFoundError:
        manager = {}
    if not isinstance(manager, dict) or manager.get("queue", []) != []:
        raise InstallError(f"Check Heroic’s download queue before {action}.")


def validate_game(cache: Path, key: str, blocked: dict | None = None):
    runner, _, app_id = key.partition(":")
    game = find_game(cache, key, blocked)
    if not game or game["installed"]:
        raise InstallError("Library changed. Refresh before installing.")
    if game["externalInstaller"]:
        raise InstallError("This title needs another launcher. Use Heroic to install it.")
    # A stale entry isn't playable, but the runner can still reuse its path.
    state = installation_state(cache, include_empty=True)
    if key in state["installed"]:
        raise InstallError("An installation is already registered. Check or repair it in Heroic.")
    require_empty_queue(cache, "starting another installation")
    if runner not in state["runners"] and (cache.parent / INSTALLED_MANIFESTS[runner]).exists():
        raise InstallError("Could not verify Heroic’s installed games. Refresh Heroic first.")
    tool = RUNNERS[runner](cache.parent, app_id)
    tool.check()
    return game, tool


def other_installs(cache: Path, key: str):
    """Every other folder Heroic lists, so a whole-folder delete can't take one with it."""
    for runner, manifest in INSTALLED_MANIFESTS.items():
        try:
            data, _ = _read_regular_json(cache.parent / manifest)
        except FileNotFoundError:
            continue
        if runner == "legendary":
            rows = data.items()
        else:
            rows = ((row.get("id") or row.get("appName"), row)
                    for row in (data["installed"] if runner == "gog" else data))
        for app_id, row in rows:
            path = row.get("install_path") or row.get("path")
            if f"{runner}:{app_id}" != key and path:
                yield Path(path)


def validate_removal(home: Path, cache: Path, key: str, blocked: dict | None = None):
    runner, _, app_id = key.partition(":")
    game = find_game(cache, key, blocked)
    if not game or not game["installed"]:
        raise InstallError("Library changed. Refresh before uninstalling.")
    if game["externalInstaller"]:
        raise InstallError("This title needs another launcher. Use Heroic to uninstall it.")
    require_empty_queue(cache, "uninstalling")
    tool = RUNNERS[runner](cache.parent, app_id)
    folder = Path(tool.registered() or "")
    if not folder.is_absolute() or ".." in folder.parts:
        raise InstallError("Could not find this game’s folder. Check it in Heroic.")
    # The store tools drop the registration even if they couldn't reach the
    # files. An unplugged drive would leave the game behind, but unlisted.
    if not folder.is_dir() and not (folder.parent.is_dir() and any(folder.parent.iterdir())):
        raise InstallError("Game folder not found. Reconnect its drive, then retry.")
    bases = [Path(drive["path"]) for drive in drives(home)]
    tool.check_removal(folder, [home, *bases, *other_installs(cache, key)])
    return game, tool, folder


def validate_update(cache: Path, key: str, blocked: dict | None = None):
    runner, _, app_id = key.partition(":")
    if runner != "legendary":
        raise InstallError("Open Heroic to update this game.")
    # A previous patch may have stopped mid-file. Only the updater may
    # retry it. A failed fresh install or Legendary's own repair flag still
    # requires Heroic, and the original registration must still be present.
    retry = isinstance((blocked or {}).get(key), dict)
    game = find_game(cache, key, None if retry else blocked)
    if not game or not game["installed"]:
        raise InstallError("Library changed. Refresh before updating.")
    if game["externalInstaller"]:
        raise InstallError("This title needs another launcher. Use Heroic to update it.")
    require_empty_queue(cache, "updating")
    info = epic_updates(cache.parent).get(key)
    if not info:
        raise InstallError("No update found. Refresh Heroic and retry.")
    if info["platform"] != "Windows" or info["dlc"]:
        raise InstallError("Open Heroic to update this game and its DLC.")
    tool = RUNNERS["legendary"](cache.parent, app_id)
    tool.check()
    folder = Path(info["path"])
    info["directory"] = tool.update_folder_identity(folder)
    return game, tool, folder, info


PARTIAL_MARKER = "user.decky-heroic-integration.partial"


def folder_identity(folder: Path, fd: int | None = None):
    info = folder.stat() if fd is None else os.fstat(fd)
    identity = {"path": str(folder), "device": info.st_dev, "inode": info.st_ino}
    # Linux may reuse a removable device number for a different card.
    filesystem = os.statvfs(folder if fd is None else fd).f_fsid
    if filesystem:
        identity["filesystem"] = filesystem
    try:
        marker = os.getxattr(folder if fd is None else fd, PARTIAL_MARKER)
        if len(marker) == 16:
            identity["marker"] = marker.hex()
    except OSError:
        pass  # Legacy records and drives without xattrs can resume, never delete.
    return identity


def matches_identity(current: dict, recorded: dict | None) -> bool:
    # Legacy entries acquire a filesystem ID on the next successful reservation.
    if recorded and "filesystem" not in recorded:
        current = {k: v for k, v in current.items() if k != "filesystem"}
    return current == recorded


def mark_partial(folder: Path):
    # An xattr survives reloads without making an empty game folder look installed.
    fd = os.open(folder, DIRECTORY_FLAGS)
    try:
        try:
            os.setxattr(fd, PARTIAL_MARKER, secrets.token_bytes(16), os.XATTR_CREATE)
        except OSError:
            identity = folder_identity(folder, fd)
            identity.pop("marker", None)
            return identity
        return folder_identity(folder, fd)
    finally:
        os.close(fd)


def clear_marker(folder: Path, record: dict):
    if not record.get("marker"):
        return
    try:
        fd = os.open(folder, DIRECTORY_FLAGS)
        try:
            if matches_identity(folder_identity(folder, fd), record):
                os.removexattr(fd, PARTIAL_MARKER)
        finally:
            os.close(fd)
    except OSError:
        pass  # Once the journal entry is gone the marker alone grants no permissions.


def allocated_size(folder: Path, limit: int = 500_000) -> int:
    """Bytes allocated to regular files in a folder, staying on its device."""
    total, seen = 0, 0
    device = folder.stat().st_dev
    for _, dirs, files, fd in os.fwalk(folder, follow_symlinks=False):
        if os.fstat(fd).st_dev != device:
            dirs.clear()
            continue
        for name in files:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISREG(info.st_mode):
                total += info.st_blocks * 512
            seen += 1
            if seen >= limit:
                return total
    return total


def remaining_space(folder: Path, previous: dict, disk: int) -> int:
    """Estimate additional storage only for this game's recorded partial folder."""
    if previous.get("path") != str(folder):
        return disk
    try:
        if folder.resolve() != folder or not matches_identity(folder_identity(folder), previous):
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


async def require_idle(cache: Path, blocked: dict | None = None) -> set[str]:
    """Refuse to share Heroic's files with a live launcher. Returns the games being played."""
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
    return playing


class Downloads:
    def __init__(self, home: Path, settings: Path):
        self.home = home.resolve()
        self.cache = self.home / FLATPAK_CACHE
        self.journal = settings.resolve() / "downloads.json"
        self.lock = asyncio.Lock()
        self.plan = self.removal = self.update_plan = None
        self.proc = self.task = self.job = None
        self.queue = []
        self.skipped = []
        self._queue_task = None
        self.partials = {}
        self.support_partials = {}  # GOG support lives separately from the game.
        self.kept = {}  # Folders with files left by an uninstall. A reinstall may reuse them.
        self.blocked = {}
        self.closed = False
        try:
            saved, _ = _read_regular_json(self.journal)
            if isinstance(saved, dict) and isinstance(saved.get("partials"), dict):
                self.partials = saved["partials"]
                if isinstance(saved.get("support_partials"), dict):
                    self.support_partials = saved["support_partials"]
                if isinstance(saved.get("blocked"), dict):
                    self.blocked = saved["blocked"]
                if isinstance(saved.get("kept"), dict):
                    self.kept = saved["kept"]
                job = saved.get("job")
                if isinstance(job, dict) and job.get("status") in ("running", "cancelling", "interrupted"):
                    key = job.get("key")
                    if not isinstance(key, str) or not isinstance(job.get("id"), str):
                        return
                    interrupted = job["status"] != "interrupted"
                    if job.get("action") == "uninstall":
                        if key in installation_state(self.cache, blocked=self.blocked)["installed"]:
                            self.job = dict(job, status="interrupted",
                                            message="Uninstall interrupted. Select Uninstall again to finish.")
                        if interrupted:
                            self.save()
                        return
                    if job.get("action") == "update":
                        if key in installation_state(self.cache)["installed"]:
                            self.job = dict(job, status="interrupted", speed=0, eta="",
                                            message="Update interrupted. Select Update again to finish.")
                        if interrupted:
                            self.save()
                        return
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
        atomic_json(self.journal, {"job": self.job, "partials": self.partials, "blocked": self.blocked,
                                   "kept": self.kept, "support_partials": self.support_partials})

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

    async def reconcile_updates(self):
        """Retire completed external repairs so a later move cannot revive them."""
        pending = {k: v for k, v in self.blocked.items()
                   if k.startswith("legendary:") and isinstance(v, dict) and "update" in v}
        if not pending or self.busy or self.lock.locked() or self.closed:
            return
        completed = await asyncio.to_thread(completed_updates, self.cache.parent, pending)
        if not completed or self.busy or self.lock.locked() or self.closed:
            return
        # Another job may have started and finished while the worker ran.
        previous = self.blocked
        self.blocked = {k: v for k, v in previous.items() if k not in completed or v is not pending[k]}
        try:
            self.save()
        except OSError:
            self.blocked = previous  # Retry on the next refresh.

    @staticmethod
    def _original_drive(record, location):
        parent = Path(record["path"]).parent
        if Path(location["path"]) != parent:
            return False
        try:
            return (parent.stat().st_dev == record.get("device")
                    and ("filesystem" not in record or os.statvfs(parent).f_fsid == record["filesystem"]))
        except OSError:
            return False

    def _retry_partial(self, key, locations):
        record = self._previous_partial(key)
        if not record.get("path"):
            return {}
        folder = Path(record["path"])
        if any(self._original_drive(record, d) for d in locations):
            # A user may have removed a legacy partial manually. Only trust
            # absence when its original storage is actually available.
            try:
                folder.lstat()
            except FileNotFoundError:
                return {}
            except OSError:
                pass
        return record

    def queue_drives(self, key):
        locations = list(drives(self.home))
        previous = self._retry_partial(key, locations)
        if previous:
            # One journal entry per game. Never orphan the only retry/cleanup
            # record just because the original drive is missing or listed last.
            locations = [d for d in locations if self._original_drive(previous, d)]
        return locations

    async def prepare(self, key, language=None):
        if self.lock.locked() or self.busy or self.closed:
            return {"error": BUSY}
        async with self.lock:
            self.plan = None
            try:
                _, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                previous = await asyncio.to_thread(lambda: self._retry_partial(key, drives(self.home)))
                if tool.register_only and not previous:
                    raise InstallError("Existing GOG manifest. Use Heroic to import this game.")
                await require_idle(self.cache, self.blocked)
                info = json.loads(await capture(tool.info()))
                steam = await asyncio.to_thread(steam_language, self.home)
                package = tool.package(info, language, steam)

                def storage_options():
                    options = []
                    for drive in drives(self.home):
                        folder = Path(drive["path"]) / package.folder
                        if previous.get("path") == str(folder) and not self._original_drive(previous, drive):
                            continue
                        needed = 0 if tool.register_only else remaining_space(folder, previous, package.disk)
                        options.append({**drive, "spaceNeeded": needed})
                    return options

                locations = await asyncio.to_thread(storage_options)
                if tool.register_only:
                    locations = [d for d in locations if str(Path(d["path"]) / package.folder) == previous.get("path")]
                    if not locations:
                        raise InstallError("Reconnect the original drive or import the game in Heroic.")
                    folder = Path(locations[0]["path"]) / package.folder
                    if not folder.is_dir() or not matches_identity(folder_identity(folder), previous):
                        raise InstallError("The downloaded GOG folder changed. Check it in Heroic.")
                    await asyncio.to_thread(tool.verify_download, package, folder)
                if not locations:
                    raise InstallError("No writable Heroic storage found.")
                token = secrets.token_hex(16)
                self.plan = (token, time.monotonic(), key, package, locations, tool.register_only)
                return {"token": token, "download": 0 if tool.register_only else package.download,
                        "registerOnly": tool.register_only, "disk": package.disk,
                        "language": package.language, "drives": locations, "folder": package.folder,
                        "previous": previous.get("path"),
                        "languages": [] if tool.register_only else list(package.languages),
                        "dlcs": package.dlcs}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
                return {"error": "Could not read install details. Check your connection and refresh Heroic."}

    def _reserve(self, key, drive, offered, package, register_only):
        locations = list(drives(self.home))
        location = next((d for d in locations if d["id"] == drive), None)
        if not location or not any(d["id"] == drive and d["path"] == location["path"] for d in offered):
            raise InstallError("Storage changed. Reconnect the drive and retry.")
        base = Path(location["path"])
        folder = base / package.folder
        created = not folder.exists()
        if folder.resolve() != folder or (register_only and created) or (not created and not folder.is_dir()):
            raise InstallError("That folder is already in use. Choose another drive or use Heroic.")
        previous = self._retry_partial(key, locations)
        if not register_only:
            needed = remaining_space(folder, previous, package.disk)
            if location["free"] < needed + 256 * MIB:
                raise InstallError("Not enough space. Leave at least 256 MiB free after installation.")
        if previous and (previous["path"] != str(folder) or created or not self._original_drive(previous, location)):
            raise InstallError("Partial files exist elsewhere. Retry on the original drive or delete the partial files first.")
        if self.closed:
            raise InstallError("Plugin is unloading.")
        if created:
            folder.mkdir(parents=True)
        identity = mark_partial(folder) if created else folder_identity(folder)
        if not created and not any(matches_identity(identity, prior)
                                   for prior in (self.partials.get(key), self.kept.get(key))):
            raise InstallError("That folder is already in use. Choose another drive or use Heroic.")
        return folder, identity, created

    @staticmethod
    def _rollback_folder(folder, identity):
        try:
            if folder.resolve() == folder and folder_identity(folder) == identity:
                folder.rmdir()  # Only the new directory, and only if still empty.
        except (OSError, RuntimeError):
            pass

    async def _reserve_install(self, key, drive, offered, package, register_only):
        # Cancelling an await does not stop a filesystem worker. Keep its
        # result so shutdown can undo a creation that never reached the journal.
        reservation = asyncio.create_task(asyncio.to_thread(
            self._reserve, key, drive, offered, package, register_only))
        try:
            return await asyncio.shield(reservation)
        except asyncio.CancelledError:
            folder, identity, created = await reservation
            if created:
                await asyncio.to_thread(self._rollback_folder, folder, identity)
            raise

    async def start(self, key, token, drive):
        async with self.lock:
            if self.busy or self.closed:
                return {"error": BUSY}
            if not self.plan or self.plan[0] != token or self.plan[2] != key or time.monotonic() - self.plan[1] > 300:
                return {"error": "Installation details expired. Retry to get current sizes."}
            _, _, _, package, offered, register_only = self.plan
            try:
                game, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                if register_only != tool.register_only:
                    raise InstallError("GOG installation changed. Retry to refresh the details.")
                await require_idle(self.cache, self.blocked)
                folder, identity, created = await self._reserve_install(key, drive, offered, package, register_only)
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

    def _prepare_support(self, key, support):
        # Only a directory we created can become eligible for partial cleanup.
        if support.resolve() != support:
            raise InstallError("Check the GOG support folder in Heroic.")
        try:
            support.mkdir(parents=True)
        except FileExistsError:
            return  # A retry can retain an existing marker, never claim a folder.
        identity = mark_partial(support)
        if identity.get("marker"):
            self.support_partials[key] = identity
            self.save()

    async def transfer(self, tool, package, base):
        job = self.job
        status, message = "cancelled", "Download cancelled. Partial files were kept for retry."
        try:
            if job["status"] == "cancelling":
                return
            if not tool.register_only:
                if isinstance(tool, GOG):
                    await asyncio.to_thread(self._prepare_support, job["key"], tool.support)
                    if job["status"] == "cancelling":
                        return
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
                await asyncio.to_thread(clear_marker, base / package.folder, self.partials[job["key"]])
                if isinstance(tool, GOG):
                    await asyncio.to_thread(clear_marker, tool.support, self.support_partials.pop(job["key"], {}))
                for saved in (self.partials, self.blocked, self.kept):
                    saved.pop(job["key"], None)
                job["percent"] = 100
            self.proc = None
            job.update(status=status, message=message, speed=0, eta="")
            try:
                self.save()
            except OSError:
                pass  # The next startup still reconciles the original journal with the manifests.
            self._schedule_queue()

    def _schedule_queue(self):
        if self.closed or not self.queue:
            return
        if self._queue_task is None or self._queue_task.done():
            self._queue_task = asyncio.create_task(self._advance_queue())

    def _queue_active(self):
        """A download is running, or the queue is handing over to the next one."""
        handing_over = self._queue_task is not None and not self._queue_task.done()
        return self.busy or bool(self.queue) or handing_over

    def queue_status(self):
        # One snapshot prevents combining a finished job with the next job's empty queue.
        return {"job": self.job.copy() if self.job else None,
                "queue": [item.copy() for item in self.queue],
                "skipped": [item.copy() for item in self.skipped]}

    def _queue_error(self, key):
        if self.closed:
            return {"error": "Plugin is unloading."}
        if self.busy and self.job and self.job.get("key") == key:
            return {"error": "This game is already downloading."}
        if any(item["key"] == key for item in self.queue):
            return {"error": "This game is already in the download queue."}
        if len(self.queue) >= MAX_QUEUE:
            return {"error": "The download queue is full."}
        return None

    async def queue_install(self, key, drive, language=None):
        if error := self._queue_error(key):
            return error
        if not self._queue_active():
            return {"error": "Nothing is downloading right now. Select Install again to start."}
        try:
            game, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
            if tool.register_only:
                raise InstallError("Existing GOG manifest. Finish installing it after the current download.")
            location = next((d for d in await asyncio.to_thread(self.queue_drives, key) if d["id"] == drive), None)
            if not location:
                raise InstallError("Storage changed. Reconnect the original drive and retry.")
        except InstallError as error:
            return {"error": str(error)}
        except (OSError, ValueError, RuntimeError):
            return {"error": "Could not add this game to the queue."}
        # The transfer can finish or another request can claim the slot during validation.
        if error := self._queue_error(key):
            return error
        item = {"id": secrets.token_hex(8), "key": key, "title": game["title"],
                "drive": location["id"], "driveName": location["name"], "language": language}
        self.queue.append(item)
        if not self.busy:
            self._schedule_queue()
        return {"item": item.copy(), **self.queue_status()}

    def remove_queued(self, item_id):
        self.queue = [item for item in self.queue if item["id"] != item_id]
        return self.queue_status()

    def clear_skipped(self):
        self.skipped = []
        return self.queue_status()

    def _record_skipped(self, item, reason):
        self.skipped.append({"id": item["id"], "key": item["key"], "title": item["title"], "reason": reason})
        if len(self.skipped) > MAX_SKIPPED:
            self.skipped = self.skipped[-MAX_SKIPPED:]

    async def _advance_queue(self):
        try:
            if QUEUE_DELAY > 0:
                await asyncio.sleep(QUEUE_DELAY)
            while self.queue and not self.closed:
                async with self.lock:
                    if self.busy or self.closed or not self.queue:
                        return
                    # Keep the head visible and removable until a job or skip replaces it.
                    item = self.queue[0]
                    key = item["key"]
                    reason = None
                    try:
                        game, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                        if tool.register_only:
                            raise InstallError("Existing GOG manifest. Finish it manually.")
                        await require_idle(self.cache, self.blocked)
                        info = json.loads(await capture(tool.info()))
                        steam = await asyncio.to_thread(steam_language, self.home)
                        package = tool.package(info, item.get("language"), steam)
                        offered = await asyncio.to_thread(lambda: list(drives(self.home)))
                        if not self.queue or self.queue[0] is not item:
                            continue
                        # Fetching package details can take long enough for Heroic to start.
                        game, tool = await asyncio.to_thread(validate_game, self.cache, key, self.blocked)
                        if tool.register_only:
                            raise InstallError("Existing GOG manifest. Finish it manually.")
                        await require_idle(self.cache, self.blocked)
                        folder, identity, created = await self._reserve_install(key, item["drive"], offered, package, False)
                        if not self.queue or self.queue[0] is not item:
                            if created:
                                await asyncio.to_thread(self._rollback_folder, folder, identity)
                            continue
                        token = secrets.token_hex(16)
                        previous = self.job, self.partials, self.blocked
                        self.job = {"id": token, "key": key, "title": game["title"], "path": str(folder),
                                    "download": package.download, "percent": 0, "received": 0, "speed": 0,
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
                        self.task = asyncio.create_task(self.transfer(tool, package, folder.parent))
                        return
                    except InstallError as error:
                        reason = str(error)
                    except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
                        reason = "Could not read install details. Retry when ready."
                    finally:
                        if self.queue and self.queue[0] is item:
                            self.queue.pop(0)
                            if reason:
                                self._record_skipped(item, reason)
        except asyncio.CancelledError:
            pass

    def _previous_partial(self, key):
        # A failed reinstall can leave the same directory in both journal
        # sections. Keep its transfer record for recovery, never for cleanup.
        record = self.partials.get(key)
        if not isinstance(record, dict) or any(matches_identity(record, kept) for kept in self.kept.values()):
            return {}
        return record

    def _partial_folder(self, key):
        """The partial download recorded for this game, if it may be deleted.

        Only a folder this plugin created for the game, unchanged since, that no
        Heroic registration or queue entry refers to. Never a folder kept by an uninstall.
        """
        record = self._previous_partial(key)
        if not record.get("marker") or not isinstance(record.get("path"), str):
            return None
        if self.busy and self.job and self.job.get("key") == key:
            return None
        if any(item["key"] == key for item in self.queue):
            return None
        folder = Path(record["path"])
        try:
            if (not folder.is_absolute() or ".." in folder.parts or folder.is_symlink()
                    or folder.resolve() != folder or not folder.is_dir()
                    or not matches_identity(folder_identity(folder), record)
                    or os.path.ismount(folder)):
                return None
            if folder.parent not in {Path(drive["path"]) for drive in drives(self.home)}:
                return None
            runner, _, app_id = key.partition(":")
            targets = [folder]
            if runner == "gog":
                if not app_id.isdigit():
                    return None
                targets.append(GOG(self.cache.parent, app_id).support)
            check_mounts(*targets)
            for path in other_installs(self.cache, key):
                installed = path.resolve()
                if any(installed.is_relative_to(root) or root.is_relative_to(installed) for root in targets):
                    return None
            require_empty_queue(self.cache, "deleting partial files")
        except (InstallError, OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError):
            return None
        state = installation_state(self.cache, include_empty=True)
        if key in state["installed"] or key in state["queued"]:
            return None
        return folder

    def partial(self, key):
        """Where a cancelled or failed download left files, and how much space they use."""
        folder = self._partial_folder(key)
        if folder is None:
            return None
        try:
            return {"path": str(folder), "bytes": allocated_size(folder)}
        except (OSError, RuntimeError):
            return None

    def _remove_partial(self, key, folder):
        # Pin the directory across the final checks. A replacement at this
        # path must never become the root of a recursive delete.
        def verify(fd, target, record):
            if self._partial_folder(key) != folder or not matches_identity(folder_identity(target, fd), record):
                raise InstallError("These files changed, or Heroic now lists the game. Refresh and check Heroic.")

        runner, _, app_id = key.partition(":")
        if runner == "gog":
            tool = GOG(self.cache.parent, app_id)
            support = tool.support
            record = self.support_partials.get(key)
            if (isinstance(record, dict) and record.get("marker") and support.is_dir()
                    and support.resolve() == support and matches_identity(folder_identity(support), record)):
                remove_tree(support, verify=lambda fd: verify(fd, support, record))
        remove_tree(folder, verify=lambda fd: verify(fd, folder, self._previous_partial(key)))
        if runner != "gog":
            return
        # GOGDL's records of this download, as Heroic removes them for a GOG uninstall.
        manifest = tool.data / "manifests" / app_id
        try:
            recorded, _ = _read_regular_json(manifest)
            if isinstance(recorded, dict) and recorded.get("installDirectory") == folder.name:
                manifest.unlink()
        except (OSError, ValueError, RecursionError):
            pass  # An unreadable manifest stays, so the next install asks for Heroic.

    async def delete_partial(self, key):
        if self.lock.locked() or self.busy or self.closed:
            return {"error": BUSY}
        async with self.lock:
            try:
                folder = await asyncio.to_thread(self._partial_folder, key)
                if folder is None:
                    raise InstallError("These files changed, or Heroic now lists the game. Refresh and check Heroic.")
                # Keep the original inode allocated across the async check, even if
                # the path is removed. The worker owns its own descriptor so a
                # cancelled RPC cannot close it in the middle of deletion.
                pinned = os.open(folder, DIRECTORY_FLAGS)
                try:
                    await require_idle(self.cache, self.blocked)
                    await asyncio.to_thread(self._remove_partial, key, folder)
                finally:
                    os.close(pinned)
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, RuntimeError, ValueError, asyncio.TimeoutError):
                return {"error": "Could not delete every file. Check the folder in Desktop Mode."}
            # Heroic doesn't list the game, so no failed registration is left to hide.
            self.partials = {k: v for k, v in self.partials.items() if k != key}
            self.support_partials.pop(key, None)
            self.blocked = {k: v for k, v in self.blocked.items() if k != key}
            if self.job and self.job.get("key") == key and self.job.get("status") not in ("running", "cancelling"):
                self.job = None
            try:
                self.save()
            except OSError:
                pass  # The record no longer matches a folder, so nothing is offered again.
            return {"ok": True}

    async def prepare_uninstall(self, key):
        if self.lock.locked() or self.busy or self.closed:
            return {"error": BUSY}
        async with self.lock:
            self.removal = None
            try:
                _, _, folder = await self._check_removal(key)
                token = secrets.token_hex(16)
                self.removal = (token, time.monotonic(), key, folder)
                return {"token": token, "path": str(folder), "missing": not folder.is_dir()}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
                return {"error": "Could not read Heroic’s installed games. Refresh Heroic and retry."}

    async def _check_removal(self, key):
        found = await asyncio.to_thread(validate_removal, self.home, self.cache, key, self.blocked)
        if key in await require_idle(self.cache, self.blocked):
            raise InstallError("Exit the game before uninstalling it.")
        return found

    async def start_uninstall(self, key, token):
        async with self.lock:
            if self.busy or self.closed:
                return {"error": BUSY}
            if not self.removal or self.removal[0] != token or self.removal[2] != key or time.monotonic() - self.removal[1] > 300:
                return {"error": "Uninstall details expired. Retry to check the game folder."}
            confirmed = self.removal[3]
            try:
                game, tool, folder = await self._check_removal(key)
                if folder != confirmed:
                    raise InstallError("The game folder changed. Retry to check the new location.")
                previous = self.job
                self.job = {"id": token, "key": key, "title": game["title"], "path": str(folder),
                            "action": "uninstall", "download": 0, "percent": 0, "received": 0, "speed": 0,
                            "eta": "", "status": "running", "message": ""}
                try:
                    if self.closed:
                        raise InstallError("Plugin is unloading.")
                    self.save()
                except Exception:
                    self.job = previous
                    raise
                self.removal = None
                self.task = asyncio.create_task(self.remove(tool, folder))
                return {"job": self.job.copy()}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
                return {"error": "Could not start uninstalling. Check the game in Heroic."}

    async def remove(self, tool, folder):
        job = self.job
        key = job["key"]
        status, message = "failed", "Could not finish uninstalling. Retry, or uninstall the game in Heroic."
        try:
            if isinstance(tool, GOG):
                await asyncio.to_thread(tool.remove, folder, self.journal.with_name("gog-installed.backup.json"))
            else:
                await self._download(tool.uninstall())
            # Both tools can exit successfully without removing anything, or
            # report a failure after finishing. Heroic's list decides.
            if await asyncio.to_thread(tool.registered) is None:
                status, message = "done", "Uninstalled."
                for saved in (self.partials, self.support_partials, self.blocked, self.kept):
                    saved.pop(key, None)
                if folder.is_dir():
                    self.kept[key] = folder_identity(folder)
                    message = f"Uninstalled. Some files were kept in {folder}"
        except InstallError as error:
            message = str(error)
        except Exception:
            pass  # Keep the generic message. Never relay raw runner output.
        finally:
            await stop_process(self.proc)
            self.proc = None
            job.update(status=status, message=message, speed=0, eta="")
            try:
                self.save()
            except OSError:
                pass  # The next startup reconciles the journal with Heroic's list.
            self._schedule_queue()

    async def _check_update(self, key):
        if key in await require_idle(self.cache, self.blocked):
            raise InstallError("Exit the game before updating it.")
        # The process probe can take seconds. Compare the plan with the
        # registration, queue and target build as they stand after that probe.
        return await asyncio.to_thread(validate_update, self.cache, key, self.blocked)

    async def prepare_update(self, key):
        if self.lock.locked() or self.busy or self.closed:
            return {"error": BUSY}
        async with self.lock:
            self.update_plan = None
            try:
                _, tool, folder, original = await self._check_update(key)
                # info refreshes assets.json and reads the current CDN manifest.
                # Recheck the registration and folder after that network call.
                live = json.loads(await capture(tool.info()))
                _, _, _, info = await self._check_update(key)
                if {**original, "latest": info["latest"]} != info:
                    raise InstallError("The installation changed. Retry to check the game again.")
                build = tool.update_build(live, info["latest"])
                token = secrets.token_hex(16)
                self.update_plan = (token, time.monotonic(), key, folder, info, build)
                return {"token": token, "path": str(folder), "installed": info["installed"], "latest": info["latest"]}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
                return {"error": "Could not read update details. Refresh Heroic and retry."}

    async def start_update(self, key, token):
        async with self.lock:
            if self.busy or self.closed:
                return {"error": BUSY}
            if (not self.update_plan or self.update_plan[0] != token or self.update_plan[2] != key
                    or time.monotonic() - self.update_plan[1] > 300):
                return {"error": "Update details expired. Retry to check the game again."}
            confirmed, planned, build = self.update_plan[3:]
            try:
                game, tool, folder, info = await self._check_update(key)
                if folder != confirmed or info["directory"] != planned["directory"]:
                    raise InstallError("The game folder changed. Retry to check the new location.")
                if info != planned:
                    raise InstallError("The update changed. Retry to check the new version.")
                previous = self.job
                self.job = {"id": token, "key": key, "title": game["title"], "path": str(folder),
                            "action": "update", "download": 0, "percent": 0, "received": 0, "speed": 0,
                            "eta": "", "status": "running", "message": ""}
                try:
                    if self.closed:
                        raise InstallError("Plugin is unloading.")
                    self.save()
                except Exception:
                    self.job = previous
                    raise
                self.update_plan = None
                self.task = asyncio.create_task(self.run_update(tool, folder, planned, build))
                return {"job": self.job.copy()}
            except InstallError as error:
                return {"error": str(error)}
            except (OSError, asyncio.TimeoutError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
                return {"error": "Could not start updating. Check the game in Heroic."}

    async def run_update(self, tool, folder, planned, build):
        job = self.job
        key = job["key"]
        status, message = "failed", "Update failed. Retry, or open Heroic to update or repair."
        try:
            # Legendary chooses its destination from the registration. Check
            # once more after the journal write, before invoking it.
            _, _, _, current = await asyncio.to_thread(validate_update, self.cache, job["key"], self.blocked)
            if job["status"] == "cancelling":
                return
            if current != planned:
                raise InstallError("The update changed. Retry to check the new version.")
            command = tool.update(planned, build)
            # Commit the recovery state before starting any process that can
            # patch game files. It survives dismissal, a later job and reload.
            previous = self.blocked
            self.blocked = {**previous, key: {
                "update": planned["installed"], "path": planned["path"], "directory": list(planned["directory"]),
            }}
            try:
                self.save()
            except Exception:
                self.blocked = previous
                raise
            try:
                code = await self._download(command)
            except OSError:
                if self.proc is None:  # spawn failed before creating a runner.
                    self.blocked = previous
                raise
            if code in (42, 43, 44):
                # The adapter refused before any patching was possible.
                # Preserve any earlier interruption on a retry.
                self.blocked = previous
                if code == 43:
                    raise InstallError("Unsupported Legendary version. Use Heroic to update this game.")
                if code == 44:
                    raise InstallError("Update could not start. Check storage, network and your sign-in, then retry.")
                raise InstallError("The update changed. Retry to check the new version.")
            if job["status"] == "cancelling":
                return
            elif code:
                raise InstallError("Update failed. Check storage, network and your sign-in, then retry or open Heroic.")
            else:
                await asyncio.to_thread(tool.verify_update, folder, planned["latest"], planned["directory"])
                self.blocked.pop(key, None)
                status, message = "done", "Updated. Ready to play."
                job["percent"] = 100
        except InstallError as error:
            status, message = "failed", str(error)
        except Exception:
            pass  # Keep the generic message. Never relay raw runner output.
        finally:
            await stop_process(self.proc)
            if job["status"] == "cancelling":
                status, message = "cancelled", "Update cancelled. Retry the update or repair the game in Heroic."
            self.proc = None
            job.update(status=status, message=message, speed=0, eta="")
            try:
                self.save()
            except OSError:
                pass
            self._schedule_queue()

    async def cancel(self, token):
        if self.busy and self.job.get("action") == "uninstall":
            return self.job  # Stopping halfway would leave a broken game listed as installed.
        if self.busy and self.job["id"] == token:
            if self.job["status"] == "running" and (self.proc is None or self.proc.returncode is None):
                self.job["status"] = "cancelling"
                await stop_process(self.proc)
            await self.task
        return self.job

    async def close(self):
        self.closed = True
        if self._queue_task and not self._queue_task.done():
            self._queue_task.cancel()
            try:
                await self._queue_task
            except asyncio.CancelledError:
                pass
        if self.busy and self.job.get("action") == "uninstall":
            # Usually finishes in seconds. Decky stops waiting soon after.
            await asyncio.wait({self.task}, timeout=4)
            if self.proc:
                await stop_process(self.proc)
                await self.task
        elif self.busy:
            await self.cancel(self.job["id"])
