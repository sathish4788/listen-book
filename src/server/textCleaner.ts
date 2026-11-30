export interface PageSegment {
  pageNumber: number;
  text: string;
  isHeading?: boolean;
  isTable?: boolean;
}

const KEEP_HYPHEN_PREFIXES = new Set([
  'self',
  'well',
  'non',
  'co',
  'ex',
  're',
  'pre',
  'post',
  'anti',
  'multi',
  'cross',
  'half',
  'full',
  'long',
  'short',
  'high',
  'low',
  'mid',
  'up',
  'all',
  'vice',
  'quasi',
  'semi',
  'pseudo',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
]);

const PAGE_NUMBER_PATTERNS: RegExp[] = [
  /^\s*[-–—|•·]*\s*\d{1,5}\s*[-–—|•·]*\s*$/,
  /^\s*page\s+\d{1,5}(\s+(of|\/)\s+\d{1,5})?\s*$/i,
  /^\s*p\.?\s*\d{1,5}\s*$/i,
  /^\s*\d{1,5}\s*\/\s*\d{1,5}\s*$/,
  /^\s*[ivxlcdm]{1,7}\s*$/i,
];

export const TOC_DOT_LEADER_RE = /\.{4,}\s*\d+\s*$/;

const CHAPTER_HEADING_PATTERNS: RegExp[] = [
  /^(chapter|part|book|section|unit|module|appendix)\s+([0-9ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i,
  /^(prologue|epilogue|introduction|preface|foreword|afterword|conclusion|acknowledgments?|abstract|executive summary|references|bibliography|thank you note|additional resources)\b/i,
  /^\d{1,2}(\.\d{1,2})?\s+[A-Z][A-Za-z0-9 ,:'"-]{2,80}$/,
];

export function normalizeUnicodeText(text: string): string {
  return text
    .replace(/\ufb00/g, 'ff')
    .replace(/\ufb01/g, 'fi')
    .replace(/\ufb02/g, 'fl')
    .replace(/\ufb03/g, 'ffi')
    .replace(/\ufb04/g, 'ffl')
    // Some PDF fonts map soft/non-breaking hyphens to U+FFFD between word letters
    .replace(/(?<=[A-Za-z])\ufffd(?=[A-Za-z])/g, '-')
    .replace(/\ufffd/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\ufeff]/g, '')
    .normalize('NFKC')
    // Strip non-printable ASCII control chars except \n and \t
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function isPageNumberLine(line: string): boolean {
  const stripped = line.trim();
  if (!stripped || stripped.length > 32 || stripped === 'I') {
    return false;
  }
  return PAGE_NUMBER_PATTERNS.some((pat) => pat.test(stripped));
}

function normalizeHeaderSignature(line: string): string {
  return line
    .trim()
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ');
}

export function stripRepeatedHeadersFooters(
  pagesLines: string[][],
  marginLines = 2
): { cleanedPages: string[][]; strippedCount: number } {
  const nonEmptyPages = pagesLines.filter((p) => p.some((ln) => ln.trim().length > 0));
  const pageCount = nonEmptyPages.length;
  let strippedCount = 0;

  const topCounter = new Map<string, number>();
  const bottomCounter = new Map<string, number>();

  if (pageCount >= 3) {
    for (const lines of nonEmptyPages) {
      const clean = lines.map((ln) => ln.trim()).filter(Boolean);
      const seenTop = new Set<string>();
      const seenBot = new Set<string>();

      for (const ln of clean.slice(0, marginLines)) {
        if (ln.length <= 120) {
          const sig = normalizeHeaderSignature(ln);
          if (sig) seenTop.add(sig);
        }
      }
      for (const ln of clean.slice(-marginLines)) {
        if (ln.length <= 120) {
          const sig = normalizeHeaderSignature(ln);
          if (sig) seenBot.add(sig);
        }
      }

      for (const sig of seenTop) topCounter.set(sig, (topCounter.get(sig) ?? 0) + 1);
      for (const sig of seenBot) bottomCounter.set(sig, (bottomCounter.get(sig) ?? 0) + 1);
    }
  }

  const threshold = pageCount >= 3 ? Math.max(2, Math.floor(pageCount * 0.35)) : pageCount + 1;
  const repeatedHeaders = new Set<string>();
  const repeatedFooters = new Set<string>();

  for (const [sig, count] of topCounter.entries()) {
    if (count >= threshold) repeatedHeaders.add(sig);
  }
  for (const [sig, count] of bottomCounter.entries()) {
    if (count >= threshold) repeatedFooters.add(sig);
  }

  const cleanedPages: string[][] = [];

  for (const lines of pagesLines) {
    if (lines.length === 0) {
      cleanedPages.push([]);
      continue;
    }

    let start = 0;
    let checked = 0;
    while (start < lines.length && checked < marginLines) {
      const candidate = lines[start].trim();
      if (!candidate) {
        start += 1;
        continue;
      }
      checked += 1;
      const sig = normalizeHeaderSignature(candidate);
      if (isPageNumberLine(candidate) || repeatedHeaders.has(sig)) {
        start += 1;
        strippedCount += 1;
      } else {
        break;
      }
    }

    let end = lines.length;
    checked = 0;
    while (end > start && checked < marginLines) {
      const candidate = lines[end - 1].trim();
      if (!candidate) {
        end -= 1;
        continue;
      }
      checked += 1;
      const sig = normalizeHeaderSignature(candidate);
      if (isPageNumberLine(candidate) || repeatedFooters.has(sig)) {
        end -= 1;
        strippedCount += 1;
      } else {
        break;
      }
    }

    const remaining: string[] = [];
    for (const ln of lines.slice(start, end)) {
      if (TOC_DOT_LEADER_RE.test(ln.trim())) {
        strippedCount += 1;
        continue;
      }
      remaining.push(ln);
    }

    cleanedPages.push(remaining);
  }

  return { cleanedPages, strippedCount };
}

export function fixHyphenation(text: string): { text: string; rejoinedCount: number } {
  let rejoinedCount = 0;
  let result = text;

  const softMatches = result.match(/\u00ad/g);
  if (softMatches) {
    rejoinedCount += softMatches.length;
    result = result.replace(/\u00ad\s*\n\s*/g, '').replace(/\u00ad/g, '');
  }

  result = result.replace(
    /([A-Za-z]{2,})[-\u2010\u2011]\s*\n\s*([a-z]{2,})/g,
    (_match, left: string, right: string) => {
      if (KEEP_HYPHEN_PREFIXES.has(left.toLowerCase())) {
        return `${left}-${right}`;
      }
      rejoinedCount += 1;
      return `${left}${right}`;
    }
  );

  return { text: result, rejoinedCount };
}

export function cleanBodyProse(text: string): string {
  const normalized = normalizeUnicodeText(text)
    .replace(/(?<=[a-z.,;!?"'\u201d])\[\d{1,3}\]/g, '')
    .replace(/[\u00b9\u00b2\u00b3\u2070\u2074-\u2079]+/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const paragraphs = normalized.split(/\n{2,}/);
  const cleaned: string[] = [];

  for (const para of paragraphs) {
    const joined = para
      .trim()
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ');
    if (joined) cleaned.push(joined);
  }

  return cleaned.join('\n\n');
}

export function isChapterHeading(
  text: string,
  options: {
    styleName?: string;
    fontSize?: number;
    medianFontSize?: number;
  } = {}
): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 130) return false;

  if (CHAPTER_HEADING_PATTERNS.some((pat) => pat.test(cleaned))) {
    return true;
  }

  if (options.styleName) {
    const lower = options.styleName.toLowerCase().trim();
    if (
      lower === 'title' ||
      lower === 'heading 1' ||
      lower === 'heading 2' ||
      lower === 'heading1' ||
      lower === 'heading2' ||
      lower === 'chapter' ||
      lower === 'chapter title'
    ) {
      return true;
    }
  }

  if (
    typeof options.fontSize === 'number' &&
    typeof options.medianFontSize === 'number' &&
    options.medianFontSize > 0 &&
    options.fontSize >= options.medianFontSize * 1.48 &&
    /^[A-Z0-9]/.test(cleaned) &&
    !/["\u201c\u201d]/.test(cleaned) &&
    !/[.?!,;]$/.test(cleaned) &&
    cleaned.split(/\s+/).length <= 10
  ) {
    return true;
  }

  return false;
}
