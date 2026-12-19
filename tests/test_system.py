import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from main import Plugin
from py_modules.installers import APP, InstallError
from py_modules.system import choose_language, flatpak_version, parse_vdf, steam_build, steam_language


class SystemTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)

    def test_vdf_keys_are_nested_and_case_insensitive(self):
        data = parse_vdf('"Root" { "Key" "va\\"lue" "Child" { "x" "1" } } "after" "2"')
        self.assertEqual(data, {"root": {"key": 'va\\"lue', "child": {"x": "1"}}, "after": "2"})
        self.assertEqual(parse_vdf('}} "a" { "b" "c"'), {"a": {"b": "c"}})

    def test_steam_language_reads_only_the_client_setting(self):
        self.assertEqual(steam_language(self.home), "")
        (self.home / ".steam").mkdir()
        registry = self.home / ".steam/registry.vdf"
        registry.write_text('"Registry" { "HKCU" { "Software" { "Valve" { "Steam" {'
                            ' "Apps" { "10" { "language" "french" } } "language" "Schinese" } } } } }')
        self.assertEqual(steam_language(self.home), "schinese")
        registry.write_text('"Registry" { "HKCU" { "Software" { "Valve" { "Steam" { "language" "../x" } } } } }')
        self.assertEqual(steam_language(self.home), "")

    def test_language_choice(self):
        offered = ["fr-FR", "en-GB", "zh-Hant", "pt-BR", "es-419"]
        self.assertEqual(choose_language(offered, "pt-BR", "french"), "pt-BR")
        self.assertEqual(choose_language(offered, "de-DE", "french"), "fr-FR")
        self.assertEqual(choose_language(offered, None, "tchinese"), "zh-Hant")
        self.assertEqual(choose_language(offered, None, "latam"), "es-419")
        self.assertEqual(choose_language(offered, None, "german"), "en-GB")
        self.assertEqual(choose_language(["fr-FR", "de-DE"], None, ""), "fr-FR")
        self.assertEqual(choose_language([], None, "german"), "en-US")

    def test_steam_build_uses_the_newest_installed_client(self):
        package = self.home / ".steam/steam/package"
        package.mkdir(parents=True)
        self.assertEqual(steam_build(self.home), "")
        for name, version, age in (("old", "100", 1000), ("new", "200", 0)):
            installed = package / f"steam_client_{name}.installed"
            installed.write_text("")
            (package / f"steam_client_{name}.manifest").write_text(f'"x"\n{{\n\t"version"\t\t"{version}"\n}}')
            os.utime(installed, (1_700_000_000 - age, 1_700_000_000 - age))
        self.assertEqual(steam_build(self.home), "200")

    def test_flatpak_version(self):
        listed = f"org.other.App\t1.0\n{APP}\tv2.22.4\n".encode()
        self.assertEqual(flatpak_version(listed, APP), "v2.22.4")
        self.assertEqual(flatpak_version(f"{APP}\n".encode(), APP), "")
        self.assertEqual(flatpak_version(f"{APP}\t$(bad)\n".encode(), APP), "")

    def test_diagnostics_rpc_tolerates_missing_tools(self):
        with patch.dict(os.environ, {"DECKY_USER_HOME": str(self.home)}):
            plugin = Plugin(db_path=self.home / "plugin/plugin.db")
            self.addCleanup(lambda: asyncio.run(plugin._unload()))
            listed = AsyncMock(return_value=f"{APP}\tv2.22.4\n".encode())
            with patch("main.capture", listed):
                result = asyncio.run(plugin.diagnostics())
            self.assertEqual(result["heroic"], "v2.22.4")
            self.assertEqual(result["steam"], "")
            for failure in (InstallError("no flatpak"), FileNotFoundError(), asyncio.TimeoutError()):
                with patch("main.capture", AsyncMock(side_effect=failure)):
                    self.assertEqual(asyncio.run(plugin.diagnostics())["heroic"], "")


if __name__ == "__main__":
    unittest.main()
