import { useCallback, useEffect, useRef, useState } from 'react';
import { getPlaybackPosition, savePlaybackPosition } from '../lib/db';
import type {
  BassLevel,
  DocumentSummary,
  PlaybackSpeed,
  TextChunk,
  VoiceOption,
} from '../types/app';

export type SleepTimerOption = 'off' | '15' | '30' | '60' | 'chapter';

const PREFETCH_AHEAD = 4;
const MAX_BLOB_CACHE = 24;
const LEGACY_CACHE_NAMES = ['listenbook-tts-audio-v1', 'listenbook-tts-audio-v2'];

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
  return `/tts?${params.toString()}`;
}

function isValidMp3Bytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 256) return false;
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
  // Check for ID3v2 header ("ID3")
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true;
  }
  // Check for MPEG audio frame sync (11 set bits: 0xFF followed by 0xE0 mask)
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
  currentTime: number;
  duration: number;
  bookProgressPercent: number;
  error: string | null;
  sleepTimer: SleepTimerOption;
  sleepRemainingSec: number | null;
  togglePlayPause: () => Promise<void>;
  playChunk: (
    chunkIndex: number,
    options?: { startTimeSec?: number; sentenceIndex?: number; autoPlay?: boolean }
  ) => Promise<void>;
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
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerOption>('off');
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);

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
  const loadedKeyRef = useRef<string>('');
  const loadedBlobUrlRef = useRef<string>('');
  const isSwitchingRef = useRef(false);
  const consecutiveSkipsRef = useRef(0);
  const prevAudioOutputsCountRef = useRef<number | null>(null);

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

  // Fetch & validate real MP3 audio bytes; automatically falls back to POST /tts/speak if server doc was cleared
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
      } else {
        const cached = blobCacheRef.current.get(url);
        if (cached) {
          blobCacheRef.current.delete(url);
          blobCacheRef.current.set(url, cached);
          return cached;
        }
      }

      const existing = inflightFetchRef.current.get(url);
      if (existing) return existing;

      const work = (async () => {
        let lastError: Error | null = null;
        const chunkText = chunksRef.current[chunkIdx]?.text?.trim() ?? '';

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            // Try GET /tts first (cached by doc+chunk+voice+bass)
            let response = await fetch(url, {
              cache: bypassCache || attempt > 0 ? 'no-store' : 'default',
            });

            let arrayBuffer: ArrayBuffer | null = null;
            const contentType = response.headers.get('content-type') || '';

            if (response.ok && contentType.includes('audio/')) {
              const buf = await response.arrayBuffer();
              if (isValidMp3Bytes(buf)) {
                arrayBuffer = buf;
              } else {
                // Corrupt cached entry — purge and retry fresh
                await purgeUrlFromBrowserCaches(url);
              }
            }

            // Fallback to POST /tts/speak (e.g. if book is in IndexedDB after a server restart or GET failed)
            if (!arrayBuffer && chunkText && isSpeakable(chunkText)) {
              const speakRes = await fetch('/tts/speak', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: chunkText,
                  voice: targetVoice,
                  bass: targetBass,
                }),
                cache: 'no-store',
              });
              const speakType = speakRes.headers.get('content-type') || '';
              if (speakRes.ok && speakType.includes('audio/')) {
                const buf = await speakRes.arrayBuffer();
                if (isValidMp3Bytes(buf)) {
                  arrayBuffer = buf;
                }
              } else {
                let detail = `Audio unavailable (HTTP ${speakRes.status}).`;
                try {
                  const errJson = (await speakRes.json()) as { detail?: string };
                  if (errJson.detail) detail = errJson.detail;
                } catch {
                  // Ignore
                }
                throw new Error(detail);
              }
            }

            if (!arrayBuffer) {
              throw new Error('Could not retrieve valid audio for this passage.');
            }

            const mp3Blob = new Blob([arrayBuffer], { type: 'audio/mpeg' });
            const objectUrl = URL.createObjectURL(mp3Blob);

            // Evict oldest unused Blob URL when cache exceeds budget
            while (blobCacheRef.current.size >= MAX_BLOB_CACHE) {
              const oldestKey = blobCacheRef.current.keys().next().value;
              if (!oldestKey) break;
              const oldestUrl = blobCacheRef.current.get(oldestKey);
              blobCacheRef.current.delete(oldestKey);
              if (oldestUrl && oldestUrl !== loadedBlobUrlRef.current) {
                URL.revokeObjectURL(oldestUrl);
              }
            }

            blobCacheRef.current.set(url, objectUrl);
            return objectUrl;
          } catch (err) {
            lastError =
              err instanceof Error ? err : new Error('Failed to load audio.');
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
            }
          }
        }
        throw lastError ?? new Error('Unable to load audio.');
      })();

      inflightFetchRef.current.set(url, work);
      try {
        return await work;
      } finally {
        inflightFetchRef.current.delete(url);
      }
    },
    []
  );

  // Prefetch next 3 passages sequentially in background (never blocks active playback)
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

  // Load a verified Blob URL into the single persistent <audio> element cleanly (zero race conditions)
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

  // Core playback runner: reads seamlessly top-to-bottom and auto-recovers from any bad passage
  const playChunk = useCallback(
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

      // Skip past any non-speakable passages automatically
      let targetIdx = Math.max(0, Math.min(list.length - 1, chunkIdx));
      while (targetIdx < list.length && !isSpeakable(list[targetIdx].text)) {
        targetIdx += 1;
      }
      if (targetIdx >= list.length) {
        setIsPlaying(false);
        setIsBuffering(false);
        return;
      }

      const targetChunk = list[targetIdx];
      const targetVoice = voiceRef.current;
      const targetBass = bassRef.current;
      const autoPlay = options.autoPlay ?? true;
      const seq = ++loadSeqRef.current;

      onSelectPosition(targetIdx, options.sentenceIndex ?? 0);
      setError(null);
      setIsBuffering(true);

      const attemptLoad = async (bypassCache: boolean): Promise<number> => {
        const blobUrl = await fetchChunkBlobUrl(
          doc.id,
          targetIdx,
          targetVoice,
          targetBass,
          bypassCache
        );
        if (seq !== loadSeqRef.current) throw new Error('superseded');

        const cacheKey = buildTtsUrl(doc.id, targetIdx, targetVoice, targetBass);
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
          // Retry once bypassing all caches in case a stale/partial audio entry was cached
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
          await audio.play();
          setIsPlaying(true);
        }

        setIsBuffering(false);
        persistPosition(targetIdx, seekTarget);
        prefetchAhead(doc.id, targetIdx, targetVoice, targetBass);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        if (err instanceof Error && err.message === 'superseded') return;

        // If reading continuously, smoothly skip past an unplayable passage so reading never stops
        if (autoPlay && targetIdx < list.length - 1 && consecutiveSkipsRef.current < 3) {
          consecutiveSkipsRef.current += 1;
          void playChunk(targetIdx + 1, { startTimeSec: 0, autoPlay: true });
          return;
        }

        setIsBuffering(false);
        setIsPlaying(false);
        const msg =
          err instanceof Error && err.message !== 'decode_failed' && err.message !== 'timeout'
            ? err.message
            : 'Playback paused due to a connection hiccup. Tap Play to continue.';
        setError(msg);
      }
    },
    [fetchChunkBlobUrl, loadAudioSource, onSelectPosition, persistPosition, prefetchAhead]
  );

  const pause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    setIsPlaying(false);
    persistPosition(chunkIndexRef.current, audio.currentTime);
  }, [persistPosition]);

  const togglePlayPause = useCallback(async () => {
    const audio = audioRef.current;
    const doc = docRef.current;
    if (!audio || !doc || chunksRef.current.length === 0) return;

    if (!audio.paused) {
      pause();
      return;
    }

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
        prefetchAhead(doc.id, chunkIndexRef.current, voiceRef.current, bassRef.current);
        return;
      } catch {
        // Fall through to fresh load
      }
    }

    let resumeSec: number | undefined;
    if (loadedKeyRef.current === '') {
      const saved = await getPlaybackPosition(doc.id);
      if (saved && saved.chunkIndex === chunkIndexRef.current && saved.timeSec > 0) {
        resumeSec = saved.timeSec;
      }
    }

    await playChunk(chunkIndexRef.current, {
      startTimeSec: resumeSec,
      sentenceIndex: resumeSec === undefined ? sentenceIndexRef.current : undefined,
      autoPlay: true,
    });
  }, [pause, playChunk, prefetchAhead]);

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
      const audio = audioRef.current;
      if (!audio) return;

      const cur = audio.currentTime || 0;
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      const target = cur + deltaSec;

      if (target < 0 && chunkIndexRef.current > 0) {
        await playChunk(chunkIndexRef.current - 1, {
          startTimeSec: 0,
          autoPlay: isPlayingRef.current,
        });
        return;
      }

      if (dur > 0 && target >= dur && chunkIndexRef.current < chunksRef.current.length - 1) {
        await playChunk(chunkIndexRef.current + 1, {
          startTimeSec: 0,
          autoPlay: isPlayingRef.current,
        });
        return;
      }

      seekTo(Math.max(0, Math.min(dur || target, target)));
    },
    [playChunk, seekTo]
  );

  const prevChunk = useCallback(async () => {
    if (chunkIndexRef.current <= 0) {
      seekTo(0);
      return;
    }
    await playChunk(chunkIndexRef.current - 1, {
      startTimeSec: 0,
      autoPlay: isPlayingRef.current,
    });
  }, [playChunk, seekTo]);

  const nextChunk = useCallback(async () => {
    if (chunkIndexRef.current >= chunksRef.current.length - 1) return;
    await playChunk(chunkIndexRef.current + 1, {
      startTimeSec: 0,
      autoPlay: isPlayingRef.current,
    });
  }, [playChunk]);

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
    await playChunk(chunkIndexRef.current, {
      sentenceIndex: sentenceIndexRef.current,
      autoPlay: true,
    });
  }, [playChunk]);

  // Reset player cleanly when opening a different book
  const prevDocIdRef = useRef<string | null>(null);
  useEffect(() => {
    const nextId = activeDocument?.id ?? null;
    if (prevDocIdRef.current !== nextId) {
      prevDocIdRef.current = nextId;
      loadSeqRef.current += 1;
      loadedKeyRef.current = '';
      loadedBlobUrlRef.current = '';
      consecutiveSkipsRef.current = 0;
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
  }, [activeDocument?.id]);

  // Apply pitch-preserved speed immediately
  useEffect(() => {
    if (audioRef.current) {
      applyPitchPreservedSpeed(audioRef.current, speed);
    }
  }, [speed]);

  // Seamless voice or bass switch at the exact same sentence
  const prevVoiceBassRef = useRef<{ voice: VoiceOption; bass: BassLevel }>({
    voice,
    bass,
  });
  useEffect(() => {
    const prev = prevVoiceBassRef.current;
    if (prev.voice === voice && prev.bass === bass) return;
    prevVoiceBassRef.current = { voice, bass };

    if (!docRef.current || chunksRef.current.length === 0 || !loadedKeyRef.current) {
      return;
    }

    const wasPlaying = isPlayingRef.current;
    const currentSentence = sentenceIndexRef.current;
    void playChunk(chunkIndexRef.current, {
      sentenceIndex: currentSentence,
      autoPlay: wasPlaying,
    });
  }, [voice, bass, playChunk]);

  // Bind persistent <audio> events
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const handlePlay = () => {
      applyPitchPreservedSpeed(audio, speedRef.current);
      setIsPlaying(true);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
    };

    const handlePause = () => {
      if (isSwitchingRef.current) return;
      setIsPlaying(false);
      persistPosition(chunkIndexRef.current, audio.currentTime);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
    };

    const handleTimeUpdate = () => {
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
      const currentIdx = chunkIndexRef.current;
      const list = chunksRef.current;
      const nextIdx = currentIdx + 1;

      if (nextIdx >= list.length) {
        setIsPlaying(false);
        persistPosition(currentIdx, 0);
        return;
      }

      if (
        sleepTimerRef.current === 'chapter' &&
        list[nextIdx].chapterIndex !== list[currentIdx]?.chapterIndex
      ) {
        setSleepTimerState('off');
        setSleepRemainingSec(null);
        setIsPlaying(false);
        onSelectPosition(nextIdx, 0);
        persistPosition(nextIdx, 0);
        return;
      }

      void playChunk(nextIdx, { startTimeSec: 0, autoPlay: true });
    };

    const handleError = () => {
      // Ignore expected aborts during source swaps or empty resets
      if (isSwitchingRef.current || !audio.getAttribute('src')) return;
      if (audio.error?.code === MediaError.MEDIA_ERR_ABORTED) return;
      // Attempt silent recovery via fresh fetch on next play
      setIsPlaying(false);
      setIsBuffering(false);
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
  }, [onSelectPosition, persistPosition, playChunk]);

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

  // Cleanup Blob URLs on unmount
  useEffect(() => {
    const cache = blobCacheRef.current;
    return () => {
      for (const blobUrl of cache.values()) {
        URL.revokeObjectURL(blobUrl);
      }
      cache.clear();
    };
  }, []);

  const chunkFraction = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const bookProgressPercent =
    chunks.length > 0
      ? Math.min(100, Math.round(((activeChunkIndex + chunkFraction) / chunks.length) * 100))
      : 0;

  return {
    audioRef,
    isPlaying,
    isBuffering,
    currentTime,
    duration,
    bookProgressPercent,
    error,
    sleepTimer,
    sleepRemainingSec,
    togglePlayPause,
    playChunk,
    pause,
    seekTo,
    skipBy,
    prevChunk,
    nextChunk,
    setSleepTimer,
    retryCurrentChunk,
  };
}
