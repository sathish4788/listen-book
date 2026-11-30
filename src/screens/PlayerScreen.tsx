import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Moon,
  Upload,
  Loader2,
  RefreshCw,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type {
  AudioPlayerController,
  SleepTimerOption,
} from '../hooks/useAudioPlayer';
import type {
  BassLevel,
  DocumentSummary,
  PlaybackSpeed,
  TextChunk,
  VoiceOption,
} from '../types/app';

interface PlayerScreenProps {
  activeDocument: DocumentSummary | null;
  chunks: TextChunk[];
  activeChunkIndex: number;
  activeSentenceIndex: number;
  loadingChunks: boolean;
  voice: VoiceOption;
  speed: PlaybackSpeed;
  bass: BassLevel;
  player: AudioPlayerController;
  onVoiceChange: (voice: VoiceOption) => void;
  onSpeedChange: (speed: PlaybackSpeed) => void;
  onBassChange: (bass: BassLevel) => void;
  onGoToUpload: () => void;
}

const SPEEDS: PlaybackSpeed[] = [1, 1.25, 1.5, 2];
const BASS_LEVELS: BassLevel[] = ['off', 'low', 'medium', 'high'];
const SLEEP_OPTIONS: Array<{ id: SleepTimerOption; label: string }> = [
  { id: 'off', label: 'Off' },
  { id: '15', label: '15m' },
  { id: '30', label: '30m' },
  { id: '60', label: '60m' },
  { id: 'chapter', label: 'Chapter' },
];

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export const PlayerScreen: React.FC<PlayerScreenProps> = ({
  activeDocument,
  chunks,
  activeChunkIndex,
  activeSentenceIndex,
  loadingChunks,
  voice,
  speed,
  bass,
  player,
  onVoiceChange,
  onSpeedChange,
  onBassChange,
  onGoToUpload,
}) => {
  const activeSentenceRef = useRef<HTMLButtonElement | null>(null);
  const [showAudioOptions, setShowAudioOptions] = useState(false);

  const currentChunk = chunks[activeChunkIndex] ?? null;
  const hasDoc = Boolean(activeDocument && chunks.length > 0);
  const hasMultipleChapters = Boolean(
    activeDocument?.chapters && activeDocument.chapters.length > 1
  );

  // Gently keep the currently spoken sentence visible as the book reads top to bottom
  useEffect(() => {
    if (player.isPlaying && activeSentenceRef.current) {
      activeSentenceRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [activeChunkIndex, activeSentenceIndex, player.isPlaying]);

  // Keyboard shortcuts (Space play/pause, Left/Right ±15s)
  useEffect(() => {
    if (!hasDoc) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'BUTTON' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        void player.togglePlayPause();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        void player.skipBy(-15);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        void player.skipBy(15);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasDoc, player]);

  // Empty state: simple prompt to upload a book
  if (!activeDocument && !loadingChunks) {
    return (
      <div className="mx-auto max-w-xl py-12 text-center">
        <h1 className="text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
          Open a book to start reading
        </h1>
        <p className="mt-3 text-base text-slate-600 dark:text-slate-400">
          Upload a PDF or Word document and ListenBook will read it aloud cleanly from top to bottom.
        </p>
        <button
          type="button"
          onClick={onGoToUpload}
          className="mt-6 inline-flex min-h-[48px] items-center gap-2 rounded-xl bg-amber-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
        >
          <Upload className="h-4 w-4" aria-hidden="true" />
          <span>Add Document</span>
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {/* Simple Book Header */}
      <header className="space-y-3 border-b border-slate-200 pb-4 dark:border-slate-800">
        <div className="flex items-baseline justify-between gap-4">
          <h1 className="truncate text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl dark:text-white">
            {activeDocument?.title}
          </h1>
          <span className="font-mono-nums text-sm font-medium text-slate-500 shrink-0 dark:text-slate-400">
            {player.bookProgressPercent}%
          </span>
        </div>

        {/* Clean Reading Progress Bar */}
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
          <div
            className="h-full rounded-full bg-amber-600 transition-all duration-300 dark:bg-amber-500"
            style={{ width: `${player.bookProgressPercent}%` }}
          />
        </div>

        {/* Optional Chapter Switcher (only shown if book has multiple chapters) */}
        {hasMultipleChapters && activeDocument?.chapters && (
          <div
            className="flex items-center gap-2 overflow-x-auto pt-1"
            role="navigation"
            aria-label="Chapters"
          >
            {activeDocument.chapters.map((ch) => {
              const active = currentChunk?.chapterIndex === ch.index;
              return (
                <button
                  key={ch.index}
                  type="button"
                  onClick={() =>
                    void player.playChunk(ch.startChunkIndex, {
                      sentenceIndex: 0,
                      autoPlay: true,
                    })
                  }
                  className={`min-h-[40px] shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-200'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                  }`}
                >
                  {ch.title}
                </button>
              );
            })}
          </div>
        )}
      </header>

      {/* Simple Controls Dock (Sticky near top or directly accessible above/with text) */}
      <section
        aria-label="Playback controls"
        className="sticky top-[57px] z-20 rounded-2xl border border-slate-200/90 bg-white/95 p-4 shadow-sm backdrop-blur-md md:top-[65px] dark:border-slate-800/90 dark:bg-[#131C2E]/95"
      >
        <div className="flex items-center justify-between gap-3">
          {/* Primary Simple Transport: -15s | Play/Pause | +15s */}
          <div className="flex items-center gap-2 sm:gap-3">
            <button
              type="button"
              disabled={!hasDoc}
              onClick={() => void player.skipBy(-15)}
              aria-label="Back 15 seconds"
              className="flex min-h-[48px] min-w-[48px] flex-col items-center justify-center rounded-xl text-slate-700 transition-colors hover:bg-slate-100 disabled:text-slate-400 dark:text-slate-200 dark:hover:bg-slate-800 dark:disabled:text-slate-600"
            >
              <RotateCcw className="h-5 w-5" aria-hidden="true" />
              <span className="font-mono-nums text-[10px] font-semibold">15s</span>
            </button>

            <button
              type="button"
              disabled={!hasDoc}
              onClick={() => void player.togglePlayPause()}
              data-testid="player-play-pause"
              aria-label={
                player.isBuffering
                  ? 'Preparing audio'
                  : player.isPlaying
                  ? 'Pause'
                  : 'Play'
              }
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-amber-600 text-white shadow-sm transition-transform hover:bg-amber-700 active:scale-95 disabled:bg-slate-200 disabled:text-slate-400 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-600"
            >
              {player.isBuffering ? (
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
              ) : player.isPlaying ? (
                <Pause className="h-6 w-6" aria-hidden="true" />
              ) : (
                <Play className="ml-0.5 h-6 w-6" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              disabled={!hasDoc}
              onClick={() => void player.skipBy(15)}
              aria-label="Forward 15 seconds"
              className="flex min-h-[48px] min-w-[48px] flex-col items-center justify-center rounded-xl text-slate-700 transition-colors hover:bg-slate-100 disabled:text-slate-400 dark:text-slate-200 dark:hover:bg-slate-800 dark:disabled:text-slate-600"
            >
              <RotateCw className="h-5 w-5" aria-hidden="true" />
              <span className="font-mono-nums text-[10px] font-semibold">15s</span>
            </button>
          </div>

          {/* Quick Speed Cycle + Audio Options Toggle */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const idx = SPEEDS.indexOf(speed);
                onSpeedChange(SPEEDS[(idx + 1) % SPEEDS.length]);
              }}
              aria-label={`Playback speed ${speed}x, tap to change`}
              className="min-h-[48px] min-w-[52px] rounded-xl bg-slate-100 px-3 font-mono-nums text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
            >
              {speed}x
            </button>

            <button
              type="button"
              onClick={() => setShowAudioOptions((v) => !v)}
              aria-expanded={showAudioOptions}
              aria-label="Audio options"
              className="inline-flex min-h-[48px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Sound</span>
              {showAudioOptions ? (
                <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {/* Collapsible Voice / Speed / Bass / Sleep Controls */}
        {showAudioOptions && (
          <div className="mt-4 space-y-4 border-t border-slate-200 pt-4 dark:border-slate-800">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                  Voice
                </p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {(['female', 'male'] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => onVoiceChange(v)}
                      aria-pressed={voice === v}
                      data-testid={`voice-${v}`}
                      className={`min-h-[44px] rounded-xl text-sm font-semibold capitalize transition-colors ${
                        voice === v
                          ? 'bg-slate-950 text-white dark:bg-white dark:text-slate-950'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                  Speed
                </p>
                <div className="mt-2 grid grid-cols-4 gap-1.5">
                  {SPEEDS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => onSpeedChange(s)}
                      aria-pressed={speed === s}
                      data-testid={`speed-${s}`}
                      className={`min-h-[44px] rounded-xl font-mono-nums text-xs font-semibold transition-colors ${
                        speed === s
                          ? 'bg-amber-600 text-white dark:bg-amber-500 dark:text-slate-950'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      {s}x
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                  Warm Bass
                </p>
                <div className="mt-2 grid grid-cols-4 gap-1.5">
                  {BASS_LEVELS.map((level) => (
                    <button
                      key={level}
                      type="button"
                      onClick={() => onBassChange(level)}
                      aria-pressed={bass === level}
                      data-testid={`bass-${level}`}
                      className={`min-h-[44px] rounded-xl text-xs font-semibold capitalize transition-colors ${
                        bass === level
                          ? 'bg-amber-600 text-white dark:bg-amber-500 dark:text-slate-950'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      {level}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between text-xs font-semibold text-slate-600 dark:text-slate-400">
                  <span className="flex items-center gap-1.5">
                    <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Sleep Timer</span>
                  </span>
                  {player.sleepTimer !== 'off' && (
                    <span className="font-mono-nums text-amber-700 dark:text-amber-400">
                      {player.sleepTimer === 'chapter'
                        ? 'End of chapter'
                        : formatClock(player.sleepRemainingSec ?? 0)}
                    </span>
                  )}
                </div>
                <div className="mt-2 grid grid-cols-5 gap-1">
                  {SLEEP_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => player.setSleepTimer(opt.id)}
                      aria-pressed={player.sleepTimer === opt.id}
                      className={`min-h-[44px] rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
                        player.sleepTimer === opt.id
                          ? 'bg-slate-950 text-white dark:bg-white dark:text-slate-950'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Calm retry notice only if network/TTS genuinely stopped */}
        {player.error && (
          <div
            role="alert"
            className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-950 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <span>{player.error}</span>
            <button
              type="button"
              onClick={() => void player.retryCurrentChunk()}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 whitespace-nowrap dark:bg-amber-500 dark:text-slate-950"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Resume</span>
            </button>
          </div>
        )}
      </section>

      {/* Continuous Flowing Book Text (No Chunks, No Technical Metadata) */}
      <article
        aria-label="Book text"
        className="rounded-2xl border border-slate-200/80 bg-white px-5 py-7 sm:px-10 sm:py-10 dark:border-slate-800/80 dark:bg-[#131C2E]"
      >
        {loadingChunks ? (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-slate-500 dark:text-slate-400">
            <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            <span className="text-sm">Opening book…</span>
          </div>
        ) : (
          <div className="space-y-5 text-[18px] leading-[1.85] text-slate-800 dark:text-slate-200">
            {chunks.map((chunk, idx) => {
              const showChapterHeading =
                hasMultipleChapters &&
                (idx === 0 || chunks[idx - 1].chapterIndex !== chunk.chapterIndex);

              return (
                <React.Fragment key={chunk.index}>
                  {showChapterHeading && (
                    <h2 className="pt-4 font-display text-xl font-semibold text-slate-950 first:pt-0 dark:text-white">
                      {chunk.chapterTitle}
                    </h2>
                  )}
                  <p>
                    {chunk.sentences.map((sentence) => {
                      const isCurrent =
                        chunk.index === activeChunkIndex &&
                        sentence.index === activeSentenceIndex;
                      return (
                        <button
                          key={sentence.index}
                          ref={isCurrent ? activeSentenceRef : null}
                          type="button"
                          onClick={() =>
                            void player.playChunk(chunk.index, {
                              sentenceIndex: sentence.index,
                              autoPlay: true,
                            })
                          }
                          className={`mr-1 inline rounded-md px-1 py-0.5 text-left transition-colors ${
                            isCurrent
                              ? 'bg-amber-200/80 text-slate-950 dark:bg-amber-500/30 dark:text-amber-50'
                              : 'hover:bg-slate-100 dark:hover:bg-slate-800/70'
                          }`}
                        >
                          {sentence.text}
                        </button>
                      );
                    })}
                  </p>
                </React.Fragment>
              );
            })}
          </div>
        )}
      </article>
    </div>
  );
};
