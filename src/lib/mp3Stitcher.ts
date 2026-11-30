/**
 * Pure client-side MP3 frame stitcher used as an offline fallback when all
 * passages of a book have already been scanned & saved as MP3 blobs in IndexedDB.
 * Strips per-chunk ID3v2 headers and ID3v1 footers so phone media players see one
 * clean, continuous MP3 audio stream.
 */
function stripId3Tags(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;

  // Strip leading ID3v2 tag ("ID3" + 2-byte version + 1-byte flags + 4-byte syncsafe size)
  if (
    end - start >= 10 &&
    bytes[start] === 0x49 &&
    bytes[start + 1] === 0x44 &&
    bytes[start + 2] === 0x33
  ) {
    const flags = bytes[start + 5];
    const tagSize =
      ((bytes[start + 6] & 0x7f) << 21) |
      ((bytes[start + 7] & 0x7f) << 14) |
      ((bytes[start + 8] & 0x7f) << 7) |
      (bytes[start + 9] & 0x7f);
    const footerSize = (flags & 0x10) !== 0 ? 10 : 0;
    const nextStart = start + 10 + tagSize + footerSize;
    if (nextStart < end) {
      start = nextStart;
    }
  }

  // Strip trailing ID3v1 tag ("TAG", fixed 128 bytes)
  if (
    end - start >= 128 &&
    bytes[end - 128] === 0x54 &&
    bytes[end - 127] === 0x41 &&
    bytes[end - 126] === 0x47
  ) {
    end -= 128;
  }

  return bytes.subarray(start, end);
}

export async function stitchMp3Blobs(blobs: Blob[]): Promise<Blob> {
  const parts: BlobPart[] = [];
  for (let i = 0; i < blobs.length; i++) {
    const raw = new Uint8Array(await blobs[i].arrayBuffer());
    const cleaned = stripId3Tags(raw);
    if (cleaned.byteLength > 0) {
      // Copy into a fresh ArrayBuffer-backed view for BlobPart typing safety
      const copy = new Uint8Array(cleaned.byteLength);
      copy.set(cleaned);
      parts.push(copy);
    }
  }
  return new Blob(parts, { type: 'audio/mpeg' });
}

export function sanitizeClientMp3Filename(rawTitle: string): string {
  const cleaned = rawTitle
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 _-]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 72);
  return `${cleaned || 'ListenBook_Audiobook'}.mp3`;
}
