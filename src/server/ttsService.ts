import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { KokoroTTS } from 'kokoro-js';
import type { BassLevel, VoiceOption } from '../types/app.ts';

export interface TTSEngine {
  readonly name: string;
  warmUp?: () => Promise<void>;
  synthesizeWav(text: string, voice: VoiceOption): Promise<Buffer>;
}

export const PREVIEW_TEXT: Record<VoiceOption, string> = {
  female:
    'Welcome to ListenBook. Your documents are narrated with warm studio bass, crisp diction, and seamless lock-screen playback.',
  male:
    'Welcome to ListenBook. Sit back and listen to any document with resonant warmth, balanced dynamics, and instant resume.',
};

// Warm low-shelf boost (100-200 Hz, +4 dB at medium), gentle compression, -16 LUFS loudness normalization
const BASS_FILTER_CHAINS: Record<BassLevel, string> = {
  off: [
    'highpass=f=70',
    'acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
  ].join(','),
  low: [
    'highpass=f=65',
    'bass=g=2.0:f=150:w=0.6',
    'acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
  ].join(','),
  medium: [
    'highpass=f=60',
    'bass=g=4.0:f=150:w=0.6',
    'acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
  ].join(','),
  high: [
    'highpass=f=55',
    'bass=g=6.5:f=150:w=0.6',
    'acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
  ].join(','),
};

const KOKORO_VOICE_MAP: Record<VoiceOption, 'af_heart' | 'am_adam'> = {
  female: 'af_heart',
  male: 'am_adam',
};

const GEMINI_VOICE_MAP: Record<VoiceOption, { voiceName: string; style: string }> = {
  female: {
    voiceName: 'Kore',
    style: 'Warm, articulate, calm studio audiobook narrator with natural pacing',
  },
  male: {
    voiceName: 'Charon',
    style: 'Deep, warm, steady studio audiobook narrator with clear diction',
  },
};

export function sanitizeSpokenText(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[A-Za-z0-9\p{L}\p{N}]/u.test(cleaned)) {
    return '';
  }
  return cleaned;
}

/**
 * Local unlimited Kokoro-82M ONNX neural TTS engine (zero API quota limits).
 * Serializes synthesis calls to keep CPU latency predictable and fast.
 */
export class KokoroNodeTTSEngine implements TTSEngine {
  readonly name = 'kokoro-82m-q8';
  private modelPromise: Promise<KokoroTTS> | null = null;
  private queue: Promise<void> = Promise.resolve();

  private async getModel(): Promise<KokoroTTS> {
    if (!this.modelPromise) {
      this.modelPromise = KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        { dtype: 'q8', device: 'cpu' }
      ).catch((err) => {
        this.modelPromise = null;
        throw err;
      });
    }
    return this.modelPromise;
  }

  async warmUp(): Promise<void> {
    await this.getModel();
  }

  async synthesizeWav(text: string, voice: VoiceOption): Promise<Buffer> {
    const run = async (): Promise<Buffer> => {
      const tts = await this.getModel();
      const selectedVoice = KOKORO_VOICE_MAP[voice];
      const audio = await tts.generate(text, { voice: selectedVoice });
      const wavArrayBuffer = audio.toWav();
      const buf = Buffer.from(wavArrayBuffer);
      if (buf.length < 128) {
        throw new Error('Kokoro TTS returned an empty audio buffer.');
      }
      return buf;
    };

    // Serialize ONNX inference so concurrent requests do not thrash CPU cores
    const resultPromise = this.queue.then(run, run);
    this.queue = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }
}

/**
 * Pluggable cloud TTS engine using Gemini 3.8 Flash Lite TTS.
 * Activated via TTS_ENGINE=gemini.
 */
export class GeminiTTSEngine implements TTSEngine {
  readonly name = 'gemini-3.8-flash-lite-tts';

  private getClient(): GoogleGenAI {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      throw new Error(
        'GEMINI_API_KEY is not configured. Please check Settings > Secrets.'
      );
    }
    return new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  async synthesizeWav(text: string, voice: VoiceOption): Promise<Buffer> {
    const ai = this.getClient();
    const { voiceName, style } = GEMINI_VOICE_MAP[voice];

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text,
                  speechMetadata: {
                    style,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });

        const base64Audio =
          response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (!base64Audio) {
          throw new Error('TTS engine returned an empty audio payload.');
        }

        const audioBuf = Buffer.from(base64Audio, 'base64');
        if (audioBuf.length < 64) {
          throw new Error('TTS engine returned an incomplete audio payload.');
        }
        return audioBuf;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes('API_KEY_INVALID') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('NOT_FOUND') ||
          msg.includes('RESOURCE_EXHAUSTED')
        ) {
          throw err;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error('TTS synthesis failed after retries.');
  }
}

export function createDefaultTTSEngine(): TTSEngine {
  const configured = (process.env.TTS_ENGINE || 'kokoro').trim().toLowerCase();
  if (configured === 'gemini') {
    return new GeminiTTSEngine();
  }
  return new KokoroNodeTTSEngine();
}

/**
 * Master audio via FFmpeg into a seekable MP3 file (writing to a real temp file
 * ensures a valid Xing/LAME duration header so HTML <audio> never fails decode/seek).
 * Auto-detects RIFF WAV (int16 or float32) vs raw 24kHz mono s16le PCM input.
 */
export async function masterAudioWithFfmpegToFile(
  inputBuffer: Buffer,
  bass: BassLevel,
  outputPath: string
): Promise<void> {
  const isRiffWav =
    inputBuffer.length >= 12 &&
    inputBuffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    inputBuffer.subarray(8, 12).toString('ascii') === 'WAVE';

  const inputTmpPath = path.join(
    os.tmpdir(),
    `listenbook-in-${process.pid}-${crypto.randomUUID()}.${isRiffWav ? 'wav' : 'pcm'}`
  );
  await fs.writeFile(inputTmpPath, inputBuffer);

  const filterChain = `apad=pad_dur=0.1,${BASS_FILTER_CHAINS[bass]}`;
  const inputArgs = isRiffWav
    ? ['-f', 'wav', '-i', inputTmpPath]
    : ['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', inputTmpPath];

  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          ...inputArgs,
          '-af',
          filterChain,
          '-ar',
          '44100',
          '-ac',
          '1',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-write_xing',
          '1',
          '-id3v2_version',
          '3',
          outputPath,
        ],
        {
          timeout: 45_000,
        },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = stderr ? stderr.toString().trim() : err.message;
            reject(new Error(`FFmpeg mastering failed: ${detail}`));
            return;
          }
          resolve();
        }
      );
    });

    const stat = await fs.stat(outputPath);
    if (stat.size < 256) {
      throw new Error('FFmpeg produced an unexpectedly short audio file.');
    }
  } finally {
    await fs.unlink(inputTmpPath).catch(() => {});
  }
}

export class CachedTTSService {
  private readonly cacheDir: string;
  private readonly engine: TTSEngine;
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(cacheDir: string, engine?: TTSEngine) {
    this.cacheDir = path.resolve(cacheDir);
    this.engine = engine ?? createDefaultTTSEngine();
  }

  get engineName(): string {
    return this.engine.name;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.cacheDir, { recursive: true });
  }

  warmUpInBackground(): void {
    if (this.engine.warmUp) {
      void this.engine.warmUp().catch((err) => {
        console.warn('TTS warm-up deferred:', err instanceof Error ? err.message : err);
      });
    }
  }

  getCacheKey(text: string, voice: VoiceOption, bass: BassLevel): string {
    // Version prefix v2 ensures freshly mastered seekable MP3 files with Xing headers
    return crypto
      .createHash('sha256')
      .update(`v2|${this.engine.name}|${voice}|${bass}|${text}`, 'utf8')
      .digest('hex');
  }

  private safeCachePath(hashHex: string): string {
    if (!/^[a-f0-9]{64}$/.test(hashHex)) {
      throw new Error('Invalid cache hash.');
    }
    const target = path.resolve(this.cacheDir, `${hashHex}.mp3`);
    if (!target.startsWith(this.cacheDir + path.sep)) {
      throw new Error('Invalid cache path.');
    }
    return target;
  }

  async getOrGenerateMp3Path(
    rawText: string,
    voice: VoiceOption,
    bass: BassLevel
  ): Promise<string> {
    const text = sanitizeSpokenText(rawText);
    if (!text) {
      throw new Error('No speakable text in this passage.');
    }

    const key = this.getCacheKey(text, voice, bass);
    const targetPath = this.safeCachePath(key);

    try {
      const stat = await fs.stat(targetPath);
      if (stat.size >= 256) {
        return targetPath;
      }
    } catch {
      // Cache miss
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const work = (async () => {
      const wavBuffer = await this.engine.synthesizeWav(text, voice);
      const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp.mp3`;
      try {
        await masterAudioWithFfmpegToFile(wavBuffer, bass, tmpPath);
        await fs.rename(tmpPath, targetPath);
        return targetPath;
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
    })();

    this.inFlight.set(key, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(key);
    }
  }
}
