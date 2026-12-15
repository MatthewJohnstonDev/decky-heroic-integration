from zipfile import ZIP_DEFLATED, ZipFile

name = "decky-heroic-integration"
with ZipFile(name + ".zip", "w", ZIP_DEFLATED) as archive:
    for path in ("plugin.json", "package.json", "main.py", "dist/index.js", "README.md", "LICENSE"):
        archive.write(path, f"{name}/{path}")
