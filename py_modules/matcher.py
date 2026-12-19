"""Conservative cross-store identity matcher for Heroic games -> Steam Store catalogue."""
from __future__ import annotations

import difflib
import re
import unicodedata
from typing import Any, Dict, List, Optional, Set, Tuple

AUTO_ACCEPT_MIN_SCORE = 0.88
AUTO_ACCEPT_MIN_MARGIN = 0.10

ROMAN_MAP = {
    "ii": "2",
    "iii": "3",
    "iv": "4",
    "v": "5",
    "vi": "6",
    "vii": "7",
    "viii": "8",
    "ix": "9",
    "x": "10",
    "xi": "11",
    "xii": "12",
}

EXTRA_RE = re.compile(
    r"\b(dlc|demo|playtest|soundtrack|ost|artbook|art book|beta|dedicated server|"
    r"season pass|expansion|sound track|digital extras|bonus content|starter pack|"
    r"upgrade pack|character pack|skin pack|map pack|benchmark|sdk|mod tools|"
    r"upgrade|in[- ]game editor|pre[- ]game editor|resource archiver|modkit|devkit)\b",
    re.I,
)

# Variants that distinguish meaningfully different releases (must not silently cross-match)
STRICT_VARIANT_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("remastered", re.compile(r"\b(remastered|remaster)\b", re.I)),
    ("remake", re.compile(r"\bremake\b", re.I)),
    ("classic", re.compile(r"\bclassic\b", re.I)),
    ("vr", re.compile(r"\b(vr|virtual reality)\b", re.I)),
    ("collection", re.compile(r"\b(collection|trilogy|anthology|bundle|pack)\b", re.I)),
    ("hd", re.compile(r"\bhd\b", re.I)),
]

# Soft edition suffixes that often differ between Epic/GOG and Steam for the same base release
SOFT_EDITION_RE = re.compile(
    r"\b("
    r"game of the year edition|game of the year|goty edition|goty|"
    r"definitive edition|complete edition|enhanced edition|ultimate edition|"
    r"director'?s cut|gold edition|deluxe edition|anniversary edition|"
    r"special edition|standard edition|royal edition|imperial edition|"
    r"legendary edition|extended edition|collector'?s edition|digital deluxe|"
    r"celebration edition|20 year celebration|"
    r"edition"
    r")\b",
    re.I,
)
STRICT_SEARCH_STRIP_RE = re.compile(r"\b(remastered|remaster|classic|hd)\b", re.I)
SEARCH_SEPARATOR_RE = re.compile(r"\s*[:–—]\s*|\s+-\s+")

TRADEMARK_RE = re.compile(r"[®™©]")
PUNCT_RE = re.compile(r"[^a-z0-9\s]")
WS_RE = re.compile(r"\s+")
NUM_TOKEN_RE = re.compile(r"\b\d+\b")
CORP_SUFFIX_RE = re.compile(
    r"\b(inc|llc|ltd|corp|co|gmbh|sarl|sas|ab|oy|kk|s\.r\.o|studios?|games?|entertainment|interactive|software|digital|publishing)\b",
    re.I,
)


def _strip_accents(text: str) -> str:
    return "".join(
        ch for ch in unicodedata.normalize("NFKD", text) if not unicodedata.combining(ch)
    )


def normalize_title(title: str) -> str:
    """Normalize a game title for deterministic comparison."""
    text = _strip_accents(TRADEMARK_RE.sub("", title or "")).lower()
    text = text.replace("&", " and ")
    text = PUNCT_RE.sub(" ", text)
    tokens = text.split()
    converted = [ROMAN_MAP.get(tok, tok) for tok in tokens]
    return " ".join(converted)


def base_title(title: str) -> str:
    """Strip soft edition suffixes while keeping core title and strict variant words."""
    norm = normalize_title(title)
    stripped = SOFT_EDITION_RE.sub(" ", norm)
    return WS_RE.sub(" ", stripped).strip() or norm


def search_query_for_title(title: str) -> str:
    """Produce a clean query string for Steam Store search."""
    cleaned = TRADEMARK_RE.sub("", title or "").strip()
    # Strip trailing parenthetical store/branch notes like "(GOG)" or "(Test branch)".
    cleaned = re.sub(r"\s*\((?:gog|epic|amazon|pc|classic|test branch)\)\s*$", "", cleaned, flags=re.I)
    # Steam storesearch treats standalone dashes/colons inconsistently (e.g. "Alba - X" returns 0).
    cleaned = SEARCH_SEPARATOR_RE.sub(" ", cleaned)
    cleaned = cleaned.replace("’", "'")
    return WS_RE.sub(" ", cleaned).strip()


def parse_steam_app_id(query: str) -> Optional[int]:
    """Extract a Steam AppID from a bare number, '#12345', or Steam store URL."""
    cleaned = (query or "").strip()
    match = re.fullmatch(r"#?(\d{1,10})", cleaned)
    if not match:
        match = re.search(r"store\.steampowered\.com/app/(\d{1,10})(?:[/?#]|$)", cleaned, re.I)
    if not match:
        return None
    app_id = int(match.group(1))
    return app_id if app_id > 0 else None


def search_queries_for_title(title: str) -> List[str]:
    """Ordered search queries: cleaned full title, edition-stripped, variant-stripped, number-stripped.

    Fallbacks affect only the Steam search term; candidate scoring always uses the original title.
    """
    primary = search_query_for_title(title)
    if not primary:
        return []
    queries = [primary]
    seen = {primary.casefold()}

    def add(candidate: str) -> None:
        cleaned = re.sub(r"\s+\b(?:the|of|a)\b\s*$", "", WS_RE.sub(" ", candidate).strip(), flags=re.I).strip()
        if cleaned and cleaned.casefold() not in seen:
            queries.append(cleaned)
            seen.add(cleaned.casefold())

    for pattern in (SOFT_EDITION_RE, STRICT_SEARCH_STRIP_RE):
        add(pattern.sub(" ", queries[-1]))
    # Some classics list a franchise number on Heroic/GOG but omit it on Steam (e.g. "Thief 3 Deadly Shadows").
    without_mid_num = re.sub(r"^(\S+(?:\s+\S+)?)\s+(?:\d{1,2}|ii|iii|iv|v|vi|vii|viii|ix|x)\s+(\S.*)$", r"\1 \2", queries[-1], flags=re.I)
    add(without_mid_num)
    return queries


def _strict_variants(title: str) -> Set[str]:
    norm = normalize_title(title)
    return {name for name, pat in STRICT_VARIANT_PATTERNS if pat.search(norm)}


def _is_extra(title: str) -> bool:
    return bool(EXTRA_RE.search(title or ""))


def _numbers(norm_title: str) -> List[str]:
    return NUM_TOKEN_RE.findall(norm_title)


def _normalize_company(name: Optional[str]) -> str:
    if not name:
        return ""
    text = _strip_accents(TRADEMARK_RE.sub("", name)).lower()
    text = PUNCT_RE.sub(" ", text)
    text = CORP_SUFFIX_RE.sub(" ", text)
    return WS_RE.sub(" ", text).strip()


def _company_matches(heroic_dev: Optional[str], candidate_devs: List[str]) -> bool:
    src = _normalize_company(heroic_dev)
    if not src or not candidate_devs:
        return False
    for dev in candidate_devs:
        cand = _normalize_company(dev)
        if not cand:
            continue
        if src == cand or src in cand or cand in src:
            return True
        if difflib.SequenceMatcher(None, src, cand).ratio() >= 0.85:
            return True
    return False


def score_candidate(
    source_title: str,
    candidate: Dict[str, Any],
    source_developer: Optional[str] = None,
    source_year: Optional[int] = None,
) -> Dict[str, Any]:
    """Score a single Steam Store search candidate against a Heroic game."""
    cand_title = str(candidate.get("title") or candidate.get("name") or "").strip()
    src_norm = normalize_title(source_title)
    cand_norm = normalize_title(cand_title)
    src_base = base_title(source_title)
    cand_base = base_title(cand_title)

    reasons: List[str] = []
    warnings: List[str] = []
    blocked = False

    # Reject non-game extras unless source itself is an extra
    src_extra = _is_extra(source_title)
    cand_extra = _is_extra(cand_title)
    if cand_extra and not src_extra:
        blocked = True
        warnings.append("DLC, demo, soundtrack, or extra content")

    # Strict variant mismatch check (Remastered / Remake / VR / Classic / Collection / HD)
    src_variants = _strict_variants(source_title)
    cand_variants = _strict_variants(cand_title)
    variant_mismatch = src_variants != cand_variants
    if variant_mismatch:
        blocked = True
        diff = sorted((cand_variants - src_variants) | (src_variants - cand_variants))
        warnings.append(f"Edition/variant differs ({', '.join(diff)})")

    # Sequel / number consistency check on base title
    src_nums = _numbers(src_base)
    cand_nums = _numbers(cand_base)
    number_mismatch = src_nums != cand_nums
    if number_mismatch:
        blocked = True
        warnings.append("Sequel or numbering differs")

    # Core title similarity
    if src_norm and src_norm == cand_norm:
        score = 0.94
        reasons.append("Exact normalized title match")
    elif src_base and src_base == cand_base:
        score = 0.89 if not variant_mismatch else 0.72
        reasons.append("Exact base title match")
        if src_norm != cand_norm:
            warnings.append("Edition suffix differs")
    else:
        ratio_full = difflib.SequenceMatcher(None, src_norm, cand_norm).ratio()
        ratio_base = difflib.SequenceMatcher(None, src_base, cand_base).ratio()
        src_tokens = set(src_base.split())
        cand_tokens = set(cand_base.split())
        jaccard = (
            len(src_tokens & cand_tokens) / len(src_tokens | cand_tokens)
            if (src_tokens and cand_tokens)
            else 0.0
        )
        score = 0.55 * max(ratio_full, ratio_base) + 0.45 * jaccard
        if score >= 0.8:
            reasons.append("Close title match")

    # Apply penalties for mismatches
    if cand_extra and not src_extra:
        score *= 0.25
    if variant_mismatch:
        score = min(score, 0.74)
    if number_mismatch:
        score = min(score, 0.55)

    # Developer evidence boost
    cand_devs = candidate.get("developers") or []
    if isinstance(cand_devs, str):
        cand_devs = [cand_devs]
    if source_developer and _company_matches(source_developer, cand_devs):
        score = min(0.99, score + 0.05)
        reasons.append("Developer matches")

    # Release year evidence boost / mismatch warning
    cand_year = candidate.get("releaseYear")
    if isinstance(source_year, int) and isinstance(cand_year, int):
        delta = abs(source_year - cand_year)
        if delta <= 1:
            score = min(0.99, score + 0.03)
            reasons.append("Release year matches")
        elif delta >= 4:
            score = max(0.0, score - 0.12)
            blocked = True
            warnings.append(f"Release year differs ({source_year} vs {cand_year})")

    score = round(max(0.0, min(1.0, score)), 3)
    return {
        "steamAppId": int(candidate["steamAppId"]),
        "title": cand_title,
        "capsuleImage": candidate.get("capsuleImage"),
        "developers": list(cand_devs),
        "releaseYear": cand_year,
        "score": score,
        "blocked": blocked,
        "reasons": reasons,
        "warnings": warnings,
    }


def evaluate_matches(
    source_title: str,
    raw_candidates: List[Dict[str, Any]],
    source_developer: Optional[str] = None,
    source_year: Optional[int] = None,
    limit: int = 6,
) -> Dict[str, Any]:
    """Rank candidates and decide auto-accept vs ambiguous vs unmatched."""
    seen: Set[int] = set()
    scored: List[Dict[str, Any]] = []
    for raw in raw_candidates:
        app_id = raw.get("steamAppId")
        if not isinstance(app_id, int) or app_id <= 0 or app_id in seen:
            continue
        seen.add(app_id)
        scored.append(score_candidate(source_title, raw, source_developer, source_year))

    scored.sort(key=lambda c: (-c["score"], c["blocked"], c["steamAppId"]))
    top_candidates = scored[: max(1, limit)]

    if not top_candidates:
        return {
            "status": "unmatched",
            "steamAppId": None,
            "steamTitle": None,
            "confidence": 0.0,
            "candidates": [],
        }

    best = top_candidates[0]
    runner_up_score = top_candidates[1]["score"] if len(top_candidates) > 1 else 0.0
    margin = best["score"] - runner_up_score
    other_exact = any(
        "Exact normalized title match" in cand["reasons"] and not cand["blocked"]
        for cand in top_candidates[1:]
    )
    unique_exact = (
        "Exact normalized title match" in best["reasons"]
        and not other_exact
        and (len(top_candidates) == 1 or margin >= 0.03)
    )

    if (
        not best["blocked"]
        and best["score"] >= AUTO_ACCEPT_MIN_SCORE
        and (len(top_candidates) == 1 or margin >= AUTO_ACCEPT_MIN_MARGIN or unique_exact)
    ):
        return {
            "status": "auto",
            "steamAppId": best["steamAppId"],
            "steamTitle": best["title"],
            "confidence": best["score"],
            "candidates": top_candidates,
        }

    if best["score"] >= 0.50:
        return {
            "status": "ambiguous",
            "steamAppId": None,
            "steamTitle": None,
            "confidence": best["score"],
            "candidates": top_candidates,
        }

    return {
        "status": "unmatched",
        "steamAppId": None,
        "steamTitle": None,
        "confidence": best["score"],
        "candidates": top_candidates,
    }
