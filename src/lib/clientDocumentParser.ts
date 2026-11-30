import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { chunkSegments } from '../server/chunker';
import type { DocumentSummary, TextChunk } from '../types/app';
import { parseDocxBytes, parsePdfDocument } from './documentCore';

let workerConfigured = false;

function ensurePdfWorker(): void {
  if (!workerConfigured) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    workerConfigured = true;
  }
}

function fallbackTitleFromName(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '');
  const cleaned = base.replace(/[_-]+/g, ' ').trim();
  return cleaned || 'Untitled Document';
}

function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function parseDocumentInBrowser(
  file: File,
  onProgress?: (percent: number, stage: string) => void
): Promise<{ summary: DocumentSummary; chunks: TextChunk[] }> {
  const lower = file.name.toLowerCase();
  const fileType: 'pdf' | 'docx' = lower.endsWith('.pdf') ? 'pdf' : 'docx';
  const fallbackTitle = fallbackTitleFromName(file.name);

  onProgress?.(12, 'Reading file on your device…');
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  if (bytes.length === 0) {
    throw new Error('Uploaded file is empty.');
  }

  let parsed;
  if (fileType === 'pdf') {
    const header = String.fromCharCode(
      bytes[0] ?? 0,
      bytes[1] ?? 0,
      bytes[2] ?? 0,
      bytes[3] ?? 0,
      bytes[4] ?? 0
    );
    if (header !== '%PDF-') {
      throw new Error('File header does not match a valid PDF.');
    }

    ensurePdfWorker();
    const loadingTask = pdfjsLib.getDocument({
      data: bytes,
      useSystemFonts: true,
    });
    const pdfDoc = await loadingTask.promise;
    try {
      parsed = await parsePdfDocument(pdfDoc, fallbackTitle, (pageNum, totalPages) => {
        if (pageNum === 1 || pageNum === totalPages || pageNum % 5 === 0) {
          const pct = Math.min(88, 15 + Math.round((pageNum / Math.max(1, totalPages)) * 73));
          onProgress?.(pct, `Scanning page ${pageNum} of ${totalPages}…`);
        }
      });
    } finally {
      await loadingTask.destroy();
    }
  } else {
    if (
      bytes.length < 4 ||
      bytes[0] !== 0x50 ||
      bytes[1] !== 0x4b ||
      bytes[2] !== 0x03 ||
      bytes[3] !== 0x04
    ) {
      throw new Error('File is not a valid Word (.docx) archive.');
    }
    onProgress?.(45, 'Scanning document structure…');
    parsed = await parseDocxBytes(bytes, fallbackTitle);
  }

  onProgress?.(92, 'Organizing chapters for smooth reading…');
  const { chunks, chapters } = chunkSegments(parsed.segments, parsed.chapters);
  if (chunks.length === 0) {
    throw new Error(
      'No readable text layer found in this document. Scanned image-only PDFs require OCR.'
    );
  }

  const docId = generateUuidV4();
  const durationEstSec =
    Math.round(chunks.reduce((sum, ch) => sum + ch.estimatedDurationSec, 0) * 100) / 100;

  const summary: DocumentSummary = {
    id: docId,
    title: parsed.title,
    author: parsed.author,
    fileName: file.name,
    fileType,
    fileSizeBytes: bytes.length,
    pageCount: parsed.pageCount,
    chapterCount: chapters.length,
    chunkCount: chunks.length,
    createdAt: Date.now(),
    lastChunkIndex: 0,
    lastPositionSec: 0,
    durationEstSec,
    chapters,
    stats: parsed.stats,
  };

  onProgress?.(100, 'Ready to read');
  return { summary, chunks };
}
