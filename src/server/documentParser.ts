import {
  parseDocxBytes,
  parsePdfDocument,
  type ParsedDocumentResult,
} from '../lib/documentCore.ts';

export type { ParsedDocumentResult };

export async function parsePdfBuffer(
  buffer: Buffer,
  fallbackTitle: string
): Promise<ParsedDocumentResult> {
  // Use legacy Node-compatible pdfjs-dist build (no DOM canvas required)
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    return await parsePdfDocument(pdfDoc, fallbackTitle);
  } finally {
    await loadingTask.destroy();
  }
}

export async function parseDocxBuffer(
  buffer: Buffer,
  fallbackTitle: string
): Promise<ParsedDocumentResult> {
  return parseDocxBytes(new Uint8Array(buffer), fallbackTitle);
}
