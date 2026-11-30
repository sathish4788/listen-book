from __future__ import annotations

import re

from .models import ChapterInfo, SentenceSpan, TextChunk
from .text_cleaner import PageSegment

# Common abbreviations that end with a period but do NOT end a sentence
ABBREVIATIONS = {
    "mr",
    "mrs",
    "ms",
    "dr",
    "prof",
    "sr",
    "jr",
    "st",
    "vs",
    "etc",
    "fig",
    "no",
    "vol",
    "ch",
    "pp",
    "p",
    "inc",
    "ltd",
    "co",
    "corp",
    "dept",
    "est",
    "approx",
    "e.g",
    "i.e",
    "u.s",
    "u.k",
    "u.n",
    "a.m",
    "p.m",
    "jan",
    "feb",
    "mar",
    "apr",
    "jun",
    "jul",
    "aug",
    "sep",
    "sept",
    "oct",
    "nov",
    "dec",
}

SENTENCE_BOUNDARY_RE = re.compile(r'([.!?]["\')\]]*)(\s+)(?=[A-Z0-9"\'(\[])')


def split_sentences(text: str) -> list[str]:
    """
    Split a block of prose into clean sentences while respecting abbreviations,
    decimal numbers, and initials.
    """
    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized:
        return []

    sentences: list[str] = []
    start = 0

    for match in SENTENCE_BOUNDARY_RE.finditer(normalized):
        punct = match.group(1)
        boundary_end = match.start(2)
        candidate = normalized[start:boundary_end].strip()

        if punct.startswith("."):
            # Check trailing token before period for abbreviation or single-letter initial
            token_match = re.search(r"([A-Za-z.]+)\.$", candidate)
            if token_match:
                raw_token = token_match.group(1).lower()
                if raw_token in ABBREVIATIONS or (
                    len(raw_token) == 1 and raw_token.isalpha()
                ):
                    continue

        if candidate:
            sentences.append(candidate)
            start = match.end(2)

    tail = normalized[start:].strip()
    if tail:
        sentences.append(tail)

    return sentences


def _split_oversized_sentence(sentence: str, max_chars: int) -> list[str]:
    """
    Safety splitter for unusually long sentences (> max_chars) so TTS synthesis
    stays responsive and memory-safe. Splits on clause boundaries first, then spaces.
    """
    if len(sentence) <= max_chars:
        return [sentence]

    parts: list[str] = []
    remaining = sentence.strip()
    while len(remaining) > max_chars:
        window = remaining[:max_chars]
        # Prefer splitting at semicolon, colon, em-dash, or comma in the second half
        cut = -1
        for sep in ("; ", ": ", " — ", ", "):
            pos = window.rfind(sep)
            if pos >= max_chars // 2:
                cut = pos + len(sep)
                break
        if cut == -1:
            space_pos = window.rfind(" ")
            cut = space_pos + 1 if space_pos > 0 else max_chars

        head = remaining[:cut].strip()
        if head:
            parts.append(head)
        remaining = remaining[cut:].strip()

    if remaining:
        parts.append(remaining)
    return parts


def _estimate_duration_seconds(text: str, words_per_minute: float = 155.0) -> float:
    words = max(1, len(text.split()))
    return round((words / words_per_minute) * 60.0, 2)


def chunk_segments(
    segments: list[PageSegment],
    chapters: list[ChapterInfo],
    *,
    target_min: int = 300,
    target_max: int = 500,
    hard_max: int = 620,
) -> tuple[list[TextChunk], list[ChapterInfo]]:
    """
    Group cleaned PageSegments into sentence-aligned chunks (~300-500 chars)
    respecting chapter boundaries and preserving exact sentence spans.
    """
    chunks: list[TextChunk] = []
    updated_chapters = [ch.model_copy() for ch in chapters]
    chapter_lookup = {ch.title.lower(): ch.index for ch in updated_chapters}
    chapter_start_assigned: set[int] = set()

    current_chapter_idx = 0
    current_chapter_title = updated_chapters[0].title if updated_chapters else "Document"

    buffer_sentences: list[tuple[str, int]] = []  # (sentence_text, page_number)
    buffer_len = 0

    def flush_buffer() -> None:
        nonlocal buffer_sentences, buffer_len
        if not buffer_sentences:
            return

        sentence_spans: list[SentenceSpan] = []
        cursor = 0
        joined_parts: list[str] = []

        for idx, (s_text, _pg) in enumerate(buffer_sentences):
            if idx > 0:
                cursor += 1  # space separator
            start_char = cursor
            end_char = start_char + len(s_text)
            sentence_spans.append(
                SentenceSpan(
                    index=idx,
                    text=s_text,
                    startChar=start_char,
                    endChar=end_char,
                )
            )
            joined_parts.append(s_text)
            cursor = end_char

        full_text = " ".join(joined_parts)
        page_start = buffer_sentences[0][1]
        page_end = buffer_sentences[-1][1]

        chunk_idx = len(chunks)
        if current_chapter_idx not in chapter_start_assigned:
            chapter_start_assigned.add(current_chapter_idx)
            if 0 <= current_chapter_idx < len(updated_chapters):
                updated_chapters[current_chapter_idx].start_chunk_index = chunk_idx

        chunks.append(
            TextChunk(
                index=chunk_idx,
                chapterIndex=current_chapter_idx,
                chapterTitle=current_chapter_title,
                pageStart=page_start,
                pageEnd=page_end,
                text=full_text,
                charCount=len(full_text),
                estimatedDurationSec=_estimate_duration_seconds(full_text),
                sentences=sentence_spans,
            )
        )
        buffer_sentences = []
        buffer_len = 0

    for seg in segments:
        if seg.is_heading:
            flush_buffer()
            matched_idx = chapter_lookup.get(seg.text.lower())
            if matched_idx is not None:
                current_chapter_idx = matched_idx
                current_chapter_title = updated_chapters[matched_idx].title
            else:
                current_chapter_title = seg.text

            # Include spoken chapter heading at start of the chapter's first chunk
            heading_sentence = (
                seg.text if seg.text.endswith((".", "!", "?", ":")) else f"{seg.text}."
            )
            buffer_sentences.append((heading_sentence, seg.page_number))
            buffer_len = len(heading_sentence)
            continue

        paragraphs = [p.strip() for p in seg.text.split("\n\n") if p.strip()]
        for para in paragraphs:
            raw_sentences = split_sentences(para)
            for raw_s in raw_sentences:
                for sentence in _split_oversized_sentence(raw_s, hard_max):
                    s_len = len(sentence)
                    projected = buffer_len + (1 if buffer_sentences else 0) + s_len

                    if buffer_sentences and projected > target_max:
                        # Flush when we already have a substantial chunk or adding would exceed hard_max
                        if buffer_len >= target_min or projected > hard_max:
                            flush_buffer()

                    buffer_sentences.append((sentence, seg.page_number))
                    buffer_len = (
                        sum(len(item[0]) for item in buffer_sentences)
                        + max(0, len(buffer_sentences) - 1)
                    )

                    if buffer_len >= target_max:
                        flush_buffer()

    flush_buffer()
    return chunks, updated_chapters
