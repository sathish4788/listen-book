import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AmbientSoundPreset, BassLevel, VoiceOption } from '../types/app.ts';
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
  album: string;
  fileName: string;
  voice: VoiceOption;
  bass: BassLevel;
  ambientSound: AmbientSoundPreset;
  ambientVolume: number;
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
const VALID_AMBIENT = new Set<AmbientSoundPreset>([
  'off',
  'rain',
  'warmth',
  'brown',
  'breeze',
]);

export function sanitizeMp3Filename(rawName: string): string {
  const withoutExt = rawName.replace(/\.mp3$/i, '');
  const cleaned = withoutExt
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 _-]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 76);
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

function parseAmbientPreset(raw: unknown): AmbientSoundPreset {
  const val = String(raw ?? 'off').toLowerCase() as AmbientSoundPreset;
  return VALID_AMBIENT.has(val) ? val : 'off';
}

function parseAmbientVolume(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0.14;
  return Math.max(0.03, Math.min(0.32, num));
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
    album?: string;
    fileName?: string;
    voice: VoiceOption;
    bass: BassLevel;
    ambientSound?: AmbientSoundPreset;
    ambientVolume?: number;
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
    const album = sanitizeMetadataTag(params.album || params.title, 'ListenBook');
    const fileName = sanitizeMp3Filename(params.fileName || title);
    const ambientSound = parseAmbientPreset(params.ambientSound);
    const ambientVolume = parseAmbientVolume(params.ambientVolume);
    const outputPath = this.safeExportPath(jobId, '.mp3');

    const job: InternalExportJob = {
      jobId,
      title,
      author,
      album,
      fileName,
      voice: params.voice,
      bass: params.bass,
      ambientSound,
      ambientVolume,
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
      album: job.album,
      fileName: job.fileName,
      voice: job.voice,
      bass: job.bass,
      ambientSound: job.ambientSound,
      ambientVolume: job.ambientVolume,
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
        // Reserve final 6% for final FFmpeg stitching / ambient mix & tagging
        job.percent = Math.min(94, Math.round(((i + 1) / speakableChunks.length) * 94));
        job.updatedAt = Date.now();
      }

      if (job.cancelled) return;
      job.status = 'merging';
      job.percent = 96;
      job.updatedAt = Date.now();

      const concatManifest = chunkPaths
        .map((p) => `file '${escapeConcatPath(p)}'`)
        .join('\n');
      await fs.writeFile(listPath, concatManifest, 'utf8');

      await this.concatMp3Files(
        listPath,
        tmpOutPath,
        job.title,
        job.author,
        job.album,
        job.ambientSound,
        job.ambientVolume
      );

      if (job.cancelled) {
        await fs.unlink(tmpOutPath).catch(() => {});
        return;
      }

      const stat = await fs.stat(tmpOutPath);
      if (stat.size < 256) {
        throw new Error('Generated MP3 file was unexpectedly empty.');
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
          : 'Failed to convert chapter into an MP3 file.';
      job.updatedAt = Date.now();
      await fs.unlink(tmpOutPath).catch(() => {});
    } finally {
      await fs.unlink(listPath).catch(() => {});
    }
  }

  private buildAmbientLavfiSpec(
    preset: AmbientSoundPreset,
    volume: number
  ): { lavfiInput: string; filterChain: string } | null {
    if (preset === 'off') return null;
    const vol = Math.max(0.03, Math.min(0.32, volume));

    if (preset === 'rain') {
      const gain = (vol * 0.42).toFixed(4);
      return {
        lavfiInput: 'anoisesrc=color=pink:sample_rate=44100:amplitude=0.45',
        filterChain: `[1:a]highpass=f=180,lowpass=f=1350,volume=${gain}[amb];[0:a]volume=0.96[v];[v][amb]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.96[out]`,
      };
    }

    if (preset === 'brown') {
      const gain = (vol * 0.48).toFixed(4);
      return {
        lavfiInput: 'anoisesrc=color=brown:sample_rate=44100:amplitude=0.45',
        filterChain: `[1:a]lowpass=f=360,volume=${gain}[amb];[0:a]volume=0.96[v];[v][amb]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.96[out]`,
      };
    }

    if (preset === 'breeze') {
      const gain = (vol * 0.36).toFixed(4);
      return {
        lavfiInput: 'anoisesrc=color=pink:sample_rate=44100:amplitude=0.4',
        filterChain: `[1:a]highpass=f=220,lowpass=f=760,volume=${gain}[amb];[0:a]volume=0.96[v];[v][amb]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.96[out]`,
      };
    }

    // 'warmth': gentle Cmaj9 harmonic pad (C3 + G3 + B3 + D4)
    const gain = (vol * 0.24).toFixed(4);
    return {
      lavfiInput:
        'aevalsrc=0.32*sin(2*PI*130.81*t)+0.24*sin(2*PI*196*t)+0.14*sin(2*PI*246.94*t)+0.10*sin(2*PI*293.66*t):s=44100',
      filterChain: `[1:a]lowpass=f=540,volume=${gain}[amb];[0:a]volume=0.96[v];[v][amb]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.96[out]`,
    };
  }

  private async concatMp3Files(
    listPath: string,
    outputPath: string,
    title: string,
    author: string,
    album: string,
    ambientSound: AmbientSoundPreset,
    ambientVolume: number
  ): Promise<void> {
    const execFfmpeg = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'ffmpeg',
          args,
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

    const metaArgs = [
      '-write_xing',
      '1',
      '-id3v2_version',
      '3',
      '-metadata',
      `title=${title}`,
      '-metadata',
      `artist=${author}`,
      '-metadata',
      `album=${album}`,
    ];

    const ambientSpec = this.buildAmbientLavfiSpec(ambientSound, ambientVolume);
    if (ambientSpec) {
      try {
        await execFfmpeg([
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
          '-f',
          'lavfi',
          '-i',
          ambientSpec.lavfiInput,
          '-filter_complex',
          ambientSpec.filterChain,
          '-map',
          '[out]',
          '-ar',
          '44100',
          '-ac',
          '1',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          ...metaArgs,
          outputPath,
        ]);
        return;
      } catch {
        // Fallback to clean voice-only merge if lavfi filter fails on an environment build
      }
    }

    const baseConcatArgs = (codecArgs: string[]) => [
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
      ...metaArgs,
      outputPath,
    ];

    try {
      await execFfmpeg(baseConcatArgs(['-c:a', 'copy']));
    } catch {
      await execFfmpeg(
        baseConcatArgs(['-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k'])
      );
    }
  }
}

