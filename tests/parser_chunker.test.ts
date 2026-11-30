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
