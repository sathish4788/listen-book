import type { ChapterInfo, TextChunk } from '../types/app';

export interface StoryStartTarget {
  chunkIndex: number;
  label: string;
  kind: 'prologue' | 'chapter' | 'intro';
}

export interface NavigableChapter {
  index: number;
  title: string;
  startChunkIndex: number;
  endChunkIndex: number;
  isFrontMatter: boolean;
}

const FRONT_MATTER_TITLE_RE =
  /^(table of contents|contents|index|cover|title page|copyright|dedication|acknowledgments?|about the author|also by|praise for|epigraph|front\s*matter|list of (figures|tables|illustrations))\b/i;

const PROLOGUE_RE = /^\s*prologue\b/i;
const CHAPTER_ONE_RE =
  /^\s*(chapter\s+(1|one|i)\b|part\s+(1|one|i)\b|book\s+(1|one|i)\b|1\.\s+[A-Z])/i;
const ANY_STORY_CHAPTER_RE =
  /^\s*(prologue\b|chapter\s+([0-9ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b|part\s+([0-9ivxlcdm]+|one|two|three|four|five)\b|introduction\b|preface\b)/i;

/**
 * Returns true if a passage looks like a Table of Contents / Index listing
 * rather than narrative prose (e.g. contains multiple "Chapter N ... 12" entries).
 */
export function isIndexOrTocChunk(chunk: TextChunk): boolean {
  const title = (chunk.chapterTitle || '').trim();
  if (FRONT_MATTER_TITLE_RE.test(title)) {
    return true;
  }

  const text = chunk.text.trim();
  if (/^(table of contents|contents|index)\b/i.test(text)) {
    return true;
  }

  // Detect dense TOC listings with multiple chapter references or dotted page numbers
  const chapterMentions = text.match(
    /\b(prologue|chapter\s+\d+|chapter\s+(one|two|three|four|five)|epilogue|appendix)\b/gi
  );
  if (chapterMentions && chapterMentions.length >= 3) {
    return true;
  }

  const trailingPageNumbers = text.match(/(\.{3,}\s*\d+|\s+\d{1,4}\s+(?=[A-Z]))/g);
  if (trailingPageNumbers && trailingPageNumbers.length >= 4) {
    return true;
  }

  return false;
}

/**
 * Builds a clean, navigable chapter list with exact start/end chunk ranges
 * for both newly parsed books and books already stored in IndexedDB.
 */
export function getNavigableChapters(
  chunks: TextChunk[],
  rawChapters?: ChapterInfo[]
): NavigableChapter[] {
  if (chunks.length === 0) return [];

  // Derive chapter boundaries directly from chunk.chapterIndex transitions
  const derived: NavigableChapter[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    const prev = derived[derived.length - 1];
    if (!prev || prev.index !== ch.chapterIndex) {
      derived.push({
        index: ch.chapterIndex,
        title: (ch.chapterTitle || `Section ${derived.length + 1}`).trim(),
        startChunkIndex: i,
        endChunkIndex: i,
        isFrontMatter: isIndexOrTocChunk(ch),
      });
    } else {
      prev.endChunkIndex = i;
    }
  }

  // If the parser didn't split chapters (only 1 chapter covering everything),
  // scan chunk text starts for inline Prologue / Chapter headings so existing books still benefit.
  if (derived.length <= 1 && chunks.length > 3) {
    const synthetic: NavigableChapter[] = [];
    let currentTitle = derived[0]?.title || 'Beginning';
    let currentStart = 0;
    let currentFrontMatter = isIndexOrTocChunk(chunks[0]);

    for (let i = 1; i < chunks.length; i++) {
      const text = chunks[i].text.trim();
      const firstSentence = chunks[i].sentences[0]?.text.trim() ?? text.slice(0, 90);
      if (
        !isIndexOrTocChunk(chunks[i]) &&
        firstSentence.length <= 110 &&
        ANY_STORY_CHAPTER_RE.test(firstSentence)
      ) {
        synthetic.push({
          index: synthetic.length,
          title: currentTitle,
          startChunkIndex: currentStart,
          endChunkIndex: i - 1,
          isFrontMatter: currentFrontMatter,
        });
        currentTitle = firstSentence.replace(/[.:\s]+$/, '');
        currentStart = i;
        currentFrontMatter = false;
      }
    }

    if (synthetic.length > 0) {
      synthetic.push({
        index: synthetic.length,
        title: currentTitle,
        startChunkIndex: currentStart,
        endChunkIndex: chunks.length - 1,
        isFrontMatter: currentFrontMatter,
      });
      return synthetic;
    }
  }

  // Fallback check if rawChapters provides cleaner titles
  if (rawChapters && rawChapters.length === derived.length) {
    return derived.map((item, idx) => ({
      ...item,
      title: rawChapters[idx]?.title || item.title,
    }));
  }

  return derived;
}

/**
 * Finds the best starting passage for the main book content (Prologue or Chapter 1),
 * skipping cover pages, copyright, and Table of Contents / Index pages.
 */
export function findStoryStartTarget(
  chunks: TextChunk[],
  rawChapters?: ChapterInfo[]
): StoryStartTarget | null {
  if (chunks.length <= 1) return null;

  const chapters = getNavigableChapters(chunks, rawChapters);

  // Helper to ensure candidate isn't a lone TOC line
  const isRealContentStart = (chunkIdx: number): boolean => {
    if (chunkIdx <= 0 || chunkIdx >= chunks.length) return false;
    return !isIndexOrTocChunk(chunks[chunkIdx]);
  };

  // Priority 1: Explicit Prologue (outside TOC)
  for (const ch of chapters) {
    if (
      !ch.isFrontMatter &&
      PROLOGUE_RE.test(ch.title) &&
      isRealContentStart(ch.startChunkIndex)
    ) {
      return {
        chunkIndex: ch.startChunkIndex,
        label: ch.title,
        kind: 'prologue',
      };
    }
  }

  // Priority 1b: Explicit Introduction immediately following front matter / Contents
  const hasLeadingFrontMatter = chapters.length > 1 && chapters[0].isFrontMatter;
  if (hasLeadingFrontMatter) {
    for (const ch of chapters) {
      if (
        !ch.isFrontMatter &&
        /^\s*introduction\b/i.test(ch.title) &&
        isRealContentStart(ch.startChunkIndex)
      ) {
        return {
          chunkIndex: ch.startChunkIndex,
          label: ch.title,
          kind: 'intro',
        };
      }
    }
  }

  // Priority 2: Explicit Chapter 1 / Part 1 / Book 1 (outside TOC)
  for (const ch of chapters) {
    if (
      !ch.isFrontMatter &&
      CHAPTER_ONE_RE.test(ch.title) &&
      isRealContentStart(ch.startChunkIndex)
    ) {
      return {
        chunkIndex: ch.startChunkIndex,
        label: ch.title,
        kind: 'chapter',
      };
    }
  }

  // Priority 3: Text-level scan for Prologue or Chapter 1 in chunks (works even if chapter metadata was flat)
  for (let i = 1; i < chunks.length; i++) {
    if (isIndexOrTocChunk(chunks[i])) continue;
    const firstSentence = chunks[i].sentences[0]?.text.trim() ?? '';
    if (firstSentence.length <= 110 && PROLOGUE_RE.test(firstSentence)) {
      return {
        chunkIndex: i,
        label: firstSentence.replace(/[.:\s]+$/, ''),
        kind: 'prologue',
      };
    }
  }

  for (let i = 1; i < chunks.length; i++) {
    if (isIndexOrTocChunk(chunks[i])) continue;
    const firstSentence = chunks[i].sentences[0]?.text.trim() ?? '';
    if (firstSentence.length <= 110 && CHAPTER_ONE_RE.test(firstSentence)) {
      return {
        chunkIndex: i,
        label: firstSentence.replace(/[.:\s]+$/, ''),
        kind: 'chapter',
      };
    }
  }

  // Priority 4: First non-front-matter chapter after index/front-matter pages
  if (hasLeadingFrontMatter) {
    const firstReal = chapters.find(
      (ch) => !ch.isFrontMatter && ch.startChunkIndex > 0
    );
    if (firstReal) {
      return {
        chunkIndex: firstReal.startChunkIndex,
        label: firstReal.title,
        kind: 'intro',
      };
    }
  }

  // Priority 5: If chunk 0 looks like index/contents, find first non-index chunk
  if (isIndexOrTocChunk(chunks[0])) {
    for (let i = 1; i < chunks.length; i++) {
      if (!isIndexOrTocChunk(chunks[i])) {
        return {
          chunkIndex: i,
          label: chunks[i].chapterTitle || 'First Chapter',
          kind: 'intro',
        };
      }
    }
  }

  return null;
}

/**
 * Returns the chapter boundaries [startChunkIndex, endChunkIndex] and display title
 * containing a given chunk index.
 */
export function getChapterBoundsForChunk(
  chunks: TextChunk[],
  chunkIndex: number,
  rawChapters?: ChapterInfo[]
): { startChunkIndex: number; endChunkIndex: number; title: string } {
  if (chunks.length === 0) {
    return { startChunkIndex: 0, endChunkIndex: 0, title: 'Chapter' };
  }
  const safeIdx = Math.max(0, Math.min(chunks.length - 1, chunkIndex));
  const chapters = getNavigableChapters(chunks, rawChapters);
  const found = chapters.find(
    (ch) => safeIdx >= ch.startChunkIndex && safeIdx <= ch.endChunkIndex
  );
  if (found) {
    return {
      startChunkIndex: found.startChunkIndex,
      endChunkIndex: found.endChunkIndex,
      title: found.title,
    };
  }
  return {
    startChunkIndex: 0,
    endChunkIndex: chunks.length - 1,
    title: chunks[safeIdx]?.chapterTitle || 'Reading',
  };
}

export interface ExportableChapter {
  chapterNumber: number;
  title: string;
  fileName: string;
  startChunkIndex: number;
  endChunkIndex: number;
  chunkCount: number;
  estimatedDurationSec: number;
  isFrontMatter: boolean;
}

/**
 * Formats a chapter MP3 filename strictly as `<Book_Name>_Chp<no>.mp3`
 * so phone music and audiobook players sort and display chapters cleanly.
 */
export function formatChapterMp3Filename(
  bookTitle: string,
  chapterNumber: number
): string {
  const safeBase = bookTitle
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 _-]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 56);
  const safeNum = Math.max(1, Math.floor(chapterNumber));
  return `${safeBase || 'ListenBook'}_Chp${safeNum}.mp3`;
}

/**
 * Groups parsed chapters into clean, substantial short chapters suitable for
 * individual `.mp3` downloads (`Book_Name_Chp1.mp3`, `Book_Name_Chp2.mp3`, ...).
 * - Merges tiny title-only heading stubs (e.g. "PART 1" / "HAPPINESS AND") with their following content
 * - Splits very long single-chapter books into comfortable ~10-minute listening parts
 */
export function getExportableChapters(
  bookTitle: string,
  chunks: TextChunk[],
  rawChapters?: ChapterInfo[],
  options: { includeFrontMatter?: boolean } = {}
): ExportableChapter[] {
  if (chunks.length === 0) return [];

  const nav = getNavigableChapters(chunks, rawChapters);
  const includeFront = options.includeFrontMatter ?? false;

  // Filter front matter unless explicitly requested (keep all if every chapter looks like front matter)
  const nonFront = nav.filter((ch) => !ch.isFrontMatter);
  const baseList = !includeFront && nonFront.length > 0 ? nonFront : nav;

  // Merge tiny heading-only stubs (< 180 chars and 1 chunk) into the following chapter
  const merged: Array<{
    title: string;
    startChunkIndex: number;
    endChunkIndex: number;
    isFrontMatter: boolean;
  }> = [];

  let pendingPrefixTitle: string | null = null;
  let pendingStartIdx: number | null = null;

  for (let i = 0; i < baseList.length; i++) {
    const ch = baseList[i];
    const spanChunks = chunks.slice(ch.startChunkIndex, ch.endChunkIndex + 1);
    const totalChars = spanChunks.reduce((sum, c) => sum + c.charCount, 0);
    const isTinyStub = spanChunks.length <= 1 && totalChars < 160 && i < baseList.length - 1;

    if (isTinyStub) {
      if (pendingStartIdx === null) {
        pendingStartIdx = ch.startChunkIndex;
        pendingPrefixTitle = ch.title;
      } else {
        pendingPrefixTitle = `${pendingPrefixTitle} · ${ch.title}`.slice(0, 90);
      }
      continue;
    }

    const startIdx = pendingStartIdx !== null ? pendingStartIdx : ch.startChunkIndex;
    const combinedTitle =
      pendingPrefixTitle &&
      !ch.title.toLowerCase().includes(pendingPrefixTitle.toLowerCase())
        ? `${pendingPrefixTitle}: ${ch.title}`.slice(0, 100)
        : ch.title;

    merged.push({
      title: combinedTitle,
      startChunkIndex: startIdx,
      endChunkIndex: ch.endChunkIndex,
      isFrontMatter: ch.isFrontMatter,
    });
    pendingPrefixTitle = null;
    pendingStartIdx = null;
  }

  if (pendingStartIdx !== null && merged.length > 0) {
    merged[merged.length - 1].endChunkIndex =
      baseList[baseList.length - 1].endChunkIndex;
  } else if (pendingStartIdx !== null) {
    merged.push({
      title: pendingPrefixTitle || bookTitle,
      startChunkIndex: pendingStartIdx,
      endChunkIndex: baseList[baseList.length - 1].endChunkIndex,
      isFrontMatter: false,
    });
  }

  // Split any oversized chapter (> 28 chunks, ~12 min) into manageable listening parts
  const MAX_CHUNKS_PER_PART = 28;
  const finalList: ExportableChapter[] = [];
  let chapterNum = 1;

  for (const item of merged) {
    const count = item.endChunkIndex - item.startChunkIndex + 1;
    if (count <= MAX_CHUNKS_PER_PART) {
      const slice = chunks.slice(item.startChunkIndex, item.endChunkIndex + 1);
      const dur = slice.reduce((sum, c) => sum + c.estimatedDurationSec, 0);
      finalList.push({
        chapterNumber: chapterNum,
        title: item.title,
        fileName: formatChapterMp3Filename(bookTitle, chapterNum),
        startChunkIndex: item.startChunkIndex,
        endChunkIndex: item.endChunkIndex,
        chunkCount: count,
        estimatedDurationSec: Math.round(dur),
        isFrontMatter: item.isFrontMatter,
      });
      chapterNum += 1;
    } else {
      const parts = Math.ceil(count / MAX_CHUNKS_PER_PART);
      for (let p = 0; p < parts; p++) {
        const s = item.startChunkIndex + p * MAX_CHUNKS_PER_PART;
        const e = Math.min(item.endChunkIndex, s + MAX_CHUNKS_PER_PART - 1);
        const slice = chunks.slice(s, e + 1);
        const dur = slice.reduce((sum, c) => sum + c.estimatedDurationSec, 0);
        finalList.push({
          chapterNumber: chapterNum,
          title: parts > 1 ? `${item.title} (Part ${p + 1})` : item.title,
          fileName: formatChapterMp3Filename(bookTitle, chapterNum),
          startChunkIndex: s,
          endChunkIndex: e,
          chunkCount: e - s + 1,
          estimatedDurationSec: Math.round(dur),
          isFrontMatter: item.isFrontMatter,
        });
        chapterNum += 1;
      }
    }
  }

  return finalList;
}

