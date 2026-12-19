"""Heroic Flatpak runner adapters. Only the runners handle storefront sessions."""
from __future__ import annotations

import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path

from .heroic import INSTALLED_MANIFESTS, _format_size, _read_regular_json
from .system import choose_language


class InstallError(Exception):
    """A message safe to show in Gaming Mode. Never relay raw runner output."""


APP = "com.heroicgameslauncher.hgl"
BIN = "/app/bin/heroic/resources/app.asar.unpacked/build/bin/x64/linux"
MIB = 1024 ** 2
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
MOUNT_ERROR = "This folder contains a mount. Unmount it before removing files."


def check_mounts(*folders: Path):
    """Check every destination before deleting anything, including same-device bind mounts."""
    roots = [os.fsencode(folder) for folder in folders]
    with open("/proc/self/mountinfo", "rb") as mounts:
        for line in mounts:
            fields = line.split()
            if len(fields) < 6:
                raise InstallError("Could not verify mounted folders.")
            target = re.sub(rb"\\([0-7]{3})", lambda m: bytes([int(m[1], 8)]), fields[4])
            if any(target == root or target.startswith(root + b"/") for root in roots):
                raise InstallError(MOUNT_ERROR)


def _mount_id(fd: int) -> int:
    with open(f"/proc/self/fdinfo/{fd}", "rb") as info:
        for line in info:
            if line.startswith(b"mnt_id:"):
                return int(line.split(b":", 1)[1])
    raise InstallError("Could not verify mounted folders.")


def remove_contents(fd: int, mount: int, last: str | None = None):
    # A mount can appear after preflight. Verify each opened directory before
    # descending, and never follow a symlink even if an entry was replaced.
    if _mount_id(fd) != mount:
        raise InstallError(MOUNT_ERROR)
    for name in os.listdir(fd):
        if name == last:
            continue
        if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
            child = os.open(name, DIRECTORY_FLAGS, dir_fd=fd)
            try:
                remove_contents(child, mount)
                if not os.path.samestat(os.fstat(child), os.stat(name, dir_fd=fd, follow_symlinks=False)):
                    raise InstallError("The folder changed during removal.")
                os.rmdir(name, dir_fd=fd)
            finally:
                os.close(child)
        else:
            os.unlink(name, dir_fd=fd)
    if last:
        try:
            os.unlink(last, dir_fd=fd)
        except FileNotFoundError:
            pass


def remove_tree(folder: Path, *, last: str | None = None, verify=None):
    if folder.resolve() != folder:
        raise InstallError("The folder changed during removal.")
    parent = os.open(folder.parent, DIRECTORY_FLAGS)
    try:
        fd = os.open(folder.name, DIRECTORY_FLAGS, dir_fd=parent)
        try:
            if verify:
                verify(fd)
            check_mounts(folder)
            remove_contents(fd, _mount_id(parent), last)
            if not os.path.samestat(os.fstat(fd), folder.lstat()):
                raise InstallError("The folder changed during removal.")
            folder.rmdir()
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def atomic_json(path: Path, value: dict, *, expected: os.stat_result | None = None):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as tmp:
        name = Path(tmp.name)
        try:
            json.dump(value, tmp, ensure_ascii=False, allow_nan=False)
            tmp.flush()
            os.fsync(tmp.fileno())
            if expected is not None:
                now = path.lstat()
                if not os.path.samestat(now, expected) or now.st_ctime_ns != expected.st_ctime_ns:
                    raise InstallError("Heroic’s install list changed. Select Install again to finish registration.")
            os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)


def size(value) -> int:
    return int(value) if type(value) in (int, float) and 0 < value < 2**53 else 0


def count(value) -> int:
    return len(value) if isinstance(value, list) else 0


@dataclass(frozen=True)
class Package:
    download: int
    disk: int
    folder: str
    language: str = ""
    build: str = ""
    version: str = ""
    etag: str = ""
    languages: tuple = ()  # Choices offered before the download starts.
    dlcs: int = 0  # Owned DLC. Only the base game is installed.

    def __post_init__(self):
        if not self.download or not self.disk:
            raise InstallError("Could not verify the download size. Check your sign-in in Heroic.")
        if (not isinstance(self.folder, str) or not self.folder or self.folder.startswith(".") or len(self.folder) > 240
                or re.search(r"[/\\\x00-\x1f]", self.folder)):
            raise InstallError("Unsupported installation folder. Use Heroic for this game.")


class Runner:
    binary: str
    config_var: str
    config_dir: str
    register_only = False

    def __init__(self, root: Path, app_id: str):
        if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,199}", app_id):
            raise InstallError("Unsupported game ID.")
        self.root = root
        self.id = app_id

    def command(self, *args: str) -> list[str]:
        return ["flatpak", "run", "--die-with-parent", f"--command={BIN}/{self.binary}",
                f"--env={self.config_var}={self.root / self.config_dir}", APP, *args]

    def check(self):
        config = self.root / self.config_dir
        if not config.is_dir() or config.resolve() != config:
            raise InstallError("Sign in and refresh this store in Heroic first.")

    def registered(self, *, require_verified: bool = False) -> str | None:
        """The install folder in Heroic's live list, or None if it isn't listed."""
        data, _ = _read_regular_json(self.root / INSTALLED_MANIFESTS[self.binary])
        if self.binary == "nile":
            return next((row.get("path") for row in data if row.get("id") == self.id), None)
        row = data.get(self.id, {})
        if require_verified and row.get("needs_verification"):
            raise InstallError("Installation incomplete. Repair this game in Heroic.")
        return row.get("install_path")

    def check_removal(self, folder: Path, protected: list[Path]):
        """Epic and Amazon delete only the files listed in their own manifests."""
        Runner.check(self)

    def verify(self, folder: Path):
        # A successful command alone isn't sufficient: Nile can return 0
        # even when it couldn't locate the requested game.
        path = self.registered(require_verified=True)
        if (not path or Path(path) != folder or not folder.is_dir() or folder.resolve() != folder
                or not any(folder.iterdir())):
            raise InstallError("Could not confirm installation. Check or import the folder in Heroic.")


# Runs only inside the Heroic Flatpak. Legendary's update CLI refreshes its
# own manifest, and "info" doesn't export a file we can pass to --manifest.
# Check the exact response the CLI will use, before it prepares any file work.
# Its normal info command has already initialized the zipapp's vendored modules.
EPIC_UPDATE = """
import os
import sys

_, runner, app, version, build, source, folder, *args = sys.argv
sys.path[:0] = [os.path.join(os.environ["XDG_CACHE_HOME"], "legendary", "vendored"), runner]
try:
    from legendary import cli, __version__
except Exception:
    sys.exit(44)

if __version__ != "0.21.1":
    sys.exit(43)

may_write = False

class ConfirmedCore(cli.LegendaryCore):
    def get_cdn_manifest(self, game, platform="Windows", disable_https=False):
        installed = self.get_installed_game(app, skip_sync=True)
        if (game.app_name != app or platform != "Windows" or not installed
                or installed.version != source or installed.install_path != folder
                or installed.needs_verification or installed.is_dlc):
            sys.exit(42)
        result = super().get_cdn_manifest(game, platform, disable_https=disable_https)
        meta = self.load_manifest(result[0]).meta
        if meta.build_version != version or meta.build_id != build:
            sys.exit(42)
        return result

    def prepare_download(self, *args, **kwargs):
        global may_write
        result = super().prepare_download(*args, **kwargs)
        # The zero-download path can remove untagged files immediately.
        may_write = not result[1].dl_size
        return result

    def check_installation_conditions(self, *args, **kwargs):
        global may_write
        result = super().check_installation_conditions(*args, **kwargs)
        if not result.failures:
            may_write = True
        return result

cli.LegendaryCore = ConfirmedCore
sys.argv = [runner, *args]
try:
    cli.main()
except (Exception, SystemExit) as error:
    if may_write or (isinstance(error, SystemExit) and error.code in (42, 43)):
        raise
    sys.exit(44)
if not may_write:
    sys.exit(44)
"""


class Epic(Runner):
    binary = "legendary"
    config_var = "LEGENDARY_CONFIG_PATH"
    config_dir = "legendaryConfig/legendary"

    def info(self):
        return self.command("info", self.id, "--platform", "Windows", "--json")

    def package(self, info: dict, language: str | None = None, steam: str = ""):
        manifest = info["manifest"]
        game = info.get("game")
        return Package(size(manifest["download_size"]), size(manifest["disk_size"]), f"Epic-{self.id}",
                       dlcs=count(game.get("owned_dlc")) if isinstance(game, dict) else 0)

    def install(self, package: Package, base: Path):
        return self.command("-y", "install", self.id, "--platform", "Windows", "--base-path", str(base),
                            "--game-folder", package.folder, "--skip-dlcs", "--skip-sdl")

    def update_build(self, info: dict, version: str) -> str:
        game = info.get("game") or {}
        manifest = info.get("manifest") or {}
        build = manifest.get("build_id")
        if (game.get("app_name") != self.id or game.get("version") != version
                or manifest.get("build_version") != version or not isinstance(build, str) or not build):
            raise InstallError("The update changed. Retry to check the new version.")
        return build

    def update(self, plan: dict, build: str):
        return ["flatpak", "run", "--die-with-parent", "--command=python3",
                f"--env={self.config_var}={self.root / self.config_dir}", APP,
                "-I", "-c", EPIC_UPDATE, f"{BIN}/legendary", self.id, plan["latest"],
                build, plan["installed"], plan["path"], "-y", "update", self.id,
                "--update-only", "--skip-dlcs", "--skip-sdl"]

    @staticmethod
    def update_folder_identity(folder: Path) -> tuple[int, int]:
        if not folder.is_absolute() or ".." in folder.parts:
            raise InstallError("Check the game folder in Heroic.")
        if folder.resolve() != folder:
            raise InstallError("Heroic registered this game through a linked folder. Use Heroic to update it.")
        try:
            info = folder.lstat()
        except FileNotFoundError:
            info = None
        if info is None or not stat.S_ISDIR(info.st_mode):
            raise InstallError("Game folder not found. Reconnect its drive or check it in Heroic.")
        return info.st_dev, info.st_ino

    def verify_update(self, folder: Path, version: str, identity: tuple[int, int]):
        # A no-op can exit successfully with the original registration intact.
        data, _ = _read_regular_json(self.root / INSTALLED_MANIFESTS[self.binary])
        row = data.get(self.id) if isinstance(data, dict) else None
        if (not isinstance(row, dict) or row.get("version") != version
                or row.get("needs_verification") or row.get("is_dlc")
                or (row.get("platform") or "Windows") != "Windows"
                or Path(row.get("install_path") or "") != folder
                or self.update_folder_identity(folder) != identity or not any(folder.iterdir())):
            raise InstallError("Could not confirm the updated version. Check the game in Heroic.")

    def uninstall(self):
        return self.command("-y", "uninstall", self.id)


class Amazon(Runner):
    binary = "nile"
    config_var = "NILE_CONFIG_PATH"
    config_dir = "nile_config"

    def info(self):
        return self.command("install", "--info", "--json", self.id)

    def package(self, info: dict, language: str | None = None, steam: str = ""):
        download = size(info["download_size"])
        return Package(download, size(info.get("disk_size")) or download, f"Amazon-{self.id}")

    def install(self, package: Package, base: Path):
        return self.command("install", "--path", str(base / package.folder), self.id)

    def uninstall(self):
        return self.command("uninstall", self.id)


class GOG(Runner):
    """Windows base games only. GOGDL writes a manifest, Heroic owns the index."""
    binary = "gogdl"
    config_var = "GOGDL_CONFIG_PATH"
    config_dir = "gogdlConfig"

    @property
    def index(self):
        return self.root / "gog_store/installed.json"

    @property
    def data(self):
        return self.root / self.config_dir / "heroic_gogdl"

    @property
    def support(self):
        return self.data / "gog-support" / self.id

    def command(self, *args):
        return super().command("--auth-config-path", str(self.root / "gog_store/auth.json"), *args)

    def check(self):
        super().check()
        if not self.id.isdigit():
            raise InstallError("Unsupported GOG game ID.")
        self.register_only = (self.data / "manifests" / self.id).exists()
        try:
            self.original, _ = _read_regular_json(self.index)
        except FileNotFoundError as error:
            raise InstallError("Check your GOG installation list in Heroic.") from error
        rows = self.original.get("installed") if isinstance(self.original, dict) else None
        if not isinstance(rows, list) or any(not isinstance(row, dict) or
                                             row.get("appName") == self.id for row in rows):
            raise InstallError("Check your GOG installation list in Heroic.")

    def info(self):
        return self.command("info", self.id, "--platform", "windows", "--skip-dlcs")

    def package(self, info: dict, language: str | None = None, steam: str = ""):
        languages = [lang for lang in info.get("languages", [])
                     if isinstance(lang, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,20}", lang)]
        if self.register_only:
            # Registration must match the language GOGDL already downloaded.
            try:
                manifest, _ = _read_regular_json(self.data / "manifests" / self.id)
                language = manifest.get("HGLInstallLanguage") if isinstance(manifest, dict) else None
            except (OSError, ValueError, RuntimeError):
                language = None
        language = choose_language(languages, language, steam)
        sizes = info.get("size", {})

        def total(field):
            return size(info.get(field)) or sum(size(sizes.get(lang, {}).get(field)) for lang in ("*", language))

        build = str(info.get("buildId") or "")
        builds = info.get("builds", {}).get("items", [])
        if not build.isdigit() or not any(str(item.get("build_id")) == build and
                                          item.get("generation") == 2 for item in builds):
            raise InstallError("Use Heroic for this GOG installer format.")
        return Package(total("download_size"), total("disk_size"), info["folder_name"], language,
                       build, str(info.get("versionName") or ""), str(info.get("versionEtag") or ""),
                       tuple(languages), count(info.get("dlcs")))

    def install(self, package: Package, base: Path):
        if self.register_only or (self.data / "manifests" / self.id).exists():
            raise InstallError("GOG already has a manifest for this game. Check it in Heroic.")
        return self.command("download", self.id, "--platform", "windows", "--path", str(base),
                            "--support", str(self.support), "--skip-dlcs",
                            "--lang", package.language, "--build", package.build)

    def verify_download(self, package: Package, folder: Path):
        manifest, _ = _read_regular_json(self.data / "manifests" / self.id)
        if (str(manifest.get("baseProductId")) != self.id or manifest.get("installDirectory") != package.folder
                or manifest.get("HGLdlcs") != [] or (folder / ".gogdl-resume").exists()
                or not folder.is_dir() or folder.resolve() != folder or not any(folder.iterdir())):
            raise InstallError("Could not verify GOG files. Check the folder in Heroic.")
        # GOGDL can fall back to another build if the selected one disappears.
        if (manifest.get("version") != 2 or manifest.get("platform") != "windows"
                or manifest.get("HGLInstallLanguage") != package.language
                or str(manifest.get("buildId")) != package.build):
            raise InstallError("The GOG build or language differs. Import the downloaded folder in Heroic.")
        if self.register_only:
            # Unlike a fresh transfer, recovery has no successful runner exit
            # to rely on. Require independent confirmation from the game folder.
            try:
                info, _ = _read_regular_json(folder / f"goggame-{self.id}.info")
                if not isinstance(info, dict):
                    raise ValueError("Invalid GOG game information")
            except (OSError, ValueError, RuntimeError) as error:
                raise InstallError("Could not verify the local GOG game files. Check or import the folder in Heroic.") from error
            if str(info.get("gameId")) != self.id or str(info.get("buildId")) != package.build:
                raise InstallError("The local GOG game or build differs. Import the downloaded folder in Heroic.")

    def finish(self, package: Package, base: Path, backup: Path):
        folder = base / package.folder
        self.verify_download(package, folder)
        # Heroic rewrites even an unchanged GOG index when another game starts.
        # Compare contents across the download, then guard this final read/write
        # against a concurrent replacement or in-place edit during backup.
        current_stat = self.index.lstat()
        current, _ = _read_regular_json(self.index)
        if current != self.original:
            raise InstallError("GOG library changed during download. Select Install again to finish registration.")
        entry = {
            "appName": self.id, "platform": "windows", "executable": "", "is_dlc": False,
            "install_path": str(folder), "install_size": _format_size(package.disk), "installedDLCs": [],
            "language": package.language, "buildId": package.build, "version": package.version,
            "versionEtag": package.etag, "pinnedVersion": False,
        }
        atomic_json(backup, current)
        atomic_json(self.index, {**current, "installed": [*current["installed"], entry]},
                    expected=current_stat)

    def registered(self):
        data, _ = _read_regular_json(self.index)
        return next((row.get("install_path") for row in data["installed"] if row.get("appName") == self.id), None)

    def check_removal(self, folder: Path, protected: list[Path]):
        # GOGDL has no uninstall command. Heroic deletes the whole folder, so
        # require proof that it holds this game and nothing else we know about.
        super().check_removal(folder, protected)
        if not self.id.isdigit():
            raise InstallError("Unsupported GOG game ID.")
        if folder.is_symlink() or folder.resolve() != folder or os.path.ismount(folder) or any(
                path.is_relative_to(folder) for path in protected):
            raise InstallError("This folder may contain other files. Use Heroic to uninstall this game.")
        if folder.exists() and not (folder / f"goggame-{self.id}.info").is_file() and any(folder.iterdir()):
            raise InstallError("Could not identify the GOG game folder. Use Heroic to uninstall this game.")
        check_mounts(folder, self.support)

    def remove(self, folder: Path, backup: Path):
        """Delete the files first, so an interrupted removal stays listed and can be retried."""
        support = self.support
        check_mounts(folder, support)
        if folder.exists():
            remove_tree(folder, last=f"goggame-{self.id}.info")
        # A stale manifest would make GOGDL patch, and the next install register, missing files.
        (self.data / "manifests" / self.id).unlink(missing_ok=True)
        if support.is_dir() and support.resolve() == support:
            remove_tree(support)
        for _ in range(3):
            current_stat = self.index.lstat()
            current, _ = _read_regular_json(self.index)
            rows = [row for row in current["installed"] if row.get("appName") != self.id]
            atomic_json(backup, current)
            try:
                return atomic_json(self.index, {**current, "installed": rows}, expected=current_stat)
            except InstallError:
                continue  # Another game's entry changed. Reread so it isn't lost.
        raise InstallError("Files removed, but Heroic’s install list kept changing. Select Uninstall again to finish.")


RUNNERS = {"legendary": Epic, "nile": Amazon, "gog": GOG}


def progress(line: str, job: dict):
    """Parse only numeric fields; never retain or forward CLI logs."""
    match = re.search(r"Progress:\s*(\d+(?:\.\d+)?)", line)
    if match:
        job["percent"] = min(99.9, float(match[1]))
    downloaded = re.search(r"Downloaded:\s*([\d]+(?:\.\d+)?) MiB", line)
    if downloaded:
        job["received"] = size(float(downloaded[1]) * MIB)
    speed = re.search(r"Download\s*-\s*(\d+(?:\.\d+)?) MiB", line)
    if speed:
        job["speed"] = size(float(speed[1]) * MIB)
    eta = re.search(r"ETA:\s*(\d{1,3}:\d\d:\d\d)", line)
    if eta:
        job["eta"] = eta[1]
