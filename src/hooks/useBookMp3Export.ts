import { useCallback, useEffect, useRef, useState } from 'react';
import { findStoryStartTarget } from '../lib/bookNavigation';
import { getSavedAudioBlob } from '../lib/db';
import { sanitizeClientMp3Filename, stitchMp3Blobs } from '../lib/mp3Stitcher';
import type {
  BassLevel,
  DocumentSummary,
  TextChunk,
  VoiceOption,
} from '../types/app';

export type BookMp3ExportPhase =
  | 'idle'
  | 'starting'
  | 'synthesizing'
  | 'merging'
  | 'ready'
  | 'failed';

export interface ActiveMp3Export {
  docId: string;
  docTitle: string;
  jobId: string | null;
  status: BookMp3ExportPhase;
  completed: number;
  total: number;
  percent: number;
  fileName: string;
  fileSizeBytes: number;
  downloadUrl: string | null;
  isBlobUrl: boolean;
  error: string | null;
}

export interface BookMp3ExportController {
  exportState: ActiveMp3Export | null;
  startExport: (
    doc: DocumentSummary,
    chunks: TextChunk[],
    options: {
      voice: VoiceOption;
      bass: BassLevel;
      skipFrontMatter?: boolean;
    }
  ) => Promise<void>;
  cancelExport: () => Promise<void>;
  dismissExport: () => void;
  triggerDownload: () => void;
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

function downloadFileFromUrl(url: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export function useBookMp3Export(): BookMp3ExportController {
  const [exportState, setExportState] = useState<ActiveMp3Export | null>(null);
  const runTokenRef = useRef(0);
  const activeJobIdRef = useRef<string | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);

  const revokeBlobIfAny = useCallback(() => {
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
  }, []);

  const cancelExport = useCallback(async () => {
    runTokenRef.current += 1;
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    revokeBlobIfAny();
    setExportState(null);

    if (jobId) {
      await fetch(`/api/export/mp3/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
  }, [revokeBlobIfAny]);

  const dismissExport = useCallback(() => {
    if (
      exportState &&
      (exportState.status === 'starting' ||
        exportState.status === 'synthesizing' ||
        exportState.status === 'merging')
    ) {
      void cancelExport();
      return;
    }
    activeJobIdRef.current = null;
    revokeBlobIfAny();
    setExportState(null);
  }, [cancelExport, exportState, revokeBlobIfAny]);

  const triggerDownload = useCallback(() => {
    if (exportState?.downloadUrl && exportState.fileName) {
      downloadFileFromUrl(exportState.downloadUrl, exportState.fileName);
    }
  }, [exportState]);

  const startExport = useCallback(
    async (
      doc: DocumentSummary,
      chunks: TextChunk[],
      options: {
        voice: VoiceOption;
        bass: BassLevel;
        skipFrontMatter?: boolean;
      }
    ) => {
      if (!doc || chunks.length === 0) return;

      // Cancel any previous export cleanly
      const prevJobId = activeJobIdRef.current;
      if (prevJobId) {
        activeJobIdRef.current = null;
        void fetch(`/api/export/mp3/${encodeURIComponent(prevJobId)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
      revokeBlobIfAny();

      const token = ++runTokenRef.current;
      let startIdx = 0;
      if (options.skipFrontMatter) {
        const storyStart = findStoryStartTarget(chunks, doc.chapters);
        if (storyStart && storyStart.chunkIndex > 0) {
          startIdx = storyStart.chunkIndex;
        }
      }

      const targetChunks = chunks
        .slice(startIdx)
        .filter((ch) => isSpeakable(ch.text));

      if (targetChunks.length === 0) {
        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          jobId: null,
          status: 'failed',
          completed: 0,
          total: 0,
          percent: 0,
          fileName: sanitizeClientMp3Filename(doc.title),
          fileSizeBytes: 0,
          downloadUrl: null,
          isBlobUrl: false,
          error: 'No readable passages found in this book.',
        });
        return;
      }

      const fallbackFileName = sanitizeClientMp3Filename(doc.title);

      setExportState({
        docId: doc.id,
        docTitle: doc.title,
        jobId: null,
        status: 'starting',
        completed: 0,
        total: targetChunks.length,
        percent: 2,
        fileName: fallbackFileName,
        fileSizeBytes: 0,
        downloadUrl: null,
        isBlobUrl: false,
        error: null,
      });

      // 1. Try server-side full-book MP3 conversion & FFmpeg stitching (highest quality + ID3 tags)
      let serverUnavailable = false;
      try {
        const startRes = await fetch('/api/export/mp3', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            title: doc.title,
            author: doc.author,
            voice: options.voice,
            bass: options.bass,
            chunks: targetChunks.map((ch) => ch.text.trim()),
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
              errBody.detail || `Could not start MP3 conversion (HTTP ${startRes.status}).`
            );
          }
        } else {
          const initial = (await startRes.json()) as ServerExportSnapshot;
          if (token !== runTokenRef.current) return;
          activeJobIdRef.current = initial.jobId;

          setExportState({
            docId: doc.id,
            docTitle: doc.title,
            jobId: initial.jobId,
            status: 'synthesizing',
            completed: initial.completed,
            total: initial.total,
            percent: Math.max(2, initial.percent),
            fileName: initial.fileName || fallbackFileName,
            fileSizeBytes: 0,
            downloadUrl: null,
            isBlobUrl: false,
            error: null,
          });

          // Poll conversion progress cleanly without long-running request timeouts
          while (token === runTokenRef.current) {
            await new Promise((r) => setTimeout(r, 750));
            if (token !== runTokenRef.current) return;

            const statusRes = await fetch(
              `/api/export/mp3/${encodeURIComponent(initial.jobId)}/status`,
              {
                headers: { Accept: 'application/json' },
                cache: 'no-store',
              }
            );
            const statusType = (
              statusRes.headers.get('content-type') || ''
            ).toLowerCase();
            if (!statusRes.ok || !statusType.includes('application/json')) {
              throw new Error('Lost connection to the MP3 converter. Please try again.');
            }

            const snap = (await statusRes.json()) as ServerExportSnapshot;
            if (token !== runTokenRef.current) return;

            if (snap.status === 'cancelled') {
              setExportState(null);
              return;
            }

            if (snap.status === 'failed') {
              throw new Error(snap.error || 'MP3 conversion failed.');
            }

            if (snap.status === 'ready') {
              const dlUrl = `/api/export/mp3/${encodeURIComponent(snap.jobId)}/download`;
              const finalName = snap.fileName || fallbackFileName;
              setExportState({
                docId: doc.id,
                docTitle: doc.title,
                jobId: snap.jobId,
                status: 'ready',
                completed: snap.total,
                total: snap.total,
                percent: 100,
                fileName: finalName,
                fileSizeBytes: snap.fileSizeBytes,
                downloadUrl: dlUrl,
                isBlobUrl: false,
                error: null,
              });
              downloadFileFromUrl(dlUrl, finalName);
              return;
            }

            setExportState({
              docId: doc.id,
              docTitle: doc.title,
              jobId: snap.jobId,
              status: snap.status,
              completed: snap.completed,
              total: snap.total,
              percent: Math.max(2, snap.percent),
              fileName: snap.fileName || fallbackFileName,
              fileSizeBytes: snap.fileSizeBytes,
              downloadUrl: null,
              isBlobUrl: false,
              error: null,
            });
          }
          return;
        }
      } catch (err) {
        if (token !== runTokenRef.current) return;
        if (err instanceof TypeError) {
          serverUnavailable = true;
        } else {
          setExportState({
            docId: doc.id,
            docTitle: doc.title,
            jobId: null,
            status: 'failed',
            completed: 0,
            total: targetChunks.length,
            percent: 0,
            fileName: fallbackFileName,
            fileSizeBytes: 0,
            downloadUrl: null,
            isBlobUrl: false,
            error:
              err instanceof Error
                ? err.message
                : 'Unable to convert book to MP3 right now.',
          });
          return;
        }
      }

      // 2. Fallback: If server export is unreachable, check if passages are already saved in IndexedDB
      if (serverUnavailable && token === runTokenRef.current) {
        const savedBlobs: Blob[] = [];
        for (let i = 0; i < targetChunks.length; i++) {
          const blob = await getSavedAudioBlob(
            doc.id,
            targetChunks[i].index,
            options.voice,
            options.bass
          );
          if (!blob) break;
          savedBlobs.push(blob);
        }

        if (savedBlobs.length === targetChunks.length && savedBlobs.length > 0) {
          setExportState({
            docId: doc.id,
            docTitle: doc.title,
            jobId: null,
            status: 'merging',
            completed: targetChunks.length,
            total: targetChunks.length,
            percent: 95,
            fileName: fallbackFileName,
            fileSizeBytes: 0,
            downloadUrl: null,
            isBlobUrl: true,
            error: null,
          });

          const mergedBlob = await stitchMp3Blobs(savedBlobs);
          if (token !== runTokenRef.current) return;
          const blobUrl = URL.createObjectURL(mergedBlob);
          activeBlobUrlRef.current = blobUrl;

          setExportState({
            docId: doc.id,
            docTitle: doc.title,
            jobId: null,
            status: 'ready',
            completed: targetChunks.length,
            total: targetChunks.length,
            percent: 100,
            fileName: fallbackFileName,
            fileSizeBytes: mergedBlob.size,
            downloadUrl: blobUrl,
            isBlobUrl: true,
            error: null,
          });
          downloadFileFromUrl(blobUrl, fallbackFileName);
          return;
        }

        setExportState({
          docId: doc.id,
          docTitle: doc.title,
          jobId: null,
          status: 'failed',
          completed: 0,
          total: targetChunks.length,
          percent: 0,
          fileName: fallbackFileName,
          fileSizeBytes: 0,
          downloadUrl: null,
          isBlobUrl: false,
          error:
            'Full-book MP3 export requires the live ListenBook server (open the live app URL while online to build & download the .mp3 file).',
        });
      }
    },
    [revokeBlobIfAny]
  );

  useEffect(() => {
    return () => {
      runTokenRef.current += 1;
      revokeBlobIfAny();
    };
  }, [revokeBlobIfAny]);

  return {
    exportState,
    startExport,
    cancelExport,
    dismissExport,
    triggerDownload,
  };
}
