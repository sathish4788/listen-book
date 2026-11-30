from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field


class SentenceSpan(BaseModel):
    index: int
    text: str
    start_char: int = Field(alias="startChar")
    end_char: int = Field(alias="endChar")

    model_config = {"populate_by_name": True}


class TextChunk(BaseModel):
    index: int
    chapter_index: int = Field(alias="chapterIndex")
    chapter_title: str = Field(alias="chapterTitle")
    page_start: int = Field(alias="pageStart")
    page_end: int = Field(alias="pageEnd")
    text: str
    char_count: int = Field(alias="charCount")
    estimated_duration_sec: float = Field(alias="estimatedDurationSec")
    sentences: list[SentenceSpan]

    model_config = {"populate_by_name": True}


class ChapterInfo(BaseModel):
    index: int
    title: str
    page_start: int = Field(alias="pageStart")
    start_chunk_index: int = Field(default=0, alias="startChunkIndex")

    model_config = {"populate_by_name": True}


class ParserStats(BaseModel):
    headers_footers_stripped: int = Field(default=0, alias="headersFootersStripped")
    hyphens_rejoined: int = Field(default=0, alias="hyphensRejoined")
    ocr_pages: int = Field(default=0, alias="ocrPages")
    empty_pages_skipped: int = Field(default=0, alias="emptyPagesSkipped")
    tables_extracted: int = Field(default=0, alias="tablesExtracted")
    footnotes_stripped: int = Field(default=0, alias="footnotesStripped")

    model_config = {"populate_by_name": True}


class DocumentSummary(BaseModel):
    id: str
    title: str
    author: str
    file_name: str = Field(alias="fileName")
    file_type: Literal["pdf", "docx"] = Field(alias="fileType")
    file_size_bytes: int = Field(alias="fileSizeBytes")
    page_count: int = Field(alias="pageCount")
    chapter_count: int = Field(alias="chapterCount")
    chunk_count: int = Field(alias="chunkCount")
    duration_est_sec: float = Field(alias="durationEstSec")
    created_at: int = Field(alias="createdAt")
    chapters: list[ChapterInfo]
    stats: ParserStats

    model_config = {"populate_by_name": True}


class ChunksResponse(BaseModel):
    document_id: str = Field(alias="documentId")
    total_chunks: int = Field(alias="totalChunks")
    offset: int
    limit: int
    chunks: list[TextChunk]

    model_config = {"populate_by_name": True}
