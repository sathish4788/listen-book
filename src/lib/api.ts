import type { ChunksResponse, DocumentSummary, TextChunk } from '../types/app';

export interface UploadProgressEvent {
  phase: 'uploading' | 'parsing';
  percent: number;
}

export function uploadDocumentWithProgress(
  file: File,
  onProgress?: (event: UploadProgressEvent) => void
): Promise<DocumentSummary> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/documents', true);
    xhr.setRequestHeader('Accept', 'application/json');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        const pct = Math.min(85, Math.round((ev.loaded / ev.total) * 85));
        onProgress({ phase: 'uploading', percent: pct });
      }
    };

    xhr.upload.onload = () => {
      onProgress?.({ phase: 'parsing', percent: 90 });
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText) as DocumentSummary & {
          detail?: string;
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.({ phase: 'parsing', percent: 100 });
          resolve(parsed);
        } else {
          reject(
            new Error(
              parsed.detail ||
                parsed.error ||
                `Document upload failed (HTTP ${xhr.status}).`
            )
          );
        }
      } catch {
        reject(
          new Error(
            `Parser returned a non-JSON response (HTTP ${xhr.status}). Please reload the page and try again.`
          )
        );
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error while uploading document. Please check your connection.'));
    };

    const formData = new FormData();
    formData.append('file', file, file.name);
    xhr.send(formData);
  });
}

export async function fetchAllDocumentChunks(docId: string): Promise<TextChunk[]> {
  const allChunks: TextChunk[] = [];
  let offset = 0;
  const limit = 500;

  while (true) {
    const res = await fetch(
      `/documents/${encodeURIComponent(docId)}/chunks?offset=${offset}&limit=${limit}`
    );
    if (!res.ok) {
      let detail = `Failed to load document chunks (HTTP ${res.status}).`;
      try {
        const err = (await res.json()) as { detail?: string };
        if (err.detail) detail = err.detail;
      } catch {
        // Ignore non-JSON body
      }
      throw new Error(detail);
    }

    const page = (await res.json()) as ChunksResponse;
    allChunks.push(...page.chunks);

    if (allChunks.length >= page.totalChunks || page.chunks.length === 0) {
      break;
    }
    offset += page.chunks.length;
  }

  return allChunks;
}

export async function fetchRemoteDocuments(): Promise<DocumentSummary[]> {
  const res = await fetch('/documents');
  if (!res.ok) return [];
  return (await res.json()) as DocumentSummary[];
}

export async function deleteRemoteDocument(docId: string): Promise<void> {
  await fetch(`/documents/${encodeURIComponent(docId)}`, {
    method: 'DELETE',
  }).catch(() => {
    // Allow local deletion even if offline
  });
}
