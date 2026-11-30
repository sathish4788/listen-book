import React, { useEffect, useRef, useState } from 'react';
import {
  Upload,
  FileText,
  X,
  Volume2,
  Square,
  AlertCircle,
  CheckCircle2,
  ArrowRight,
  Loader2,
} from 'lucide-react';
import {
  fetchAllDocumentChunks,
  ServerParserUnavailableError,
  uploadDocumentWithProgress,
} from '../lib/api';
import { parseDocumentInBrowser } from '../lib/clientDocumentParser';
import { isDeviceSpeechSupported, previewVoiceOnDevice } from '../lib/deviceSpeech';
import type {
  BassLevel,
  DocumentSummary,
  TextChunk,
  VoiceOption,
} from '../types/app';

const MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
const ACCEPTED_EXTENSIONS = ['.pdf', '.docx'];

interface UploadScreenProps {
  selectedVoice: VoiceOption;
  selectedBass: BassLevel;
  onVoiceChange: (voice: VoiceOption) => void;
  onDocumentParsed: (
    summary: DocumentSummary,
    chunks: TextChunk[],
    options?: { skipFrontMatter?: boolean }
  ) => Promise<void>;
  onOpenPlayer: () => void;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `~${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `~${hrs}h ${rem}m` : `~${hrs}h`;
}

export const UploadScreen: React.FC<UploadScreenProps> = ({
  selectedVoice,
  selectedBass,
  onVoiceChange,
  onDocumentParsed,
  onOpenPlayer,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [isProcessing, setIsProcessing] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressStage, setProgressStage] = useState<string>('');
  const [parsedResult, setParsedResult] = useState<DocumentSummary | null>(null);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [skipFrontMatter, setSkipFrontMatter] = useState(true);

  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
      if (stopDevicePreviewRef.current) {
        stopDevicePreviewRef.current();
        stopDevicePreviewRef.current = null;
      }
    };
  }, []);

  // Stop active preview when voice changes
  useEffect(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    if (stopDevicePreviewRef.current) {
      stopDevicePreviewRef.current();
      stopDevicePreviewRef.current = null;
    }
    setPreviewPlaying(false);
  }, [selectedVoice]);

  const validateAndSelect = (file: File | undefined) => {
    setErrorMsg(null);
    setParsedResult(null);
    if (!file) return;

    const lower = file.name.toLowerCase();
    const validExt = ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!validExt) {
      setErrorMsg('Unsupported file format. Please choose a PDF (.pdf) or Word (.docx) document.');
      return;
    }

    if (file.size === 0) {
      setErrorMsg('This file is empty. Please choose a document with readable content.');
      return;
    }

    if (file.size > MAX_FILE_BYTES) {
      setErrorMsg(
        `File exceeds the 100 MB limit (${formatFileSize(file.size)} selected). Please choose a smaller document.`
      );
      return;
    }

    setSelectedFile(file);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (isProcessing) return;
    validateAndSelect(event.dataTransfer.files?.[0]);
  };

  const handleProcessClick = async () => {
    if (!selectedFile || isProcessing) return;
    setErrorMsg(null);
    setParsedResult(null);
    setIsProcessing(true);
    setProgressPercent(5);
    setProgressStage('Uploading document…');

    try {
      let summary: DocumentSummary;
      let chunks: TextChunk[];

      try {
        summary = await uploadDocumentWithProgress(selectedFile, ({ phase, percent }) => {
          setProgressPercent(percent);
          setProgressStage(
            phase === 'uploading'
              ? `Uploading ${selectedFile.name}…`
              : 'Preparing your book for reading…'
          );
        });

        setProgressStage('Scanning chapters & preparing your book…');
        chunks = await fetchAllDocumentChunks(summary.id);
      } catch (uploadErr) {
        if (uploadErr instanceof ServerParserUnavailableError) {
          setProgressPercent(12);
          setProgressStage('Scanning book directly on your device…');
          const localResult = await parseDocumentInBrowser(
            selectedFile,
            (pct, stage) => {
              setProgressPercent(pct);
              setProgressStage(stage);
            }
          );
          summary = localResult.summary;
          chunks = localResult.chunks;
        } else {
          throw uploadErr;
        }
      }

      await onDocumentParsed(summary, chunks, { skipFrontMatter });

      setParsedResult(summary);
      setSelectedFile(null);
      if (inputRef.current) inputRef.current.value = '';
      onOpenPlayer();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to open document.';
      setErrorMsg(msg);
    } finally {
      setIsProcessing(false);
      setProgressPercent(0);
      setProgressStage('');
    }
  };

  const stopDevicePreviewRef = useRef<(() => void) | null>(null);

  const stopPreviewNow = () => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
    }
    if (stopDevicePreviewRef.current) {
      stopDevicePreviewRef.current();
      stopDevicePreviewRef.current = null;
    }
    setPreviewPlaying(false);
  };

  const handlePreviewVoice = async () => {
    setPreviewError(null);
    if (previewPlaying) {
      stopPreviewNow();
      return;
    }

    setPreviewLoading(true);
    try {
      const url = `/api/tts/preview?voice=${encodeURIComponent(selectedVoice)}&bass=${encodeURIComponent(selectedBass)}`;
      let audioBlob: Blob | null = null;
      try {
        const res = await fetch(url);
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && contentType.includes('audio/')) {
          const buf = await res.arrayBuffer();
          if (buf.byteLength >= 256) {
            audioBlob = new Blob([buf], { type: 'audio/mpeg' });
          }
        }
      } catch {
        // Fall through to on-device voice preview
      }

      if (audioBlob) {
        const objUrl = URL.createObjectURL(audioBlob);
        if (previewAudioRef.current) {
          previewAudioRef.current.pause();
        }
        const audio = new Audio(objUrl);
        previewAudioRef.current = audio;

        audio.addEventListener('ended', () => {
          setPreviewPlaying(false);
          URL.revokeObjectURL(objUrl);
        });
        audio.addEventListener('pause', () => {
          setPreviewPlaying(false);
        });

        await audio.play();
        setPreviewPlaying(true);
      } else if (isDeviceSpeechSupported()) {
        setPreviewPlaying(true);
        stopDevicePreviewRef.current = previewVoiceOnDevice(selectedVoice, () => {
          stopDevicePreviewRef.current = null;
          setPreviewPlaying(false);
        });
      } else {
        throw new Error('Voice preview is currently unavailable on this browser.');
      }
    } catch (err) {
      setPreviewError(
        err instanceof Error ? err.message : 'Unable to play voice preview.'
      );
      setPreviewPlaying(false);
    } finally {
      setPreviewLoading(false);
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl dark:text-white">
          Add Document
        </h1>
        <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
          Upload a PDF or Word (.docx) document up to 100 MB and listen from top to bottom.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Dropzone & Processing Status */}
        <section className="space-y-4 lg:col-span-7">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!isProcessing) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`flex min-h-[260px] flex-col items-center justify-center rounded-2xl border-2 border-dashed p-6 text-center transition-colors sm:p-10 ${
              isDragging
                ? 'border-amber-500 bg-amber-50/60 dark:border-amber-400 dark:bg-amber-950/20'
                : 'border-slate-300 bg-white dark:border-slate-700 dark:bg-[#131C2E]'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              id="document-upload-input"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              className="sr-only"
              disabled={isProcessing}
              onChange={(e) => validateAndSelect(e.target.files?.[0])}
            />

            {isProcessing ? (
              <div className="w-full max-w-md space-y-4" role="status" aria-live="polite">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                  <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-slate-950 dark:text-white">
                    {progressStage}
                  </p>
                  <p className="mt-1 font-mono-nums text-xs text-slate-600 dark:text-slate-400">
                    {progressPercent}%
                  </p>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className="h-full rounded-full bg-amber-600 transition-all duration-200 dark:bg-amber-500"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            ) : !selectedFile ? (
              <>
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                  <Upload className="h-6 w-6" aria-hidden="true" />
                </div>
                <h2 className="mt-4 font-sans text-lg font-semibold text-slate-900 dark:text-white">
                  Drop a PDF or DOCX here
                </h2>
                <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                  Or browse files from your device (max 100 MB)
                </p>
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className="mt-6 inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-amber-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                >
                  Choose Document
                </button>
              </>
            ) : (
              <div className="w-full max-w-md space-y-5 text-left">
                <div className="flex items-start gap-3.5 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-900/70">
                  <FileText className="mt-0.5 h-6 w-6 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-slate-950 dark:text-white">
                      {selectedFile.name}
                    </p>
                    <p className="mt-0.5 font-mono-nums text-xs text-slate-600 dark:text-slate-400">
                      {selectedFile.name.toLowerCase().endsWith('.pdf') ? 'PDF' : 'DOCX'} ·{' '}
                      {formatFileSize(selectedFile.size)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      if (inputRef.current) inputRef.current.value = '';
                    }}
                    aria-label="Remove selected file"
                    className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                  >
                    <X className="h-5 w-5" aria-hidden="true" />
                  </button>
                </div>

                <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-700 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={skipFrontMatter}
                    onChange={(e) => setSkipFrontMatter(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 accent-amber-600"
                  />
                  <span>Skip index &amp; contents — start at Prologue or Chapter 1</span>
                </label>

                <button
                  type="button"
                  onClick={() => void handleProcessClick()}
                  data-testid="upload-submit-button"
                  className="inline-flex min-h-[48px] w-full items-center justify-center rounded-xl bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                >
                  Open &amp; Start Reading
                </button>
              </div>
            )}
          </div>

          {parsedResult && (
            <div
              role="status"
              aria-live="polite"
              data-testid="parsed-document-summary"
              className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-5 dark:border-emerald-900/60 dark:bg-emerald-950/30"
            >
              <div className="flex items-start gap-3">
                <CheckCircle2
                  className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700 dark:text-emerald-400"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <h2 className="font-sans text-base font-semibold text-slate-950 dark:text-white">
                    {parsedResult.title}
                  </h2>
                  <p className="mt-1 text-xs text-slate-700 dark:text-slate-300">
                    {parsedResult.author} · {formatDuration(parsedResult.durationEstSec)}
                  </p>

                  <div className="mt-4">
                    <button
                      type="button"
                      onClick={onOpenPlayer}
                      className="inline-flex min-h-[48px] items-center gap-2 rounded-xl bg-slate-950 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
                    >
                      <span>Listen Now</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMsg}</span>
            </div>
          )}
        </section>

        {/* Voice Selection & Real 5-Second Preview Panel */}
        <section
          aria-label="Narration voice"
          className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 lg:col-span-5 dark:border-slate-800 dark:bg-[#131C2E]"
        >
          <div>
            <h2 className="font-sans text-base font-semibold text-slate-950 dark:text-white">
              Narration Voice
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Choose a natural voice for reading your books aloud.
            </p>

            <div
              role="radiogroup"
              aria-label="Voice gender"
              className="mt-5 grid grid-cols-2 gap-3"
            >
              {(['female', 'male'] as const).map((voice) => {
                const active = selectedVoice === voice;
                return (
                  <button
                    key={voice}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onVoiceChange(voice)}
                    className={`flex min-h-[64px] flex-col items-start justify-center rounded-xl border px-4 py-3 text-left transition-colors ${
                      active
                        ? 'border-amber-600 bg-amber-50/80 text-slate-950 dark:border-amber-400 dark:bg-amber-500/15 dark:text-white'
                        : 'border-slate-200 bg-slate-50/70 text-slate-700 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:border-slate-600'
                    }`}
                  >
                    <span className="text-sm font-semibold capitalize">{voice}</span>
                    <span className="text-xs text-slate-600 dark:text-slate-400">
                      {voice === 'female' ? 'Warm & clear' : 'Deep & resonant'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-6 space-y-2.5">
            <button
              type="button"
              onClick={() => void handlePreviewVoice()}
              disabled={previewLoading}
              className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              {previewLoading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>Preparing Preview…</span>
                </>
              ) : previewPlaying ? (
                <>
                  <Square className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Stop Preview</span>
                </>
              ) : (
                <>
                  <Volume2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Play 5-Second Preview</span>
                </>
              )}
            </button>

            {previewError && (
              <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                {previewError}
              </p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
