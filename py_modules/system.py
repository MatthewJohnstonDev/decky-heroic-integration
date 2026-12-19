"""Read-only facts about this device, for installer defaults and diagnostics."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, List

_TOKEN = re.compile(r'"((?:[^"\\]|\\.)*)"|([{}])')
MAX_VDF_BYTES = 4 * 1024 * 1024

# Steam's language names, mapped to locale prefixes in order of preference.
STEAM_LOCALES: Dict[str, List[str]] = {
    "english": ["en-US", "en"],
    "german": ["de"],
    "french": ["fr"],
    "spanish": ["es-ES", "es"],
    "latam": ["es-419", "es-MX", "es"],
    "italian": ["it"],
    "polish": ["pl"],
    "russian": ["ru"],
    "schinese": ["zh-Hans", "zh-CN", "zh"],
    "tchinese": ["zh-Hant", "zh-TW", "zh"],
    "japanese": ["ja"],
    "koreana": ["ko"],
    "brazilian": ["pt-BR", "pt"],
    "portuguese": ["pt-PT", "pt"],
    "turkish": ["tr"],
    "czech": ["cs"],
    "hungarian": ["hu"],
    "dutch": ["nl"],
    "swedish": ["sv"],
    "danish": ["da"],
    "finnish": ["fi"],
    "norwegian": ["nb", "no"],
    "ukrainian": ["uk"],
    "romanian": ["ro"],
    "bulgarian": ["bg"],
    "greek": ["el"],
    "thai": ["th"],
    "vietnamese": ["vi"],
    "arabic": ["ar"],
    "indonesian": ["id"],
}


def parse_vdf(text: str) -> Dict[str, Any]:
    """Parse Valve's text KeyValues format. Keys are lowercased."""
    stack: List[Dict[str, Any]] = [{}]
    key = None
    for match in _TOKEN.finditer(text):
        value, brace = match.group(1), match.group(2)
        if brace == "{":
            child: Dict[str, Any] = {}
            if key is not None:
                stack[-1][key.lower()] = child
            stack.append(child)
            key = None
        elif brace == "}":
            if len(stack) > 1:
                stack.pop()
            key = None
        elif key is None:
            key = value
        else:
            stack[-1][key.lower()] = value
            key = None
    return stack[0]


def _read_text(path: Path) -> str:
    with path.open("rb") as stream:
        return stream.read(MAX_VDF_BYTES).decode("utf-8", errors="replace")


def steam_language(home: Path) -> str:
    """Steam's interface language, such as "english". Empty if unknown."""
    try:
        node: Any = parse_vdf(_read_text(home / ".steam/registry.vdf"))
    except OSError:
        return ""
    for part in ("registry", "hkcu", "software", "valve", "steam", "language"):
        node = node.get(part) if isinstance(node, dict) else None
    return node.lower() if isinstance(node, str) and re.fullmatch(r"[a-zA-Z_]{2,20}", node) else ""


def choose_language(languages: List[str], requested: str | None, steam: str) -> str:
    """The requested language if offered, else Steam's language, else English, else the first."""
    if requested in languages:
        return requested
    for wanted in [*STEAM_LOCALES.get(steam, []), "en-US", "en"]:
        wanted = wanted.lower()
        for language in languages:
            code = language.lower()
            if code == wanted or code.startswith(wanted + "-"):
                return language
    return next(iter(languages), "en-US")


def steam_build(home: Path) -> str:
    """The build number of the Steam client that is installed now."""
    try:
        package = home / ".steam/steam/package"
        manifest = max(package.glob("steam_client_*.installed"),
                       key=lambda path: path.stat().st_mtime, default=None)
        if manifest:
            match = re.search(r'"version"\s+"(\d{1,20})"', _read_text(manifest.with_suffix(".manifest")))
            if match:
                return match.group(1)
    except OSError:
        pass
    return ""


def flatpak_version(output: bytes, app: str) -> str:
    """Read one app's version from `flatpak list --app --columns=application,version`."""
    for line in output.decode(errors="replace").splitlines():
        fields = line.split()
        if fields[:1] == [app] and len(fields) > 1 and re.fullmatch(r"[\w.+-]{1,40}", fields[1]):
            return fields[1]
    return ""
