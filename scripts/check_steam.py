"""Read-only hints for maintainers after a Steam update. Does not start Steam."""
import argparse
import re
from pathlib import Path

# Only public-facing names used at the adapter boundary. Never depend on chunk
# filenames or minified variable names. A slash separates alternative spellings.
CHECKS = {
    "Shortcuts": ("RegisterForAppDetails", "strShortcutExe", "strLaunchOptions/strShortcutLaunchOptions",
                  "AddShortcut", "SetShortcutLaunchOptions", "RemoveShortcut", "GetGameID", "RunGame"),
    "Artwork": ("SetCustomArtworkForApp",),
    "Library ownership": ("BIsOwned/subscribed_to", "BIsBorrowed/owner_account_id", "display_name"),
    "Collections": ("collectionStore", "allGamesCollection", "localGamesCollection", "local-install",
                    "UpdateAllApps", "GetAppOverviewByAppID", "RegisterForAppOverviewChanges"),
    "Library tile refresh": ("m_mapApps", "BHasObservables", "most_available_per_client_data"),
    "Collection backups": ("userCollections", "GetUserCollectionsByName", "NewUnsavedCollection",
                           "AsDragDropCollection", "SetAppsAsFavorite", "SetAppsAsHidden"),
    "Store links": ("BuildStoreAppURL", "BuildStoreAppDlcURL"),
    "Install handoff": ("InstallApp", "ResetInstallState", "CancelRequestedInstall", "OpenInstallWizard",
                        "OpenUninstallWizard"),
    "Downloads page": ("/downloads",),
    "Game focus": ("MainRunningAppID", "NavigateToRunningApp", "display_status"),
    "Game Info": ("appDetailsStore", "GetDescriptions", "GetAssociations", "bFastRender", "navRef"),
}


def check_steam(root: Path) -> int:
    # Outdated chunks are often left in steamui. Check only the active install.
    manifest = max((root / "package").glob("steam_client_*.installed"),
                   key=lambda path: path.stat().st_mtime, default=None)
    if not manifest:
        raise FileNotFoundError(f"No Steam client manifest under {root / 'package'}")
    version = manifest.with_suffix(".manifest")
    if version.is_file():
        match = re.search(r'"version"\s+"(\d+)"', version.read_text())
        if match:
            print(f"Steam build {match.group(1)}")
    symbols = {name for group in CHECKS.values() for field in group for name in field.split("/")}
    found = set()
    for line in manifest.read_text().splitlines():
        path = line.partition(",")[0]
        if not re.fullmatch(r"steamui/[^/]+\.js", path):
            continue
        try:
            chunk = (root / path).read_text(errors="replace")
        except FileNotFoundError:
            continue
        found.update(name for name in symbols - found if name in chunk)
        if all(any(n in found for n in field.split("/")) for group in CHECKS.values() for field in group):
            break
    failed = False
    for name, group in CHECKS.items():
        missing = [field for field in group if found.isdisjoint(field.split("/"))]
        if missing:
            failed = True
            print(f"{name} — check {', '.join(missing)}")
        else:
            print(f"{name} — names present")
    print("Static check only. Confirm behavior in Gaming Mode.")
    return int(failed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("steam_root", type=Path, nargs="?", default=Path.home() / ".steam/steam")
    try:
        raise SystemExit(check_steam(parser.parse_args().steam_root))
    except OSError as error:
        parser.error(str(error))
