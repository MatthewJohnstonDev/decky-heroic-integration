"""Heroic Flatpak runner adapters. Only the runners handle storefront sessions."""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path

from .heroic import INSTALLED_MANIFESTS, _format_size, _read_regular_json


class InstallError(Exception):
    """A message safe to show in Gaming Mode. Never relay raw runner output."""


APP = "com.heroicgameslauncher.hgl"
BIN = "/app/bin/heroic/resources/app.asar.unpacked/build/bin/x64/linux"
MIB = 1024 ** 2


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


@dataclass(frozen=True)
class Package:
    download: int
    disk: int
    folder: str
    language: str = ""
    build: str = ""
    version: str = ""
    etag: str = ""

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

    def registered(self) -> str | None:
        """The install folder in Heroic's live list, or None if it isn't listed."""
        data, _ = _read_regular_json(self.root / INSTALLED_MANIFESTS[self.binary])
        if self.binary == "nile":
            return next((row.get("path") for row in data if row.get("id") == self.id), None)
        return data.get(self.id, {}).get("install_path")

    def check_removal(self, folder: Path, protected: list[Path]):
        """Epic and Amazon delete only the files listed in their own manifests."""
        Runner.check(self)

    def verify(self, folder: Path):
        # A successful command alone isn't sufficient: Nile can return 0
        # even when it couldn't locate the requested game.
        path = self.registered()
        if (not path or Path(path) != folder or not folder.is_dir() or folder.resolve() != folder
                or not any(folder.iterdir())):
            raise InstallError("Could not confirm installation. Check or import the folder in Heroic.")


class Epic(Runner):
    binary = "legendary"
    config_var = "LEGENDARY_CONFIG_PATH"
    config_dir = "legendaryConfig/legendary"

    def info(self):
        return self.command("info", self.id, "--platform", "Windows", "--json")

    def package(self, info: dict):
        manifest = info["manifest"]
        return Package(size(manifest["download_size"]), size(manifest["disk_size"]), f"Epic-{self.id}")

    def install(self, package: Package, base: Path):
        return self.command("-y", "install", self.id, "--platform", "Windows", "--base-path", str(base),
                            "--game-folder", package.folder, "--skip-dlcs", "--skip-sdl")

    def uninstall(self):
        return self.command("-y", "uninstall", self.id)


class Amazon(Runner):
    binary = "nile"
    config_var = "NILE_CONFIG_PATH"
    config_dir = "nile_config"

    def info(self):
        return self.command("install", "--info", "--json", self.id)

    def package(self, info: dict):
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

    def package(self, info: dict):
        languages = [lang for lang in info.get("languages", []) if re.fullmatch(r"[a-zA-Z0-9_-]+", lang)]
        language = next((lang for lang in languages if lang.startswith("en")), next(iter(languages), "en-US"))
        sizes = info.get("size", {})

        def total(field):
            return size(info.get(field)) or sum(size(sizes.get(lang, {}).get(field)) for lang in ("*", language))

        build = str(info.get("buildId") or "")
        builds = info.get("builds", {}).get("items", [])
        if not build.isdigit() or not any(str(item.get("build_id")) == build and
                                          item.get("generation") == 2 for item in builds):
            raise InstallError("Use Heroic for this GOG installer format.")
        return Package(total("download_size"), total("disk_size"), info["folder_name"], language,
                       build, str(info.get("versionName") or ""), str(info.get("versionEtag") or ""))

    def install(self, package: Package, base: Path):
        if self.register_only or (self.data / "manifests" / self.id).exists():
            raise InstallError("GOG already has a manifest for this game. Check it in Heroic.")
        return self.command("download", self.id, "--platform", "windows", "--path", str(base),
                            "--support", str(self.data / "gog-support" / self.id), "--skip-dlcs",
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

    def remove(self, folder: Path, backup: Path):
        """Delete the files first, so an interrupted removal stays listed and can be retried."""
        info = folder / f"goggame-{self.id}.info"
        if folder.exists():
            for entry in list(folder.iterdir()):
                if entry == info:
                    continue  # Last, because it identifies the folder on a retry.
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
                else:
                    entry.unlink()
            info.unlink(missing_ok=True)
            folder.rmdir()
        # A stale manifest would make GOGDL patch, and the next install register, missing files.
        (self.data / "manifests" / self.id).unlink(missing_ok=True)
        support = self.data / "gog-support" / self.id
        if support.is_dir() and support.resolve() == support:
            shutil.rmtree(support)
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
