import { mixAmbientIntoPcm } from './ambientSound';
import type { AmbientSoundPreset, BassLevel, VoiceOption } from '../types/app';

export interface OnDeviceMp3Progress {
  phase: 'loading_voice' | 'synthesizing' | 'encoding';
  completed: number;
  total: number;
  percent: number;
  statusText: string;
}

interface KokoroRawAudio {
  audio: Float32Array;
  sampling_rate: number;
}

interface KokoroInstance {
  generate: (
    text: string,
    options?: { voice?: string; speed?: number }
  ) => Promise<KokoroRawAudio>;
}

const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

const VOICE_MAP: Record<VoiceOption, string> = {
  female: 'af_heart',
  male: 'am_adam',
};

const BASS_GAIN_DB: Record<BassLevel, number> = {
  off: 0,
  low: 2.5,
  medium: 4.5,
  high: 6.5,
};

let kokoroLoadPromise: Promise<KokoroInstance> | null = null;
let loadedProgressCallback: ((pct: number) => void) | null = null;

async function getBrowserKokoroTts(
  onModelProgress?: (pct: number) => void
): Promise<KokoroInstance> {
  loadedProgressCallback = onModelProgress ?? null;

  if (!kokoroLoadPromise) {
    kokoroLoadPromise = (async () => {
      const mod = await import('kokoro-js');
      const KokoroTTS = mod.KokoroTTS;
      const instance = await KokoroTTS.from_pretrained(KOKORO_MODEL_ID, {
        dtype: 'q8',
        device: 'wasm',
        progress_callback: (info: { progress?: number; status?: string }) => {
          if (typeof info?.progress === 'number' && loadedProgressCallback) {
            const pct = Math.max(0, Math.min(100, Math.round(info.progress)));
            loadedProgressCallback(pct);
          }
        },
      });
      return instance as unknown as KokoroInstance;
    })().catch((err) => {
      kokoroLoadPromise = null;
      throw err;
    });
  }

  return kokoroLoadPromise;
}

function sanitizeSpeakableForPhone(text: string): string {
  return text
    .replace(/\uFFFD/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits a passage into <= 320-character sentence-friendly pieces so browser WASM
 * synthesis stays responsive on mobile phones without memory spikes.
 */
function splitForBrowserTts(text: string, maxLen = 320): string[] {
  const cleaned = sanitizeSpeakableForPhone(text);
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
  const out: string[] = [];
  let buf = '';

  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    if (buf && buf.length + 1 + s.length > maxLen) {
      out.push(buf);
      buf = s;
    } else {
      buf = buf ? `${buf} ${s}` : s;
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * Applies a warm studio low-shelf biquad EQ (~150 Hz) directly in Float32 PCM
 * so phone-generated MP3s preserve ListenBook's warm narration character.
 */
function applyWarmBassShelf(
  pcm: Float32Array,
  sampleRate: number,
  bass: BassLevel
): Float32Array {
  const gainDb = BASS_GAIN_DB[bass];
  if (gainDb <= 0 || pcm.length === 0) return pcm;

  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * 150) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = (sinW0 / 2) * Math.sqrt(2);
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;

  const b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
  const b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
  const b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
  const a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
  const a1 = -2 * (A - 1 + (A + 1) * cosW0);
  const a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  const out = new Float32Array(pcm.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let peak = 0;

  for (let i = 0; i < pcm.length; i++) {
    const x0 = pcm[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    out[i] = y0;
    const abs = Math.abs(y0);
    if (abs > peak) peak = abs;
  }

  // Gentle soft limiter if boosted voice exceeds 0.94
  if (peak > 0.94) {
    const scale = 0.94 / peak;
    for (let i = 0; i < out.length; i++) {
      out[i] *= scale;
    }
  }

  return out;
}

function encodeId3TextFrame(frameId: string, value: string): Uint8Array {
  const clean = value.replace(/[\x00-\x1F\x7F]/g, ' ').trim().slice(0, 140);
  const encoder = new TextEncoder();
  // UTF-8 with BOM-free ID3v2.3 fallback: use ISO-8859-1 safe encoding for max player compatibility
  const asciiBytes = encoder.encode(
    clean.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, ' ')
  );
  const payloadSize = 1 + asciiBytes.length; // 0x00 encoding byte (ISO-8859-1) + text
  const frame = new Uint8Array(10 + payloadSize);

  for (let i = 0; i < 4; i++) {
    frame[i] = frameId.charCodeAt(i);
  }
  frame[4] = (payloadSize >>> 24) & 0xff;
  frame[5] = (payloadSize >>> 16) & 0xff;
  frame[6] = (payloadSize >>> 8) & 0xff;
  frame[7] = payloadSize & 0xff;
  frame[8] = 0;
  frame[9] = 0;
  frame[10] = 0x00; // ISO-8859-1
  frame.set(asciiBytes, 11);
  return frame;
}

function buildId3v23Header(tags: {
  title: string;
  artist: string;
  album: string;
  track?: string;
}): Uint8Array {
  const frames: Uint8Array[] = [
    encodeId3TextFrame('TIT2', tags.title || 'Chapter'),
    encodeId3TextFrame('TPE1', tags.artist || 'ListenBook'),
    encodeId3TextFrame('TALB', tags.album || 'ListenBook'),
  ];
  if (tags.track) {
    frames.push(encodeId3TextFrame('TRCK', tags.track));
  }

  const totalBodySize = frames.reduce((sum, f) => sum + f.length, 0);
  const header = new Uint8Array(10 + totalBodySize);

  // "ID3" v2.3.0
  header[0] = 0x49;
  header[1] = 0x44;
  header[2] = 0x33;
  header[3] = 0x03;
  header[4] = 0x00;
  header[5] = 0x00;

  // Syncsafe 28-bit size
  header[6] = (totalBodySize >>> 21) & 0x7f;
  header[7] = (totalBodySize >>> 14) & 0x7f;
  header[8] = (totalBodySize >>> 7) & 0x7f;
  header[9] = totalBodySize & 0x7f;

  let offset = 10;
  for (const frame of frames) {
    header.set(frame, offset);
    offset += frame.length;
  }

  return header;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Generates a real, standalone `.mp3` file completely on the user's phone/browser
 * (no backend server required!) using in-browser Kokoro WASM narration, optional
 * warm studio bass + mild focus background sound, LAME MP3 encoding, and ID3v2.3 tags.
 */
export async function generateChapterMp3OnDevice(params: {
  passages: string[];
  chapterTitle: string;
  bookTitle: string;
  author: string;
  chapterNumber: number;
  voice: VoiceOption;
  bass: BassLevel;
  ambientSound: AmbientSoundPreset;
  ambientVolume: number;
  isCancelled: () => boolean;
  onProgress: (progress: OnDeviceMp3Progress) => void;
}): Promise<Blob> {
  const segments: string[] = [];
  for (const raw of params.passages) {
    segments.push(...splitForBrowserTts(raw));
  }

  if (segments.length === 0) {
    throw new Error('No readable text found in this chapter.');
  }

  params.onProgress({
    phase: 'loading_voice',
    completed: 0,
    total: segments.length,
    percent: 3,
    statusText: 'Preparing on-device voice engine (cached on phone after first use)…',
  });

  const tts = await getBrowserKokoroTts((pct) => {
    if (params.isCancelled()) return;
    params.onProgress({
      phase: 'loading_voice',
      completed: 0,
      total: segments.length,
      percent: Math.max(3, Math.min(18, Math.round(3 + (pct / 100) * 15))),
      statusText: `Downloading voice model to phone storage (${pct}%)…`,
    });
  });

  if (params.isCancelled()) {
    throw new Error('Cancelled');
  }

  const kokoroVoice = VOICE_MAP[params.voice] || VOICE_MAP.female;
  const pcmParts: Float32Array[] = [];
  let sampleRate = 24000;

  for (let i = 0; i < segments.length; i++) {
    if (params.isCancelled()) {
      throw new Error('Cancelled');
    }

    const res = await tts.generate(segments[i], { voice: kokoroVoice });
    if (params.isCancelled()) {
      throw new Error('Cancelled');
    }

    if (res.sampling_rate && Number.isFinite(res.sampling_rate)) {
      sampleRate = res.sampling_rate;
    }

    if (res.audio && res.audio.length > 0) {
      pcmParts.push(new Float32Array(res.audio));
      // Add a natural 0.2s breathing pause between spoken sections
      const pauseSamples = Math.floor(sampleRate * 0.2);
      pcmParts.push(new Float32Array(pauseSamples));
    }

    const pct = Math.min(88, Math.round(18 + ((i + 1) / segments.length) * 70));
    params.onProgress({
      phase: 'synthesizing',
      completed: i + 1,
      total: segments.length,
      percent: pct,
      statusText: `Creating audio on device (${i + 1} of ${segments.length})…`,
    });

    await yieldToMainThread();
  }

  const totalSamples = pcmParts.reduce((sum, arr) => sum + arr.length, 0);
  if (totalSamples === 0) {
    throw new Error('No audio could be generated for this chapter.');
  }

  const combined = new Float32Array(totalSamples);
  let writeOffset = 0;
  for (const part of pcmParts) {
    combined.set(part, writeOffset);
    writeOffset += part.length;
  }

  params.onProgress({
    phase: 'encoding',
    completed: segments.length,
    total: segments.length,
    percent: 91,
    statusText:
      params.ambientSound !== 'off'
        ? 'Mixing mild focus sound & encoding .mp3…'
        : 'Encoding .mp3 file for phone players…',
  });
  await yieldToMainThread();

  const warmPcm = applyWarmBassShelf(combined, sampleRate, params.bass);
  const finalPcm =
    params.ambientSound !== 'off'
      ? mixAmbientIntoPcm(warmPcm, sampleRate, params.ambientSound, params.ambientVolume)
      : warmPcm;

  if (params.isCancelled()) {
    throw new Error('Cancelled');
  }

  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(1, sampleRate, 128);
  const mp3Parts: Uint8Array<ArrayBuffer>[] = [];

  // Prepend clean ID3v2.3 tags so phone music & audiobook apps display book & chapter info
  const id3 = buildId3v23Header({
    title: `Chp ${params.chapterNumber} - ${params.chapterTitle}`,
    artist: params.author || 'ListenBook',
    album: params.bookTitle || 'ListenBook',
    track: String(params.chapterNumber),
  });
  mp3Parts.push(new Uint8Array(id3));

  const blockSize = 1152 * 8;
  const int16Block = new Int16Array(blockSize);

  for (let offset = 0; offset < finalPcm.length; offset += blockSize) {
    if (params.isCancelled()) {
      throw new Error('Cancelled');
    }

    const end = Math.min(finalPcm.length, offset + blockSize);
    const len = end - offset;
    const slice = len === blockSize ? int16Block : new Int16Array(len);

    for (let j = 0; j < len; j++) {
      const sample = Math.max(-1, Math.min(1, finalPcm[offset + j]));
      slice[j] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
    }

    const encoded = encoder.encodeBuffer(slice);
    if (encoded && encoded.length > 0) {
      mp3Parts.push(new Uint8Array(encoded));
    }

    if ((offset / blockSize) % 30 === 0) {
      const encPct = 91 + Math.round((offset / finalPcm.length) * 8);
      params.onProgress({
        phase: 'encoding',
        completed: segments.length,
        total: segments.length,
        percent: Math.min(99, encPct),
        statusText: 'Encoding .mp3 file for phone players…',
      });
      await yieldToMainThread();
    }
  }

  const flushed = encoder.flush();
  if (flushed && flushed.length > 0) {
    mp3Parts.push(new Uint8Array(flushed));
  }

  return new Blob(mp3Parts, { type: 'audio/mpeg' });
}
