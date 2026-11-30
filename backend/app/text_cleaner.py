from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass

# Common hyphenated prefixes that should remain hyphenated when joined across a line break
KEEP_HYPHEN_PREFIXES = {
    "self",
    "well",
    "non",
    "co",
    "ex",
    "re",
    "pre",
    "post",
    "anti",
    "multi",
    "cross",
    "half",
    "full",
    "long",
    "short",
    "high",
    "low",
    "mid",
    "up",
    "all",
    "vice",
    "quasi",
    "semi",
    "pseudo",
    "twenty",
    "thirty",
    "forty",
    "fifty",
    "sixty",
    "seventy",
    "eighty",
    "ninety",
}

LIGATURE_MAP = str.maketrans(
    {
        "\ufb00": "ff",
        "\ufb01": "fi",
        "\ufb02": "fl",
        "\ufb03": "ffi",
        "\ufb04": "ffl",
        "\ufb05": "st",
        "\ufb06": "st",
        "\u00a0": " ",
        "\u200b": "",
        "\ufeff": "",
    }
)

PAGE_NUMBER_PATTERNS = [
    re.compile(r"^\s*[-–—|•·]*\s*\d{1,5}\s*[-–—|•·]*\s*$"),
    re.compile(r"^\s*page\s+\d{1,5}(\s+(of|/)\s+\d{1,5})?\s*$", re.IGNORECASE),
    re.compile(r"^\s*p\.?\s*\d{1,5}\s*$", re.IGNORECASE),
    re.compile(r"^\s*\d{1,5}\s*/\s*\d{1,5}\s*$"),
    re.compile(r"^\s*[ivxlcdm]{1,7}\s*$", re.IGNORECASE),
]

TOC_DOT_LEADER_RE = re.compile(r"\.{4,}\s*\d+\s*$")

CHAPTER_HEADING_PATTERNS = [
    re.compile(
        r"^(chapter|part|book|section|unit|module|appendix)\s+([0-9ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(prologue|epilogue|introduction|preface|foreword|afterword|conclusion|acknowledgments?|abstract|executive summary|references|bibliography)\b",
        re.IGNORECASE,
    ),
    re.compile(r"^\d{1,2}(\.\d{1,2})?\s+[A-Z][A-Za-z0-9 ,:'\"-]{2,80}$"),
]

INLINE_FOOTNOTE_REF_RE = re.compile(r"(?<=[a-z.,;!?\"'\u201d])\[\d{1,3}\]")
SUPERSCRIPT_DIGITS_RE = re.compile(r"[\u00b9\u00b2\u00b3\u2070\u2074-\u2079]+")


@dataclass
class PageSegment:
    page_number: int
    text: str
    is_heading: bool = False
    is_table: bool = False


def normalize_unicode_text(text: str) -> str:
    """Normalize ligatures, weird whitespace, and control chars."""
    text = text.translate(LIGATURE_MAP)
    text = unicodedata.normalize("NFKC", text)
    # Remove invisible control chars except newline and tab
    text = "".join(
        ch for ch in text if ch in ("\n", "\t") or unicodedata.category(ch)[0] != "C"
    )
    return text


def is_page_number_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped or len(stripped) > 32:
        return False
    # Avoid stripping the Roman numeral 'I' when it could be the pronoun in body text
    if stripped == "I":
        return False
    return any(pat.match(stripped) for pat in PAGE_NUMBER_PATTERNS)


def _normalize_header_signature(line: str) -> str:
    """Create a digit-invariant signature to detect repeated running headers/footers."""
    s = re.sub(r"\d+", "#", line.strip().lower())
    s = re.sub(r"\s+", " ", s)
    return s


def strip_repeated_headers_footers(
    pages_lines: list[list[str]],
    margin_lines: int = 2,
) -> tuple[list[list[str]], int]:
    """
    Remove repeated running headers/footers and standalone page numbers from top/bottom lines.
    Returns (cleaned_pages_lines, stripped_count).
    """
    non_empty_pages = [p for p in pages_lines if any(line.strip() for line in p)]
    page_count = len(non_empty_pages)
    stripped_count = 0

    top_counter: Counter[str] = Counter()
    bottom_counter: Counter[str] = Counter()

    if page_count >= 3:
        for lines in non_empty_pages:
            clean = [ln.strip() for ln in lines if ln.strip()]
            seen_top: set[str] = set()
            seen_bot: set[str] = set()
            for ln in clean[:margin_lines]:
                if len(ln) <= 120:
                    sig = _normalize_header_signature(ln)
                    if sig:
                        seen_top.add(sig)
            for ln in clean[-margin_lines:]:
                if len(ln) <= 120:
                    sig = _normalize_header_signature(ln)
                    if sig:
                        seen_bot.add(sig)
            top_counter.update(seen_top)
            bottom_counter.update(seen_bot)

    threshold = max(2, int(page_count * 0.35)) if page_count >= 3 else page_count + 1
    repeated_headers = {sig for sig, cnt in top_counter.items() if cnt >= threshold}
    repeated_footers = {sig for sig, cnt in bottom_counter.items() if cnt >= threshold}

    cleaned_pages: list[list[str]] = []
    for lines in pages_lines:
        if not lines:
            cleaned_pages.append([])
            continue

        # Trim top margin candidates
        start = 0
        checked = 0
        while start < len(lines) and checked < margin_lines:
            candidate = lines[start].strip()
            if not candidate:
                start += 1
                continue
            checked += 1
            sig = _normalize_header_signature(candidate)
            if is_page_number_line(candidate) or sig in repeated_headers:
                start += 1
                stripped_count += 1
            else:
                break

        # Trim bottom margin candidates
        end = len(lines)
        checked = 0
        while end > start and checked < margin_lines:
            candidate = lines[end - 1].strip()
            if not candidate:
                end -= 1
                continue
            checked += 1
            sig = _normalize_header_signature(candidate)
            if is_page_number_line(candidate) or sig in repeated_footers:
                end -= 1
                stripped_count += 1
            else:
                break

        # Also filter TOC dot-leader lines if any remain
        remaining: list[str] = []
        for ln in lines[start:end]:
            if TOC_DOT_LEADER_RE.search(ln.strip()):
                stripped_count += 1
                continue
            remaining.append(ln)

        cleaned_pages.append(remaining)

    return cleaned_pages, stripped_count


def fix_hyphenation(text: str) -> tuple[str, int]:
    """
    Rejoin words split by end-of-line hyphens or soft hyphens while preserving
    legitimate hyphenated compounds (e.g., well-known, self-contained).
    """
    rejoined = 0

    # 1. Remove explicit soft hyphens (\u00ad) across line breaks or inline
    soft_count = text.count("\u00ad")
    if soft_count:
        text = re.sub(r"\u00ad\s*\n\s*", "", text)
        text = text.replace("\u00ad", "")
        rejoined += soft_count

    # 2. Rejoin ASCII/Unicode end-of-line hyphens: "compre-\nhension" -> "comprehension"
    pattern = re.compile(r"([A-Za-z]{2,})[-\u2010\u2011]\s*\n\s*([a-z]{2,})")

    def _replace(match: re.Match[str]) -> str:
        nonlocal rejoined
        left = match.group(1)
        right = match.group(2)
        if left.lower() in KEEP_HYPHEN_PREFIXES:
            return f"{left}-{right}"
        rejoined += 1
        return f"{left}{right}"

    text = pattern.sub(_replace, text)
    return text, rejoined


def clean_body_prose(text: str) -> str:
    """Clean inline footnote markers, normalize paragraph spacing, and unwrap soft line breaks."""
    text = normalize_unicode_text(text)
    text = INLINE_FOOTNOTE_REF_RE.sub("", text)
    text = SUPERSCRIPT_DIGITS_RE.sub("", text)

    # Normalize CRLF / CR
    text = text.replace("\r\n", "\n").replace("\r", "\n")

    # Preserve paragraph breaks (\n\n+), unwrap single line breaks within paragraphs
    paragraphs = re.split(r"\n{2,}", text)
    cleaned_paragraphs: list[str] = []
    for para in paragraphs:
        joined = re.sub(r"\s*\n\s*", " ", para.strip())
        joined = re.sub(r"[ \t]{2,}", " ", joined)
        if joined:
            cleaned_paragraphs.append(joined)

    return "\n\n".join(cleaned_paragraphs)


def is_chapter_heading(
    text: str,
    *,
    style_name: str | None = None,
    font_size: float | None = None,
    median_font_size: float | None = None,
) -> bool:
    """Heuristic + structural chapter heading detector for PDF and DOCX."""
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned or len(cleaned) > 130:
        return False

    # Reject full sentences ending in period unless it starts with Chapter/Part/etc.
    has_chapter_keyword = any(pat.match(cleaned) for pat in CHAPTER_HEADING_PATTERNS)
    if has_chapter_keyword:
        return True

    if style_name:
        lower = style_name.lower().strip()
        if lower in ("title", "heading 1", "heading 2", "chapter", "chapter title"):
            return True

    if (
        font_size is not None
        and median_font_size is not None
        and median_font_size > 0
        and font_size >= median_font_size * 1.28
        and not cleaned.endswith(".")
        and len(cleaned.split()) <= 14
    ):
        return True

    return False
