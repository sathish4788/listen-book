from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from statistics import median
from typing import Any

import fitz  # PyMuPDF

from .models import ChapterInfo, ParserStats
from .text_cleaner import (
    PageSegment,
    clean_body_prose,
    fix_hyphenation,
    is_chapter_heading,
    is_page_number_line,
    normalize_unicode_text,
    strip_repeated_headers_footers,
)

logger = logging.getLogger(__name__)


@dataclass
class RawBlock:
    x0: float
    y0: float
    x1: float
    y1: float
    lines: list[str]
    max_font_size: float
    avg_font_size: float


def sort_blocks_reading_order(
    blocks: list[RawBlock],
    page_width: float,
) -> list[RawBlock]:
    """
    Sort visual text blocks into natural reading order, handling both single-column
    and two-column layouts (e.g. academic papers, magazines, textbooks).
    """
    if len(blocks) <= 1 or page_width <= 0:
        return sorted(blocks, key=lambda b: (round(b.y0, 1), round(b.x0, 1)))

    mid_x = page_width * 0.5
    gutter_margin = page_width * 0.04

    left_col: list[RawBlock] = []
    right_col: list[RawBlock] = []
    full_width: list[RawBlock] = []

    for blk in blocks:
        width = blk.x1 - blk.x0
        if blk.x1 <= mid_x + gutter_margin and width < page_width * 0.58:
            left_col.append(blk)
        elif blk.x0 >= mid_x - gutter_margin and width < page_width * 0.58:
            right_col.append(blk)
        else:
            full_width.append(blk)

    # Confirm genuine 2-column layout (at least 2 blocks on each side)
    if len(left_col) >= 2 and len(right_col) >= 2:
        left_col.sort(key=lambda b: (b.y0, b.x0))
        right_col.sort(key=lambda b: (b.y0, b.x0))
        full_width.sort(key=lambda b: (b.y0, b.x0))

        # Place full-width headers above columns and full-width footers below columns
        first_col_y = min(left_col[0].y0, right_col[0].y0)
        top_full = [b for b in full_width if b.y1 <= first_col_y + 12]
        bottom_full = [b for b in full_width if b.y1 > first_col_y + 12]
        return top_full + left_col + right_col + bottom_full

    # Single-column or mixed layout: top-to-bottom, left-to-right with row tolerance
    return sorted(blocks, key=lambda b: (round(b.y0 / 4.0), round(b.x0, 1)))


def _bbox_overlaps(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    ix0 = max(ax0, bx0)
    iy0 = max(ay0, by0)
    ix1 = min(ax1, bx1)
    iy1 = min(ay1, by1)
    if ix1 <= ix0 or iy1 <= iy0:
        return False
    inter_area = (ix1 - ix0) * (iy1 - iy0)
    a_area = max((ax1 - ax0) * (ay1 - ay0), 1.0)
    return (inter_area / a_area) > 0.5


def _format_table_rows(rows: list[list[Any]]) -> str:
    """Convert extracted PDF table cells into clear, listenable prose."""
    cleaned_rows: list[list[str]] = []
    for row in rows:
        cells = [
            re.sub(r"\s+", " ", normalize_unicode_text(str(cell or ""))).strip()
            for cell in row
        ]
        if any(cells):
            cleaned_rows.append(cells)

    if not cleaned_rows:
        return ""

    headers = cleaned_rows[0] if len(cleaned_rows) > 1 else []
    body_rows = cleaned_rows[1:] if headers else cleaned_rows

    spoken_lines: list[str] = []
    for idx, row in enumerate(body_rows, start=1):
        if headers and len(headers) == len(row):
            pairs = [
                f"{headers[c]}: {row[c]}" if headers[c] else row[c]
                for c in range(len(row))
                if row[c]
            ]
            if pairs:
                spoken_lines.append(f"Row {idx}: " + ", ".join(pairs) + ".")
        else:
            vals = [v for v in row if v]
            if vals:
                spoken_lines.append("; ".join(vals) + ".")

    return "\n".join(spoken_lines)


def _run_tesseract_ocr(page: fitz.Page) -> str:
    """Fallback OCR for scanned PDF pages without an embedded text layer."""
    try:
        import pytesseract  # type: ignore
        from PIL import Image  # type: ignore
        import io
    except ImportError:
        logger.warning("pytesseract/Pillow not installed; skipping OCR fallback.")
        return ""

    try:
        pix = page.get_pixmap(dpi=300, alpha=False)
        img = Image.open(io.BytesIO(pix.tobytes("png")))
        return pytesseract.image_to_string(img) or ""
    except Exception as exc:  # pragma: no cover - runtime binary failure
        logger.warning("Tesseract OCR failed on page %s: %s", page.number + 1, exc)
        return ""


def parse_pdf_bytes(
    pdf_bytes: bytes,
    fallback_title: str,
) -> tuple[str, str, int, list[PageSegment], list[ChapterInfo], ParserStats]:
    """
    Parse a PDF using PyMuPDF (fitz):
    - Extracts text in visual reading order (handling multi-column layouts)
    - Detects and converts tables cleanly without duplicating raw block text
    - Strips headers, footers, page numbers, and tiny bottom-margin footnotes
    - Falls back to Tesseract OCR for image-only/scanned pages
    - Fixes cross-line hyphenation
    - Detects chapters via PDF TOC and font-size/pattern heuristics
    """
    stats = ParserStats()
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")

    try:
        meta = doc.metadata or {}
        title = (meta.get("title") or "").strip() or fallback_title
        author = (meta.get("author") or "").strip() or "Unknown Author"
        page_count = doc.page_count

        # Build TOC lookup: page_number (1-based) -> chapter title
        toc_by_page: dict[int, str] = {}
        for level, toc_title, page_num in doc.get_toc(simple=True):
            if level <= 2 and page_num >= 1 and page_num not in toc_by_page:
                cleaned_toc = re.sub(r"\s+", " ", normalize_unicode_text(toc_title)).strip()
                if cleaned_toc:
                    toc_by_page[page_num] = cleaned_toc

        # First pass: collect raw visual blocks and compute document-wide median body font size
        all_font_sizes: list[float] = []
        raw_pages_blocks: list[tuple[int, float, float, list[RawBlock], list[str]]] = []

        for page_idx in range(page_count):
            page = doc.load_page(page_idx)
            page_num = page_idx + 1
            rect = page.rect
            page_w, page_h = float(rect.width), float(rect.height)

            # Extract tables first (PyMuPDF >= 1.23) so we can exclude duplicate block text
            table_bboxes: list[tuple[float, float, float, float]] = []
            table_texts: list[str] = []
            if hasattr(page, "find_tables"):
                try:
                    finder = page.find_tables()
                    for tbl in getattr(finder, "tables", []):
                        extracted = tbl.extract()
                        formatted = _format_table_rows(extracted)
                        if formatted:
                            table_texts.append(formatted)
                            table_bboxes.append(tuple(tbl.bbox))  # type: ignore[arg-type]
                            stats.tables_extracted += 1
                except Exception:
                    pass

            page_dict = page.get_text("dict", sort=True)
            blocks: list[RawBlock] = []
            char_total = 0

            for blk in page_dict.get("blocks", []):
                if blk.get("type") != 0:
                    continue
                bbox = tuple(blk.get("bbox", (0, 0, 0, 0)))
                if any(_bbox_overlaps(bbox, tb) for tb in table_bboxes):
                    continue

                blk_lines: list[str] = []
                span_sizes: list[float] = []
                for line in blk.get("lines", []):
                    spans = line.get("spans", [])
                    line_parts: list[str] = []
                    for sp in spans:
                        txt = normalize_unicode_text(sp.get("text", ""))
                        if txt.strip():
                            sz = float(sp.get("size", 11.0))
                            span_sizes.append(sz)
                            all_font_sizes.append(sz)
                        line_parts.append(txt)
                    joined_line = "".join(line_parts).strip()
                    if joined_line:
                        blk_lines.append(joined_line)
                        char_total += len(joined_line)

                if blk_lines:
                    blocks.append(
                        RawBlock(
                            x0=float(bbox[0]),
                            y0=float(bbox[1]),
                            x1=float(bbox[2]),
                            y1=float(bbox[3]),
                            lines=blk_lines,
                            max_font_size=max(span_sizes) if span_sizes else 11.0,
                            avg_font_size=(sum(span_sizes) / len(span_sizes))
                            if span_sizes
                            else 11.0,
                        )
                    )

            # OCR fallback if page has essentially no text layer but has visual content
            if char_total < 15 and not table_texts:
                has_images = bool(page.get_images(full=False)) or bool(page.get_drawings())
                if has_images:
                    ocr_text = normalize_unicode_text(_run_tesseract_ocr(page))
                    ocr_lines = [ln.strip() for ln in ocr_text.splitlines() if ln.strip()]
                    if ocr_lines:
                        stats.ocr_pages += 1
                        blocks = [
                            RawBlock(
                                x0=0.0,
                                y0=0.0,
                                x1=page_w,
                                y1=page_h,
                                lines=ocr_lines,
                                max_font_size=11.0,
                                avg_font_size=11.0,
                            )
                        ]

            ordered_blocks = sort_blocks_reading_order(blocks, page_w)
            raw_pages_blocks.append((page_num, page_w, page_h, ordered_blocks, table_texts))

        median_body_font = median(all_font_sizes) if all_font_sizes else 11.0

        # Second pass: filter bottom-margin footnotes & collect per-page lines for cross-page header/footer stripping
        per_page_lines: list[list[str]] = []
        per_page_heading_candidates: list[dict[str, float]] = []
        per_page_tables: list[list[str]] = []

        for page_num, _pw, page_h, ordered_blocks, table_texts in raw_pages_blocks:
            lines_on_page: list[str] = []
            heading_font_map: dict[str, float] = {}

            for blk in ordered_blocks:
                # Filter bottom-margin footnotes (small font in bottom 18% of page)
                is_bottom_band = page_h > 0 and blk.y0 >= page_h * 0.82
                is_tiny_font = blk.avg_font_size < median_body_font * 0.80
                if is_bottom_band and is_tiny_font:
                    joined_blk = " ".join(blk.lines).strip()
                    if re.match(r"^(\d{1,3}|\*|\u2020)\s+", joined_blk) or is_page_number_line(joined_blk):
                        stats.footnotes_stripped += 1
                        continue

                # Also strip pure header/footer margin page numbers immediately
                is_top_or_bottom_margin = page_h > 0 and (
                    blk.y1 <= page_h * 0.08 or blk.y0 >= page_h * 0.92
                )
                if is_top_or_bottom_margin and len(blk.lines) == 1 and is_page_number_line(blk.lines[0]):
                    stats.headers_footers_stripped += 1
                    continue

                for ln in blk.lines:
                    lines_on_page.append(ln)
                    if blk.max_font_size > heading_font_map.get(ln, 0.0):
                        heading_font_map[ln] = blk.max_font_size

                # Preserve paragraph separation between distinct blocks
                lines_on_page.append("")

            per_page_lines.append(lines_on_page)
            per_page_heading_candidates.append(heading_font_map)
            per_page_tables.append(table_texts)

        # Strip cross-page repeated running headers & footers
        cleaned_page_lines, stripped_hf = strip_repeated_headers_footers(per_page_lines)
        stats.headers_footers_stripped += stripped_hf

        # Third pass: assemble ordered PageSegments with de-hyphenation and chapter detection
        segments: list[PageSegment] = []
        chapters: list[ChapterInfo] = []

        def register_chapter(ch_title: str, page_number: int) -> None:
            normalized = re.sub(r"\s+", " ", ch_title).strip()
            if not normalized:
                return
            if chapters and chapters[-1].title.lower() == normalized.lower():
                return
            chapters.append(
                ChapterInfo(
                    index=len(chapters),
                    title=normalized,
                    pageStart=page_number,
                )
            )
            segments.append(
                PageSegment(page_number=page_number, text=normalized, is_heading=True)
            )

        for idx, lines in enumerate(cleaned_page_lines):
            page_num = idx + 1
            heading_map = per_page_heading_candidates[idx]
            tables = per_page_tables[idx]

            # If PDF TOC defines a chapter starting on this page, emit it first
            if page_num in toc_by_page:
                register_chapter(toc_by_page[page_num], page_num)

            raw_page_text = "\n".join(lines).strip()
            if not raw_page_text and not tables:
                stats.empty_pages_skipped += 1
                continue

            # Split into paragraph blocks and check for chapter headings before body cleanup
            raw_blocks = re.split(r"\n{2,}", raw_page_text)
            for blk_text in raw_blocks:
                blk_text = blk_text.strip()
                if not blk_text:
                    continue

                first_line = blk_text.splitlines()[0].strip()
                blk_font = heading_map.get(first_line, median_body_font)

                if len(blk_text) <= 130 and is_chapter_heading(
                    blk_text,
                    font_size=blk_font,
                    median_font_size=median_body_font,
                ):
                    if page_num not in toc_by_page:
                        register_chapter(blk_text, page_num)
                    continue

                dehyphenated, rejoined = fix_hyphenation(blk_text)
                stats.hyphens_rejoined += rejoined
                cleaned = clean_body_prose(dehyphenated)
                if cleaned:
                    segments.append(PageSegment(page_number=page_num, text=cleaned))

            for tbl_text in tables:
                segments.append(
                    PageSegment(page_number=page_num, text=tbl_text, is_table=True)
                )

        if not chapters:
            chapters.append(ChapterInfo(index=0, title=title, pageStart=1))

        return title, author, page_count, segments, chapters, stats
    finally:
        doc.close()
