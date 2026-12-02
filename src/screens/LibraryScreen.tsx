import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Plus,
  Headphones,
  FileText,
  ShieldCheck,
  Trash2,
  FileAudio,
} from 'lucide-react';
import { InstallBanner } from '../components/InstallBanner';
import { getScannedCountsMap } from '../lib/db';
import type { PWAInstallState } from '../hooks/usePWAInstall';
import type { BassLevel, DocumentSummary, VoiceOption } from '../types/app';

interface LibraryScreenProps {
  pwa: PWAInstallState;
  documents: DocumentSummary[];
  voice: VoiceOption;
  bass: BassLevel;
  activeDocumentId: string | null;
  activeScannedCount: number;
  onAddDocument: () => void;
  onOpenPlayer: (docId: string) => void;
  onOpenMp3Export: (docId: string) => void;
  onDeleteDocument: (docId: string) => void;
}

function formatDuration(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export const LibraryScreen: React.FC<LibraryScreenProps> = ({
  pwa,
  documents,
  voice,
  bass,
  activeDocumentId,
  activeScannedCount,
  onAddDocument,
  onOpenPlayer,
  onOpenMp3Export,
  onDeleteDocument,
}) => {
  const [scannedCounts, setScannedCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    let cancelled = false;
    const ids = documents.map((d) => d.id);
    if (ids.length === 0) {
      setScannedCounts({});
      return;
    }
    void getScannedCountsMap(ids, voice, bass).then((map) => {
      if (!cancelled) setScannedCounts(map);
    });
    return () => {
      cancelled = true;
    };
  }, [documents, voice, bass, activeScannedCount]);

  return (
    <div className="space-y-8">
      {/* Install UX Banner or Already Installed Badge */}
      <InstallBanner pwa={pwa} variant="home" />

      {/* Page Heading */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl dark:text-white">
            Your Library
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
            PDF &amp; Word (.docx) documents · Warm studio voice · Automatic 5-second resume
          </p>
        </div>

        <button
          type="button"
          onClick={onAddDocument}
          className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] whitespace-nowrap shrink-0 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
        >
          <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Add Document</span>
        </button>
      </div>

      {/* Library Content */}
      {documents.length === 0 ? (
        <div className="grid gap-6 lg:grid-cols-12">
          <section
            aria-label="Empty library"
            className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 lg:col-span-7 dark:border-slate-800 dark:bg-[#131C2E]"
          >
            <div>
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                <BookOpen className="h-6 w-6" aria-hidden="true" />
              </div>
              <h2 className="mt-5 text-2xl font-semibold text-slate-950 dark:text-white">
                Turn any document into a private audiobook
              </h2>
              <p className="mt-2.5 max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-300">
                Upload a PDF or Word document up to 100 MB. ListenBook strips running headers, fixes hyphenation, detects chapters, and prepares smooth sentence-by-sentence audio for screen-locked listening.
              </p>
            </div>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onAddDocument}
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-slate-950 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-slate-800 active:scale-[0.98] whitespace-nowrap dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
              >
                <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Upload Your First Document</span>
              </button>
            </div>
          </section>

          <aside className="flex flex-col justify-between gap-5 rounded-2xl border border-slate-200 bg-slate-100/70 p-6 sm:p-8 lg:col-span-5 dark:border-slate-800 dark:bg-[#0F172A]">
            <h2 className="font-sans text-sm font-semibold tracking-wide text-slate-900 dark:text-slate-100">
              Built for Long-Form Listening
            </h2>

            <dl className="space-y-5">
              <div className="flex gap-3.5">
                <FileText className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <div>
                  <dt className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Clean Reading Order
                  </dt>
                  <dd className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Extracts PDF and DOCX text with automatic header, footer, page number removal, and OCR fallback.
                  </dd>
                </div>
              </div>

              <div className="flex gap-3.5">
                <Headphones className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <div>
                  <dt className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Lock-Screen &amp; Headphone Controls
                  </dt>
                  <dd className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Single persistent audio element with Media Session metadata, 15s skip, and pitch-preserved speed up to 2x.
                  </dd>
                </div>
              </div>

              <div className="flex gap-3.5">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <div>
                  <dt className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Offline Shell &amp; Instant Resume
                  </dt>
                  <dd className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Workbox service worker caches the app shell while IndexedDB saves your exact chunk and timestamp every 5 seconds.
                  </dd>
                </div>
              </div>
            </dl>
          </aside>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {documents.map((doc) => {
            const readPct =
              doc.chunkCount > 0
                ? Math.min(100, Math.round((doc.lastChunkIndex / doc.chunkCount) * 100))
                : 0;
            const savedCount =
              doc.id === activeDocumentId
                ? Math.max(activeScannedCount, scannedCounts[doc.id] ?? 0)
                : scannedCounts[doc.id] ?? 0;
            const scannedPct =
              doc.chunkCount > 0
                ? Math.min(100, Math.round((savedCount / doc.chunkCount) * 100))
                : 0;
            const hasStarted = doc.lastChunkIndex > 0 || doc.lastPositionSec > 0;
            return (
              <article
                key={doc.id}
                data-testid={`library-card-${doc.id}`}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#131C2E]"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="line-clamp-2 text-lg font-semibold text-slate-950 dark:text-white">
                      {doc.title}
                    </h2>
                    <button
                      type="button"
                      onClick={() => onDeleteDocument(doc.id)}
                      aria-label={`Remove ${doc.title}`}
                      className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-slate-100 hover:text-red-600 dark:hover:bg-slate-800 dark:hover:text-red-400"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                    {doc.author} · {formatDuration(doc.durationEstSec)}
                  </p>
                </div>

                <div className="mt-5 space-y-3">
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-600 dark:bg-amber-500" aria-hidden="true" />
                        <span>Read <strong className="font-mono-nums text-slate-900 dark:text-slate-100">{readPct}%</strong></span>
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" aria-hidden="true" />
                        <span>Scanned <strong className="font-mono-nums text-slate-900 dark:text-slate-100">{scannedPct}%</strong></span>
                      </span>
                    </div>
                    <div className="relative mt-1.5 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className="absolute inset-y-0 left-0 rounded-full bg-emerald-400/80 dark:bg-emerald-500/50"
                        style={{ width: `${scannedPct}%` }}
                      />
                      <div
                        className="absolute inset-y-0 left-0 rounded-full bg-amber-600 dark:bg-amber-500"
                        style={{ width: `${readPct}%` }}
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenPlayer(doc.id)}
                      className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                    >
                      {hasStarted ? 'Resume' : 'Listen'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenMp3Export(doc.id)}
                      aria-label={`Download chapter MP3 files for ${doc.title}`}
                      title="Download chapter-wise .mp3 files"
                      className="inline-flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:border-amber-300 hover:bg-amber-50/70 hover:text-amber-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-amber-500/40 dark:hover:bg-amber-950/30 dark:hover:text-amber-200"
                    >
                      <FileAudio className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>MP3</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
