import type { ChunksResponse, DocumentSummary, TextChunk } from '../types/app';

export interface UploadProgressEvent {
  phase: 'uploading' | 'parsing';
  percent: number;
}

/**
 * Thrown when the remote parser endpoint is unreachable or returns an HTML/non-JSON
 * response (e.g. static preview host, expired proxy session, or offline mode),
 * allowing the caller to fall back seamlessly to on-device parsing.
 */
export class ServerParserUnavailableError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'ServerParserUnavailableError';
    this.status = status;
  }
}

export function uploadDocumentWithProgress(
  file: File,
  onProgress?: (event: UploadProgressEvent) => void
): Promise<DocumentSummary> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/documents', true);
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
      const contentType = (xhr.getResponseHeader('content-type') || '').toLowerCase();
      const rawBody = xhr.responseText || '';
      const looksLikeJson =
        contentType.includes('application/json') ||
        rawBody.trimStart().startsWith('{') ||
        rawBody.trimStart().startsWith('[');

      if (!looksLikeJson) {
        reject(
          new ServerParserUnavailableError(
            `Parser returned a non-JSON response (HTTP ${xhr.status}).`,
            xhr.status
          )
        );
        return;
      }

      try {
        const parsed = JSON.parse(rawBody) as DocumentSummary & {
          detail?: string;
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300) {
          if (!parsed || typeof parsed.id !== 'string') {
            reject(
              new ServerParserUnavailableError(
                'Parser returned an unexpected payload.',
                xhr.status
              )
            );
            return;
          }
          onProgress?.({ phase: 'parsing', percent: 100 });
          resolve(parsed);
        } else if (
          xhr.status === 404 ||
          xhr.status === 405 ||
          xhr.status === 502 ||
          xhr.status === 503 ||
          xhr.status === 504
        ) {
          reject(
            new ServerParserUnavailableError(
              parsed.detail || parsed.error || `Parser service unavailable (HTTP ${xhr.status}).`,
              xhr.status
            )
          );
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
          new ServerParserUnavailableError(
            `Parser returned a non-JSON response (HTTP ${xhr.status}).`,
            xhr.status
          )
        );
      }
    };

    xhr.onerror = () => {
      reject(
        new ServerParserUnavailableError(
          'Network error while reaching the server parser.',
          0
        )
      );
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
      `/api/documents/${encodeURIComponent(docId)}/chunks?offset=${offset}&limit=${limit}`,
      { headers: { Accept: 'application/json' } }
    );
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      throw new ServerParserUnavailableError(
        `Unexpected non-JSON response while loading book text (HTTP ${res.status}).`,
        res.status
      );
    }

    if (!res.ok) {
      let detail = `Failed to load document text (HTTP ${res.status}).`;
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
  try {
    const res = await fetch('/api/documents', {
      headers: { Accept: 'application/json' },
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !contentType.includes('application/json')) return [];
    return (await res.json()) as DocumentSummary[];
  } catch {
    return [];
  }
}

export async function deleteRemoteDocument(docId: string): Promise<void> {
  await fetch(`/api/documents/${encodeURIComponent(docId)}`, {
    method: 'DELETE',
  }).catch(() => {
    // Allow local deletion even if offline
  });
}
