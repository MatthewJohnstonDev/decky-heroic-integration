"""Public Steam Store & ProtonDB metadata fetcher with allowlisted HTTPS hosts and rate limits."""
from __future__ import annotations

import base64
import calendar
import datetime
import email.utils
import gzip
import html
import json
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

try:
    import decky  # type: ignore
except ImportError:  # pragma: no cover
    decky = None

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
REQUEST_TIMEOUT = 10.0
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_IMAGE_BYTES = 3 * 1024 * 1024

ALLOWED_API_HOSTS = {
    "store.steampowered.com",
    "api.steampowered.com",
    "www.protondb.com",
    # Public GOG build lists, for update checks.
    "content-system.gog.com",
}

ALLOWED_MEDIA_SUFFIXES = (
    ".steamstatic.com",
    ".steamcontent.com",
    ".akamaihd.net",
    ".epicgames.com",
    ".gog-statics.com",
    ".gog.com",
    ".amazonaws.com",
    ".cloudfront.net",
    ".media-amazon.com",
)

MIN_HOST_INTERVAL = {
    "store.steampowered.com": 0.35,
    "api.steampowered.com": 0.25,
    "www.protondb.com": 0.50,
    "content-system.gog.com": 1.0,
}

SYSTEM_CA_BUNDLES = (
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
)

BLOCK_TAG_RE = re.compile(r"<(?:br\s*/?|/?(?:p|div|li|ul|ol|h[1-6]|tr)[^>]*)>", re.I)
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")
YEAR_RE = re.compile(r"\b(19[7-9]\d|20\d\d)\b")

DECK_CATEGORY_LABELS = {
    0: "Unknown",
    1: "Unsupported",
    2: "Playable",
    3: "Verified",
}

DECK_CHECK_LABELS = {
    "DefaultControllerConfigFullyFunctional": "Works with default Steam Deck controls",
    "ControllerGlyphsMatchDeckDevice": "Shows Steam Deck controller icons",
    "InterfaceTextIsLegible": "In-game text is readable on Deck",
    "DefaultConfigurationIsPerformant": "Performs well on default graphics settings",
    "ExternalControllersNotSupportedPrimaryPlayer": "External controller support may be limited",
    "UnsupportedAntiCheatConfiguration": "Unsupported anti-cheat configuration",
    "LauncherInteractionIssues": "Launcher may require touch or trackpad input",
    "InterfaceTextIsNotLegible": "Some interface text may be small",
    "FirstTimeSetupRequiresActiveInternetConnection": "Internet required for first-time setup",
    "RequiresManualInvocationOfKeyboard": "May require invoking on-screen keyboard manually",
    "ControllerGlyphsDoNotMatchDeckDevice": "Some button prompts may differ from Deck controls",
    "DefaultControllerConfigNotFullyFunctional": "Default controls may need adjustment",
    "RequiresManualConfiguration": "May require manual graphics configuration",
}

# Exclude Steam-only features like Steam Achievements (22), Steam Cloud (23), Steam Trading Cards (29), Steam Workshop (30)
ALLOWED_STEAM_CATEGORIES = {
    1: "Multi-player",
    2: "Single-player",
    9: "Co-op",
    20: "MMO",
    24: "Shared/Split Screen",
    27: "Cross-Platform Multiplayer",
    28: "Full controller support",
    18: "Partial Controller Support",
    36: "Online PvP",
    37: "Shared/Split Screen PvP",
    38: "Online Co-op",
    39: "Shared/Split Screen Co-op",
    49: "PvP",
    59: "HDR available",
}

_RATE_LOCK = threading.Lock()
_LAST_REQUEST: Dict[str, float] = {}
# A host that answered 429 is paused until this monotonic time.
_COOLDOWN: Dict[str, float] = {}
_REQUESTS = 0
DEFAULT_COOLDOWN = 60.0
MAX_COOLDOWN = 300.0


class RateLimited(urllib.error.URLError):
    """Steam asked for fewer requests. The host stays paused until its cooldown ends."""

    def __init__(self, host: str, seconds: float) -> None:
        super().__init__(f"{host} rate limited")
        self.host = host
        self.seconds = seconds

    def __str__(self) -> str:
        return "Steam is limiting requests. Try again in a few minutes."


def cooldown_remaining(host: str = "store.steampowered.com") -> float:
    with _RATE_LOCK:
        return max(0.0, _COOLDOWN.get(host, 0.0) - time.monotonic())


def request_count() -> int:
    """Network requests attempted so far, so a background job can pace itself."""
    return _REQUESTS


def _retry_after(value: Any) -> float:
    seconds = DEFAULT_COOLDOWN
    if isinstance(value, str) and value.strip():
        try:
            seconds = float(value)
        except ValueError:
            try:
                seconds = email.utils.parsedate_to_datetime(value).timestamp() - time.time()
            except (TypeError, ValueError, IndexError, OverflowError):
                seconds = DEFAULT_COOLDOWN
    if seconds != seconds:  # NaN
        seconds = DEFAULT_COOLDOWN
    return min(MAX_COOLDOWN, max(5.0, seconds))
_SSL_CONTEXT: Optional[ssl.SSLContext] = None
_SSL_LOCK = threading.Lock()


def _log_warning(msg: str) -> None:
    if decky is not None and getattr(decky, "logger", None) is not None:
        try:
            decky.logger.warning(msg)
        except Exception:
            pass


def build_ssl_context() -> ssl.SSLContext:
    """Build an SSL context compatible with Decky Loader's embedded Python on SteamOS."""
    global _SSL_CONTEXT
    with _SSL_LOCK:
        if _SSL_CONTEXT is not None:
            return _SSL_CONTEXT
        try:
            import certifi  # type: ignore

            cafile = certifi.where()
            if cafile and Path(cafile).is_file():
                _SSL_CONTEXT = ssl.create_default_context(cafile=cafile)
                return _SSL_CONTEXT
        except Exception:
            pass
        for bundle in SYSTEM_CA_BUNDLES:
            if Path(bundle).is_file():
                try:
                    _SSL_CONTEXT = ssl.create_default_context(cafile=bundle)
                    return _SSL_CONTEXT
                except Exception:
                    continue
        _SSL_CONTEXT = ssl.create_default_context()
        return _SSL_CONTEXT


def _decompress(raw: bytes, content_encoding: str) -> bytes:
    if not raw or not content_encoding:
        return raw
    enc = content_encoding.strip().lower()
    if "gzip" in enc:
        try:
            return gzip.decompress(raw)
        except Exception:
            return raw
    if "deflate" in enc:
        try:
            return zlib.decompress(raw)
        except zlib.error:
            try:
                return zlib.decompress(raw, -zlib.MAX_WBITS)
            except Exception:
                return raw
    return raw


def clean_html(raw: Any, max_len: int = 1200) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    text = html.unescape(raw)
    text = BLOCK_TAG_RE.sub(" ", text)
    text = TAG_RE.sub("", text)
    text = WS_RE.sub(" ", text).strip()
    if len(text) > max_len:
        text = text[: max_len - 1].rstrip() + "…"
    return text


def safe_media_url(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        parsed = urlsplit(raw)
        host = (parsed.hostname or "").lower()
        if (
            parsed.scheme == "https"
            and host
            and not parsed.username
            and not parsed.password
            and len(raw) <= 2048
            and any(host == s.lstrip(".") or host.endswith(s) for s in ALLOWED_MEDIA_SUFFIXES)
        ):
            return raw
    except ValueError:
        pass
    return None


def _rate_limit(host: str) -> None:
    global _REQUESTS
    interval = MIN_HOST_INTERVAL.get(host, 0.25)
    with _RATE_LOCK:
        now = time.monotonic()
        last = _LAST_REQUEST.get(host, 0.0)
        wait = interval - (now - last)
        if wait > 0:
            time.sleep(wait)
        _LAST_REQUEST[host] = time.monotonic()
        _REQUESTS += 1


def _http_get(url: str, *, allow_media_hosts: bool = False, max_bytes: int = MAX_JSON_BYTES) -> Tuple[bytes, str]:
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host or parsed.username or parsed.password:
        raise ValueError("Refused non-HTTPS or malformed URL")
    if allow_media_hosts:
        if not safe_media_url(url):
            raise ValueError(f"Host not in media allowlist: {host}")
    elif host not in ALLOWED_API_HOSTS:
        raise ValueError(f"Host not in API allowlist: {host}")

    remaining = cooldown_remaining(host)
    if remaining > 0:
        raise RateLimited(host, remaining)
    _rate_limit(host)
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, image/*;q=0.8",
            "Accept-Encoding": "gzip, deflate",
        },
        method="GET",
    )
    ctx = build_ssl_context()
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT, context=ctx) as resp:
            ctype = str(resp.headers.get("Content-Type") or "")
            cenc = str(resp.headers.get("Content-Encoding") or "")
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise ValueError("Response exceeded size limit")
            return _decompress(data, cenc), ctype
    except urllib.error.HTTPError as exc:
        headers = getattr(exc, "headers", None)
        retry = headers.get("Retry-After") if headers is not None else None
        if exc.code == 429 or (exc.code == 503 and retry):
            delay = _retry_after(retry)
            with _RATE_LOCK:
                _COOLDOWN[host] = max(_COOLDOWN.get(host, 0.0), time.monotonic() + delay)
            _log_warning(f"{host} asked for fewer requests. Pausing for {int(delay)} s.")
            exc.close()
            raise RateLimited(host, delay) from None
        _log_warning(f"HTTP GET failed for {host}: HTTP {exc.code}")
        raise
    except Exception as exc:
        _log_warning(f"HTTP GET failed for {host}: {type(exc).__name__}: {exc}")
        raise


def _http_get_json(url: str) -> Any:
    raw, _ = _http_get(url, allow_media_hosts=False, max_bytes=MAX_JSON_BYTES)
    return json.loads(raw.decode("utf-8", errors="replace"))


def parse_store_search(payload: Any) -> List[Dict[str, Any]]:
    """Only a valid storesearch response can establish a cacheable miss."""
    if not isinstance(payload, dict) or not payload.get("success", True) or payload.get("error"):
        raise ValueError("Steam search failed")
    items = payload.get("items")
    if not isinstance(items, list):
        raise ValueError("Invalid Steam search response")
    out: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("Invalid Steam search item")
        if item.get("type") not in (None, "app"):
            continue
        app_id = item.get("id")
        name = item.get("name")
        if type(app_id) is not int or app_id <= 0 or not isinstance(name, str) or not name.strip():
            raise ValueError("Invalid Steam search app")
        out.append(
            {
                "steamAppId": app_id,
                "title": name.strip(),
                "capsuleImage": safe_media_url(item.get("tiny_image")),
                "developers": [],
                "releaseYear": None,
            }
        )
        if len(out) >= 15:
            break
    return out


def _parse_release_timestamp(release_date: Optional[str], release_year: Optional[int]) -> Optional[int]:
    if release_date:
        cleaned = release_date.strip()
        for fmt in ("%d %b, %Y", "%b %d, %Y", "%d %B, %Y", "%B %d, %Y", "%Y-%m-%d", "%b %Y", "%B %Y"):
            try:
                dt = datetime.datetime.strptime(cleaned, fmt)
                return int(calendar.timegm(dt.timetuple()))
            except ValueError:
                continue
    if isinstance(release_year, int) and 1970 <= release_year <= 2100:
        return int(calendar.timegm(datetime.datetime(release_year, 1, 1).timetuple()))
    return None


def parse_app_details(steam_app_id: int, payload: Any) -> Optional[Dict[str, Any]]:
    """Parse Steam's appdetails response, omitting Steam-only ownership/achievement claims."""
    if not isinstance(payload, dict):
        return None
    entry = payload.get(str(steam_app_id))
    if not isinstance(entry, dict) or not entry.get("success"):
        return None
    data = entry.get("data")
    if not isinstance(data, dict):
        return None

    release_info = data.get("release_date") if isinstance(data.get("release_date"), dict) else {}
    release_date = clean_html(release_info.get("date"), max_len=60) or None
    year_match = YEAR_RE.search(release_date or "")
    release_year = int(year_match.group(1)) if year_match else None
    release_ts = _parse_release_timestamp(release_date, release_year)

    genres: List[str] = []
    for g in data.get("genres") or []:
        if isinstance(g, dict):
            desc = clean_html(g.get("description"), max_len=60)
            if desc and desc not in genres:
                genres.append(desc)

    features: List[str] = []
    for cat in data.get("categories") or []:
        if isinstance(cat, dict) and cat.get("id") in ALLOWED_STEAM_CATEGORIES:
            label = ALLOWED_STEAM_CATEGORIES[int(cat["id"])]
            if label not in features:
                features.append(label)

    screenshots: List[Dict[str, str]] = []
    for shot in data.get("screenshots") or []:
        if not isinstance(shot, dict):
            continue
        full = safe_media_url(shot.get("path_full"))
        thumb = safe_media_url(shot.get("path_thumbnail")) or full
        if full and thumb:
            screenshots.append({"full": full, "thumbnail": thumb})
        if len(screenshots) >= 8:
            break

    mc = data.get("metacritic") if isinstance(data.get("metacritic"), dict) else {}
    mc_score = mc.get("score") if isinstance(mc.get("score"), int) else None

    developers = [
        clean_html(d, max_len=120)
        for d in (data.get("developers") or [])
        if isinstance(d, str) and d.strip()
    ]
    publishers = [
        clean_html(p, max_len=120)
        for p in (data.get("publishers") or [])
        if isinstance(p, str) and p.strip()
    ]

    cdn_base = f"https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{steam_app_id}"
    return {
        "steamAppId": int(steam_app_id),
        "title": clean_html(data.get("name"), max_len=240) or f"App {steam_app_id}",
        "shortDescription": clean_html(data.get("short_description"), max_len=900) or None,
        "developers": developers,
        "publishers": publishers,
        "releaseDate": release_date,
        "releaseYear": release_year,
        "releaseTimestamp": release_ts,
        "genres": genres[:8],
        "features": features[:8],
        "metacritic": mc_score,
        "headerImage": safe_media_url(data.get("header_image")) or f"{cdn_base}/header.jpg",
        "capsuleImage": safe_media_url(data.get("capsule_imagev5"))
        or safe_media_url(data.get("capsule_image"))
        or f"{cdn_base}/capsule_616x353.jpg",
        "gridImage": f"{cdn_base}/library_600x900_2x.jpg",
        "heroImage": f"{cdn_base}/library_hero.jpg",
        "logoImage": f"{cdn_base}/logo.png",
        "screenshots": screenshots,
        "storeUrl": f"https://store.steampowered.com/app/{steam_app_id}/",
    }


def parse_reviews_summary(payload: Any) -> Optional[Dict[str, Any]]:
    """Parse Steam review summary from IUserReviewsService/GetAppReviews/v1 or legacy appreviews."""
    if not isinstance(payload, dict):
        return None
    body = payload.get("response") if isinstance(payload.get("response"), dict) else payload
    if not isinstance(body, dict):
        return None
    if "success" in body and body.get("success") != 1:
        return None
    qs = body.get("query_summary")
    if not isinstance(qs, dict):
        return None
    total = int(qs.get("total_reviews") or 0)
    positive = int(qs.get("total_positive") or 0)
    if total <= 0:
        return None
    percent = round((positive / total) * 100)
    return {
        "scoreDesc": clean_html(qs.get("review_score_desc"), max_len=80) or "Reviewed",
        "total": total,
        "positive": positive,
        "percent": percent,
    }


def parse_deck_compat(payload: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(payload, dict):
        return None
    results = payload.get("results")
    if not isinstance(results, dict):
        return None
    def platform(prefix: str, namespace: str, maximum: int) -> Dict[str, Any]:
        category = results.get(prefix + "resolved_category")
        if type(category) is not int or not 0 <= category <= maximum:
            category = 0  # Valve returns null when this device has no rating.
        checks = []
        items = results.get(prefix + "resolved_items")
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            token = item.get("loc_token")
            display = item.get("display_type")
            if not isinstance(token, str) or type(display) is not int or not 0 <= display <= 4:
                continue
            if not re.fullmatch("#" + namespace + r"_TestResult_[A-Za-z0-9_]+", token):
                continue
            check = {"locToken": token, "displayType": display}
            if not prefix:
                name = token.split("_TestResult_")[-1]
                check["text"] = DECK_CHECK_LABELS.get(name) or re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name)
                check["passed"] = display == 4
            checks.append(check)
        return {"category": category, "checks": checks}

    if not any(key in results for key in ("resolved_category", "steamos_resolved_category",
                                          "machine_resolved_category", "frame_resolved_category")):
        return None
    deck = platform("", "SteamDeckVerified", 3)
    deck["label"] = DECK_CATEGORY_LABELS[deck["category"]]
    deck["platforms"] = {
        "steamOS": platform("steamos_", "SteamOS", 2),
        "machine": platform("machine_", "SteamMachine", 3),
        "frame": platform("frame_", "SteamFrame", 3),
    }
    return deck


def parse_protondb(payload: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(payload, dict):
        return None
    tier = str(payload.get("tier") or "").strip().lower()
    if tier not in {"native", "platinum", "gold", "silver", "bronze", "borked"}:
        return None
    total = payload.get("total")
    return {
        "tier": tier.capitalize(),
        "total": int(total) if isinstance(total, int) and total >= 0 else 0,
    }


def search_steam_store(query: str) -> List[Dict[str, Any]]:
    """Query Steam's public storesearch API for candidate games."""
    cleaned = query.strip()
    if not cleaned:
        return []
    encoded = urllib.parse.urlencode({"term": cleaned, "l": "english", "cc": "US"})
    url = f"https://store.steampowered.com/api/storesearch/?{encoded}"
    payload = _http_get_json(url)
    return parse_store_search(payload)


def fetch_deck_compat(app_id: int, strict: bool = False) -> Optional[Dict[str, Any]]:
    """Valve's Deck report, or None. With `strict`, a rate limit is raised instead."""
    url = (
        "https://store.steampowered.com/saleaction/ajaxgetdeckappcompatibilityreport"
        f"?nAppID={int(app_id)}"
    )
    try:
        return parse_deck_compat(_http_get_json(url))
    except (OSError, ValueError, urllib.error.URLError) as exc:
        if strict and isinstance(exc, RateLimited):
            raise
        return None


def _app_details(app_id: int) -> Optional[Dict[str, Any]]:
    details_url = f"https://store.steampowered.com/api/appdetails?appids={app_id}&l=english"
    return parse_app_details(app_id, _http_get_json(details_url))


def fetch_app_basics(steam_app_id: int) -> Optional[Dict[str, Any]]:
    """Developers and release year from a single request, as match evidence."""
    details = _app_details(int(steam_app_id))
    if not details:
        return None
    return {"developers": details.get("developers") or [], "releaseYear": details.get("releaseYear")}


def fetch_app_candidate(steam_app_id: int) -> Optional[Dict[str, Any]]:
    """Candidate card data for a direct Steam AppID lookup."""
    details = _app_details(int(steam_app_id))
    if not details:
        return None
    return {
        "steamAppId": int(steam_app_id),
        "title": details.get("title") or f"App {int(steam_app_id)}",
        "capsuleImage": details.get("capsuleImage") or details.get("headerImage"),
        "developers": details.get("developers") or [],
        "releaseYear": details.get("releaseYear"),
    }


def fetch_steam_metadata(steam_app_id: int, strict: bool = False) -> Optional[Dict[str, Any]]:
    """Fetch public Steam details, reviews summary, Deck compat, and ProtonDB summary.

    Secondary lookups are best effort. With `strict`, a rate limit on any of
    them is raised, so a background job waits instead of caching partial data.
    """
    app_id = int(steam_app_id)
    details = _app_details(app_id)
    if not details:
        return None

    # Best-effort secondary public lookups (offline/partial failure never breaks core details)
    reviews = None
    try:
        rev_params = urllib.parse.urlencode(
            {
                "appid": app_id,
                "filter": 0,
                "review_type": 0,
                "language": "all",
                "purchase_type": "all",
                "num_per_page": 1,
            }
        )
        rev_url = f"https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?{rev_params}"
        reviews = parse_reviews_summary(_http_get_json(rev_url))
    except (OSError, ValueError, urllib.error.URLError) as exc:
        if strict and isinstance(exc, RateLimited):
            raise

    deck_compat = fetch_deck_compat(app_id, strict)

    proton_db = None
    try:
        pdb_url = f"https://www.protondb.com/api/v1/reports/summaries/{app_id}.json"
        proton_db = parse_protondb(_http_get_json(pdb_url))
    except (OSError, ValueError, urllib.error.URLError) as exc:
        if strict and isinstance(exc, RateLimited):
            raise

    details["reviews"] = reviews
    details["deckCompat"] = deck_compat
    details["protonDb"] = proton_db
    details["provenanceNote"] = (
        "Metadata, reviews, and compatibility reflect the Steam release and may differ "
        "from your Epic, GOG, or Amazon build."
    )
    return details


def fetch_image_base64(urls: List[Optional[str]]) -> Optional[Dict[str, str]]:
    """Fetch the first reachable allowlisted image URL and return base64 + mime extension."""
    for url in urls:
        safe = safe_media_url(url)
        if not safe:
            continue
        try:
            raw, ctype = _http_get(safe, allow_media_hosts=True, max_bytes=MAX_IMAGE_BYTES)
        except (OSError, ValueError, urllib.error.URLError):
            continue
        if len(raw) < 64:
            continue
        ext = "jpg"
        lower_ct = ctype.lower()
        if "png" in lower_ct or raw.startswith(b"\x89PNG"):
            ext = "png"
        elif "jpeg" in lower_ct or "jpg" in lower_ct or raw.startswith(b"\xff\xd8"):
            ext = "jpg"
        else:
            # Steam SetCustomArtworkForApp accepts 'jpg' or 'png' only
            continue
        return {
            "base64": base64.b64encode(raw).decode("ascii"),
            "ext": ext,
            "sourceUrl": safe,
        }
    return None
