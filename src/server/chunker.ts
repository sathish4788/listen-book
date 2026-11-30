import type { ChapterInfo, SentenceSpan, TextChunk } from '../types/app.ts';
import type { PageSegment } from './textCleaner.ts';

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'fig',
  'no',
  'vol',
  'ch',
  'pp',
  'p',
  'inc',
  'ltd',
  'co',
  'corp',
  'dept',
  'est',
  'approx',
  'e.g',
  'i.e',
  'u.s',
  'u.k',
  'u.n',
  'a.m',
  'p.m',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

const SENTENCE_BOUNDARY_RE = /([.!?]["')\]\u201d]*)(\s+)(?=[A-Z0-9"'(\[\u201c])/g;

export function splitSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const sentences: string[] = [];
  let start = 0;

  for (const match of normalized.matchAll(SENTENCE_BOUNDARY_RE)) {
    const matchIndex = match.index ?? 0;
    const punct = match[1];
    const spaces = match[2];
    const boundaryEnd = matchIndex + punct.length;
    const candidate = normalized.slice(start, boundaryEnd).trim();

    if (punct.startsWith('.')) {
      const tokenMatch = candidate.match(/([A-Za-z.]+)\.$/);
      if (tokenMatch) {
        const rawToken = tokenMatch[1].toLowerCase();
        if (
          ABBREVIATIONS.has(rawToken) ||
          (rawToken.length === 1 && /[a-z]/.test(rawToken))
        ) {
          continue;
        }
      }
    }

    if (candidate) {
      sentences.push(candidate);
      start = boundaryEnd + spaces.length;
    }
  }

  const tail = normalized.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function splitOversizedSentence(sentence: string, maxChars: number): string[] {
  if (sentence.length <= maxChars) return [sentence];
  const parts: string[] = [];
  let remaining = sentence.trim();

  while (remaining.length > maxChars) {
    const windowStr = remaining.slice(0, maxChars);
    let cut = -1;
    for (const sep of ['; ', ': ', ' — ', ', ']) {
      const pos = windowStr.lastIndexOf(sep);
      if (pos >= Math.floor(maxChars / 2)) {
        cut = pos + sep.length;
        break;
      }
    }
    if (cut === -1) {
      const sp = windowStr.lastIndexOf(' ');
      cut = sp > 0 ? sp + 1 : maxChars;
    }
    const head = remaining.slice(0, cut).trim();
    if (head) parts.push(head);
    remaining = remaining.slice(cut).trim();
  }

  if (remaining) parts.push(remaining);
  return parts;
}

function estimateDurationSec(text: string, wordsPerMinute = 155): number {
  const words = Math.max(1, text.split(/\s+/).filter(Boolean).length);
  return Math.round(((words / wordsPerMinute) * 60) * 100) / 100;
}

export function chunkSegments(
  segments: PageSegment[],
  chapters: ChapterInfo[],
  options: { targetMin?: number; targetMax?: number; hardMax?: number } = {}
): { chunks: TextChunk[]; chapters: ChapterInfo[] } {
  const targetMin = options.targetMin ?? 300;
  const targetMax = options.targetMax ?? 500;
  const hardMax = options.hardMax ?? 620;

  const chunks: TextChunk[] = [];
  const updatedChapters: ChapterInfo[] = chapters.map((c) => ({ ...c }));
  const chapterQueues = new Map<string, number[]>();
  for (const ch of updatedChapters) {
    const key = ch.title.toLowerCase();
    const list = chapterQueues.get(key) ?? [];
    list.push(ch.index);
    chapterQueues.set(key, list);
  }
  const chapterStartAssigned = new Set<number>();

  let currentChapterIndex = 0;
  let currentChapterTitle = updatedChapters[0]?.title ?? 'Document';

  let bufferSentences: Array<{ text: string; pageNumber: number }> = [];
  let bufferLen = 0;

  const flushBuffer = () => {
    if (bufferSentences.length === 0) return;

    const spans: SentenceSpan[] = [];
    let cursor = 0;
    const parts: string[] = [];

    bufferSentences.forEach((item, idx) => {
      if (idx > 0) cursor += 1;
      const startChar = cursor;
      const endChar = startChar + item.text.length;
      spans.push({
        index: idx,
        text: item.text,
        startChar,
        endChar,
      });
      parts.push(item.text);
      cursor = endChar;
    });

    const fullText = parts.join(' ');
    const pageStart = bufferSentences[0].pageNumber;
    const pageEnd = bufferSentences[bufferSentences.length - 1].pageNumber;
    const chunkIdx = chunks.length;

    if (!chapterStartAssigned.has(currentChapterIndex)) {
      chapterStartAssigned.add(currentChapterIndex);
      if (updatedChapters[currentChapterIndex]) {
        updatedChapters[currentChapterIndex].startChunkIndex = chunkIdx;
      }
    }

    chunks.push({
      index: chunkIdx,
      chapterIndex: currentChapterIndex,
      chapterTitle: currentChapterTitle,
      pageStart,
      pageEnd,
      text: fullText,
      charCount: fullText.length,
      estimatedDurationSec: estimateDurationSec(fullText),
      sentences: spans,
    });

    bufferSentences = [];
    bufferLen = 0;
  };

  for (const seg of segments) {
    if (seg.isHeading) {
      flushBuffer();
      const queue = chapterQueues.get(seg.text.toLowerCase());
      const matched = queue && queue.length > 0 ? queue.shift() : undefined;
      if (matched !== undefined) {
        currentChapterIndex = matched;
        currentChapterTitle = updatedChapters[matched].title;
      } else {
        currentChapterTitle = seg.text;
      }

      const headingSentence = /[.!?:]$/.test(seg.text) ? seg.text : `${seg.text}.`;
      bufferSentences.push({ text: headingSentence, pageNumber: seg.pageNumber });
      bufferLen = headingSentence.length;
      continue;
    }

    const paragraphs = seg.text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const para of paragraphs) {
      const rawSentences = splitSentences(para);
      for (const rawS of rawSentences) {
        for (const sentence of splitOversizedSentence(rawS, hardMax)) {
          const projected =
            bufferLen + (bufferSentences.length > 0 ? 1 : 0) + sentence.length;

          if (
            bufferSentences.length > 0 &&
            projected > targetMax &&
            (bufferLen >= targetMin || projected > hardMax)
          ) {
            flushBuffer();
          }

          bufferSentences.push({ text: sentence, pageNumber: seg.pageNumber });
          bufferLen =
            bufferSentences.reduce((sum, s) => sum + s.text.length, 0) +
            Math.max(0, bufferSentences.length - 1);

          if (bufferLen >= targetMax) {
            flushBuffer();
          }
        }
      }
    }
  }

  flushBuffer();
  return { chunks, chapters: updatedChapters };
}
