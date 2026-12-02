import { useCallback, useEffect, useRef, useState } from 'react';
import { generateChapterMp3OnDevice } from '../lib/browserMp3Generator';
import type { ExportableChapter } from '../lib/bookNavigation';
import {
  deleteSavedChapterMp3,
  getSavedAudioBlob,
  getSavedChapterMp3Metas,
  getSavedChapterMp3Record,
  saveChapterMp3ToPhone,
} from '../lib/db';
import { stitchMp3Blobs } from '../lib/mp3Stitcher';
import type {
  AmbientSoundPreset,
  BassLevel,
  DocumentSummary,
  SavedChapterMp3Meta,
  TextChunk,
  VoiceOption,
} from '../types/app';

export type ChapterExportPhase =
  | 'starting'
  | 'loading_voice'
  | 'synthesizing'
  | 'merging'
  | 'saving'
  | 'ready'
  | 'failed';

export interface ActiveChapterMp3Export {
  docId: string;
  docTitle: string;
  chapterNumber: number;
  chapterTitle: string;
  fileName: string;
  mode: 'server' | 'device';
  status: ChapterExportPhase;
  percent: number;
  statusText: string;
  batchIndex: number | null;
  batchTotal: number | null;
  error: string | null;
}

export interface ChapterExportOptions {
  voice: VoiceOption;
  bass: BassLevel;
  ambientSound: AmbientSoundPreset;
  ambientVolume: number;
}

export interface BookMp3ExportController {
  exportState: ActiveChapterMp3Export | null;
  savedChapters: Record<number, SavedChapterMp3Meta>;
  savedTotalBytes: number;
  savedCount: number;
  exportChapter: (
    doc: DocumentSummary,
    chunks: TextChunk[],
    chapter: ExportableChapter,
    options: ChapterExportOptions
  ) => Promise<void>;
  exportAllChapters: (
    doc: DocumentSummary,
    chunks: TextChunk[],
    chapters: ExportableChapter[],
    options: ChapterExportOptions
  ) => Promise<void>;
  downloadSavedChapter: (docId: string, chapterNumber: number) => Promise<boolean>;
  removeSavedChapter: (docId: string, chapterNumber: number) => Promise<void>;
  cancelExport: () => Promise<void>;
  dismissExport: () => void;
}

interface ServerExportSnapshot {
  jobId: string;
  status: 'synthesizing' | 'merging' | 'ready' | 'failed' | 'cancelled';
  completed: number;
  total: number;
  percent: number;
  fileName: string;
  fileSizeBytes: number;
  error?: string;
}

function isSpeakable(text: string): boolean {
  return /[A-Za-z0-9\p{L}\p{N}]/u.test(text);
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 15_000);
}

export function useBookMp3Export(
  activeDocumentId: string | null
): BookMp3ExportController {
  const [exportState, setExportState] = useState<ActiveChapterMp3Export | null>(null);
  const [savedChapters, setSavedChapters] = useState<
    Record<number, SavedChapterMp3Meta>
  >({});

  const runTokenRef = useRef(0);
  const activeJobIdRef = useRef<string | null>(null);

  const refreshSavedChapters = useCallback(async (docId: string | null) => {
    if (!docId) {
      setSavedChapters({});
      return;
    }
    const list = await getSavedChapterMp3Metas(docId);
    const map: Record<number, SavedChapterMp3Meta> = {};
    for (const item of list) {
      map[item.chapterNumber] = item;
    }
    setSavedChapters(map);
  }, []);

  useEffect(() => {
    void refreshSavedChapters(activeDocumentId);
  }, [activeDocumentId, refreshSavedChapters]);

  const cancelExport = useCallback(async () => {
    runTokenRef.current += 1;
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    setExportState(null);

    if (jobId) {
      await fetch(`/api/export/mp3/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
  }, []);

  const dismissExport = useCallback(() => {
    if (
      exportState &&
      exportState.status !== 'ready' &&
      exportState.status !== 'failed'
    ) {
      void cancelExport();
      return;
    }
    activeJobIdRef.current = null;
    setExportState(null);
  }, [cancelExport, exportState]);

  /**
   * Internal single-chapter pipeline:
   * 1. Tries live server `/api/export/mp3` when reachable, then stores the resulting MP3 in Phone Storage (IndexedDB).
   * 2. If running offline or inside an installed mobile PWA / static share URL (HTTP 200 HTML),
   *    stitches cached chapter chunks if available, or generates the MP3 100% on-device using Kokoro WASM + LAME!
   */
  const convertSingleChapter = useCallback(
    async (
      token: number,
      doc: DocumentSummary,
      chunks: TextChunk[],
      chapter: ExportableChapter,
      options: ChapterExportOptions,
      batchMeta: { index: number | null; total: number | null; autoDownload: boolean }
    ): Promise<SavedChapterMp3Meta | null> => {
      const slice = chunks
        .slice(chapter.startChunkIndex, chapter.endChunkIndex + 1)
        .filter((ch) => isSpeakable(ch.text));

      if (slice.length === 0) {
        throw new Error(`No readable text found in ${chapter.title}.`);
      }

      const updateState = (
        patch: Partial<ActiveChapterMp3Export> & { status: ChapterExportPhase }
      ) => {
        if (token !== runTokenRef.current) return;
        setExportState((prev) => ({
          docId: doc.id,
          docTitle: doc.title,
          chapterNumber: chapter.chapterNumber,
          chapterTitle: chapter.title,
          fileName: chapter.fileName,
          mode: patch.mode ?? prev?.mode ?? 'server',
          status: patch.status,
          percent: patch.percent ?? prev?.percent ?? 2,
          statusText: patch.statusText ?? prev?.statusText ?? 'Preparing chapter…',
          batchIndex: batchMeta.index,
          batchTotal: batchMeta.total,
          error: patch.error ?? null,
        }));
      };

      updateState({
        mode: 'server',
        status: 'starting',
        percent: 2,
        statusText: `Preparing Chp ${chapter.chapterNumber}…`,
      });

      let mp3Blob: Blob | null = null;
      let serverUnavailable = typeof navigator !== 'undefined' && !navigator.onLine;

      // Step 1: Try live server export (fast FFmpeg mixing + cached studio TTS)
      if (!serverUnavailable) {
        try {
          const startRes = await fetch('/api/export/mp3', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              title: `Chp ${chapter.chapterNumber} - ${chapter.title}`,
              author: doc.author,
              album: doc.title,
              fileName: chapter.fileName,
              voice: options.voice,
              bass: options.bass,
              ambientSound: options.ambientSound,
              ambientVolume: options.ambientVolume,
              chunks: slice.map((c) => c.text.trim()),
            }),
          });

          const contentType = (startRes.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('application/json')) {
            serverUnavailable = true;
          } else if (!startRes.ok) {
            if (
              startRes.status === 404 ||
              startRes.status === 405 ||
              startRes.status === 502 ||
              startRes.status === 503
            ) {
              serverUnavailable = true;
            } else {
              const errBody = (await startRes.json().catch(() => ({}))) as {
                detail?: string;
              };
              throw new Error(
                errBody.detail || `Could not start chapter export (HTTP ${startRes.status}).`
              );
            }
          } else {
            const initial = (await startRes.json()) as ServerExportSnapshot;
            if (token !== runTokenRef.current) return null;
            activeJobIdRef.current = initial.jobId;

            updateState({
              mode: 'server',
              status: 'synthesizing',
              percent: Math.max(4, initial.percent),
              statusText: `Converting Chp ${chapter.chapterNumber} (${initial.completed} of ${initial.total})…`,
            });

            while (token === runTokenRef.current) {
              await new Promise((r) => setTimeout(r, 650));
              if (token !== runTokenRef.current) return null;

              const statusRes = await fetch(
                `/api/export/mp3/${encodeURIComponent(initial.jobId)}/status`,
                { headers: { Accept: 'application/json' }, cache: 'no-store' }
              );
              const statusType = (
                statusRes.headers.get('content-type') || ''
              ).toLowerCase();

              if (!statusRes.ok || !statusType.includes('application/json')) {
                serverUnavailable = true;
                activeJobIdRef.current = null;
                break;
              }

              const snap = (await statusRes.json()) as ServerExportSnapshot;
              if (token !== runTokenRef.current) return null;

              if (snap.status === 'cancelled') return null;
              if (snap.status === 'failed') {
                serverUnavailable = true;
                activeJobIdRef.current = null;
                break;
              }

              if (snap.status === 'ready') {
                updateState({
                  mode: 'server',
                  status: 'saving',
                  percent: 98,
                  statusText: 'Saving .mp3 to phone storage…',
                });

                const dlRes = await fetch(
                  `/api/export/mp3/${encodeURIComponent(snap.jobId)}/download`,
                  { cache: 'no-store' }
                );
                const dlType = (dlRes.headers.get('content-type') || '').toLowerCase();
                if (!dlRes.ok || dlType.includes('text/html')) {
                  serverUnavailable = true;
                  activeJobIdRef.current = null;
                  break;
                }
                const fetchedBlob = await dlRes.blob();
                activeJobIdRef.current = null;
                if (token !== runTokenRef.current) return null;

                if (fetchedBlob.size >= 256) {
                  mp3Blob = new Blob([fetchedBlob], { type: 'audio/mpeg' });
                } else {
                  serverUnavailable = true;
                }
                break;
              }

              updateState({
                mode: 'server',
                status: snap.status === 'merging' ? 'merging' : 'synthesizing',
                percent: Math.max(4, Math.min(96, snap.percent)),
                statusText:
                  snap.status === 'merging'
                    ? options.ambientSound !== 'off'
                      ? 'Mixing mild focus sound & packaging .mp3…'
                      : 'Packaging chapter .mp3…'
                    : `Converting Chp ${chapter.chapterNumber} (${snap.completed} of ${snap.total})…`,
              });
            }
          }
        } catch (err) {
          if (token !== runTokenRef.current) return null;
          if (err instanceof TypeError) {
            serverUnavailable = true;
          } else {
            // Fall back to on-device conversion instead of blocking mobile PWA users
            serverUnavailable = true;
          }
        }
      }

      // Step 2: Installed Mobile PWA / Offline Phone Storage Pipeline (NO main server required!)
      if (!mp3Blob && serverUnavailable && token === runTokenRef.current) {
        // Fast path: if voice-only and all chapter chunks were already scanned into IndexedDB, stitch instantly
        if (options.ambientSound === 'off') {
          const cachedBlobs: Blob[] = [];
          for (let i = 0; i < slice.length; i++) {
            const b = await getSavedAudioBlob(
              doc.id,
              slice[i].index,
              options.voice,
              options.bass
            );
            if (!b) break;
            cachedBlobs.push(b);
          }

          if (cachedBlobs.length === slice.length && cachedBlobs.length > 0) {
            updateState({
              mode: 'device',
              status: 'merging',
              percent: 92,
              statusText: 'Combining saved chapter audio on phone…',
            });
            mp3Blob = await stitchMp3Blobs(cachedBlobs);
          }
        }

        // Full on-phone synthesis + optional ambient focus mix + LAME MP3 encoder
        if (!mp3Blob && token === runTokenRef.current) {
          updateState({
            mode: 'device',
            status: 'loading_voice',
            percent: 4,
            statusText: 'Starting on-phone MP3 studio…',
          });

          mp3Blob = await generateChapterMp3OnDevice({
            passages: slice.map((c) => c.text.trim()),
            chapterTitle: chapter.title,
            bookTitle: doc.title,
            author: doc.author,
            chapterNumber: chapter.chapterNumber,
            voice: options.voice,
            bass: options.bass,
            ambientSound: options.ambientSound,
            ambientVolume: options.ambientVolume,
            isCancelled: () => token !== runTokenRef.current,
            onProgress: (p) => {
              if (token !== runTokenRef.current) return;
              updateState({
                mode: 'device',
                status:
                  p.phase === 'loading_voice'
                    ? 'loading_voice'
                    : p.phase === 'encoding'
                    ? 'merging'
                    : 'synthesizing',
                percent: p.percent,
                statusText: p.statusText,
              });
            },
          });
        }
      }

      if (!mp3Blob || token !== runTokenRef.current) return null;

      updateState({
        status: 'saving',
        percent: 99,
        statusText: `Saving ${chapter.fileName} to phone storage…`,
      });

      const savedMeta = await saveChapterMp3ToPhone({
        docId: doc.id,
        chapterNumber: chapter.chapterNumber,
        chapterTitle: chapter.title,
        fileName: chapter.fileName,
        voice: options.voice,
        bass: options.bass,
        ambientSound: options.ambientSound,
        blob: mp3Blob,
      });

      if (token !== runTokenRef.current) return null;

      setSavedChapters((prev) => ({
        ...prev,
        [chapter.chapterNumber]: savedMeta,
      }));

      if (batchMeta.autoDownload) {
        triggerBlobDownload(mp3Blob, chapter.fileName);
      }

      return savedMeta;
    },
    []
  );

  const exportChapter = useCallback(
    async (
      doc: DocumentSummary,
      chunks: TextChunk[],
      chapter: ExportableChapter,
      options: ChapterExportOptions
    ) => {
      const prevJobId = activeJobIdRef.current;
      if (prevJobId) {
        activeJobIdRef.current = null;
        void fetch(`/api/export/mp3/${encodeURIComponent(prevJobId)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }

      const token = ++runTokenRef.current;
      try {
        const meta = await convertSingleChapter(token, doc, chunks, chapter, options, {
          index: null,
          total: null,
          autoDownload: true,
        });
        if (!meta || token !== runTokenRef.current) return;

        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          chapterNumber: chapter.chapterNumber,
          chapterTitle: chapter.title,
          fileName: chapter.fileName,
          mode: 'device',
          status: 'ready',
          percent: 100,
          statusText: `${chapter.fileName} saved on phone & downloaded`,
          batchIndex: null,
          batchTotal: null,
          error: null,
        });
      } catch (err) {
        if (token !== runTokenRef.current) return;
        const msg =
          err instanceof Error && err.message !== 'Cancelled'
            ? err.message
            : 'Unable to create this chapter MP3 right now.';
        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          chapterNumber: chapter.chapterNumber,
          chapterTitle: chapter.title,
          fileName: chapter.fileName,
          mode: 'device',
          status: 'failed',
          percent: 0,
          statusText: 'Conversion stopped',
          batchIndex: null,
          batchTotal: null,
          error: msg,
        });
      }
    },
    [convertSingleChapter]
  );

  const exportAllChapters = useCallback(
    async (
      doc: DocumentSummary,
      chunks: TextChunk[],
      chapters: ExportableChapter[],
      options: ChapterExportOptions
    ) => {
      const pending = chapters.filter((ch) => !savedChapters[ch.chapterNumber]);
      const queue = pending.length > 0 ? pending : chapters;
      if (queue.length === 0) return;

      const prevJobId = activeJobIdRef.current;
      if (prevJobId) {
        activeJobIdRef.current = null;
        void fetch(`/api/export/mp3/${encodeURIComponent(prevJobId)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }

      const token = ++runTokenRef.current;
      let completedChapters = 0;

      try {
        for (let i = 0; i < queue.length; i++) {
          if (token !== runTokenRef.current) return;
          const chapter = queue[i];
          const meta = await convertSingleChapter(token, doc, chunks, chapter, options, {
            index: i + 1,
            total: queue.length,
            autoDownload: false,
          });
          if (!meta || token !== runTokenRef.current) return;
          completedChapters += 1;
        }

        if (token !== runTokenRef.current) return;
        const lastChp = queue[queue.length - 1];
        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          chapterNumber: lastChp.chapterNumber,
          chapterTitle: lastChp.title,
          fileName: lastChp.fileName,
          mode: 'device',
          status: 'ready',
          percent: 100,
          statusText: `${completedChapters} chapter${
            completedChapters === 1 ? '' : 's'
          } saved to phone storage — tap any chapter to download .mp3`,
          batchIndex: queue.length,
          batchTotal: queue.length,
          error: null,
        });
      } catch (err) {
        if (token !== runTokenRef.current) return;
        const msg =
          err instanceof Error && err.message !== 'Cancelled'
            ? err.message
            : 'Chapter conversion paused before finishing.';
        const currentChp = queue[Math.min(completedChapters, queue.length - 1)];
        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          chapterNumber: currentChp.chapterNumber,
          chapterTitle: currentChp.title,
          fileName: currentChp.fileName,
          mode: 'device',
          status: 'failed',
          percent: 0,
          statusText: 'Conversion paused',
          batchIndex: completedChapters + 1,
          batchTotal: queue.length,
          error: msg,
        });
      }
    },
    [convertSingleChapter, savedChapters]
  );

  const downloadSavedChapter = useCallback(
    async (docId: string, chapterNumber: number): Promise<boolean> => {
      const rec = await getSavedChapterMp3Record(docId, chapterNumber);
      if (!rec) return false;
      triggerBlobDownload(rec.blob, rec.fileName);
      return true;
    },
    []
  );

  const removeSavedChapter = useCallback(
    async (docId: string, chapterNumber: number): Promise<void> => {
      await deleteSavedChapterMp3(docId, chapterNumber);
      setSavedChapters((prev) => {
        const next = { ...prev };
        delete next[chapterNumber];
        return next;
      });
    },
    []
  );

  useEffect(() => {
    return () => {
      runTokenRef.current += 1;
    };
  }, []);

  const savedValues = Object.values(savedChapters);
  const savedTotalBytes = savedValues.reduce((sum, m) => sum + m.sizeBytes, 0);
  const savedCount = savedValues.length;

  return {
    exportState,
    savedChapters,
    savedTotalBytes,
    savedCount,
    exportChapter,
    exportAllChapters,
    downloadSavedChapter,
    removeSavedChapter,
    cancelExport,
    dismissExport,
  };
}
