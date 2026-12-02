import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { chunkSegments } from './src/server/chunker.ts';
import { parseDocxBuffer, parsePdfBuffer } from './src/server/documentParser.ts';
import { BookMp3ExportManager } from './src/server/mp3Exporter.ts';
import { CachedTTSService, PREVIEW_TEXT } from './src/server/ttsService.ts';
import type {
  AmbientSoundPreset,
  BassLevel,
  DocumentSummary,
  TextChunk,
  VoiceOption,
} from './src/types/app.ts';

const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB

function sanitizeDir(rawDir: string | undefined, fallbackRel: string): string {
  const trimmed = (rawDir || '').trim();
  if (!trimmed || /^MY_|YOUR_|PLACEHOLDER/i.test(trimmed)) {
    return path.resolve(process.cwd(), fallbackRel);
  }
  return path.resolve(process.cwd(), trimmed);
}

const DATA_DIR = sanitizeDir(process.env.LISTENBOOK_DATA_DIR, '.data/documents');
const TTS_CACHE_DIR = sanitizeDir(
  process.env.LISTENBOOK_TTS_CACHE_DIR,
  '.data/tts-cache'
);
const EXPORT_DIR = sanitizeDir(
  process.env.LISTENBOOK_EXPORT_DIR,
  '.data/exports'
);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const VALID_VOICES = new Set<VoiceOption>(['female', 'male']);
const VALID_BASS = new Set<BassLevel>(['off', 'low', 'medium', 'high']);
const VALID_AMBIENT = new Set<AmbientSoundPreset>([
  'off',
  'rain',
  'warmth',
  'brown',
  'breeze',
]);

interface StoredDocumentPayload {
  summary: DocumentSummary;
  chunks: TextChunk[];
}

function parseVoice(raw: unknown): VoiceOption {
  const v = String(raw ?? 'female').toLowerCase() as VoiceOption;
  return VALID_VOICES.has(v) ? v : 'female';
}

function parseBass(raw: unknown): BassLevel {
  const b = String(raw ?? 'medium').toLowerCase() as BassLevel;
  return VALID_BASS.has(b) ? b : 'medium';
}

function parseAmbientSound(raw: unknown): AmbientSoundPreset {
  const a = String(raw ?? 'off').toLowerCase() as AmbientSoundPreset;
  return VALID_AMBIENT.has(a) ? a : 'off';
}

function parseAmbientVolume(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0.14;
  return Math.max(0.03, Math.min(0.32, num));
}

function isCandidateFastApiUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^MY_|YOUR_|EXAMPLE|PLACEHOLDER/i.test(trimmed)) return '';

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }

  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    try {
      const parsedApp = new URL(appUrl);
      if (parsed.host === parsedApp.host) return '';
    } catch {
      // Ignore malformed APP_URL
    }
  }

  if (
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
    String(parsed.port || '80') === String(PORT)
  ) {
    return '';
  }

  if (parsed.hostname.endsWith('.run.app') && parsed.hostname.startsWith('ais-')) {
    return '';
  }

  return trimmed;
}

async function detectReachableFastApiUrl(): Promise<string> {
  const candidate = isCandidateFastApiUrl(process.env.FASTAPI_BACKEND_URL);
  if (!candidate) return '';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${candidate}/health`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return '';
    }
    const body = (await res.json()) as { status?: string };
    return body?.status === 'ok' ? candidate : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

function safeDocPath(docId: string): string | null {
  if (!UUID_RE.test(docId)) return null;
  const resolved = path.resolve(DATA_DIR, `${docId}.json`);
  if (!resolved.startsWith(DATA_DIR + path.sep)) return null;
  return resolved;
}

function fallbackTitleFromName(filename: string): string {
  const base = path.basename(filename, path.extname(filename));
  const cleaned = base.replace(/[_-]+/g, ' ').trim();
  return cleaned || 'Untitled Document';
}

async function serveAudioFileWithRange(
  req: Request,
  res: Response,
  filePath: string
): Promise<void> {
  const stat = await fs.stat(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2]
      ? Math.min(fileSize - 1, Number.parseInt(match[2], 10))
      : fileSize - 1;

    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(end - start + 1));
    fsSync.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  fsSync.createReadStream(filePath).pipe(res);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

async function startServer() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const ttsService = new CachedTTSService(TTS_CACHE_DIR);
  await ttsService.init();
  const mp3Exporter = new BookMp3ExportManager(EXPORT_DIR, ttsService);
  await mp3Exporter.init();

  const fastApiBackendUrl = await detectReachableFastApiUrl();

  const app = express();
  app.disable('x-powered-by');
  const httpServer = http.createServer(app);

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      engine: fastApiBackendUrl ? 'fastapi-proxy' : 'node-embedded',
      tts: fastApiBackendUrl ? 'fastapi-proxy' : `${ttsService.engineName}+ffmpeg`,
    });
  });

  // POST /documents (and /api/documents alias) — Upload & parse PDF or DOCX
  app.post(['/documents', '/api/documents'], (req, res) => {
    if (fastApiBackendUrl) {
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES + 1024 * 1024) {
          tooLarge = true;
          res.status(413).json({ detail: 'File exceeds the 100 MB maximum upload limit.' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', async () => {
        if (tooLarge) return;
        try {
          const upstream = await fetch(`${fastApiBackendUrl}/documents`, {
            method: 'POST',
            headers: {
              'content-type': req.headers['content-type'] || 'application/octet-stream',
            },
            body: Buffer.concat(chunks),
          });
          const bodyText = await upstream.text();
          res
            .status(upstream.status)
            .type(upstream.headers.get('content-type') || 'application/json')
            .send(bodyText);
        } catch {
          res.status(502).json({ detail: 'Failed to reach FastAPI document parser.' });
        }
      });
      return;
    }

    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        if (uploadErr instanceof multer.MulterError && uploadErr.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ detail: 'File exceeds the 100 MB maximum upload limit.' });
          return;
        }
        res.status(400).json({ detail: 'Invalid file upload payload.' });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ detail: 'No file provided under form field "file".' });
        return;
      }

      const originalName = path.basename(file.originalname || 'document');
      const lower = originalName.toLowerCase();
      let fileType: 'pdf' | 'docx';

      if (lower.endsWith('.pdf')) {
        fileType = 'pdf';
      } else if (lower.endsWith('.docx')) {
        fileType = 'docx';
      } else {
        res
          .status(400)
          .json({ detail: 'Only PDF (.pdf) and Word (.docx) files are supported.' });
        return;
      }

      if (file.buffer.length === 0) {
        res.status(400).json({ detail: 'Uploaded file is empty.' });
        return;
      }

      try {
        const fallbackTitle = fallbackTitleFromName(originalName);
        let parsed;

        if (fileType === 'pdf') {
          if (file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
            res.status(400).json({ detail: 'File header does not match a valid PDF.' });
            return;
          }
          parsed = await parsePdfBuffer(file.buffer, fallbackTitle);
        } else {
          if (
            file.buffer.length < 4 ||
            file.buffer[0] !== 0x50 ||
            file.buffer[1] !== 0x4b ||
            file.buffer[2] !== 0x03 ||
            file.buffer[3] !== 0x04
          ) {
            res.status(400).json({ detail: 'File is not a valid Word (.docx) archive.' });
            return;
          }
          parsed = await parseDocxBuffer(file.buffer, fallbackTitle);
        }

        const { chunks, chapters } = chunkSegments(parsed.segments, parsed.chapters);
        if (chunks.length === 0) {
          res.status(422).json({
            detail:
              'No readable text layer found in this document. For scanned image PDFs, run the FastAPI Docker backend with Tesseract OCR enabled.',
          });
          return;
        }

        const docId = crypto.randomUUID();
        const durationEstSec =
          Math.round(
            chunks.reduce((sum, ch) => sum + ch.estimatedDurationSec, 0) * 100
          ) / 100;

        const summary: DocumentSummary = {
          id: docId,
          title: parsed.title,
          author: parsed.author,
          fileName: originalName,
          fileType,
          fileSizeBytes: file.buffer.length,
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

        const targetPath = safeDocPath(docId);
        if (!targetPath) {
          res.status(500).json({ detail: 'Failed to allocate document storage.' });
          return;
        }

        const payload: StoredDocumentPayload = { summary, chunks };
        const tmpPath = `${targetPath}.tmp`;
        await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
        await fs.rename(tmpPath, targetPath);

        res.status(201).json(summary);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unable to parse the uploaded document.';
        res.status(400).json({ detail: message });
      }
    });
  });

  // GET /documents (and /api/documents alias) — List parsed documents
  app.get(['/documents', '/api/documents'], async (_req, res) => {
    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(`${fastApiBackendUrl}/documents`);
        res.status(upstream.status).type('application/json').send(await upstream.text());
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI backend.' });
      }
      return;
    }

    try {
      const files = await fs.readdir(DATA_DIR);
      const summaries: DocumentSummary[] = [];
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const raw = await fs.readFile(path.join(DATA_DIR, f), 'utf8');
          const parsed = JSON.parse(raw) as StoredDocumentPayload;
          if (parsed.summary) summaries.push(parsed.summary);
        } catch {
          // Skip unreadable files
        }
      }
      summaries.sort((a, b) => b.createdAt - a.createdAt);
      res.json(summaries);
    } catch {
      res.json([]);
    }
  });

  // GET /documents/:id (and /api/documents/:id alias) — Single document summary
  app.get(['/documents/:id', '/api/documents/:id'], async (req, res) => {
    const docId = req.params.id;
    if (!UUID_RE.test(docId)) {
      res.status(400).json({ detail: 'Invalid document ID format.' });
      return;
    }

    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(`${fastApiBackendUrl}/documents/${docId}`);
        res.status(upstream.status).type('application/json').send(await upstream.text());
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI backend.' });
      }
      return;
    }

    const targetPath = safeDocPath(docId);
    if (!targetPath) {
      res.status(400).json({ detail: 'Invalid document ID.' });
      return;
    }

    try {
      const raw = await fs.readFile(targetPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredDocumentPayload;
      res.json(parsed.summary);
    } catch {
      res.status(404).json({ detail: 'Document not found.' });
    }
  });

  // GET /documents/:id/chunks (and /api/documents/:id/chunks alias) — Retrieve sentence-aligned chunks
  app.get(['/documents/:id/chunks', '/api/documents/:id/chunks'], async (req, res) => {
    const docId = req.params.id;
    if (!UUID_RE.test(docId)) {
      res.status(400).json({ detail: 'Invalid document ID format.' });
      return;
    }

    const offset = Math.max(0, Number.parseInt(String(req.query.offset ?? '0'), 10) || 0);
    const limit = Math.min(
      2000,
      Math.max(1, Number.parseInt(String(req.query.limit ?? '500'), 10) || 500)
    );

    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(
          `${fastApiBackendUrl}/documents/${docId}/chunks?offset=${offset}&limit=${limit}`
        );
        res.status(upstream.status).type('application/json').send(await upstream.text());
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI backend.' });
      }
      return;
    }

    const targetPath = safeDocPath(docId);
    if (!targetPath) {
      res.status(400).json({ detail: 'Invalid document ID.' });
      return;
    }

    try {
      const raw = await fs.readFile(targetPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredDocumentPayload;
      const allChunks = parsed.chunks ?? [];
      res.json({
        documentId: docId,
        totalChunks: allChunks.length,
        offset,
        limit,
        chunks: allChunks.slice(offset, offset + limit),
      });
    } catch {
      res.status(404).json({ detail: 'Document not found.' });
    }
  });

  // DELETE /documents/:id (and /api/documents/:id alias) — Delete parsed document
  app.delete(['/documents/:id', '/api/documents/:id'], async (req, res) => {
    const docId = req.params.id;
    if (!UUID_RE.test(docId)) {
      res.status(400).json({ detail: 'Invalid document ID format.' });
      return;
    }

    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(`${fastApiBackendUrl}/documents/${docId}`, {
          method: 'DELETE',
        });
        res.status(upstream.status).end();
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI backend.' });
      }
      return;
    }

    const targetPath = safeDocPath(docId);
    if (!targetPath) {
      res.status(400).json({ detail: 'Invalid document ID.' });
      return;
    }

    try {
      await fs.unlink(targetPath);
      res.status(204).end();
    } catch {
      res.status(404).json({ detail: 'Document not found.' });
    }
  });

  // GET /tts/preview (and /api/tts/preview alias) — 5-second narrator preview
  app.get(['/tts/preview', '/api/tts/preview'], async (req, res) => {
    const voice = parseVoice(req.query.voice);
    const bass = parseBass(req.query.bass);

    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(
          `${fastApiBackendUrl}/tts/preview?voice=${voice}&bass=${bass}`
        );
        const buf = Buffer.from(await upstream.arrayBuffer());
        res
          .status(upstream.status)
          .type(upstream.headers.get('content-type') || 'audio/mpeg')
          .send(buf);
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI TTS preview.' });
      }
      return;
    }

    try {
      const mp3Path = await ttsService.getOrGenerateMp3Path(
        PREVIEW_TEXT[voice],
        voice,
        bass
      );
      await serveAudioFileWithRange(req, res, mp3Path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TTS preview failed.';
      res.status(503).json({ detail: msg });
    }
  });

  // GET /tts (and /api/tts alias)
  app.get(['/tts', '/api/tts'], async (req, res) => {
    const docId = String(req.query.doc ?? '');
    const chunkIdx = Number.parseInt(String(req.query.chunk ?? '-1'), 10);
    const voice = parseVoice(req.query.voice);
    const bass = parseBass(req.query.bass);

    if (!UUID_RE.test(docId)) {
      res.status(400).json({ detail: 'Invalid document ID.' });
      return;
    }
    if (!Number.isInteger(chunkIdx) || chunkIdx < 0) {
      res.status(400).json({ detail: 'Invalid chunk index.' });
      return;
    }

    if (fastApiBackendUrl) {
      try {
        const upstream = await fetch(
          `${fastApiBackendUrl}/tts?doc=${docId}&chunk=${chunkIdx}&voice=${voice}&bass=${bass}`
        );
        const buf = Buffer.from(await upstream.arrayBuffer());
        res
          .status(upstream.status)
          .type(upstream.headers.get('content-type') || 'audio/mpeg')
          .send(buf);
      } catch {
        res.status(502).json({ detail: 'Failed to reach FastAPI TTS service.' });
      }
      return;
    }

    const targetPath = safeDocPath(docId);
    if (!targetPath) {
      res.status(400).json({ detail: 'Invalid document ID.' });
      return;
    }

    let chunkText = '';
    try {
      const raw = await fs.readFile(targetPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredDocumentPayload;
      const chunk = parsed.chunks?.[chunkIdx];
      if (!chunk) {
        res.status(404).json({ detail: 'Chunk index out of range.' });
        return;
      }
      chunkText = chunk.text.trim();
    } catch {
      res.status(404).json({ detail: 'Document not found.' });
      return;
    }

    if (!chunkText) {
      res.status(422).json({ detail: 'Chunk text is empty.' });
      return;
    }

    try {
      const mp3Path = await ttsService.getOrGenerateMp3Path(chunkText, voice, bass);
      await serveAudioFileWithRange(req, res, mp3Path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TTS generation failed.';
      res.status(503).json({ detail: msg });
    }
  });

  // POST /tts/speak (and /api/tts/speak alias) — Direct text fallback for books persisted in IndexedDB
  app.post(['/tts/speak', '/api/tts/speak'], express.json({ limit: '16kb' }), async (req, res) => {
    const body = (req.body ?? {}) as {
      text?: unknown;
      voice?: unknown;
      bass?: unknown;
    };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 2000) {
      res.status(400).json({ detail: 'Passage text must be between 1 and 2000 characters.' });
      return;
    }
    const voice = parseVoice(body.voice);
    const bass = parseBass(body.bass);

    try {
      const mp3Path = await ttsService.getOrGenerateMp3Path(text, voice, bass);
      await serveAudioFileWithRange(req, res, mp3Path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TTS generation failed.';
      res.status(503).json({ detail: msg });
    }
  });

  // POST /api/export/mp3 — Start chapter or book MP3 conversion job
  app.post(
    ['/api/export/mp3', '/export/mp3'],
    express.json({ limit: '4mb' }),
    (req, res) => {
      const body = (req.body ?? {}) as {
        title?: unknown;
        author?: unknown;
        album?: unknown;
        fileName?: unknown;
        voice?: unknown;
        bass?: unknown;
        ambientSound?: unknown;
        ambientVolume?: unknown;
        chunks?: unknown;
      };
      if (!Array.isArray(body.chunks) || body.chunks.length === 0) {
        res.status(400).json({ detail: 'Book passages are required to create an MP3 file.' });
        return;
      }
      const chunks = body.chunks.map((c) => (typeof c === 'string' ? c : ''));
      const title = typeof body.title === 'string' ? body.title : 'ListenBook Audiobook';
      const author = typeof body.author === 'string' ? body.author : 'ListenBook';
      const album = typeof body.album === 'string' ? body.album : title;
      const fileName = typeof body.fileName === 'string' ? body.fileName : undefined;
      const voice = parseVoice(body.voice);
      const bass = parseBass(body.bass);
      const ambientSound = parseAmbientSound(body.ambientSound);
      const ambientVolume = parseAmbientVolume(body.ambientVolume);

      try {
        const snapshot = mp3Exporter.startExport({
          title,
          author,
          album,
          fileName,
          voice,
          bass,
          ambientSound,
          ambientVolume,
          chunks,
        });
        res.status(202).json(snapshot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to start MP3 export.';
        res.status(400).json({ detail: msg });
      }
    }
  );

  // GET /api/export/mp3/:jobId/status — Poll conversion progress
  app.get(['/api/export/mp3/:jobId/status', '/export/mp3/:jobId/status'], (req, res) => {
    const jobId = String(req.params.jobId ?? '');
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ detail: 'Invalid export job ID.' });
      return;
    }
    const status = mp3Exporter.getJobStatus(jobId);
    if (!status) {
      res.status(404).json({ detail: 'Export job not found or expired.' });
      return;
    }
    res.json(status);
  });

  // DELETE /api/export/mp3/:jobId — Cancel or remove export job
  app.delete(['/api/export/mp3/:jobId', '/export/mp3/:jobId'], (req, res) => {
    const jobId = String(req.params.jobId ?? '');
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ detail: 'Invalid export job ID.' });
      return;
    }
    mp3Exporter.cancelOrDeleteJob(jobId);
    res.status(204).end();
  });

  // GET /api/export/mp3/:jobId/download — Download finished full-book .mp3 file
  app.get(
    ['/api/export/mp3/:jobId/download', '/export/mp3/:jobId/download'],
    async (req, res) => {
      const jobId = String(req.params.jobId ?? '');
      if (!UUID_RE.test(jobId)) {
        res.status(400).json({ detail: 'Invalid export job ID.' });
        return;
      }
      const ready = mp3Exporter.getReadyDownload(jobId);
      if (!ready) {
        res.status(404).json({ detail: 'MP3 file is not ready or has expired.' });
        return;
      }

      try {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${ready.fileName}"`
        );
        await serveAudioFileWithRange(req, res, ready.filePath);
      } catch {
        res.status(404).json({ detail: 'Exported MP3 file could not be read.' });
      }
    }
  );

  // Always return JSON for API/upload/TTS/export errors instead of Express default HTML pages
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    const isApiRoute =
      req.path.startsWith('/api/') ||
      req.path.startsWith('/documents') ||
      req.path.startsWith('/tts') ||
      req.path.startsWith('/export/');
    if (!isApiRoute) {
      next(err);
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message =
      err instanceof Error && err.message
        ? err.message
        : 'Unexpected server error while processing request.';
    res.status(status).json({ detail: message });
  });

  // Mount Vite middleware in development or static dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const disableHmr =
      process.env.DISABLE_HMR === 'true' ||
      Boolean(process.env.K_SERVICE) ||
      Boolean(process.env.APP_URL?.includes('.run.app'));

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ws: disableHmr ? false : undefined,
        watch: disableHmr ? null : {},
      },
      appType: 'spa',
    });

    if (disableHmr) {
      // Vite 8 middlewareMode still injects /@vite/client attempting a WS connection
      // even when hmr/ws are false. Serve a clean WebSocket-free ESM shim preserving
      // style injection and all 5 exported symbols.
      const NO_HMR_VITE_CLIENT = `
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) {
  return url;
}
export class ErrorOverlay extends HTMLElement {}
`;
      app.get('/@vite/client', (_req, res) => {
        res
          .status(200)
          .setHeader('Content-Type', 'application/javascript; charset=utf-8')
          .setHeader('Cache-Control', 'no-store')
          .send(NO_HMR_VITE_CLIENT);
      });
    }

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `ListenBook server running on http://0.0.0.0:${PORT} (engine=${
        fastApiBackendUrl ? 'fastapi-proxy' : 'node-embedded'
      })`
    );
    if (!fastApiBackendUrl) {
      // Warm up Kokoro worker thread in the background without blocking startup
      setTimeout(() => {
        ttsService.warmUpInBackground();
      }, 1500);
    }
  });
}

void startServer();
