import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getChapterBoundsForChunk } from '../lib/bookNavigation';
import {
  deleteSavedAudioBlob,
  getPlaybackPosition,
  getSavedAudioBlob,
  getScannedChunkIndices,
  saveAudioBlob,
  savePlaybackPosition,
} from '../lib/db';
import {
  isDeviceSpeechSupported,
  speakSentencesOnDevice,
  stopDeviceSpeech,
} from '../lib/deviceSpeech';
import type {
  BassLevel,
  DocumentSummary,
  PlaybackSpeed,
  TextChunk,
  VoiceOption,
} from '../types/app';

export type SleepTimerOption = 'off' | '15' | '30' | '60' | 'chapter';

export interface ChapterPrepStatus {
  chapterTitle: string;
  readyCount: number;
  totalCount: number;
  percent: number;
  canStartEarly: boolean;
}

const PREFETCH_AHEAD = 10;
const MAX_CHAPTER_PRELOAD = 14;
const MAX_BLOB_CACHE = 64;
const LEGACY_CACHE_NAMES = ['listenbook-tts-audio-v1', 'listenbook-tts-audio-v2'];

// Minimal 44-byte silent WAV data URI used to unlock <audio> inside a user gesture on mobile browsers
const SILENT_UNLOCK_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

type PitchAudioElement = HTMLAudioElement & {
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
};

function applyPitchPreservedSpeed(audio: HTMLAudioElement, speed: PlaybackSpeed): void {
  const el = audio as PitchAudioElement;
  if ('preservesPitch' in el) el.preservesPitch = true;
  if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = true;
  if ('mozPreservesPitch' in el) el.mozPreservesPitch = true;
  el.defaultPlaybackRate = speed;
  el.playbackRate = speed;
}

class ServerTtsUnavailableError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'ServerTtsUnavailableError';
    this.status = status;
  }
}

function buildTtsUrl(
  docId: string,
  chunkIndex: number,
  voice: VoiceOption,
  bass: BassLevel
): string {
  const params = new URLSearchParams({
    doc: docId,
    chunk: String(chunkIndex),
    voice,
    bass,
  });
  return `/api/tts?${params.toString()}`;
}

function isValidMp3Bytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 256) return false;
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true;
  }
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    return true;
  }
  return false;
}

function isSpeakable(text: string): boolean {
  return /[A-Za-z0-9\p{L}\p{N}]/u.test(text);
}

function sentenceFractionForIndex(chunk: TextChunk, sentenceIndex: number): number {
  if (!chunk.sentences || chunk.sentences.length <= 1 || chunk.charCount <= 0) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(chunk.sentences.length - 1, sentenceIndex));
  const span = chunk.sentences[clamped];
  return Math.max(0, Math.min(0.95, span.startChar / chunk.charCount));
}

function sentenceIndexForTime(
  chunk: TextChunk | undefined,
  currentTime: number,
  duration: number
): number {
  if (!chunk || chunk.sentences.length <= 1) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const fraction = Math.max(0, Math.min(0.9999, currentTime / duration));
  const targetChar = fraction * Math.max(1, chunk.charCount);
  for (let i = chunk.sentences.length - 1; i >= 0; i--) {
    if (targetChar >= chunk.sentences[i].startChar) {
      return i;
    }
  }
  return 0;
}

async function purgeUrlFromBrowserCaches(url: string): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  for (const name of LEGACY_CACHE_NAMES) {
    try {
      const cache = await window.caches.open(name);
      await cache.delete(url);
    } catch {
      // Ignore cache delete errors
    }
  }
}

export interface AudioPlayerController {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  isPlaying: boolean;
  isBuffering: boolean;
  chapterPrep: ChapterPrepStatus | null;
  statusMessage: string | null;
  currentTime: number;
  duration: number;
  bookProgressPercent: number;
  scannedCount: number;
  totalSpeakableCount: number;
  scannedPercent: number;
  isBackgroundScanning: boolean;
  error: string | null;
  sleepTimer: SleepTimerOption;
  sleepRemainingSec: number | null;
  togglePlayPause: () => Promise<void>;
  playChunk: (
    chunkIndex: number,
    options?: {
      startTimeSec?: number;
      sentenceIndex?: number;
      autoPlay?: boolean;
      prepareFullChapter?: boolean;
    }
  ) => Promise<void>;
  prepareAndPlayChapter: (
    startChunkIndex: number,
    options?: { startTimeSec?: number; sentenceIndex?: number }
  ) => Promise<void>;
  startEarlyFromPrep: () => Promise<void>;
  cancelPrep: () => void;
  startBackgroundScan: () => void;
  pauseBackgroundScan: () => void;
  pause: () => void;
  seekTo: (timeSec: number) => void;
  skipBy: (deltaSec: number) => Promise<void>;
  prevChunk: () => Promise<void>;
  nextChunk: () => Promise<void>;
  setSleepTimer: (option: SleepTimerOption) => void;
  retryCurrentChunk: () => Promise<void>;
}

interface UseAudioPlayerParams {
  activeDocument: DocumentSummary | null;
  chunks: TextChunk[];
  activeChunkIndex: number;
  activeSentenceIndex: number;
  voice: VoiceOption;
  speed: PlaybackSpeed;
  bass: BassLevel;
  onSelectPosition: (chunkIndex: number, sentenceIndex: number) => void;
  onProgressPersisted: (docId: string, chunkIndex: number, timeSec: number) => void;
}

export function useAudioPlayer({
  activeDocument,
  chunks,
  activeChunkIndex,
  activeSentenceIndex,
  voice,
  speed,
  bass,
  onSelectPosition,
  onProgressPersisted,
}: UseAudioPlayerParams): AudioPlayerController {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [chapterPrep, setChapterPrep] = useState<ChapterPrepStatus | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerOption>('off');
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);

  // Persistent book scanning progress (saved in IndexedDB)
  const [scannedCount, setScannedCount] = useState(0);
  const [isBackgroundScanning, setIsBackgroundScanning] = useState(false);
  const scannedSetRef = useRef<Set<number>>(new Set());
  const bgScanTokenRef = useRef(0);
  const isBgScanningRef = useRef(false);

  const speakableIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < chunks.length; i++) {
      if (isSpeakable(chunks[i].text)) out.push(i);
    }
    return out;
  }, [chunks]);

  // Refs for latest values inside callbacks without stale closures
  const docRef = useRef(activeDocument);
  const chunksRef = useRef(chunks);
  const chunkIndexRef = useRef(activeChunkIndex);
  const sentenceIndexRef = useRef(activeSentenceIndex);
  const voiceRef = useRef(voice);
  const speedRef = useRef(speed);
  const bassRef = useRef(bass);
  const isPlayingRef = useRef(isPlaying);
  const sleepTimerRef = useRef(sleepTimer);

  docRef.current = activeDocument;
  chunksRef.current = chunks;
  chunkIndexRef.current = activeChunkIndex;
  sentenceIndexRef.current = activeSentenceIndex;
  voiceRef.current = voice;
  speedRef.current = speed;
  bassRef.current = bass;
  isPlayingRef.current = isPlaying;
  sleepTimerRef.current = sleepTimer;

  // In-memory LRU Blob URL cache
  const blobCacheRef = useRef<Map<string, string>>(new Map());
  const inflightFetchRef = useRef<Map<string, Promise<string>>>(new Map());
  const loadSeqRef = useRef(0);
  const prepTargetRef = useRef<{
    chunkIndex: number;
    startTimeSec?: number;
    sentenceIndex?: number;
  } | null>(null);
  const audioUnlockedRef = useRef(false);
  const loadedKeyRef = useRef<string>('');
  const loadedBlobUrlRef = useRef<string>('');
  const isSwitchingRef = useRef(false);
  const consecutiveSkipsRef = useRef(0);
  const prevAudioOutputsCountRef = useRef<number | null>(null);

  // Automatic on-device voice fallback when backend TTS is unreachable or returns static HTML
  const useDeviceSpeechRef = useRef(false);
  const deviceSpeechStopRef = useRef<(() => void) | null>(null);
  const deviceTimeRef = useRef(0);

  const stopActiveDeviceSpeech = useCallback(() => {
    if (deviceSpeechStopRef.current) {
      deviceSpeechStopRef.current();
      deviceSpeechStopRef.current = null;
    } else if (useDeviceSpeechRef.current) {
      stopDeviceSpeech();
    }
  }, []);

  const markChunkScanned = useCallback(
    (docId: string, chunkIdx: number, targetVoice: VoiceOption, targetBass: BassLevel) => {
      if (
        docRef.current?.id !== docId ||
        voiceRef.current !== targetVoice ||
        bassRef.current !== targetBass
      ) {
        return;
      }
      if (!scannedSetRef.current.has(chunkIdx)) {
        scannedSetRef.current.add(chunkIdx);
        setScannedCount(scannedSetRef.current.size);
      }
    },
    []
  );

  // Hydrate saved scanned progress from IndexedDB whenever book, voice, or bass changes
  useEffect(() => {
    let cancelled = false;
    // Stop any previous background scan when switching book/voice/bass
    bgScanTokenRef.current += 1;
    isBgScanningRef.current = false;
    setIsBackgroundScanning(false);
    scannedSetRef.current = new Set();
    setScannedCount(0);

    if (!activeDocument || chunks.length === 0) return;

    void getScannedChunkIndices(activeDocument.id, voice, bass).then((indices) => {
      if (cancelled) return;
      const validSet = new Set<number>();
      for (const idx of indices) {
        if (idx >= 0 && idx < chunks.length && isSpeakable(chunks[idx].text)) {
          validSet.add(idx);
        }
      }
      scannedSetRef.current = validSet;
      setScannedCount(validSet.size);
    });

    return () => {
      cancelled = true;
    };
  }, [activeDocument?.id, chunks, voice, bass]);

  // Unlock persistent <audio> inside a user click so delayed chapter playback starts automatically on mobile
  const unlockAudioElement = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || audioUnlockedRef.current || !audio.paused) return;
    if (loadedBlobUrlRef.current) {
      audioUnlockedRef.current = true;
      return;
    }
    try {
      isSwitchingRef.current = true;
      audio.src = SILENT_UNLOCK_WAV;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            audio.pause();
            audio.currentTime = 0;
            audioUnlockedRef.current = true;
            isSwitchingRef.current = false;
          })
          .catch(() => {
            isSwitchingRef.current = false;
          });
      } else {
        audioUnlockedRef.current = true;
        isSwitchingRef.current = false;
      }
    } catch {
      isSwitchingRef.current = false;
    }
  }, []);

  const persistPosition = useCallback(
    (chunkIdx: number, timeSec: number) => {
      const doc = docRef.current;
      if (!doc) return;
      const safeTime = Number.isFinite(timeSec)
        ? Math.max(0, Math.round(timeSec * 10) / 10)
        : 0;
      void savePlaybackPosition(doc.id, chunkIdx, safeTime);
      onProgressPersisted(doc.id, chunkIdx, safeTime);
    },
    [onProgressPersisted]
  );

  const cacheBlobUrlInMemory = useCallback((cacheKey: string, blob: Blob): string => {
    const objectUrl = URL.createObjectURL(blob);
    while (blobCacheRef.current.size >= MAX_BLOB_CACHE) {
      const oldestKey = blobCacheRef.current.keys().next().value;
      if (!oldestKey) break;
      const oldestUrl = blobCacheRef.current.get(oldestKey);
      blobCacheRef.current.delete(oldestKey);
      if (oldestUrl && oldestUrl !== loadedBlobUrlRef.current) {
        URL.revokeObjectURL(oldestUrl);
      }
    }
    blobCacheRef.current.set(cacheKey, objectUrl);
    return objectUrl;
  }, []);

  // Fetch & validate real MP3 audio bytes; checks RAM -> IndexedDB saved audio -> GET /tts -> POST /tts/speak
  const fetchChunkBlobUrl = useCallback(
    async (
      docId: string,
      chunkIdx: number,
      targetVoice: VoiceOption,
      targetBass: BassLevel,
      bypassCache = false
    ): Promise<string> => {
      const url = buildTtsUrl(docId, chunkIdx, targetVoice, targetBass);

      if (bypassCache) {
        const oldBlob = blobCacheRef.current.get(url);
        if (oldBlob && oldBlob !== loadedBlobUrlRef.current) {
          URL.revokeObjectURL(oldBlob);
        }
        blobCacheRef.current.delete(url);
        await purgeUrlFromBrowserCaches(url);
        await deleteSavedAudioBlob(docId, chunkIdx, targetVoice, targetBass);
      } else {
        const cached = blobCacheRef.current.get(url);
        if (cached) {
          blobCacheRef.current.delete(url);
          blobCacheRef.current.set(url, cached);
          markChunkScanned(docId, chunkIdx, targetVoice, targetBass);
          return cached;
        }
      }

      const existing = inflightFetchRef.current.get(url);
      if (existing) return existing;

      const work = (async () => {
        // 1. Check persistent IndexedDB saved audio first (instant & offline-ready!)
        if (!bypassCache) {
          const savedBlob = await getSavedAudioBlob(docId, chunkIdx, targetVoice, targetBass);
          if (savedBlob) {
            const buf = await savedBlob.arrayBuffer();
            if (isValidMp3Bytes(buf)) {
              const verifiedBlob = new Blob([buf], { type: 'audio/mpeg' });
              markChunkScanned(docId, chunkIdx, targetVoice, targetBass);
              return cacheBlobUrlInMemory(url, verifiedBlob);
            } else {
              await deleteSavedAudioBlob(docId, chunkIdx, targetVoice, targetBass);
            }
          }
        }

        // 2. Fetch from server (GET /tts, then fallback to POST /tts/speak)
        let lastError: Error | null = null;
        const chunkText = chunksRef.current[chunkIdx]?.text?.trim() ?? '';

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetch(url, {
              cache: bypassCache || attempt > 0 ? 'no-store' : 'default',
            });

            let arrayBuffer: ArrayBuffer | null = null;
            const contentType = response.headers.get('content-type') || '';

            if (response.ok && contentType.includes('audio/')) {
              const buf = await response.arrayBuffer();
              if (isValidMp3Bytes(buf)) {
                arrayBuffer = buf;
              } else {
                await purgeUrlFromBrowserCaches(url);
              }
            }

            if (!arrayBuffer && chunkText && isSpeakable(chunkText)) {
              const speakRes = await fetch('/api/tts/speak', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: chunkText,
                  voice: targetVoice,
                  bass: targetBass,
                }),
                cache: 'no-store',
              });
              const speakType = (speakRes.headers.get('content-type') || '').toLowerCase();
              if (speakRes.ok && speakType.includes('audio/')) {
                const buf = await speakRes.arrayBuffer();
                if (isValidMp3Bytes(buf)) {
                  arrayBuffer = buf;
                }
              } else {
                const isNonAudioStaticFallback =
                  speakRes.ok && !speakType.includes('audio/');
                const isUnavailableStatus =
                  speakRes.status === 404 ||
                  speakRes.status === 405 ||
                  speakRes.status === 502 ||
                  speakRes.status === 503 ||
                  speakRes.status === 504;

                let detail = `Audio unavailable (HTTP ${speakRes.status}).`;
                if (speakType.includes('application/json')) {
                  try {
                    const errJson = (await speakRes.json()) as { detail?: string };
                    if (errJson.detail) detail = errJson.detail;
                  } catch {
                    // Ignore
                  }
                }

                if (isNonAudioStaticFallback || isUnavailableStatus) {
                  throw new ServerTtsUnavailableError(detail, speakRes.status);
                }
                throw new Error(detail);
              }
            }

            if (!arrayBuffer) {
              throw new ServerTtsUnavailableError(
                'Could not retrieve valid audio for this passage.',
                0
              );
            }

            const mp3Blob = new Blob([arrayBuffer], { type: 'audio/mpeg' });
            // Persist permanently to IndexedDB so future sessions & offline listening play instantly
            await saveAudioBlob(docId, chunkIdx, targetVoice, targetBass, mp3Blob);
            markChunkScanned(docId, chunkIdx, targetVoice, targetBass);

            return cacheBlobUrlInMemory(url, mp3Blob);
          } catch (err) {
            if (err instanceof ServerTtsUnavailableError) {
              // Fail fast on static HTML HTTP 200 or 404/405 so on-device voice takes over instantly
              if (err.status === 200 || err.status === 404 || err.status === 405) {
                throw err;
              }
              lastError = err;
            } else {
              lastError =
                err instanceof Error ? err : new Error('Failed to load audio.');
            }
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
            }
          }
        }
        throw lastError ?? new ServerTtsUnavailableError('Unable to load audio.', 0);
      })();

      inflightFetchRef.current.set(url, work);
      try {
        return await work;
      } finally {
        inflightFetchRef.current.delete(url);
      }
    },
    [cacheBlobUrlInMemory, markChunkScanned]
  );

  // User-controlled free-time background scanner: scans & saves the entire book into IndexedDB
  const pauseBackgroundScan = useCallback(() => {
    bgScanTokenRef.current += 1;
    isBgScanningRef.current = false;
    setIsBackgroundScanning(false);
  }, []);

  const startBackgroundScan = useCallback(() => {
    const doc = docRef.current;
    const list = chunksRef.current;
    if (!doc || list.length === 0) return;

    const targetVoice = voiceRef.current;
    const targetBass = bassRef.current;
    const token = ++bgScanTokenRef.current;
    isBgScanningRef.current = true;
    setIsBackgroundScanning(true);

    void (async () => {
      // Build scan order: from current reading position to end, then wrap around for earlier passages
      const startFrom = Math.max(0, Math.min(list.length - 1, chunkIndexRef.current));
      const ordered: number[] = [];
      for (let i = startFrom; i < list.length; i++) {
        if (isSpeakable(list[i].text)) ordered.push(i);
      }
      for (let i = 0; i < startFrom; i++) {
        if (isSpeakable(list[i].text)) ordered.push(i);
      }

      for (const idx of ordered) {
        if (token !== bgScanTokenRef.current) return;
        if (
          docRef.current?.id !== doc.id ||
          voiceRef.current !== targetVoice ||
          bassRef.current !== targetBass
        ) {
          return;
        }
        if (scannedSetRef.current.has(idx)) continue;

        // Yield politely if active chapter preparation is running so foreground always has priority
        while (prepTargetRef.current && token === bgScanTokenRef.current) {
          await new Promise((r) => setTimeout(r, 400));
        }
        if (token !== bgScanTokenRef.current) return;

        try {
          await fetchChunkBlobUrl(doc.id, idx, targetVoice, targetBass);
        } catch (scanErr) {
          if (scanErr instanceof ServerTtsUnavailableError && isDeviceSpeechSupported()) {
            useDeviceSpeechRef.current = true;
            if (token === bgScanTokenRef.current) {
              isBgScanningRef.current = false;
              setIsBackgroundScanning(false);
              setStatusMessage('Instant on-device voice ready — tap Play to listen');
            }
            return;
          }
          // Wait briefly on transient error and keep scanning remaining passages
          await new Promise((r) => setTimeout(r, 800));
        }
      }

      if (token === bgScanTokenRef.current) {
        isBgScanningRef.current = false;
        setIsBackgroundScanning(false);
      }
    })();
  }, [fetchChunkBlobUrl]);

  // Prefetch next 10 passages sequentially in background so even chapter boundaries stay gapless
  const prefetchAhead = useCallback(
    (docId: string, fromIdx: number, targetVoice: VoiceOption, targetBass: BassLevel) => {
      const startedSeq = loadSeqRef.current;
      void (async () => {
        const list = chunksRef.current;
        let scheduled = 0;
        for (let i = fromIdx + 1; i < list.length && scheduled < PREFETCH_AHEAD; i++) {
          if (startedSeq !== loadSeqRef.current) return;
          if (!isSpeakable(list[i].text)) continue;
          scheduled += 1;
          const url = buildTtsUrl(docId, i, targetVoice, targetBass);
          if (blobCacheRef.current.has(url)) continue;
          try {
            await fetchChunkBlobUrl(docId, i, targetVoice, targetBass);
          } catch {
            // Silently retried when reached
          }
        }
      })();
    },
    [fetchChunkBlobUrl]
  );

  // Load a verified Blob URL into the single persistent <audio> element cleanly
  const loadAudioSource = useCallback(
    (audio: HTMLAudioElement, blobUrl: string, seq: number): Promise<number> => {
      return new Promise<number>((resolve, reject) => {
        isSwitchingRef.current = true;
        audio.pause();

        let settled = false;
        const cleanup = () => {
          audio.removeEventListener('loadedmetadata', onReady);
          audio.removeEventListener('canplay', onReady);
          audio.removeEventListener('error', onError);
          window.clearTimeout(timer);
        };

        const finishOk = () => {
          if (settled) return;
          settled = true;
          cleanup();
          isSwitchingRef.current = false;
          resolve(Number.isFinite(audio.duration) ? audio.duration : 0);
        };

        const finishErr = (msg: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          isSwitchingRef.current = false;
          reject(new Error(msg));
        };

        const onReady = () => {
          if (seq !== loadSeqRef.current) {
            finishErr('superseded');
            return;
          }
          finishOk();
        };

        const onError = () => {
          if (seq !== loadSeqRef.current) {
            finishErr('superseded');
            return;
          }
          finishErr('decode_failed');
        };

        const timer = window.setTimeout(() => {
          finishErr('timeout');
        }, 12_000);

        audio.addEventListener('loadedmetadata', onReady);
        audio.addEventListener('canplay', onReady);
        audio.addEventListener('error', onError);

        audio.src = blobUrl;
        audio.load();
      });
    },
    []
  );

  // Seamless on-device voice playback (used automatically when server TTS is unavailable or on static previews)
  const playChunkOnDevice = useCallback(
    (
      chunkIdx: number,
      options: {
        sentenceIndex?: number;
        autoPlay?: boolean;
      } = {}
    ) => {
      const doc = docRef.current;
      const list = chunksRef.current;
      if (!doc || list.length === 0) return;

      let targetIdx = Math.max(0, Math.min(list.length - 1, chunkIdx));
      while (targetIdx < list.length && !isSpeakable(list[targetIdx].text)) {
        targetIdx += 1;
      }
      if (targetIdx >= list.length) {
        stopActiveDeviceSpeech();
        setIsPlaying(false);
        setIsBuffering(false);
        setStatusMessage(null);
        return;
      }

      const targetChunk = list[targetIdx];
      const startSentence = Math.max(
        0,
        Math.min(Math.max(0, targetChunk.sentences.length - 1), options.sentenceIndex ?? 0)
      );
      const autoPlay = options.autoPlay ?? true;
      const seq = ++loadSeqRef.current;

      useDeviceSpeechRef.current = true;
      stopActiveDeviceSpeech();
      if (audioRef.current && !audioRef.current.paused) {
        isSwitchingRef.current = true;
        audioRef.current.pause();
        isSwitchingRef.current = false;
      }

      const estDur = Math.max(1, targetChunk.estimatedDurationSec || 12);
      const startFrac = sentenceFractionForIndex(targetChunk, startSentence);
      const startSec = Math.round(startFrac * estDur * 10) / 10;
      deviceTimeRef.current = startSec;

      onSelectPosition(targetIdx, startSentence);
      setError(null);
      setChapterPrep(null);
      prepTargetRef.current = null;
      setIsBuffering(false);
      setDuration(estDur);
      setCurrentTime(startSec);

      if (!autoPlay) {
        setIsPlaying(false);
        setStatusMessage(null);
        return;
      }

      setIsPlaying(true);
      setStatusMessage('Reading aloud');
      persistPosition(targetIdx, startSec);

      deviceSpeechStopRef.current = speakSentencesOnDevice({
        sentences: targetChunk.sentences,
        fallbackText: targetChunk.text,
        startSentenceIndex: startSentence,
        voice: voiceRef.current,
        speed: speedRef.current,
        onSentenceStart: (sIdx) => {
          if (seq !== loadSeqRef.current) return;
          const frac = sentenceFractionForIndex(targetChunk, sIdx);
          const sec = Math.round(frac * estDur * 10) / 10;
          deviceTimeRef.current = sec;
          setCurrentTime(sec);
          onSelectPosition(targetIdx, sIdx);
        },
        onEnd: () => {
          if (seq !== loadSeqRef.current) return;
          deviceSpeechStopRef.current = null;
          const nextIdx = targetIdx + 1;
          const latestList = chunksRef.current;
          if (nextIdx >= latestList.length) {
            setIsPlaying(false);
            setStatusMessage(null);
            persistPosition(targetIdx, 0);
            return;
          }

          const crossedChapter =
            latestList[nextIdx].chapterIndex !== latestList[targetIdx]?.chapterIndex;
          if (sleepTimerRef.current === 'chapter' && crossedChapter) {
            setSleepTimerState('off');
            setSleepRemainingSec(null);
            setIsPlaying(false);
            setStatusMessage(null);
            onSelectPosition(nextIdx, 0);
            persistPosition(nextIdx, 0);
            return;
          }

          playChunkOnDevice(nextIdx, { sentenceIndex: 0, autoPlay: true });
        },
        onError: (msg) => {
          if (seq !== loadSeqRef.current) return;
          deviceSpeechStopRef.current = null;
          setIsPlaying(false);
          setStatusMessage(null);
          setError(msg);
        },
      });
    },
    [onSelectPosition, persistPosition, stopActiveDeviceSpeech]
  );

  // Direct passage playback runner (instant when passage is in RAM or saved in IndexedDB)
  const playSingleChunk = useCallback(
    async (
      chunkIdx: number,
      options: {
        startTimeSec?: number;
        sentenceIndex?: number;
        autoPlay?: boolean;
      } = {}
    ) => {
      const doc = docRef.current;
      const list = chunksRef.current;
      const audio = audioRef.current;
      if (!doc || !audio || list.length === 0) return;

      if (useDeviceSpeechRef.current && isDeviceSpeechSupported()) {
        playChunkOnDevice(chunkIdx, {
          sentenceIndex: options.sentenceIndex ?? 0,
          autoPlay: options.autoPlay ?? true,
        });
        return;
      }

      stopActiveDeviceSpeech();

      let targetIdx = Math.max(0, Math.min(list.length - 1, chunkIdx));
      while (targetIdx < list.length && !isSpeakable(list[targetIdx].text)) {
        targetIdx += 1;
      }
      if (targetIdx >= list.length) {
        setIsPlaying(false);
        setIsBuffering(false);
        setStatusMessage(null);
        return;
      }

      const targetChunk = list[targetIdx];
      const targetVoice = voiceRef.current;
      const targetBass = bassRef.current;
      const autoPlay = options.autoPlay ?? true;
      const seq = ++loadSeqRef.current;
      const cacheKey = buildTtsUrl(doc.id, targetIdx, targetVoice, targetBass);
      const alreadyLocal =
        blobCacheRef.current.has(cacheKey) || scannedSetRef.current.has(targetIdx);

      onSelectPosition(targetIdx, options.sentenceIndex ?? 0);
      setError(null);
      setChapterPrep(null);
      prepTargetRef.current = null;

      if (!alreadyLocal) {
        setIsBuffering(true);
        setStatusMessage('Preparing voice for this section…');
      }

      const attemptLoad = async (bypassCache: boolean): Promise<number> => {
        const blobUrl = await fetchChunkBlobUrl(
          doc.id,
          targetIdx,
          targetVoice,
          targetBass,
          bypassCache
        );
        if (seq !== loadSeqRef.current) throw new Error('superseded');

        if (
          !bypassCache &&
          loadedKeyRef.current === cacheKey &&
          loadedBlobUrlRef.current === blobUrl &&
          audio.readyState >= 1
        ) {
          return Number.isFinite(audio.duration) ? audio.duration : targetChunk.estimatedDurationSec;
        }

        const dur = await loadAudioSource(audio, blobUrl, seq);
        loadedKeyRef.current = cacheKey;
        loadedBlobUrlRef.current = blobUrl;
        return dur > 0 ? dur : targetChunk.estimatedDurationSec;
      };

      try {
        let dur: number;
        try {
          dur = await attemptLoad(false);
        } catch (firstErr) {
          if (firstErr instanceof Error && firstErr.message === 'superseded') return;
          if (firstErr instanceof ServerTtsUnavailableError) throw firstErr;
          dur = await attemptLoad(true);
        }

        if (seq !== loadSeqRef.current) return;

        consecutiveSkipsRef.current = 0;
        setDuration(dur);

        let seekTarget = 0;
        if (typeof options.startTimeSec === 'number' && Number.isFinite(options.startTimeSec)) {
          seekTarget = Math.max(0, Math.min(Math.max(0, dur - 0.1), options.startTimeSec));
        } else if (typeof options.sentenceIndex === 'number' && options.sentenceIndex > 0) {
          seekTarget = sentenceFractionForIndex(targetChunk, options.sentenceIndex) * dur;
        }

        audio.currentTime = seekTarget;
        setCurrentTime(seekTarget);
        applyPitchPreservedSpeed(audio, speedRef.current);

        if (autoPlay) {
          try {
            await audio.play();
            setIsPlaying(true);
            setStatusMessage('Reading aloud');
          } catch (playErr) {
            if (playErr instanceof DOMException && playErr.name === 'NotAllowedError') {
              setIsPlaying(false);
              setIsBuffering(false);
              setStatusMessage('Chapter is ready — tap Play to start reading.');
              return;
            }
            throw playErr;
          }
        } else {
          setStatusMessage(null);
        }

        setIsBuffering(false);
        persistPosition(targetIdx, seekTarget);
        prefetchAhead(doc.id, targetIdx, targetVoice, targetBass);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        if (err instanceof Error && err.message === 'superseded') return;

        // Seamlessly fall back to instant on-device narration when server audio is unavailable
        if (err instanceof ServerTtsUnavailableError && isDeviceSpeechSupported()) {
          playChunkOnDevice(targetIdx, {
            sentenceIndex: options.sentenceIndex ?? 0,
            autoPlay,
          });
          return;
        }

        if (autoPlay && targetIdx < list.length - 1 && consecutiveSkipsRef.current < 3) {
          consecutiveSkipsRef.current += 1;
          void playSingleChunk(targetIdx + 1, { startTimeSec: 0, autoPlay: true });
          return;
        }

        setIsBuffering(false);
        setIsPlaying(false);
        setStatusMessage(null);
        const msg =
          err instanceof Error && err.message !== 'decode_failed' && err.message !== 'timeout'
            ? err.message
            : 'Playback paused briefly. Tap Resume to continue.';
        setError(msg);
      }
    },
    [
      fetchChunkBlobUrl,
      loadAudioSource,
      onSelectPosition,
      persistPosition,
      playChunkOnDevice,
      prefetchAhead,
      stopActiveDeviceSpeech,
    ]
  );

  // Prepare an entire chapter (or up to MAX_CHAPTER_PRELOAD continuous sections) into IndexedDB + RAM
  // with clear live progress before playing nonstop without any breaks
  const prepareAndPlayChapter = useCallback(
    async (
      startChunkIndex: number,
      options: { startTimeSec?: number; sentenceIndex?: number } = {}
    ) => {
      const doc = docRef.current;
      const list = chunksRef.current;
      const audio = audioRef.current;
      if (!doc || !audio || list.length === 0) return;

      if (useDeviceSpeechRef.current && isDeviceSpeechSupported()) {
        playChunkOnDevice(startChunkIndex, {
          sentenceIndex: options.sentenceIndex ?? 0,
          autoPlay: true,
        });
        return;
      }

      unlockAudioElement();

      let targetIdx = Math.max(0, Math.min(list.length - 1, startChunkIndex));
      while (targetIdx < list.length && !isSpeakable(list[targetIdx].text)) {
        targetIdx += 1;
      }
      if (targetIdx >= list.length) return;

      const targetVoice = voiceRef.current;
      const targetBass = bassRef.current;
      const bounds = getChapterBoundsForChunk(list, targetIdx, doc.chapters);
      const batchEnd = Math.min(bounds.endChunkIndex, targetIdx + MAX_CHAPTER_PRELOAD - 1);

      const chapterIndices: number[] = [];
      for (let i = targetIdx; i <= batchEnd; i++) {
        if (isSpeakable(list[i].text)) {
          chapterIndices.push(i);
        }
      }
      if (chapterIndices.length === 0) return;

      // Count how many sections of this chapter are ALREADY ready (in RAM or saved in IndexedDB)
      let alreadyReady = 0;
      for (const idx of chapterIndices) {
        const key = buildTtsUrl(doc.id, idx, targetVoice, targetBass);
        if (blobCacheRef.current.has(key) || scannedSetRef.current.has(idx)) {
          alreadyReady += 1;
        }
      }

      // If the entire chapter batch is already scanned & saved, start playing INSTANTLY!
      if (alreadyReady === chapterIndices.length) {
        await playSingleChunk(targetIdx, {
          startTimeSec: options.startTimeSec,
          sentenceIndex: options.sentenceIndex,
          autoPlay: true,
        });
        return;
      }

      // Otherwise, scan & save the remaining sections of the chapter while showing unmistakable progress
      const seq = ++loadSeqRef.current;
      audio.pause();
      setIsPlaying(false);
      setError(null);
      setIsBuffering(true);
      onSelectPosition(targetIdx, options.sentenceIndex ?? 0);
      prepTargetRef.current = {
        chunkIndex: targetIdx,
        startTimeSec: options.startTimeSec,
        sentenceIndex: options.sentenceIndex,
      };

      const displayChapter = bounds.title || 'this chapter';
      const totalCount = chapterIndices.length;
      let readyCount = alreadyReady;

      setStatusMessage(`Scanning & preparing ${displayChapter}…`);
      setChapterPrep({
        chapterTitle: displayChapter,
        readyCount,
        totalCount,
        percent: Math.round((readyCount / totalCount) * 100),
        canStartEarly: readyCount >= 2,
      });

      for (const idx of chapterIndices) {
        if (seq !== loadSeqRef.current) return;
        const key = buildTtsUrl(doc.id, idx, targetVoice, targetBass);
        if (blobCacheRef.current.has(key) || scannedSetRef.current.has(idx)) {
          continue;
        }

        try {
          await fetchChunkBlobUrl(doc.id, idx, targetVoice, targetBass);
          if (seq !== loadSeqRef.current) return;
          readyCount += 1;
          setChapterPrep({
            chapterTitle: displayChapter,
            readyCount,
            totalCount,
            percent: Math.round((readyCount / totalCount) * 100),
            canStartEarly: readyCount >= 2,
          });
        } catch (err) {
          if (seq !== loadSeqRef.current) return;
          if (err instanceof ServerTtsUnavailableError && isDeviceSpeechSupported()) {
            setChapterPrep(null);
            setIsBuffering(false);
            prepTargetRef.current = null;
            playChunkOnDevice(targetIdx, {
              sentenceIndex: options.sentenceIndex ?? 0,
              autoPlay: true,
            });
            return;
          }
          if (idx === targetIdx) {
            setChapterPrep(null);
            setIsBuffering(false);
            setStatusMessage(null);
            prepTargetRef.current = null;
            setError(
              err instanceof Error
                ? err.message
                : 'Unable to prepare this chapter right now. Tap Resume to retry.'
            );
            return;
          }
        }
      }

      if (seq !== loadSeqRef.current) return;
      setChapterPrep(null);
      prepTargetRef.current = null;

      await playSingleChunk(targetIdx, {
        startTimeSec: options.startTimeSec,
        sentenceIndex: options.sentenceIndex,
        autoPlay: true,
      });
    },
    [
      fetchChunkBlobUrl,
      onSelectPosition,
      playChunkOnDevice,
      playSingleChunk,
      unlockAudioElement,
    ]
  );

  // Unified playChunk entry point
  const playChunk = useCallback(
    async (
      chunkIdx: number,
      options: {
        startTimeSec?: number;
        sentenceIndex?: number;
        autoPlay?: boolean;
        prepareFullChapter?: boolean;
      } = {}
    ) => {
      if (options.prepareFullChapter && (options.autoPlay ?? true)) {
        await prepareAndPlayChapter(chunkIdx, {
          startTimeSec: options.startTimeSec,
          sentenceIndex: options.sentenceIndex,
        });
        return;
      }
      if (options.autoPlay ?? true) {
        unlockAudioElement();
      }
      await playSingleChunk(chunkIdx, options);
    },
    [playSingleChunk, prepareAndPlayChapter, unlockAudioElement]
  );

  const startEarlyFromPrep = useCallback(async () => {
    const pending = prepTargetRef.current;
    if (!pending) return;
    unlockAudioElement();
    await playSingleChunk(pending.chunkIndex, {
      startTimeSec: pending.startTimeSec,
      sentenceIndex: pending.sentenceIndex,
      autoPlay: true,
    });
  }, [playSingleChunk, unlockAudioElement]);

  const cancelPrep = useCallback(() => {
    loadSeqRef.current += 1;
    prepTargetRef.current = null;
    setChapterPrep(null);
    setIsBuffering(false);
    setStatusMessage(null);
  }, []);

  const pause = useCallback(() => {
    if (prepTargetRef.current) {
      cancelPrep();
    }
    loadSeqRef.current += 1;
    stopActiveDeviceSpeech();
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audio.pause();
    }
    setIsPlaying(false);
    setStatusMessage(null);
    const savedSec = useDeviceSpeechRef.current
      ? deviceTimeRef.current
      : audio?.currentTime || 0;
    persistPosition(chunkIndexRef.current, savedSec);
  }, [cancelPrep, persistPosition, stopActiveDeviceSpeech]);

  const togglePlayPause = useCallback(async () => {
    const audio = audioRef.current;
    const doc = docRef.current;
    if (!audio || !doc || chunksRef.current.length === 0) return;

    if (prepTargetRef.current) {
      cancelPrep();
      return;
    }

    if (!audio.paused || isPlayingRef.current) {
      pause();
      return;
    }

    if (useDeviceSpeechRef.current && isDeviceSpeechSupported()) {
      playChunkOnDevice(chunkIndexRef.current, {
        sentenceIndex: sentenceIndexRef.current,
        autoPlay: true,
      });
      return;
    }

    unlockAudioElement();

    const expectedKey = buildTtsUrl(
      doc.id,
      chunkIndexRef.current,
      voiceRef.current,
      bassRef.current
    );

    if (
      loadedKeyRef.current === expectedKey &&
      loadedBlobUrlRef.current &&
      audio.src === loadedBlobUrlRef.current &&
      audio.readyState >= 1
    ) {
      setError(null);
      applyPitchPreservedSpeed(audio, speedRef.current);
      try {
        await audio.play();
        setIsPlaying(true);
        setStatusMessage('Reading aloud');
        prefetchAhead(doc.id, chunkIndexRef.current, voiceRef.current, bassRef.current);
        return;
      } catch {
        // Fall through to chapter preparation
      }
    }

    let resumeSec: number | undefined;
    if (loadedKeyRef.current === '') {
      const saved = await getPlaybackPosition(doc.id);
      if (saved && saved.chunkIndex === chunkIndexRef.current && saved.timeSec > 0) {
        resumeSec = saved.timeSec;
      }
    }

    await prepareAndPlayChapter(chunkIndexRef.current, {
      startTimeSec: resumeSec,
      sentenceIndex: resumeSec === undefined ? sentenceIndexRef.current : undefined,
    });
  }, [
    cancelPrep,
    pause,
    playChunkOnDevice,
    prefetchAhead,
    prepareAndPlayChapter,
    unlockAudioElement,
  ]);

  const seekTo = useCallback(
    (timeSec: number) => {
      const audio = audioRef.current;
      if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const clamped = Math.max(0, Math.min(audio.duration, timeSec));
      audio.currentTime = clamped;
      setCurrentTime(clamped);

      const chunk = chunksRef.current[chunkIndexRef.current];
      const sIdx = sentenceIndexForTime(chunk, clamped, audio.duration);
      if (sIdx !== sentenceIndexRef.current) {
        onSelectPosition(chunkIndexRef.current, sIdx);
      }
    },
    [onSelectPosition]
  );

  const skipBy = useCallback(
    async (deltaSec: number) => {
      if (useDeviceSpeechRef.current && isDeviceSpeechSupported()) {
        const list = chunksRef.current;
        const curChunk = list[chunkIndexRef.current];
        const sentenceCount = curChunk?.sentences.length ?? 1;
        if (deltaSec < 0) {
          if (sentenceIndexRef.current > 0) {
            playChunkOnDevice(chunkIndexRef.current, {
              sentenceIndex: sentenceIndexRef.current - 1,
              autoPlay: isPlayingRef.current,
            });
          } else if (chunkIndexRef.current > 0) {
            playChunkOnDevice(chunkIndexRef.current - 1, {
              sentenceIndex: 0,
              autoPlay: isPlayingRef.current,
            });
          }
        } else if (sentenceIndexRef.current < sentenceCount - 1) {
          playChunkOnDevice(chunkIndexRef.current, {
            sentenceIndex: sentenceIndexRef.current + 1,
            autoPlay: isPlayingRef.current,
          });
        } else if (chunkIndexRef.current < list.length - 1) {
          playChunkOnDevice(chunkIndexRef.current + 1, {
            sentenceIndex: 0,
            autoPlay: isPlayingRef.current,
          });
        }
        return;
      }

      const audio = audioRef.current;
      if (!audio) return;

      const cur = audio.currentTime || 0;
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      const target = cur + deltaSec;

      if (target < 0 && chunkIndexRef.current > 0) {
        await playSingleChunk(chunkIndexRef.current - 1, {
          startTimeSec: 0,
          autoPlay: isPlayingRef.current,
        });
        return;
      }

      if (dur > 0 && target >= dur && chunkIndexRef.current < chunksRef.current.length - 1) {
        await playSingleChunk(chunkIndexRef.current + 1, {
          startTimeSec: 0,
          autoPlay: isPlayingRef.current,
        });
        return;
      }

      seekTo(Math.max(0, Math.min(dur || target, target)));
    },
    [playChunkOnDevice, playSingleChunk, seekTo]
  );

  const prevChunk = useCallback(async () => {
    if (chunkIndexRef.current <= 0) {
      seekTo(0);
      return;
    }
    await playSingleChunk(chunkIndexRef.current - 1, {
      startTimeSec: 0,
      autoPlay: isPlayingRef.current,
    });
  }, [playSingleChunk, seekTo]);

  const nextChunk = useCallback(async () => {
    if (chunkIndexRef.current >= chunksRef.current.length - 1) return;
    await playSingleChunk(chunkIndexRef.current + 1, {
      startTimeSec: 0,
      autoPlay: isPlayingRef.current,
    });
  }, [playSingleChunk]);

  const setSleepTimer = useCallback((option: SleepTimerOption) => {
    setSleepTimerState(option);
    if (option === '15' || option === '30' || option === '60') {
      setSleepRemainingSec(Number(option) * 60);
    } else {
      setSleepRemainingSec(null);
    }
  }, []);

  const retryCurrentChunk = useCallback(async () => {
    consecutiveSkipsRef.current = 0;
    useDeviceSpeechRef.current = false;
    await prepareAndPlayChapter(chunkIndexRef.current, {
      sentenceIndex: sentenceIndexRef.current,
    });
  }, [prepareAndPlayChapter]);

  // Reset player cleanly when opening a different book
  const prevDocIdRef = useRef<string | null>(null);
  useEffect(() => {
    const nextId = activeDocument?.id ?? null;
    if (prevDocIdRef.current !== nextId) {
      prevDocIdRef.current = nextId;
      loadSeqRef.current += 1;
      stopActiveDeviceSpeech();
      prepTargetRef.current = null;
      loadedKeyRef.current = '';
      loadedBlobUrlRef.current = '';
      consecutiveSkipsRef.current = 0;
      setChapterPrep(null);
      setStatusMessage(null);
      setError(null);
      setCurrentTime(0);
      setDuration(0);
      setIsBuffering(false);
      if (audioRef.current) {
        isSwitchingRef.current = true;
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
        isSwitchingRef.current = false;
      }
      setIsPlaying(false);
    }
  }, [activeDocument?.id, stopActiveDeviceSpeech]);

  // Apply pitch-preserved speed immediately (including active on-device voice playback)
  const prevSpeedRef = useRef<PlaybackSpeed>(speed);
  useEffect(() => {
    if (audioRef.current) {
      applyPitchPreservedSpeed(audioRef.current, speed);
    }
    if (prevSpeedRef.current !== speed) {
      prevSpeedRef.current = speed;
      if (useDeviceSpeechRef.current && isPlayingRef.current && isDeviceSpeechSupported()) {
        playChunkOnDevice(chunkIndexRef.current, {
          sentenceIndex: sentenceIndexRef.current,
          autoPlay: true,
        });
      }
    }
  }, [speed, playChunkOnDevice]);

  // Seamless voice or bass switch at the exact same sentence
  const prevVoiceBassRef = useRef<{ voice: VoiceOption; bass: BassLevel }>({
    voice,
    bass,
  });
  useEffect(() => {
    const prev = prevVoiceBassRef.current;
    if (prev.voice === voice && prev.bass === bass) return;
    prevVoiceBassRef.current = { voice, bass };

    if (!docRef.current || chunksRef.current.length === 0) return;
    if (useDeviceSpeechRef.current && isPlayingRef.current && isDeviceSpeechSupported()) {
      playChunkOnDevice(chunkIndexRef.current, {
        sentenceIndex: sentenceIndexRef.current,
        autoPlay: true,
      });
      return;
    }
    if (!loadedKeyRef.current && !prepTargetRef.current) return;

    const wasPlaying = isPlayingRef.current || Boolean(prepTargetRef.current);
    const currentSentence = sentenceIndexRef.current;
    if (wasPlaying) {
      void prepareAndPlayChapter(chunkIndexRef.current, {
        sentenceIndex: currentSentence,
      });
    } else {
      void playSingleChunk(chunkIndexRef.current, {
        sentenceIndex: currentSentence,
        autoPlay: false,
      });
    }
  }, [voice, bass, playChunkOnDevice, playSingleChunk, prepareAndPlayChapter]);

  // Bind persistent <audio> events
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const handlePlay = () => {
      if (isSwitchingRef.current) return;
      applyPitchPreservedSpeed(audio, speedRef.current);
      setIsPlaying(true);
      setStatusMessage('Reading aloud');
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
    };

    const handlePause = () => {
      if (isSwitchingRef.current) return;
      setIsPlaying(false);
      if (!prepTargetRef.current) {
        setStatusMessage(null);
      }
      persistPosition(chunkIndexRef.current, audio.currentTime);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
    };

    const handleTimeUpdate = () => {
      if (isSwitchingRef.current) return;
      const t = audio.currentTime || 0;
      const d = Number.isFinite(audio.duration) ? audio.duration : 0;
      setCurrentTime(t);
      if (d > 0) setDuration(d);

      const chunk = chunksRef.current[chunkIndexRef.current];
      const nextSentence = sentenceIndexForTime(chunk, t, d);
      if (nextSentence !== sentenceIndexRef.current) {
        onSelectPosition(chunkIndexRef.current, nextSentence);
      }

      if (
        'mediaSession' in navigator &&
        typeof navigator.mediaSession.setPositionState === 'function' &&
        d > 0 &&
        Number.isFinite(t)
      ) {
        try {
          navigator.mediaSession.setPositionState({
            duration: d,
            playbackRate: audio.playbackRate || 1,
            position: Math.min(d, Math.max(0, t)),
          });
        } catch {
          // Ignore transient range errors
        }
      }
    };

    const handleEnded = () => {
      if (isSwitchingRef.current) return;
      const currentIdx = chunkIndexRef.current;
      const list = chunksRef.current;
      const nextIdx = currentIdx + 1;

      if (nextIdx >= list.length) {
        setIsPlaying(false);
        setStatusMessage(null);
        persistPosition(currentIdx, 0);
        return;
      }

      const crossedChapter = list[nextIdx].chapterIndex !== list[currentIdx]?.chapterIndex;

      if (sleepTimerRef.current === 'chapter' && crossedChapter) {
        setSleepTimerState('off');
        setSleepRemainingSec(null);
        setIsPlaying(false);
        setStatusMessage(null);
        onSelectPosition(nextIdx, 0);
        persistPosition(nextIdx, 0);
        return;
      }

      const doc = docRef.current;
      if (crossedChapter && doc) {
        const nextKey = buildTtsUrl(doc.id, nextIdx, voiceRef.current, bassRef.current);
        if (!blobCacheRef.current.has(nextKey) && !scannedSetRef.current.has(nextIdx)) {
          void prepareAndPlayChapter(nextIdx, { startTimeSec: 0 });
          return;
        }
      }

      void playSingleChunk(nextIdx, { startTimeSec: 0, autoPlay: true });
    };

    const handleError = () => {
      if (isSwitchingRef.current || !audio.getAttribute('src')) return;
      if (audio.error?.code === MediaError.MEDIA_ERR_ABORTED) return;
      setIsPlaying(false);
      setIsBuffering(false);
      setStatusMessage(null);
    };

    audio.addEventListener('play', handlePlay);
    audio.addEventListener('pause', handlePause);
    audio.addEventListener('timeupdate', handleTimeUpdate);
    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('error', handleError);

    return () => {
      audio.removeEventListener('play', handlePlay);
      audio.removeEventListener('pause', handlePause);
      audio.removeEventListener('timeupdate', handleTimeUpdate);
      audio.removeEventListener('ended', handleEnded);
      audio.removeEventListener('error', handleError);
    };
  }, [onSelectPosition, persistPosition, playSingleChunk, prepareAndPlayChapter]);

  // 5-second automatic IndexedDB resume save
  useEffect(() => {
    if (!isPlaying || !activeDocument) return;
    const interval = window.setInterval(() => {
      const audio = audioRef.current;
      if (audio && !audio.paused) {
        persistPosition(chunkIndexRef.current, audio.currentTime);
      }
    }, 5000);
    return () => window.clearInterval(interval);
  }, [isPlaying, activeDocument, persistPosition]);

  // Save on pagehide
  useEffect(() => {
    const saveNow = () => {
      const audio = audioRef.current;
      if (audio && docRef.current) {
        persistPosition(chunkIndexRef.current, audio.currentTime);
      }
    };
    window.addEventListener('pagehide', saveNow);
    return () => window.removeEventListener('pagehide', saveNow);
  }, [persistPosition]);

  // Sleep timer countdown
  useEffect(() => {
    if (!isPlaying || sleepRemainingSec === null) return;
    const timer = window.setInterval(() => {
      setSleepRemainingSec((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          pause();
          setSleepTimerState('off');
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isPlaying, sleepRemainingSec, pause]);

  // Media Session API for Android Chrome & installed iOS PWA lock-screen controls
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const doc = activeDocument;
    const currentChunk = chunks[activeChunkIndex];
    if (!doc) return;

    const origin = window.location.origin;
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: doc.title,
        artist: currentChunk?.chapterTitle
          ? `${doc.author} · ${currentChunk.chapterTitle}`
          : doc.author,
        album: 'ListenBook',
        artwork: [
          { src: `${origin}/pwa-192x192.png`, sizes: '192x192', type: 'image/png' },
          { src: `${origin}/pwa-512x512.png`, sizes: '512x512', type: 'image/png' },
        ],
      });
    }

    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null
    ) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Unsupported action in this browser
      }
    };

    safeSetHandler('play', () => {
      void togglePlayPause();
    });
    safeSetHandler('pause', () => {
      pause();
    });
    safeSetHandler('seekbackward', (details) => {
      void skipBy(-(details.seekOffset ?? 15));
    });
    safeSetHandler('seekforward', (details) => {
      void skipBy(details.seekOffset ?? 15);
    });
    safeSetHandler('previoustrack', () => {
      void prevChunk();
    });
    safeSetHandler('nexttrack', () => {
      void nextChunk();
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details.seekTime === 'number') {
        seekTo(details.seekTime);
      }
    });

    return () => {
      safeSetHandler('play', null);
      safeSetHandler('pause', null);
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
      safeSetHandler('previoustrack', null);
      safeSetHandler('nexttrack', null);
      safeSetHandler('seekto', null);
    };
  }, [
    activeDocument,
    chunks,
    activeChunkIndex,
    togglePlayPause,
    pause,
    skipBy,
    prevChunk,
    nextChunk,
    seekTo,
  ]);

  // Auto-pause on headphone disconnect
  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== 'function'
    ) {
      return;
    }

    const updateOutputCount = async (shouldCheckDrop: boolean) => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter((d) => d.kind === 'audiooutput').length;
        if (
          shouldCheckDrop &&
          prevAudioOutputsCountRef.current !== null &&
          outputs < prevAudioOutputsCountRef.current &&
          isPlayingRef.current
        ) {
          pause();
        }
        prevAudioOutputsCountRef.current = outputs;
      } catch {
        // Ignore
      }
    };

    void updateOutputCount(false);
    const handleDeviceChange = () => {
      void updateOutputCount(true);
    };
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
    };
  }, [pause]);

  // Cleanup Blob URLs and active device speech on unmount
  useEffect(() => {
    const cache = blobCacheRef.current;
    return () => {
      bgScanTokenRef.current += 1;
      stopActiveDeviceSpeech();
      for (const blobUrl of cache.values()) {
        URL.revokeObjectURL(blobUrl);
      }
      cache.clear();
    };
  }, [stopActiveDeviceSpeech]);

  const chunkFraction = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const bookProgressPercent =
    chunks.length > 0
      ? Math.min(100, Math.round(((activeChunkIndex + chunkFraction) / chunks.length) * 100))
      : 0;

  const totalSpeakableCount = speakableIndices.length;
  const scannedPercent =
    totalSpeakableCount > 0
      ? Math.min(100, Math.round((scannedCount / totalSpeakableCount) * 100))
      : 0;

  return {
    audioRef,
    isPlaying,
    isBuffering,
    chapterPrep,
    statusMessage,
    currentTime,
    duration,
    bookProgressPercent,
    scannedCount,
    totalSpeakableCount,
    scannedPercent,
    isBackgroundScanning,
    error,
    sleepTimer,
    sleepRemainingSec,
    togglePlayPause,
    playChunk,
    prepareAndPlayChapter,
    startEarlyFromPrep,
    cancelPrep,
    startBackgroundScan,
    pauseBackgroundScan,
    pause,
    seekTo,
    skipBy,
    prevChunk,
    nextChunk,
    setSleepTimer,
    retryCurrentChunk,
  };
}
