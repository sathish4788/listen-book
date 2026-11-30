import JSZip from 'jszip';
import type { ChapterInfo, ParserStats } from '../types/app.ts';
import {
  cleanBodyProse,
  fixHyphenation,
  isChapterHeading,
  isPageNumberLine,
  normalizeUnicodeText,
  stripRepeatedHeadersFooters,
  TOC_DOT_LEADER_RE,
  type PageSegment,
} from '../server/textCleaner.ts';

const MAX_DOCX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export interface ParsedDocumentResult {
  title: string;
  author: string;
  pageCount: number;
  segments: PageSegment[];
  chapters: ChapterInfo[];
  stats: ParserStats;
}

export interface PdfLikeTextItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export interface PdfLikePage {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
}

export interface PdfLikeDocument {
  numPages: number;
  getMetadata(): Promise<{ info?: unknown } | null>;
  getPage(pageNumber: number): Promise<PdfLikePage>;
}

interface PositionedLine {
  x0: number;
  x1: number;
  yTop: number;
  text: string;
  fontSize: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 11;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function sortLinesReadingOrder(
  lines: PositionedLine[],
  pageWidth: number
): PositionedLine[] {
  if (lines.length <= 1 || pageWidth <= 0) {
    return [...lines].sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0);
  }

  const midX = pageWidth * 0.5;
  const gutter = pageWidth * 0.04;
  const leftCol: PositionedLine[] = [];
  const rightCol: PositionedLine[] = [];
  const fullWidth: PositionedLine[] = [];

  for (const ln of lines) {
    const width = ln.x1 - ln.x0;
    if (ln.x1 <= midX + gutter && width < pageWidth * 0.56) {
      leftCol.push(ln);
    } else if (ln.x0 >= midX - gutter && width < pageWidth * 0.56) {
      rightCol.push(ln);
    } else {
      fullWidth.push(ln);
    }
  }

  if (leftCol.length >= 3 && rightCol.length >= 3) {
    leftCol.sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0);
    rightCol.sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0);
    fullWidth.sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0);

    const colStartY = Math.min(leftCol[0].yTop, rightCol[0].yTop);
    const topFull = fullWidth.filter((l) => l.yTop <= colStartY + 10);
    const bottomFull = fullWidth.filter((l) => l.yTop > colStartY + 10);
    return [...topFull, ...leftCol, ...rightCol, ...bottomFull];
  }

  return [...lines].sort(
    (a, b) => Math.round(a.yTop / 3) - Math.round(b.yTop / 3) || a.x0 - b.x0
  );
}

export function isTocOrIndexPage(pageLines: string[], pageNumber: number): boolean {
  const nonEmpty = pageLines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;

  // Check for explicit Table of Contents / Index banner anywhere on early front-matter pages
  const isEarlyPage = pageNumber <= 12;
  for (let i = 0; i < nonEmpty.length; i++) {
    const ln = nonEmpty[i];
    if (
      /^(table of contents|contents|index)\s*$/i.test(ln) ||
      (isEarlyPage && /\btable of contents\b/i.test(ln) && ln.length <= 60)
    ) {
      return true;
    }
  }

  let tocLikeLines = 0;
  let partOrChapterListingLines = 0;
  for (const ln of nonEmpty) {
    if (
      TOC_DOT_LEADER_RE.test(ln) ||
      /^(chapter|part|prologue|epilogue|section|introduction|\d+\.)\b.+\s+\d{1,4}\s*$/i.test(ln)
    ) {
      tocLikeLines += 1;
    }
    if (
      isEarlyPage &&
      ln.length <= 80 &&
      /^(part|chapter|section)\s+([0-9ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\s*[:.-]/i.test(
        ln
      )
    ) {
      partOrChapterListingLines += 1;
    }
  }

  return tocLikeLines >= 3 || partOrChapterListingLines >= 3;
}

export async function parsePdfDocument(
  pdfDoc: PdfLikeDocument,
  fallbackTitle: string,
  onPageProgress?: (pageNum: number, totalPages: number) => void
): Promise<ParsedDocumentResult> {
  const stats: ParserStats = {
    headersFootersStripped: 0,
    hyphensRejoined: 0,
    ocrPages: 0,
    emptyPagesSkipped: 0,
    tablesExtracted: 0,
    footnotesStripped: 0,
  };

  const meta = await pdfDoc.getMetadata().catch(() => null);
  const info = (meta?.info ?? {}) as Record<string, unknown>;
  const title =
    typeof info.Title === 'string' && info.Title.trim()
      ? info.Title.trim()
      : fallbackTitle;
  const author =
    typeof info.Author === 'string' && info.Author.trim()
      ? info.Author.trim()
      : 'Unknown Author';

  const pageCount = pdfDoc.numPages;
  const allFontSizes: number[] = [];

  const rawPages: Array<{
    pageNumber: number;
    pageHeight: number;
    lines: PositionedLine[];
  }> = [];

  for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
    onPageProgress?.(pageNum, pageCount);
    const page = await pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1 });
    const pageWidth = viewport.width;
    const pageHeight = viewport.height;

    const textContent = await page.getTextContent();
    const rowBuckets = new Map<
      number,
      Array<{ x: number; xEnd: number; yTop: number; str: string; fontSize: number }>
    >();

    for (const rawItem of textContent.items) {
      if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
      const item = rawItem as PdfLikeTextItem;
      const text = normalizeUnicodeText(item.str ?? '');
      if (!text.trim()) continue;

      const transform = item.transform ?? [11, 0, 0, 11, 0, 0];
      const x = transform[4] ?? 0;
      const yBottom = transform[5] ?? 0;
      const yTop = pageHeight - yBottom;
      const fontSize = Math.abs(transform[0] || item.height || 11);
      allFontSizes.push(fontSize);

      const bucketKey = Math.round(yTop / 3);
      const bucket = rowBuckets.get(bucketKey) ?? [];
      bucket.push({
        x,
        xEnd: x + Math.max(item.width || 0, text.length * fontSize * 0.45),
        yTop,
        str: text,
        fontSize,
      });
      rowBuckets.set(bucketKey, bucket);
    }

    const positionedLines: PositionedLine[] = [];
    for (const items of rowBuckets.values()) {
      items.sort((a, b) => a.x - b.x);
      const subGroups: typeof items[] = [];
      for (const it of items) {
        const prevGroup = subGroups[subGroups.length - 1];
        if (
          prevGroup &&
          it.x - prevGroup[prevGroup.length - 1].xEnd > pageWidth * 0.08
        ) {
          subGroups.push([it]);
        } else if (prevGroup) {
          prevGroup.push(it);
        } else {
          subGroups.push([it]);
        }
      }

      for (const grp of subGroups) {
        let lineStr = '';
        for (let i = 0; i < grp.length; i++) {
          const cur = grp[i];
          if (i > 0) {
            const gap = cur.x - grp[i - 1].xEnd;
            if (
              gap > cur.fontSize * 0.18 &&
              !lineStr.endsWith(' ') &&
              !cur.str.startsWith(' ')
            ) {
              lineStr += ' ';
            }
          }
          lineStr += cur.str;
        }
        const trimmed = lineStr.trim();
        if (trimmed) {
          positionedLines.push({
            x0: grp[0].x,
            x1: grp[grp.length - 1].xEnd,
            yTop: grp[0].yTop,
            text: trimmed,
            fontSize: Math.max(...grp.map((g) => g.fontSize)),
          });
        }
      }
    }

    const orderedLines = sortLinesReadingOrder(positionedLines, pageWidth);
    rawPages.push({ pageNumber: pageNum, pageHeight, lines: orderedLines });
  }

  const medianBodyFont = median(allFontSizes);

  const perPageStrings: string[][] = [];
  const perPageFontMap: Array<Map<string, number>> = [];

  for (const p of rawPages) {
    const pageLines: string[] = [];
    const fontMap = new Map<string, number>();
    let prevY: number | null = null;

    for (const ln of p.lines) {
      const isBottomBand = p.pageHeight > 0 && ln.yTop >= p.pageHeight * 0.82;
      const isTiny = ln.fontSize < medianBodyFont * 0.8;
      if (
        isBottomBand &&
        isTiny &&
        (/^(\d{1,3}|\*|\u2020)\s+/.test(ln.text) || isPageNumberLine(ln.text))
      ) {
        stats.footnotesStripped += 1;
        continue;
      }

      const isOuterMargin =
        p.pageHeight > 0 &&
        (ln.yTop <= p.pageHeight * 0.08 || ln.yTop >= p.pageHeight * 0.92);
      if (isOuterMargin && isPageNumberLine(ln.text)) {
        stats.headersFootersStripped += 1;
        continue;
      }

      if (prevY !== null && ln.yTop - prevY > medianBodyFont * 1.65) {
        pageLines.push('');
      }
      prevY = ln.yTop;

      pageLines.push(ln.text);
      if ((fontMap.get(ln.text) ?? 0) < ln.fontSize) {
        fontMap.set(ln.text, ln.fontSize);
      }
    }

    perPageStrings.push(pageLines);
    perPageFontMap.push(fontMap);
  }

  const { cleanedPages, strippedCount } = stripRepeatedHeadersFooters(perPageStrings);
  stats.headersFootersStripped += strippedCount;

  const segments: PageSegment[] = [];
  const chapters: ChapterInfo[] = [];

  const registerChapter = (chTitle: string, pageNumber: number) => {
    const normalized = chTitle.replace(/\s+/g, ' ').trim();
    if (!normalized) return;
    if (
      chapters.length > 0 &&
      chapters[chapters.length - 1].title.toLowerCase() === normalized.toLowerCase()
    ) {
      return;
    }
    chapters.push({
      index: chapters.length,
      title: normalized,
      pageStart: pageNumber,
      startChunkIndex: 0,
    });
    segments.push({ pageNumber, text: normalized, isHeading: true });
  };

  cleanedPages.forEach((lines, idx) => {
    const pageNumber = idx + 1;
    const fontMap = perPageFontMap[idx];
    const rawText = lines.join('\n').trim();

    if (!rawText) {
      stats.emptyPagesSkipped += 1;
      return;
    }

    const tocPage = isTocOrIndexPage(lines, pageNumber);
    if (tocPage) {
      registerChapter('Contents', pageNumber);
    }

    const blocks = rawText.split(/\n{2,}/);
    for (const blk of blocks) {
      const trimmed = blk.trim();
      if (!trimmed) continue;
      const firstLine = trimmed.split('\n')[0].trim();
      const blkFont = fontMap.get(firstLine) ?? medianBodyFont;

      if (
        !tocPage &&
        trimmed.length <= 130 &&
        isChapterHeading(trimmed, {
          fontSize: blkFont,
          medianFontSize: medianBodyFont,
        })
      ) {
        registerChapter(trimmed, pageNumber);
        continue;
      }

      const { text: dehyphenated, rejoinedCount } = fixHyphenation(trimmed);
      stats.hyphensRejoined += rejoinedCount;
      const cleaned = cleanBodyProse(dehyphenated);
      if (cleaned) {
        segments.push({ pageNumber, text: cleaned });
      }
    }
  });

  if (chapters.length === 0) {
    chapters.push({
      index: 0,
      title,
      pageStart: 1,
      startChunkIndex: 0,
    });
  }

  return { title, author, pageCount, segments, chapters, stats };
}

function decodeXmlEntities(xmlText: string): string {
  return xmlText
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10))
    );
}

function extractParagraphText(pXml: string): string {
  const withBreaks = pXml
    .replace(/<w:tab\b[^>]*\/>/g, ' ')
    .replace(/<w:br\b[^>]*\/>/g, '\n');

  const parts: string[] = [];
  const textRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  for (const match of withBreaks.matchAll(textRegex)) {
    parts.push(decodeXmlEntities(match[1]));
  }
  return normalizeUnicodeText(parts.join(''));
}

function extractParagraphStyle(pXml: string): string {
  const match = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
  return match ? match[1] : '';
}

function extractTableXmlToProse(tblXml: string): string {
  const rows: string[][] = [];
  const rowRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
  const cellRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;

  for (const rowMatch of tblXml.matchAll(rowRegex)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(cellRegex)) {
      const cellText = extractParagraphText(cellMatch[1])
        .replace(/\s+/g, ' ')
        .trim();
      cells.push(cellText);
    }
    if (cells.some(Boolean)) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) return '';
  const headers = rows.length > 1 ? rows[0] : [];
  const bodyRows = headers.length > 0 ? rows.slice(1) : rows;

  const spoken: string[] = [];
  bodyRows.forEach((row, idx) => {
    if (headers.length > 0 && headers.length === row.length) {
      const pairs = row
        .map((val, c) => (val ? (headers[c] ? `${headers[c]}: ${val}` : val) : ''))
        .filter(Boolean);
      if (pairs.length > 0) {
        spoken.push(`Row ${idx + 1}: ${pairs.join(', ')}.`);
      }
    } else {
      const vals = row.filter(Boolean);
      if (vals.length > 0) {
        spoken.push(`${vals.join('; ')}.`);
      }
    }
  });

  return spoken.join('\n');
}

export async function parseDocxBytes(
  bytes: Uint8Array,
  fallbackTitle: string
): Promise<ParsedDocumentResult> {
  const stats: ParserStats = {
    headersFootersStripped: 0,
    hyphensRejoined: 0,
    ocrPages: 0,
    emptyPagesSkipped: 0,
    tablesExtracted: 0,
    footnotesStripped: 0,
  };

  const zip = await JSZip.loadAsync(bytes);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) {
    throw new Error('Archive is missing word/document.xml and cannot be parsed as DOCX.');
  }

  let totalUncompressed = 0;
  zip.forEach((_relPath, file) => {
    const internal = file as unknown as { _data?: { uncompressedSize?: number } };
    totalUncompressed += internal._data?.uncompressedSize ?? 0;
  });
  if (totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
    throw new Error('DOCX archive exceeds safe uncompressed size limits.');
  }

  let title = fallbackTitle;
  let author = 'Unknown Author';
  const coreEntry = zip.file('docProps/core.xml');
  if (coreEntry) {
    const coreXml = await coreEntry.async('string');
    const titleMatch = coreXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/);
    const authorMatch = coreXml.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/);
    if (titleMatch && decodeXmlEntities(titleMatch[1]).trim()) {
      title = decodeXmlEntities(titleMatch[1]).trim();
    }
    if (authorMatch && decodeXmlEntities(authorMatch[1]).trim()) {
      author = decodeXmlEntities(authorMatch[1]).trim();
    }
  }

  const docXml = await docEntry.async('string');
  const bodyMatch = docXml.match(/<w:body[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const segments: PageSegment[] = [];
  const chapters: ChapterInfo[] = [];
  let currentPage = 1;
  let wordsOnPage = 0;

  const blockRegex = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;

  for (const match of bodyXml.matchAll(blockRegex)) {
    const nodeXml = match[0];

    if (nodeXml.startsWith('<w:tbl')) {
      const tableText = extractTableXmlToProse(nodeXml);
      if (tableText) {
        stats.tablesExtracted += 1;
        segments.push({ pageNumber: currentPage, text: tableText, isTable: true });
        wordsOnPage += tableText.split(/\s+/).length;
      }
      continue;
    }

    if (
      (nodeXml.includes('w:type="page"') || nodeXml.includes('lastRenderedPageBreak')) &&
      wordsOnPage > 0
    ) {
      currentPage += 1;
      wordsOnPage = 0;
    }

    const styleName = extractParagraphStyle(nodeXml);
    const lowerStyle = styleName.toLowerCase();
    if (
      lowerStyle.includes('header') ||
      lowerStyle.includes('footer') ||
      lowerStyle.startsWith('toc')
    ) {
      stats.headersFootersStripped += 1;
      continue;
    }
    if (lowerStyle.includes('footnote') || lowerStyle.includes('endnote')) {
      stats.footnotesStripped += 1;
      continue;
    }

    const rawText = extractParagraphText(nodeXml).trim();
    if (!rawText) continue;

    if (isPageNumberLine(rawText) || TOC_DOT_LEADER_RE.test(rawText)) {
      stats.headersFootersStripped += 1;
      continue;
    }

    if (isChapterHeading(rawText, { styleName })) {
      const headingClean = rawText.replace(/\s+/g, ' ').trim();
      if (
        chapters.length === 0 ||
        chapters[chapters.length - 1].title.toLowerCase() !== headingClean.toLowerCase()
      ) {
        chapters.push({
          index: chapters.length,
          title: headingClean,
          pageStart: currentPage,
          startChunkIndex: 0,
        });
        segments.push({ pageNumber: currentPage, text: headingClean, isHeading: true });
      }
      continue;
    }

    const { text: dehyphenated, rejoinedCount } = fixHyphenation(rawText);
    stats.hyphensRejoined += rejoinedCount;
    const cleaned = cleanBodyProse(dehyphenated);
    if (cleaned) {
      segments.push({ pageNumber: currentPage, text: cleaned });
      wordsOnPage += cleaned.split(/\s+/).length;
      if (wordsOnPage >= 350) {
        currentPage += 1;
        wordsOnPage = 0;
      }
    }
  }

  if (chapters.length === 0) {
    chapters.push({
      index: 0,
      title,
      pageStart: 1,
      startChunkIndex: 0,
    });
  }

  return {
    title,
    author,
    pageCount: Math.max(1, currentPage),
    segments,
    chapters,
    stats,
  };
}
