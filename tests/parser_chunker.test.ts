import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  cleanBodyProse,
  fixHyphenation,
  isChapterHeading,
  stripRepeatedHeadersFooters,
} from '../src/server/textCleaner.ts';
import { chunkSegments, splitSentences } from '../src/server/chunker.ts';
import { parseDocxBuffer } from '../src/server/documentParser.ts';
import {
  findStoryStartTarget,
  formatChapterMp3Filename,
  getChapterBoundsForChunk,
  getExportableChapters,
} from '../src/lib/bookNavigation.ts';

test('strips repeated running headers, footers, and standalone page numbers', () => {
  const pages = [
    ['THE ART OF LISTENING', 'Chapter 1: Foundations', 'First body paragraph.', 'Page 1 of 4'],
    ['THE ART OF LISTENING', 'Second page prose continues cleanly.', 'Page 2 of 4'],
    ['THE ART OF LISTENING', 'Third page covers acoustic balance.', 'Page 3 of 4'],
    ['THE ART OF LISTENING', 'Fourth page concludes the study.', '- 4 -'],
  ];

  const { cleanedPages, strippedCount } = stripRepeatedHeadersFooters(pages);
  assert.ok(strippedCount >= 7);
  for (const p of cleanedPages) {
    const joined = p.join(' ');
    assert.ok(!joined.includes('THE ART OF LISTENING'));
    assert.ok(!joined.includes('Page 1 of 4'));
    assert.ok(!joined.includes('- 4 -'));
  }
  assert.ok(cleanedPages[0].join(' ').includes('First body paragraph.'));
});

test('fixes cross-line hyphenation while keeping real hyphenated compounds', () => {
  const raw =
    'Audio trans-\nformation brings acous-\ntic warmth to well-\nknown self-\ncontained players with compre\u00ad\nhension.';
  const { text, rejoinedCount } = fixHyphenation(raw);
  assert.ok(text.includes('transformation'));
  assert.ok(text.includes('acoustic'));
  assert.ok(text.includes('comprehension'));
  assert.ok(text.includes('well-known'));
  assert.ok(text.includes('self-contained'));
  assert.equal(rejoinedCount, 3);
});

test('preserves abbreviations during sentence splitting', () => {
  const text =
    'Dr. Elena Vance met Prof. J. K. Miller at 9 a.m. in the U.S. studio. They tested e.g. warm bass filters. Does it sound natural? Yes!';
  const sentences = splitSentences(text);
  assert.equal(sentences.length, 4);
  assert.ok(sentences[0].startsWith('Dr. Elena Vance'));
  assert.ok(sentences[1].startsWith('They tested e.g.'));
});

test('parses DOCX in exact XML reading order, excludes headers/footers, fixes hyphens, and chunks cleanly', async () => {
  const zip = new JSZip();
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>Acoustic Storytelling</dc:title>
      <dc:creator>Nadia Sterling</dc:creator>
    </cp:coreProperties>`
  );
  // Word headers live in separate XML parts and must never enter body text
  zip.file(
    'word/header1.xml',
    `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>CONFIDENTIAL RUNNING HEADER</w:t></w:r></w:p></w:hdr>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter 1: Warmth</w:t></w:r></w:p>
        <w:p><w:r><w:t>Listening with gentle low-shelf equal-\nization creates rich voice presence[1]. Listeners stay focused longer when audio is clear and balanced across every chapter of a book.</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Preset</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Gain</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Medium</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>+4 dB</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter 2: Pacing</w:t></w:r></w:p>
        <w:p><w:r><w:t>Speed adjustments should always preserve pitch so voices remain natural from 1x up to 2x.</w:t></w:r></w:p>
      </w:body>
    </w:document>`
  );

  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const parsed = await parseDocxBuffer(buf, 'Fallback');
  assert.equal(parsed.title, 'Acoustic Storytelling');
  assert.equal(parsed.author, 'Nadia Sterling');
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.stats.tablesExtracted, 1);
  assert.equal(parsed.stats.hyphensRejoined, 1);

  const { chunks, chapters } = chunkSegments(parsed.segments, parsed.chapters);
  assert.ok(chunks.length >= 2);
  const fullText = chunks.map((c) => c.text).join(' ');
  assert.ok(!fullText.includes('CONFIDENTIAL RUNNING HEADER'));
  assert.ok(fullText.includes('equalization'));
  assert.ok(!fullText.includes('[1]'));
  assert.ok(fullText.includes('Preset: Medium, Gain: +4 dB'));
  assert.equal(chapters[1].startChunkIndex, chunks[chunks.length - 1].index);

  // Verify every sentence span matches chunk.text slice exactly
  for (const ch of chunks) {
    for (const sp of ch.sentences) {
      assert.equal(ch.text.slice(sp.startChar, sp.endChar), sp.text);
    }
  }
});

test('cleanBodyProse and chapter heading heuristics', () => {
  assert.equal(
    cleanBodyProse('Hello world[3]\nnext line.\n\nSecond paragraph.'),
    'Hello world next line.\n\nSecond paragraph.'
  );
  assert.equal(isChapterHeading('Chapter 3: Deep Focus'), true);
  assert.equal(isChapterHeading('Just a regular sentence.', { fontSize: 11, medianFontSize: 11 }), false);
});

test('skips cover and table of contents directly to Prologue and computes chapter bounds', () => {
  const sampleChunks = [
    {
      index: 0,
      chapterIndex: 0,
      chapterTitle: 'Cover',
      pageStart: 1,
      pageEnd: 1,
      text: 'The Great Journey. Copyright 2025.',
      charCount: 34,
      estimatedDurationSec: 3,
      sentences: [{ index: 0, text: 'The Great Journey.', startChar: 0, endChar: 18 }],
    },
    {
      index: 1,
      chapterIndex: 1,
      chapterTitle: 'Contents',
      pageStart: 2,
      pageEnd: 2,
      text: 'Contents. Prologue 5. Chapter 1 12. Chapter 2 28. Chapter 3 44.',
      charCount: 63,
      estimatedDurationSec: 5,
      sentences: [{ index: 0, text: 'Contents.', startChar: 0, endChar: 9 }],
    },
    {
      index: 2,
      chapterIndex: 2,
      chapterTitle: 'Prologue',
      pageStart: 5,
      pageEnd: 5,
      text: 'Prologue. The rain fell steadily across the harbor as the ship departed.',
      charCount: 72,
      estimatedDurationSec: 6,
      sentences: [{ index: 0, text: 'Prologue.', startChar: 0, endChar: 9 }],
    },
    {
      index: 3,
      chapterIndex: 2,
      chapterTitle: 'Prologue',
      pageStart: 6,
      pageEnd: 6,
      text: 'No one on the pier expected the voyage to change everything.',
      charCount: 60,
      estimatedDurationSec: 5,
      sentences: [
        {
          index: 0,
          text: 'No one on the pier expected the voyage to change everything.',
          startChar: 0,
          endChar: 60,
        },
      ],
    },
    {
      index: 4,
      chapterIndex: 3,
      chapterTitle: 'Chapter 1: Departure',
      pageStart: 12,
      pageEnd: 12,
      text: 'Chapter 1: Departure. Morning sunlight broke over the water.',
      charCount: 60,
      estimatedDurationSec: 5,
      sentences: [{ index: 0, text: 'Chapter 1: Departure.', startChar: 0, endChar: 21 }],
    },
  ];

  const target = findStoryStartTarget(sampleChunks);
  assert.ok(target);
  assert.equal(target.chunkIndex, 2);
  assert.equal(target.label, 'Prologue');
  assert.equal(target.kind, 'prologue');

  const bounds = getChapterBoundsForChunk(sampleChunks, 2);
  assert.equal(bounds.startChunkIndex, 2);
  assert.equal(bounds.endChunkIndex, 3);
  assert.equal(bounds.title, 'Prologue');
});

test('repairs U+FFFD dash glyphs between letters and ignores pull-quote pseudo headings', () => {
  assert.equal(
    cleanBodyProse('A journey of self\ufffddiscovery and never\ufffdending growth.'),
    'A journey of self-discovery and never-ending growth.'
  );
  assert.equal(
    isChapterHeading('your life."Eckhart Tolle', { fontSize: 16, medianFontSize: 11 }),
    false
  );
});

test('skips Contents directly to Introduction when a book opens with Contents -> Introduction -> Part 1', () => {
  const sampleChunks = [
    {
      index: 0,
      chapterIndex: 0,
      chapterTitle: 'Contents',
      pageStart: 2,
      pageEnd: 2,
      text: 'Contents. Introduction. Part 1: Happiness 9. Part 2: Habits 43.',
      charCount: 63,
      estimatedDurationSec: 5,
      sentences: [{ index: 0, text: 'Contents.', startChar: 0, endChar: 9 }],
    },
    {
      index: 1,
      chapterIndex: 1,
      chapterTitle: 'INTRODUCTION',
      pageStart: 3,
      pageEnd: 3,
      text: 'INTRODUCTION. Welcome to the journey of mastering your mind.',
      charCount: 60,
      estimatedDurationSec: 5,
      sentences: [{ index: 0, text: 'INTRODUCTION.', startChar: 0, endChar: 13 }],
    },
    {
      index: 2,
      chapterIndex: 2,
      chapterTitle: 'PART 1',
      pageStart: 5,
      pageEnd: 5,
      text: 'PART 1. Happiness and mindfulness.',
      charCount: 34,
      estimatedDurationSec: 3,
      sentences: [{ index: 0, text: 'PART 1.', startChar: 0, endChar: 7 }],
    },
  ];

  const target = findStoryStartTarget(sampleChunks);
  assert.ok(target);
  assert.equal(target.chunkIndex, 1);
  assert.equal(target.label, 'INTRODUCTION');
  assert.equal(target.kind, 'intro');
});

test('formats chapter MP3 filenames cleanly as <Book_Name>_Chp<no>.mp3 and groups exportable chapters', () => {
  assert.equal(
    formatChapterMp3Filename('You Become What You Think!', 1),
    'You_Become_What_You_Think_Chp1.mp3'
  );
  assert.equal(
    formatChapterMp3Filename('Atomic Habits: Easy & Proven', 12),
    'Atomic_Habits_Easy_Proven_Chp12.mp3'
  );

  const longBody = 'Mindfulness grows stronger with daily calm practice. '.repeat(8);
  const sampleChunks = [
    {
      index: 0,
      chapterIndex: 0,
      chapterTitle: 'Contents',
      pageStart: 1,
      pageEnd: 1,
      text: 'Contents. Chapter 1 5. Chapter 2 18. Chapter 3 32.',
      charCount: 50,
      estimatedDurationSec: 4,
      sentences: [{ index: 0, text: 'Contents.', startChar: 0, endChar: 9 }],
    },
    {
      index: 1,
      chapterIndex: 1,
      chapterTitle: 'PART 1',
      pageStart: 3,
      pageEnd: 3,
      text: 'PART 1',
      charCount: 6,
      estimatedDurationSec: 1,
      sentences: [{ index: 0, text: 'PART 1', startChar: 0, endChar: 6 }],
    },
    {
      index: 2,
      chapterIndex: 2,
      chapterTitle: 'Happiness and Calm',
      pageStart: 4,
      pageEnd: 4,
      text: longBody,
      charCount: longBody.length,
      estimatedDurationSec: 45,
      sentences: [{ index: 0, text: longBody, startChar: 0, endChar: longBody.length }],
    },
    {
      index: 3,
      chapterIndex: 3,
      chapterTitle: 'Daily Focus',
      pageStart: 10,
      pageEnd: 10,
      text: longBody,
      charCount: longBody.length,
      estimatedDurationSec: 45,
      sentences: [{ index: 0, text: longBody, startChar: 0, endChar: longBody.length }],
    },
  ];

  const exportable = getExportableChapters('You Become What You Think', sampleChunks);
  assert.equal(exportable.length, 2);
  assert.equal(exportable[0].chapterNumber, 1);
  assert.equal(exportable[0].fileName, 'You_Become_What_You_Think_Chp1.mp3');
  assert.equal(exportable[0].startChunkIndex, 1);
  assert.equal(exportable[0].endChunkIndex, 2);
  assert.equal(exportable[1].chapterNumber, 2);
  assert.equal(exportable[1].fileName, 'You_Become_What_You_Think_Chp2.mp3');
});

