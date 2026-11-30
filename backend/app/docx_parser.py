from __future__ import annotations

import io
import re
from typing import Iterator

from docx import Document
from docx.oxml.table import CT_Tbl
from docx.oxml.text.paragraph import CT_P
from docx.table import Table
from docx.text.paragraph import Paragraph

from .models import ChapterInfo, ParserStats
from .text_cleaner import (
    PageSegment,
    TOC_DOT_LEADER_RE,
    clean_body_prose,
    fix_hyphenation,
    is_chapter_heading,
    is_page_number_line,
    normalize_unicode_text,
)


def _iter_body_items(doc: Document) -> Iterator[Paragraph | Table]:
    """
    Yield Paragraph and Table objects in exact XML document order.
    Word headers (<w:hdr>) and footers (<w:ftr>) reside in separate XML parts
    and are automatically excluded from the body stream.
    """
    body = doc.element.body
    for child in body.iterchildren():
        if isinstance(child, CT_P):
            yield Paragraph(child, doc)
        elif isinstance(child, CT_Tbl):
            yield Table(child, doc)


def _paragraph_has_page_break(paragraph: Paragraph) -> bool:
    xml = paragraph._p.xml
    return 'w:type="page"' in xml or "lastRenderedPageBreak" in xml


def _extract_table_prose(table: Table) -> str:
    """Convert a Word table into clean, listenable prose rows."""
    rows_data: list[list[str]] = []
    for row in table.rows:
        # Deduplicate horizontally merged cells by underlying XML element identity
        seen_tcs: set[int] = set()
        cells_text: list[str] = []
        for cell in row.cells:
            tc_id = id(cell._tc)
            if tc_id in seen_tcs:
                continue
            seen_tcs.add(tc_id)
            txt = re.sub(r"\s+", " ", normalize_unicode_text(cell.text)).strip()
            cells_text.append(txt)
        if any(cells_text):
            rows_data.append(cells_text)

    if not rows_data:
        return ""

    headers = rows_data[0] if len(rows_data) > 1 else []
    body_rows = rows_data[1:] if headers else rows_data

    lines: list[str] = []
    for idx, row in enumerate(body_rows, start=1):
        if headers and len(headers) == len(row):
            pairs = [
                f"{headers[c]}: {row[c]}" if headers[c] else row[c]
                for c in range(len(row))
                if row[c]
            ]
            if pairs:
                lines.append(f"Row {idx}: " + ", ".join(pairs) + ".")
        else:
            vals = [v for v in row if v]
            if vals:
                lines.append("; ".join(vals) + ".")

    return "\n".join(lines)


def parse_docx_bytes(
    docx_bytes: bytes,
    fallback_title: str,
) -> tuple[str, str, int, list[PageSegment], list[ChapterInfo], ParserStats]:
    """
    Parse a Word (.docx) document using python-docx:
    - Walks body paragraphs and tables in exact reading order
    - Excludes Word headers and footers automatically
    - Strips inline page number artifacts, TOC dot-leaders, and footnote styles
    - Fixes hyphenation and detects chapters via Heading styles and title patterns
    """
    stats = ParserStats()
    doc = Document(io.BytesIO(docx_bytes))

    core = doc.core_properties
    title = (core.title or "").strip() or fallback_title
    author = (core.author or "").strip() or "Unknown Author"

    segments: list[PageSegment] = []
    chapters: list[ChapterInfo] = []
    current_page = 1
    words_on_page = 0

    for item in _iter_body_items(doc):
        if isinstance(item, Table):
            table_text = _extract_table_prose(item)
            if table_text:
                stats.tables_extracted += 1
                segments.append(
                    PageSegment(page_number=current_page, text=table_text, is_table=True)
                )
                words_on_page += len(table_text.split())
            continue

        # Paragraph processing
        if _paragraph_has_page_break(item) and words_on_page > 0:
            current_page += 1
            words_on_page = 0

        style_name = item.style.name if item.style and item.style.name else ""
        lower_style = style_name.lower()

        # Skip Word header/footer/footnote/TOC styles that may appear in body
        if any(k in lower_style for k in ("header", "footer", "toc ")):
            stats.headers_footers_stripped += 1
            continue
        if "footnote" in lower_style or "endnote" in lower_style:
            stats.footnotes_stripped += 1
            continue

        raw_text = normalize_unicode_text(item.text or "").strip()
        if not raw_text:
            continue

        if is_page_number_line(raw_text) or TOC_DOT_LEADER_RE.search(raw_text):
            stats.headers_footers_stripped += 1
            continue

        # Detect chapter headings
        if is_chapter_heading(raw_text, style_name=style_name):
            heading_clean = re.sub(r"\s+", " ", raw_text).strip()
            if not chapters or chapters[-1].title.lower() != heading_clean.lower():
                chapters.append(
                    ChapterInfo(
                        index=len(chapters),
                        title=heading_clean,
                        pageStart=current_page,
                    )
                )
                segments.append(
                    PageSegment(
                        page_number=current_page,
                        text=heading_clean,
                        is_heading=True,
                    )
                )
            continue

        dehyphenated, rejoined = fix_hyphenation(raw_text)
        stats.hyphens_rejoined += rejoined
        cleaned = clean_body_prose(dehyphenated)
        if cleaned:
            segments.append(PageSegment(page_number=current_page, text=cleaned))
            words_on_page += len(cleaned.split())
            # Estimate page advance when explicit page breaks aren't present (~320 words/page)
            if words_on_page >= 350:
                current_page += 1
                words_on_page = 0

    if not chapters:
        chapters.append(ChapterInfo(index=0, title=title, pageStart=1))

    page_count = max(1, current_page)
    return title, author, page_count, segments, chapters, stats
