import type { PlaybackSpeed, SentenceSpan, VoiceOption } from '../types/app';

const FEMALE_VOICE_HINTS = [
  'samantha',
  'aria',
  'jenny',
  'zira',
  'karen',
  'moira',
  'tessa',
  'victoria',
  'susan',
  'allison',
  'ava',
  'fiona',
  'serena',
  'kate',
  'emma',
  'google us english',
  'google uk english female',
  'female',
];

const MALE_VOICE_HINTS = [
  'daniel',
  'alex',
  'david',
  'guy',
  'mark',
  'arthur',
  'oliver',
  'george',
  'aaron',
  'fred',
  'tom',
  'rishi',
  'google uk english male',
  'male',
];

export const DEVICE_PREVIEW_TEXT: Record<VoiceOption, string> = {
  female:
    'Welcome to ListenBook. Your documents are read aloud smoothly from top to bottom with clear pacing and instant resume.',
  male:
    'Welcome to ListenBook. Sit back and listen to any book or document smoothly with natural pacing and instant resume.',
};

export function isDeviceSpeechSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.SpeechSynthesisUtterance !== 'undefined'
  );
}

export function pickBestDeviceVoice(
  preferred: VoiceOption
): SpeechSynthesisVoice | null {
  if (!isDeviceSpeechSupported()) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return null;

  const englishVoices = voices.filter((v) =>
    (v.lang || '').toLowerCase().startsWith('en')
  );
  const pool = englishVoices.length > 0 ? englishVoices : voices;
  const hints = preferred === 'male' ? MALE_VOICE_HINTS : FEMALE_VOICE_HINTS;

  for (const hint of hints) {
    const match = pool.find((v) => v.name.toLowerCase().includes(hint));
    if (match) return match;
  }

  // Prefer natural/local English voice as fallback
  const localDefault = pool.find((v) => v.default) || pool.find((v) => v.localService);
  return localDefault || pool[0] || null;
}

export function stopDeviceSpeech(): void {
  if (!isDeviceSpeechSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // Ignore browser cancellation quirks
  }
}

export interface DeviceSpeechSessionOptions {
  sentences: SentenceSpan[];
  fallbackText: string;
  startSentenceIndex: number;
  voice: VoiceOption;
  speed: PlaybackSpeed;
  onSentenceStart?: (sentenceIndex: number) => void;
  onEnd?: () => void;
  onError?: (message: string) => void;
}

/**
 * Speaks a passage sentence-by-sentence via the browser's built-in Speech Synthesis
 * engine so playback works smoothly on static preview links, installed mobile PWAs,
 * and offline sessions without hitting Chrome's 15-second utterance cutoff.
 */
export function speakSentencesOnDevice(
  options: DeviceSpeechSessionOptions
): () => void {
  if (!isDeviceSpeechSupported()) {
    options.onError?.('Voice playback is not supported in this browser.');
    return () => {};
  }

  const synth = window.speechSynthesis;
  const list =
    options.sentences.length > 0
      ? options.sentences.map((s) => s.text.trim()).filter(Boolean)
      : [options.fallbackText.trim()].filter(Boolean);

  if (list.length === 0) {
    options.onEnd?.();
    return () => {};
  }

  let cancelled = false;
  let currentIdx = Math.max(0, Math.min(list.length - 1, options.startSentenceIndex));
  let keepAliveTimer: number | null = null;
  let activeUtterance: SpeechSynthesisUtterance | null = null;

  const clearKeepAlive = () => {
    if (keepAliveTimer !== null) {
      window.clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  const stop = () => {
    cancelled = true;
    clearKeepAlive();
    if (activeUtterance) {
      activeUtterance.onstart = null;
      activeUtterance.onend = null;
      activeUtterance.onerror = null;
      activeUtterance = null;
    }
    try {
      synth.cancel();
    } catch {
      // Ignore
    }
  };

  const speakNext = () => {
    if (cancelled) return;
    if (currentIdx >= list.length) {
      clearKeepAlive();
      options.onEnd?.();
      return;
    }

    const sentenceIdx = currentIdx;
    const text = list[sentenceIdx];
    const utterance = new SpeechSynthesisUtterance(text);
    activeUtterance = utterance;

    const chosenVoice = pickBestDeviceVoice(options.voice);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
      utterance.lang = chosenVoice.lang || 'en-US';
    } else {
      utterance.lang = 'en-US';
    }

    utterance.rate = Math.max(0.5, Math.min(2.5, options.speed));
    utterance.pitch = options.voice === 'male' ? 0.92 : 1.02;
    utterance.volume = 1;

    utterance.onstart = () => {
      if (cancelled) return;
      options.onSentenceStart?.(sentenceIdx);
    };

    utterance.onend = () => {
      if (cancelled) return;
      currentIdx += 1;
      speakNext();
    };

    utterance.onerror = (ev) => {
      if (cancelled) return;
      const errCode = ev.error || '';
      if (errCode === 'canceled' || errCode === 'interrupted') {
        return;
      }
      clearKeepAlive();
      options.onError?.('Voice reading paused. Tap Play to continue.');
    };

    try {
      synth.speak(utterance);
    } catch {
      clearKeepAlive();
      options.onError?.('Unable to start voice playback on this device.');
    }
  };

  // Clear any stuck prior speech before starting fresh
  try {
    synth.cancel();
  } catch {
    // Ignore
  }

  // Gentle resume guard for browsers where SpeechSynthesis occasionally stalls mid-queue
  keepAliveTimer = window.setInterval(() => {
    if (cancelled) return;
    try {
      if (synth.paused) {
        synth.resume();
      }
    } catch {
      // Ignore
    }
  }, 4000);

  // Brief micro-delay after cancel() prevents Android/Chrome from dropping the first utterance
  window.setTimeout(() => {
    if (!cancelled) {
      speakNext();
    }
  }, 40);

  return stop;
}

export function previewVoiceOnDevice(
  voice: VoiceOption,
  onEnded?: () => void
): () => void {
  if (!isDeviceSpeechSupported()) {
    onEnded?.();
    return () => {};
  }
  const synth = window.speechSynthesis;
  let cancelled = false;
  try {
    synth.cancel();
  } catch {
    // Ignore
  }

  const utterance = new SpeechSynthesisUtterance(DEVICE_PREVIEW_TEXT[voice]);
  const chosenVoice = pickBestDeviceVoice(voice);
  if (chosenVoice) {
    utterance.voice = chosenVoice;
    utterance.lang = chosenVoice.lang || 'en-US';
  } else {
    utterance.lang = 'en-US';
  }
  utterance.rate = 1;
  utterance.pitch = voice === 'male' ? 0.92 : 1.02;
  utterance.onend = () => {
    if (!cancelled) onEnded?.();
  };
  utterance.onerror = () => {
    if (!cancelled) onEnded?.();
  };

  window.setTimeout(() => {
    if (!cancelled) {
      try {
        synth.speak(utterance);
      } catch {
        onEnded?.();
      }
    }
  }, 40);

  return () => {
    cancelled = true;
    try {
      synth.cancel();
    } catch {
      // Ignore
    }
  };
}
