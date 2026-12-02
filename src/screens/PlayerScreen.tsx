import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  SkipForward,
  BookOpen,
  X,
  DownloadCloud,
  CheckCircle2,
  FileAudio,
  Download,
  Trash2,
  Sparkles,
  HardDrive,
} from 'lucide-react';
import {
  AMBIENT_PRESETS,
  AMBIENT_VOLUME_LEVELS,
} from '../lib/ambientSound';
import {
  findStoryStartTarget,
  getExportableChapters,
  getNavigableChapters,
} from '../lib/bookNavigation';
import type {
  AudioPlayerController,
  SleepTimerOption,
} from '../hooks/useAudioPlayer';
import type { BookMp3ExportController } from '../hooks/useBookMp3Export';
import type {
  AmbientSoundPreset,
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
  ambientSound: AmbientSoundPreset;
  ambientVolume: number;
  player: AudioPlayerController;
  mp3Export: BookMp3ExportController;
  openExportPanelSignal?: number;
  onVoiceChange: (voice: VoiceOption) => void;
  onSpeedChange: (speed: PlaybackSpeed) => void;
  onBassChange: (bass: BassLevel) => void;
  onAmbientSoundChange: (preset: AmbientSoundPreset) => void;
  onAmbientVolumeChange: (volume: number) => void;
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

function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  ambientSound,
  ambientVolume,
  player,
  mp3Export,
  openExportPanelSignal = 0,
  onVoiceChange,
  onSpeedChange,
  onBassChange,
  onAmbientSoundChange,
  onAmbientVolumeChange,
  onGoToUpload,
}) => {
  const activeSentenceRef = useRef<HTMLButtonElement | null>(null);
  const [showAudioOptions, setShowAudioOptions] = useState(false);
  const [showChapters, setShowChapters] = useState(false);
  const [showMp3Export, setShowMp3Export] = useState(false);
  const [includeAmbientInMp3, setIncludeAmbientInMp3] = useState(true);

  const hasDoc = Boolean(activeDocument && chunks.length > 0);
  const activeExportForDoc =
    activeDocument && mp3Export.exportState?.docId === activeDocument.id
      ? mp3Export.exportState
      : null;
  const isExportRunning = Boolean(
    activeExportForDoc &&
      activeExportForDoc.status !== 'ready' &&
      activeExportForDoc.status !== 'failed'
  );

  // Open the MP3 export drawer automatically if triggered from the Library card icon
  const prevSignalRef = useRef(openExportPanelSignal);
  useEffect(() => {
    if (openExportPanelSignal > prevSignalRef.current) {
      prevSignalRef.current = openExportPanelSignal;
      setShowMp3Export(true);
      setShowAudioOptions(false);
      setShowChapters(false);
    }
  }, [openExportPanelSignal]);

  const navChapters = useMemo(
    () => getNavigableChapters(chunks, activeDocument?.chapters),
    [chunks, activeDocument?.chapters]
  );

  const exportChapters = useMemo(
    () =>
      activeDocument
        ? getExportableChapters(
            activeDocument.title,
            chunks,
            activeDocument.chapters,
            { includeFrontMatter: false }
          )
        : [],
    [activeDocument, chunks]
  );

  const storyStart = useMemo(
    () => findStoryStartTarget(chunks, activeDocument?.chapters),
    [chunks, activeDocument?.chapters]
  );

  const activeAmbientLabel =
    AMBIENT_PRESETS.find((p) => p.id === ambientSound)?.label ?? 'Off';
  const effectiveExportAmbient: AmbientSoundPreset =
    ambientSound !== 'off' && includeAmbientInMp3 ? ambientSound : 'off';

  const activeNavChapter = useMemo(
    () =>
      navChapters.find(
        (ch) =>
          activeChunkIndex >= ch.startChunkIndex &&
          activeChunkIndex <= ch.endChunkIndex
      ) ?? null,
    [navChapters, activeChunkIndex]
  );

  const showSkipIndexBanner = Boolean(
    storyStart &&
      storyStart.chunkIndex > 0 &&
      activeChunkIndex < storyStart.chunkIndex
  );

  const hasMultipleChapters = navChapters.length > 1;

  // Keep the active sentence scrolled smoothly into view when playing or jumping chapters
  const prevChunkRef = useRef<number>(activeChunkIndex);
  useEffect(() => {
    const chunkChanged = prevChunkRef.current !== activeChunkIndex;
    prevChunkRef.current = activeChunkIndex;
    if ((player.isPlaying || chunkChanged) && activeSentenceRef.current) {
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
    <div className="mx-auto max-w-3xl space-y-5">
      {/* Simple Book Header */}
      <header className="space-y-3 border-b border-slate-200 pb-4 dark:border-slate-800">
        <div className="flex items-baseline justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl dark:text-white">
              {activeDocument?.title}
            </h1>
            {activeNavChapter && (
              <p className="mt-0.5 truncate text-sm font-medium text-amber-800 dark:text-amber-300">
                {activeNavChapter.title}
              </p>
            )}
          </div>
          <span className="font-mono-nums text-sm font-medium text-slate-500 shrink-0 dark:text-slate-400">
            {player.bookProgressPercent}%
          </span>
        </div>

        {/* Compact Dual-Layer Progress Bar: Scanned (Emerald) + Read (Amber) */}
        <div className="space-y-2">
          <div
            className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
            role="progressbar"
            aria-label={`Read ${player.bookProgressPercent} percent, scanned and saved ${player.scannedPercent} percent`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={player.bookProgressPercent}
          >
            {/* Scanned & Saved Layer */}
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-emerald-400/80 transition-all duration-300 dark:bg-emerald-500/50"
              style={{ width: `${player.scannedPercent}%` }}
            />
            {/* Read Progress Layer */}
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-amber-600 transition-all duration-300 dark:bg-amber-500"
              style={{ width: `${player.bookProgressPercent}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-3.5 text-slate-600 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-amber-600 dark:bg-amber-500" aria-hidden="true" />
                <span>
                  Read <strong className="font-mono-nums text-slate-900 dark:text-slate-100">{player.bookProgressPercent}%</strong>
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-emerald-500 dark:bg-emerald-400" aria-hidden="true" />
                <span>
                  Scanned <strong className="font-mono-nums text-slate-900 dark:text-slate-100">{player.scannedPercent}%</strong>
                </span>
              </span>
            </div>

            {hasDoc && (
              player.scannedPercent >= 100 ? (
                <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Saved for instant listening</span>
                </span>
              ) : player.isBackgroundScanning ? (
                <button
                  type="button"
                  onClick={player.pauseBackgroundScan}
                  data-testid="toggle-background-scan"
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-900 transition-colors hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-950/40 dark:text-emerald-200 dark:hover:bg-emerald-950/70"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                  <span>Scanning &amp; saving… Pause</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={player.startBackgroundScan}
                  data-testid="toggle-background-scan"
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-700 transition-colors hover:border-emerald-300 hover:bg-emerald-50/70 hover:text-emerald-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-emerald-500/40 dark:hover:bg-emerald-950/30 dark:hover:text-emerald-200"
                >
                  <DownloadCloud className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Scan &amp; save ahead</span>
                </button>
              )
            )}
          </div>
        </div>

        {/* One-Tap Skip Index / Contents Banner -> Start at Prologue or Chapter 1 */}
        {showSkipIndexBanner && storyStart && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-950/30">
            <p className="text-sm text-slate-800 dark:text-slate-200">
              Currently on cover or index pages.
            </p>
            <button
              type="button"
              onClick={() =>
                void player.prepareAndPlayChapter(storyStart.chunkIndex, {
                  sentenceIndex: 0,
                })
              }
              data-testid="skip-index-button"
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700 whitespace-nowrap dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              <SkipForward className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Skip Index · Start {storyStart.label}</span>
            </button>
          </div>
        )}
      </header>

      {/* Sticky Simple Controls & Live Scanning/Preparation Dock */}
      <section
        aria-label="Playback controls"
        className="sticky top-[57px] z-20 rounded-2xl border border-slate-200/90 bg-white/95 p-4 shadow-sm backdrop-blur-md md:top-[65px] dark:border-slate-800/90 dark:bg-[#131C2E]/95"
      >
        <div className="flex items-center justify-between gap-2 sm:gap-3">
          {/* Primary Simple Transport: -15s | Play/Pause | +15s */}
          <div className="flex items-center gap-1.5 sm:gap-3">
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
                player.chapterPrep
                  ? 'Cancel chapter preparation'
                  : player.isBuffering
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

          {/* Right-side Quick Controls: Convert to MP3 + Chapters + Speed + Sound */}
          <div className="flex items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              disabled={!hasDoc}
              onClick={() => {
                setShowMp3Export((v) => !v);
                setShowChapters(false);
                setShowAudioOptions(false);
              }}
              aria-expanded={showMp3Export}
              aria-label="Download chapter MP3 files"
              title="Convert & save chapter-wise .mp3 files on your phone"
              data-testid="open-mp3-export"
              className={`inline-flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-sm font-medium transition-colors whitespace-nowrap disabled:opacity-50 ${
                mp3Export.savedCount > 0 && !isExportRunning && !showMp3Export
                  ? 'border-emerald-300 bg-emerald-50/70 text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-950/35 dark:text-emerald-200'
                  : isExportRunning || showMp3Export
                  ? 'border-amber-400 bg-amber-50 text-amber-950 dark:border-amber-500/50 dark:bg-amber-950/40 dark:text-amber-200'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              {isExportRunning ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              ) : (
                <FileAudio className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">
                {isExportRunning
                  ? `${activeExportForDoc?.percent ?? 0}%`
                  : mp3Export.savedCount > 0
                  ? `MP3 (${mp3Export.savedCount})`
                  : 'MP3'}
              </span>
            </button>

            {hasMultipleChapters && (
              <button
                type="button"
                onClick={() => {
                  setShowChapters((v) => !v);
                  setShowAudioOptions(false);
                  setShowMp3Export(false);
                }}
                aria-expanded={showChapters}
                aria-label="Jump to chapter"
                className="inline-flex min-h-[48px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Chapters</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                const idx = SPEEDS.indexOf(speed);
                onSpeedChange(SPEEDS[(idx + 1) % SPEEDS.length]);
              }}
              aria-label={`Playback speed ${speed}x, tap to change`}
              className="min-h-[48px] min-w-[48px] rounded-xl bg-slate-100 px-2.5 font-mono-nums text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
            >
              {speed}x
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAudioOptions((v) => !v);
                setShowChapters(false);
                setShowMp3Export(false);
              }}
              aria-expanded={showAudioOptions}
              aria-label="Audio and background focus sound options"
              className={`inline-flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-sm font-medium transition-colors whitespace-nowrap ${
                ambientSound !== 'off' && !showAudioOptions
                  ? 'border-amber-300 bg-amber-50/70 text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/35 dark:text-amber-200'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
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

        {/* Chapter-Wise Short MP3 Downloads & Phone Storage Panel (Works in Installed Mobile PWA) */}
        {(showMp3Export || isExportRunning) && activeDocument && (
          <div
            data-testid="mp3-export-panel"
            className="mt-3.5 space-y-3.5 rounded-xl border border-slate-200 bg-slate-50/90 p-4 dark:border-slate-700 dark:bg-slate-900/70"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-semibold text-slate-950 dark:text-white">
                  <FileAudio
                    className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <span>Chapter MP3 Downloads</span>
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  Short chapter files saved in your phone storage (
                  <span className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
                    {exportChapters[0]?.fileName ?? 'Book_Chp1.mp3'}
                  </span>
                  ) for any phone player — works inside the installed mobile app too.
                </p>
              </div>
              {!isExportRunning && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMp3Export(false);
                    if (
                      activeExportForDoc?.status === 'ready' ||
                      activeExportForDoc?.status === 'failed'
                    ) {
                      mp3Export.dismissExport();
                    }
                  }}
                  aria-label="Close chapter MP3 panel"
                  className="flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>

            {/* Phone Storage Summary & Batch Action */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white/80 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/40">
              <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                <HardDrive className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <span>
                  Phone storage:{' '}
                  <strong className="font-mono-nums text-slate-950 dark:text-white">
                    {mp3Export.savedCount} of {exportChapters.length}
                  </strong>{' '}
                  chapters
                  {mp3Export.savedTotalBytes > 0
                    ? ` (${formatFileBytes(mp3Export.savedTotalBytes)})`
                    : ''}
                </span>
              </div>

              {!isExportRunning && exportChapters.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    void mp3Export.exportAllChapters(
                      activeDocument,
                      chunks,
                      exportChapters,
                      {
                        voice,
                        bass,
                        ambientSound: effectiveExportAmbient,
                        ambientVolume,
                      }
                    )
                  }
                  data-testid="save-all-chapters-mp3"
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1 font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                >
                  <DownloadCloud className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {mp3Export.savedCount >= exportChapters.length
                      ? 'Rebuild All'
                      : mp3Export.savedCount > 0
                      ? 'Save Remaining to Phone'
                      : 'Save All to Phone'}
                  </span>
                </button>
              )}
            </div>

            {/* Optional Mild Background Focus Sound Toggle for MP3s */}
            {ambientSound !== 'off' && (
              <label className="flex min-h-[36px] cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={includeAmbientInMp3}
                  onChange={(e) => setIncludeAmbientInMp3(e.target.checked)}
                  disabled={isExportRunning}
                  className="h-4 w-4 rounded border-slate-300 accent-amber-600"
                />
                <span>
                  Mix mild <strong>{activeAmbientLabel}</strong> focus sound into chapter .mp3 files
                </span>
              </label>
            )}

            {/* Active Conversion Progress Bar */}
            {isExportRunning && activeExportForDoc && (
              <div
                className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/80 p-3 dark:border-amber-500/30 dark:bg-amber-950/35"
                role="status"
                aria-live="polite"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-slate-900 dark:text-slate-100">
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {activeExportForDoc.batchTotal
                        ? `Chapter ${activeExportForDoc.batchIndex} of ${activeExportForDoc.batchTotal} · `
                        : ''}
                      {activeExportForDoc.statusText}
                    </span>
                  </span>
                  <span className="font-mono-nums shrink-0 font-semibold text-amber-800 dark:text-amber-300">
                    {activeExportForDoc.percent}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-amber-200/70 dark:bg-slate-800">
                  <div
                    className="h-full rounded-full bg-amber-600 transition-all duration-300 dark:bg-amber-400"
                    style={{ width: `${Math.max(4, activeExportForDoc.percent)}%` }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                  <span className="truncate font-mono">{activeExportForDoc.fileName}</span>
                  <button
                    type="button"
                    onClick={() => void mp3Export.cancelExport()}
                    className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 font-medium text-slate-700 hover:bg-amber-100 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Cancel</span>
                  </button>
                </div>
              </div>
            )}

            {/* Status / Error Feedback */}
            {activeExportForDoc?.status === 'ready' && (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs font-medium text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-950/35 dark:text-emerald-200"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{activeExportForDoc.statusText}</span>
              </div>
            )}

            {activeExportForDoc?.status === 'failed' && activeExportForDoc.error && (
              <p
                role="alert"
                className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950 dark:bg-amber-950/50 dark:text-amber-200"
              >
                {activeExportForDoc.error}
              </p>
            )}

            {/* Scrollable Chapter-Wise List */}
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {exportChapters.map((chp) => {
                const saved = mp3Export.savedChapters[chp.chapterNumber];
                const isThisRunning =
                  isExportRunning &&
                  activeExportForDoc?.chapterNumber === chp.chapterNumber;
                const estMins = Math.max(1, Math.round(chp.estimatedDurationSec / 60));

                return (
                  <div
                    key={chp.chapterNumber}
                    data-testid={`chapter-mp3-row-${chp.chapterNumber}`}
                    className="flex items-center justify-between gap-2.5 rounded-xl border border-slate-200/80 bg-white px-3 py-2.5 dark:border-slate-800 dark:bg-slate-900"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                        <span className="font-mono-nums mr-1.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
                          Chp {chp.chapterNumber}
                        </span>
                        {chp.title}
                      </p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="truncate font-mono">{chp.fileName}</span>
                        <span>· ~{estMins}m</span>
                        {saved && (
                          <span className="font-medium text-emerald-700 dark:text-emerald-400">
                            · On phone ({formatFileBytes(saved.sizeBytes)})
                          </span>
                        )}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isThisRunning ? (
                        <span className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-amber-100 px-2.5 text-xs font-semibold text-amber-900 dark:bg-amber-500/20 dark:text-amber-200">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          <span className="font-mono-nums">
                            {activeExportForDoc?.percent ?? 0}%
                          </span>
                        </span>
                      ) : saved ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              void mp3Export.downloadSavedChapter(
                                activeDocument.id,
                                chp.chapterNumber
                              )
                            }
                            data-testid={`download-chp-mp3-${chp.chapterNumber}`}
                            aria-label={`Download ${chp.fileName}`}
                            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
                          >
                            <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span>Download</span>
                          </button>
                          <button
                            type="button"
                            disabled={isExportRunning}
                            onClick={() =>
                              void mp3Export.removeSavedChapter(
                                activeDocument.id,
                                chp.chapterNumber
                              )
                            }
                            aria-label={`Remove ${chp.fileName} from phone storage`}
                            title="Remove from phone storage"
                            className="flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-red-600 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={isExportRunning}
                          onClick={() =>
                            void mp3Export.exportChapter(
                              activeDocument,
                              chunks,
                              chp,
                              {
                                voice,
                                bass,
                                ambientSound: effectiveExportAmbient,
                                ambientVolume,
                              }
                            )
                          }
                          data-testid={`convert-chp-mp3-${chp.chapterNumber}`}
                          aria-label={`Convert and save ${chp.fileName}`}
                          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-950 transition-colors hover:bg-amber-100 disabled:opacity-40 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-950/70"
                        >
                          <FileAudio className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>Save .mp3</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Crystal-Clear Chapter Scanning & Preparation Banner (Prevents Breaks Between Sentences) */}
        {player.chapterPrep && (
          <div
            role="status"
            aria-live="polite"
            data-testid="chapter-prep-banner"
            className="mt-3.5 space-y-2.5 rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 dark:border-amber-500/30 dark:bg-amber-950/35"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-semibold text-slate-950 dark:text-white">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <span className="truncate">
                    Scanning &amp; preparing {player.chapterPrep.chapterTitle}…
                  </span>
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                  Reading the chapter ahead so it plays smoothly without breaks (
                  <span className="font-mono-nums">
                    {player.chapterPrep.readyCount} of {player.chapterPrep.totalCount}
                  </span>{' '}
                  ready)
                </p>
              </div>
              <span className="font-mono-nums text-xs font-semibold text-amber-800 shrink-0 dark:text-amber-300">
                {player.chapterPrep.percent}%
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-amber-200/80 dark:bg-slate-800">
              <div
                className="h-full rounded-full bg-amber-600 transition-all duration-300 dark:bg-amber-400"
                style={{ width: `${Math.max(8, player.chapterPrep.percent)}%` }}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-0.5">
              {player.chapterPrep.canStartEarly && (
                <button
                  type="button"
                  onClick={() => void player.startEarlyFromPrep()}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Start listening now</span>
                </button>
              )}
              <button
                type="button"
                onClick={player.cancelPrep}
                className="inline-flex min-h-[40px] items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-amber-100/80 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cancel</span>
              </button>
            </div>
          </div>
        )}

        {/* Clear Active Status Line (Always reassures the user when reading or briefly buffering) */}
        {!player.chapterPrep && (player.isBuffering || player.statusMessage) && (
          <div
            role="status"
            aria-live="polite"
            className="mt-3 flex items-center gap-2 border-t border-slate-100 pt-2.5 text-xs font-medium text-slate-600 dark:border-slate-800 dark:text-slate-300"
          >
            {player.isBuffering ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <span>{player.statusMessage || 'Reading text & preparing voice…'}</span>
              </>
            ) : player.isPlaying ? (
              <>
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />
                <span>Reading aloud · Tap any sentence below to jump there</span>
              </>
            ) : (
              <span>{player.statusMessage}</span>
            )}
          </div>
        )}

        {/* Collapsible Chapters Drawer (Skip Index / Jump Straight to Prologue or Any Chapter) */}
        {showChapters && hasMultipleChapters && (
          <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-800">
            <div className="mb-2.5 flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                Jump to Chapter
              </p>
              {storyStart && (
                <button
                  type="button"
                  onClick={() => {
                    setShowChapters(false);
                    void player.prepareAndPlayChapter(storyStart.chunkIndex, {
                      sentenceIndex: 0,
                    });
                  }}
                  className="text-xs font-semibold text-amber-700 hover:underline dark:text-amber-400"
                >
                  Skip to {storyStart.label}
                </button>
              )}
            </div>
            <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
              {navChapters.map((ch) => {
                const isCurrent = activeNavChapter?.index === ch.index;
                return (
                  <button
                    key={`${ch.index}-${ch.startChunkIndex}`}
                    type="button"
                    onClick={() => {
                      setShowChapters(false);
                      void player.prepareAndPlayChapter(ch.startChunkIndex, {
                        sentenceIndex: 0,
                      });
                    }}
                    className={`flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2 text-left text-sm transition-colors ${
                      isCurrent
                        ? 'bg-amber-100 font-semibold text-amber-950 dark:bg-amber-500/20 dark:text-amber-200'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <span className="truncate">{ch.title}</span>
                    {ch.isFrontMatter && (
                      <span className="shrink-0 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                        Front matter
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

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

            {/* Mild Pleasant Background Sound for Concentration */}
            <div className="border-t border-slate-100 pt-4 dark:border-slate-800/80">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-400">
                  <Sparkles className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <span>Background Focus Sound</span>
                </p>
                {ambientSound !== 'off' && (
                  <div className="flex items-center gap-1">
                    {AMBIENT_VOLUME_LEVELS.map((lvl) => {
                      const active = Math.abs(ambientVolume - lvl.value) < 0.035;
                      return (
                        <button
                          key={lvl.id}
                          type="button"
                          onClick={() => onAmbientVolumeChange(lvl.value)}
                          aria-pressed={active}
                          className={`min-h-[32px] rounded-lg px-2.5 text-[11px] font-semibold transition-colors ${
                            active
                              ? 'bg-amber-600 text-white dark:bg-amber-500 dark:text-slate-950'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                          }`}
                        >
                          {lvl.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                {AMBIENT_PRESETS.map((preset) => {
                  const active = ambientSound === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => onAmbientSoundChange(preset.id)}
                      aria-pressed={active}
                      data-testid={`ambient-${preset.id}`}
                      className={`flex min-h-[46px] flex-col items-center justify-center rounded-xl px-2 py-1.5 text-center transition-colors ${
                        active
                          ? 'bg-slate-950 text-white dark:bg-white dark:text-slate-950'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      <span className="text-xs font-semibold">{preset.label}</span>
                      <span
                        className={`text-[10px] ${
                          active
                            ? 'text-slate-300 dark:text-slate-600'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {preset.description}
                      </span>
                    </button>
                  );
                })}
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
                            void player.prepareAndPlayChapter(chunk.index, {
                              sentenceIndex: sentence.index,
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
