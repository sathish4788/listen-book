import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BassLevel, VoiceOption } from '../types/app.ts';
import { CachedTTSService, sanitizeSpokenText } from './ttsService.ts';

export type Mp3ExportStatus =
  | 'synthesizing'
  | 'merging'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface Mp3ExportJobSnapshot {
  jobId: string;
  title: string;
  author: string;
  fileName: string;
  voice: VoiceOption;
  bass: BassLevel;
  status: Mp3ExportStatus;
  completed: number;
  total: number;
  percent: number;
  fileSizeBytes: number;
  error?: string;
}

interface InternalExportJob extends Mp3ExportJobSnapshot {
  outputPath: string;
  cancelled: boolean;
  createdAt: number;
  updatedAt: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_CHUNKS_PER_EXPORT = 2500;
const MAX_CHARS_PER_CHUNK = 2000;
const JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export function sanitizeMp3Filename(rawTitle: string): string {
  const cleaned = rawTitle
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 _-]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 72);
  return `${cleaned || 'ListenBook_Audiobook'}.mp3`;
}

function escapeConcatPath(filePath: string): string {
  // FFmpeg concat demuxer single-quote escaping
  return filePath.replace(/'/g, "'\\''");
}

function sanitizeMetadataTag(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return cleaned || fallback;
}

export class BookMp3ExportManager {
  private readonly exportDir: string;
  private readonly ttsService: CachedTTSService;
  private readonly jobs = new Map<string, InternalExportJob>();

  constructor(exportDir: string, ttsService: CachedTTSService) {
    this.exportDir = path.resolve(exportDir);
    this.ttsService = ttsService;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.exportDir, { recursive: true });
  }

  private safeExportPath(jobId: string, suffix: string): string {
    if (!UUID_RE.test(jobId)) {
      throw new Error('Invalid export job ID.');
    }
    const target = path.resolve(this.exportDir, `${jobId}${suffix}`);
    if (!target.startsWith(this.exportDir + path.sep)) {
      throw new Error('Invalid export file path.');
    }
    return target;
  }

  private pruneExpiredJobs(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (
        job.status !== 'synthesizing' &&
        job.status !== 'merging' &&
        now - job.updatedAt > JOB_TTL_MS
      ) {
        this.jobs.delete(id);
        void fs.unlink(job.outputPath).catch(() => {});
      }
    }
  }

  startExport(params: {
    title: string;
    author: string;
    voice: VoiceOption;
    bass: BassLevel;
    chunks: string[];
  }): Mp3ExportJobSnapshot {
    this.pruneExpiredJobs();

    const speakableChunks = params.chunks
      .slice(0, MAX_CHUNKS_PER_EXPORT)
      .map((raw) => sanitizeSpokenText(String(raw ?? '').slice(0, MAX_CHARS_PER_CHUNK)))
      .filter((t) => t.length > 0);

    if (speakableChunks.length === 0) {
      throw new Error('No readable text found to convert to MP3.');
    }

    const jobId = crypto.randomUUID();
    const title = sanitizeMetadataTag(params.title, 'ListenBook Audiobook');
    const author = sanitizeMetadataTag(params.author, 'ListenBook');
    const fileName = sanitizeMp3Filename(title);
    const outputPath = this.safeExportPath(jobId, '.mp3');

    const job: InternalExportJob = {
      jobId,
      title,
      author,
      fileName,
      voice: params.voice,
      bass: params.bass,
      status: 'synthesizing',
      completed: 0,
      total: speakableChunks.length,
      percent: 0,
      fileSizeBytes: 0,
      outputPath,
      cancelled: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.jobs.set(jobId, job);
    void this.runExportJob(job, speakableChunks);

    return this.toSnapshot(job);
  }

  private toSnapshot(job: InternalExportJob): Mp3ExportJobSnapshot {
    return {
      jobId: job.jobId,
      title: job.title,
      author: job.author,
      fileName: job.fileName,
      voice: job.voice,
      bass: job.bass,
      status: job.status,
      completed: job.completed,
      total: job.total,
      percent: job.percent,
      fileSizeBytes: job.fileSizeBytes,
      error: job.error,
    };
  }

  getJobStatus(jobId: string): Mp3ExportJobSnapshot | null {
    if (!UUID_RE.test(jobId)) return null;
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : null;
  }

  getReadyDownload(jobId: string): { filePath: string; fileName: string } | null {
    if (!UUID_RE.test(jobId)) return null;
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'ready') return null;
    return { filePath: job.outputPath, fileName: job.fileName };
  }

  cancelOrDeleteJob(jobId: string): boolean {
    if (!UUID_RE.test(jobId)) return false;
    const job = this.jobs.get(jobId);
    if (!job) return false;
    job.cancelled = true;
    job.status = 'cancelled';
    job.updatedAt = Date.now();
    this.jobs.delete(jobId);
    void fs.unlink(job.outputPath).catch(() => {});
    return true;
  }

  private async runExportJob(
    job: InternalExportJob,
    speakableChunks: string[]
  ): Promise<void> {
    const chunkPaths: string[] = [];
    const listPath = this.safeExportPath(job.jobId, '.concat.txt');
    const tmpOutPath = this.safeExportPath(job.jobId, '.tmp.mp3');

    try {
      for (let i = 0; i < speakableChunks.length; i++) {
        if (job.cancelled) return;
        const mp3Path = await this.ttsService.getOrGenerateMp3Path(
          speakableChunks[i],
          job.voice,
          job.bass
        );
        if (job.cancelled) return;
        chunkPaths.push(mp3Path);
        job.completed = i + 1;
        // Reserve final 4% for final FFmpeg stitching & tagging
        job.percent = Math.min(96, Math.round(((i + 1) / speakableChunks.length) * 96));
        job.updatedAt = Date.now();
      }

      if (job.cancelled) return;
      job.status = 'merging';
      job.percent = 97;
      job.updatedAt = Date.now();

      const concatManifest = chunkPaths
        .map((p) => `file '${escapeConcatPath(p)}'`)
        .join('\n');
      await fs.writeFile(listPath, concatManifest, 'utf8');

      await this.concatMp3Files(listPath, tmpOutPath, job.title, job.author);

      if (job.cancelled) {
        await fs.unlink(tmpOutPath).catch(() => {});
        return;
      }

      const stat = await fs.stat(tmpOutPath);
      if (stat.size < 256) {
        throw new Error('Generated MP3 audiobook file was unexpectedly empty.');
      }

      await fs.rename(tmpOutPath, job.outputPath);
      job.fileSizeBytes = stat.size;
      job.percent = 100;
      job.status = 'ready';
      job.updatedAt = Date.now();
    } catch (err) {
      if (job.cancelled) return;
      job.status = 'failed';
      job.error =
        err instanceof Error
          ? err.message
          : 'Failed to convert book into an MP3 file.';
      job.updatedAt = Date.now();
      await fs.unlink(tmpOutPath).catch(() => {});
    } finally {
      await fs.unlink(listPath).catch(() => {});
    }
  }

  private async concatMp3Files(
    listPath: string,
    outputPath: string,
    title: string,
    author: string
  ): Promise<void> {
    // All cached chunks share identical 44.1kHz mono 128kbps MP3 parameters, so
    // stream-copy concat + fresh Xing/ID3v2.3 headers completes in < 1 second with zero loss.
    const runFfmpeg = (codecArgs: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            ...codecArgs,
            '-write_xing',
            '1',
            '-id3v2_version',
            '3',
            '-metadata',
            `title=${title}`,
            '-metadata',
            `artist=${author}`,
            '-metadata',
            'album=ListenBook',
            outputPath,
          ],
          { timeout: 180_000 },
          (err, _stdout, stderr) => {
            if (err) {
              const detail = stderr ? stderr.toString().trim() : err.message;
              reject(new Error(`FFmpeg MP3 merge failed: ${detail}`));
              return;
            }
            resolve();
          }
        );
      });

    try {
      await runFfmpeg(['-c:a', 'copy']);
    } catch {
      // Fallback to clean re-encode if chunk formats ever differed
      await runFfmpeg(['-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k']);
    }
  }
}
