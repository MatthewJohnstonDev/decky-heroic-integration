"""Package the Decky plugin into a distributable ZIP archive."""
from __future__ import annotations

import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

PLUGIN_NAME = "decky-heroic-integration"
STATIC_FILES = (
    "plugin.json",
    "package.json",
    "main.py",
    "dist/index.js",
    "README.md",
    "MAINTENANCE.md",
    "LICENSE",
)


def build_zip(output_path: Path) -> Path:
    root = Path(__file__).resolve().parent
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output_path, "w", ZIP_DEFLATED) as archive:
        for rel in STATIC_FILES:
            archive.write(root / rel, f"{PLUGIN_NAME}/{rel}")
        py_dir = root / "py_modules"
        if py_dir.is_dir():
            for py_file in sorted(py_dir.glob("*.py")):
                rel = py_file.relative_to(root).as_posix()
                archive.write(py_file, f"{PLUGIN_NAME}/{rel}")
    return output_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Package decky-heroic-integration ZIP")
    parser.add_argument(
        "--output",
        default=f"{PLUGIN_NAME}.zip",
        help="Destination ZIP path (default: decky-heroic-integration.zip)",
    )
    args = parser.parse_args()
    build_zip(Path(args.output))


if __name__ == "__main__":
    main()
