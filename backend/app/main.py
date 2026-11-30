from __future__ import annotations

import json
import os
import re
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from .chunker import chunk_segments
from .docx_parser import parse_docx_bytes
from .models import ChunksResponse, DocumentSummary
from .pdf_parser import parse_pdf_bytes
from .tts_service import BassLevel, CachedTTSService, PREVIEW_TEXT, VoiceOption

MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB
MAX_DOCX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024  # ZIP bomb guard

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)

DATA_DIR = Path(os.environ.get("LISTENBOOK_DATA_DIR", "/data/documents")).resolve()
DATA_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get(
        "LISTENBOOK_CORS_ORIGINS", "http://localhost:3000,https://localhost:3000"
    ).split(",")
    if origin.strip()
]

app = FastAPI(title="ListenBook Document & TTS API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Accept"],
)


def _safe_doc_path(doc_id: str) -> Path:
    if not UUID_RE.match(doc_id):
        raise HTTPException(status_code=400, detail="Invalid document ID format.")
    target = (DATA_DIR / f"{doc_id}.json").resolve()
    if not str(target).startswith(str(DATA_DIR) + os.sep):
        raise HTTPException(status_code=400, detail="Invalid document storage path.")
    return target


def _validate_docx_archive(raw_bytes: bytes) -> None:
    import io

    if not raw_bytes.startswith(b"PK\x03\x04"):
        raise HTTPException(
            status_code=400, detail="File is not a valid Word (.docx) archive."
        )
    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            names = set(zf.namelist())
            if "word/document.xml" not in names:
                raise HTTPException(
                    status_code=400,
                    detail="Archive is missing word/document.xml and cannot be parsed as DOCX.",
                )
            total_uncompressed = sum(info.file_size for info in zf.infolist())
            if total_uncompressed > MAX_DOCX_UNCOMPRESSED_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail="DOCX archive exceeds safe uncompressed size limits.",
                )
    except zipfile.BadZipFile as exc:
        raise HTTPException(
            status_code=400, detail="Corrupted DOCX file."
        ) from exc


def _fallback_title_from_filename(filename: str) -> str:
    stem = Path(filename).stem
    cleaned = re.sub(r"[_-]+", " ", stem).strip()
    return cleaned or "Untitled Document"


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/documents", response_model=DocumentSummary, status_code=201)
async def upload_document(file: UploadFile = File(...)) -> DocumentSummary:
    filename = (file.filename or "").strip()
    lower_name = filename.lower()

    if lower_name.endswith(".pdf"):
        file_type = "pdf"
    elif lower_name.endswith(".docx"):
        file_type = "docx"
    else:
        raise HTTPException(
            status_code=400,
            detail="Only PDF (.pdf) and Word (.docx) files are supported.",
        )

    # Stream read with strict 100 MB cap
    chunks_buf = bytearray()
    while True:
        part = await file.read(1024 * 1024)
        if not part:
            break
        chunks_buf.extend(part)
        if len(chunks_buf) > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=413,
                detail="File exceeds the 100 MB maximum upload limit.",
            )

    raw_bytes = bytes(chunks_buf)
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    fallback_title = _fallback_title_from_filename(filename)

    if file_type == "pdf":
        if not raw_bytes[:5] == b"%PDF-":
            raise HTTPException(
                status_code=400, detail="File header does not match a valid PDF."
            )
        title, author, page_count, segments, chapters, stats = parse_pdf_bytes(
            raw_bytes, fallback_title
        )
    else:
        _validate_docx_archive(raw_bytes)
        title, author, page_count, segments, chapters, stats = parse_docx_bytes(
            raw_bytes, fallback_title
        )

    chunks, updated_chapters = chunk_segments(segments, chapters)
    if not chunks:
        raise HTTPException(
            status_code=422,
            detail="No readable text could be extracted from this document.",
        )

    doc_id = str(uuid.uuid4())
    total_duration = round(sum(c.estimated_duration_sec for c in chunks), 2)

    summary = DocumentSummary(
        id=doc_id,
        title=title,
        author=author,
        fileName=Path(filename).name,
        fileType=file_type,  # type: ignore[arg-type]
        fileSizeBytes=len(raw_bytes),
        pageCount=page_count,
        chapterCount=len(updated_chapters),
        chunkCount=len(chunks),
        durationEstSec=total_duration,
        createdAt=int(time.time() * 1000),
        chapters=updated_chapters,
        stats=stats,
    )

    payload: dict[str, Any] = {
        "summary": summary.model_dump(by_alias=True),
        "chunks": [c.model_dump(by_alias=True) for c in chunks],
    }

    target = _safe_doc_path(doc_id)
    tmp_path = target.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    tmp_path.replace(target)

    return summary


@app.get("/documents", response_model=list[DocumentSummary])
async def list_documents() -> list[DocumentSummary]:
    summaries: list[DocumentSummary] = []
    for path in sorted(DATA_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            summaries.append(DocumentSummary.model_validate(data["summary"]))
        except Exception:
            continue
    return summaries


@app.get("/documents/{doc_id}", response_model=DocumentSummary)
async def get_document(doc_id: str) -> DocumentSummary:
    target = _safe_doc_path(doc_id)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Document not found.")
    data = json.loads(target.read_text(encoding="utf-8"))
    return DocumentSummary.model_validate(data["summary"])


@app.get("/documents/{doc_id}/chunks", response_model=ChunksResponse)
async def get_document_chunks(
    doc_id: str,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=2000),
) -> ChunksResponse:
    target = _safe_doc_path(doc_id)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Document not found.")
    data = json.loads(target.read_text(encoding="utf-8"))
    all_chunks = data.get("chunks", [])
    sliced = all_chunks[offset : offset + limit]
    return ChunksResponse(
        documentId=doc_id,
        totalChunks=len(all_chunks),
        offset=offset,
        limit=limit,
        chunks=sliced,
    )


@app.delete("/documents/{doc_id}", status_code=204)
async def delete_document(doc_id: str) -> None:
    target = _safe_doc_path(doc_id)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Document not found.")
    target.unlink()


TTS_CACHE_DIR = Path(
    os.environ.get("LISTENBOOK_TTS_CACHE_DIR", "/data/tts-cache")
).resolve()
tts_service = CachedTTSService(cache_dir=TTS_CACHE_DIR)


@app.get("/tts/preview")
async def get_tts_preview(
    voice: VoiceOption = Query(default="female"),
    bass: BassLevel = Query(default="medium"),
) -> FileResponse:
    try:
        mp3_path = tts_service.get_or_generate_mp3(
            PREVIEW_TEXT[voice], voice=voice, bass=bass
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return FileResponse(
        path=mp3_path,
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "Accept-Ranges": "bytes",
        },
    )


@app.get("/tts")
async def get_tts_chunk(
    doc: str = Query(..., description="Document UUID"),
    chunk: int = Query(..., ge=0, description="Chunk index"),
    voice: VoiceOption = Query(default="female"),
    bass: BassLevel = Query(default="medium"),
) -> FileResponse:
    target = _safe_doc_path(doc)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Document not found.")

    data = json.loads(target.read_text(encoding="utf-8"))
    chunks = data.get("chunks", [])
    if chunk < 0 or chunk >= len(chunks):
        raise HTTPException(status_code=404, detail="Chunk index out of range.")

    text = str(chunks[chunk].get("text", "")).strip()
    if not text:
        raise HTTPException(status_code=422, detail="Chunk text is empty.")

    try:
        mp3_path = tts_service.get_or_generate_mp3(text=text, voice=voice, bass=bass)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return FileResponse(
        path=mp3_path,
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "Accept-Ranges": "bytes",
        },
    )

