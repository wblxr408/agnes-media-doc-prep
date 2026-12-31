'use strict';
const { sha256Buffer } = require('./cache-store.cjs');

function isCjkCodePoint(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x323af)
  );
}

/**
 * Calibrated mixed CJK + Latin token estimator (much closer to real BPE tokenizers than naive chars/4).
 * CJK characters average ~1.35 tokens/char on mixed UTF-8/GPT/Claude tokenizers; Latin/code ~0.28 tokens/char.
 */
function estimateTokens(text) {
  const s = String(text || '');
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    if (isCjkCodePoint(cp)) cjk++;
    else other++;
    i += cp > 0xffff ? 2 : 1;
  }
  return Math.ceil(cjk * 1.35 + other * 0.28);
}

function sliceByCodePoints(text, maxCodePoints) {
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxCodePoints) {
    const cp = text.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    count++;
  }
  return text.slice(0, i);
}

function truncateToTokenBudget(text, maxTokens) {
  if (maxTokens <= 0 || !text) return '';
  let cjk = 0;
  let other = 0;
  let cutIndex = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const isCjk = isCjkCodePoint(cp);
    const nextCjk = isCjk ? cjk + 1 : cjk;
    const nextOther = isCjk ? other : other + 1;
    if (Math.ceil(nextCjk * 1.35 + nextOther * 0.28) > maxTokens) break;
    cjk = nextCjk;
    other = nextOther;
    i += step;
    cutIndex = i;
  }

  // Avoid splitting a CRLF pair between \r and \n
  if (
    cutIndex > 0 &&
    cutIndex < text.length &&
    text.charCodeAt(cutIndex - 1) === 0x0d &&
    text.charCodeAt(cutIndex) === 0x0a
  ) {
    cutIndex--;
  }

  return text.slice(0, cutIndex);
}

function splitLinesPreserveEol(str) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x0d) {
      if (i + 1 < str.length && str.charCodeAt(i + 1) === 0x0a) {
        lines.push({ text: str.slice(start, i), eol: '\r\n' });
        i++;
        start = i + 1;
      } else {
        lines.push({ text: str.slice(start, i), eol: '\r' });
        start = i + 1;
      }
    } else if (code === 0x0a) {
      lines.push({ text: str.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  lines.push({ text: str.slice(start), eol: '' });
  return lines;
}

/**
 * Progressive Disclosure Structural Indexer for Markdown & plain docs.
 * Produces a tiny TOC manifest with exact UTF-8 byte offsets (ContextRail compatible) so Agents fetch ONLY needed sections.
 */
function indexDocument(rawText, { docName = 'document.md' } = {}) {
  const fullBuf = Buffer.isBuffer(rawText) ? rawText : Buffer.from(String(rawText || ''), 'utf8');
  const raw = Buffer.isBuffer(rawText) ? rawText.toString('utf8') : String(rawText || '');
  const lines = splitLinesPreserveEol(raw);

  const sections = [];
  let cur = null;
  let byteCursor = 0;
  let activeFence = null; // { char: '`' | '~', len: number }

  const flush = (endLine, endByte) => {
    if (!cur) return;
    const sliceText = fullBuf.subarray(cur.byteStart, endByte).toString('utf8');
    const previewBody = sliceText.replace(/^\uFEFF? {0,3}#+[^\r\n]*(?:\r\n|\n|\r)?/, '').trim();
    sections.push({
      sectionId: `SEC-${String(sections.length + 1).padStart(2, '0')}`,
      level: cur.level,
      heading: cur.heading,
      lineStart: cur.lineStart,
      lineEnd: endLine,
      byteStart: cur.byteStart,
      byteEnd: endByte,
      chars: sliceText.length,
      estimatedTokens: estimateTokens(sliceText),
      preview: sliceByCodePoints(previewBody, 110)
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const { text: line, eol } = lines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + Buffer.byteLength(eol, 'utf8');
    const matchLine = i === 0 && line.startsWith('\uFEFF') ? line.slice(1) : line;

    if (activeFence) {
      const closeRe = activeFence.char === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = matchLine.match(closeRe);
      if (closeMatch && closeMatch[1].length >= activeFence.len) {
        activeFence = null;
      }
    } else {
      const openFence = matchLine.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (openFence && (openFence[1][0] === '~' || !openFence[2].includes('`'))) {
        if (!cur) {
          cur = { level: 0, heading: '(导语/前置内容)', lineStart: i + 1, byteStart: byteCursor };
        }
        activeFence = { char: openFence[1][0], len: openFence[1].length };
      } else {
        const hMatch = matchLine.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
        if (hMatch) {
          flush(i, byteCursor);
          cur = { level: hMatch[1].length, heading: hMatch[2], lineStart: i + 1, byteStart: byteCursor };
        } else if (!cur && matchLine.trim()) {
          cur = { level: 0, heading: '(导语/前置内容)', lineStart: i + 1, byteStart: byteCursor };
        }
      }
    }

    byteCursor += lineBytes;
  }
  flush(lines.length, fullBuf.length);

  const totalTokens = estimateTokens(raw);
  const tocManifest = {
    docName,
    contentHash: sha256Buffer(fullBuf),
    totalBytes: fullBuf.length,
    totalLines: lines.length,
    totalEstimatedTokens: totalTokens,
    sectionCount: sections.length,
    sections
  };
  tocManifest.tocEstimatedTokens = estimateTokens(
    JSON.stringify(sections.map((s) => ({ id: s.sectionId, h: s.heading, tok: s.estimatedTokens })))
  );
  return tocManifest;
}

/**
 * Fetch exact section(s) within a strict token budget (progressive disclosure).
 */
function sliceDocument(rawText, index, { sectionIds = [], query = '', maxTokens = 2000 } = {}) {
  if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error('maxTokens 必须是大于 0 的有限数值');
  }

  const fullBuf = Buffer.isBuffer(rawText) ? rawText : Buffer.from(String(rawText || ''), 'utf8');
  let candidates = Array.isArray(index?.sections) ? index.sections : [];
  const decodedCache = new Map();

  if (sectionIds.length > 0) {
    const wanted = new Set(sectionIds);
    candidates = candidates.filter((s) => wanted.has(s.sectionId));
  } else if (query && query.trim()) {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    candidates = candidates
      .map((s) => {
        const rawSlice = fullBuf.subarray(s.byteStart, s.byteEnd).toString('utf8');
        const textLower = rawSlice.toLowerCase();
        const headingLower = s.heading.toLowerCase();
        const score = terms.reduce(
          (acc, t) => acc + (headingLower.includes(t) ? 3 : 0) + (textLower.includes(t) ? 1 : 0),
          0
        );
        return { section: s, score, rawSlice };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => {
        decodedCache.set(x.section.sectionId, x.rawSlice);
        return x.section;
      });
  }

  const decodeSection = (s) => {
    if (decodedCache.has(s.sectionId)) return decodedCache.get(s.sectionId);
    return fullBuf.subarray(s.byteStart, s.byteEnd).toString('utf8');
  };

  const decodeSectionWindow = (s, remainingTokens) => {
    if (decodedCache.has(s.sectionId)) return decodedCache.get(s.sectionId);
    const maxWindowBytes = (Math.floor(remainingTokens / 0.28) + 4) * 4;
    if (s.byteEnd - s.byteStart <= maxWindowBytes) {
      return fullBuf.subarray(s.byteStart, s.byteEnd).toString('utf8');
    }
    let winEnd = Math.min(s.byteEnd, s.byteStart + maxWindowBytes);
    // Align window end on a UTF-8 code point boundary (do not cut inside a multi-byte sequence)
    while (winEnd > s.byteStart && winEnd < s.byteEnd && (fullBuf[winEnd] & 0xc0) === 0x80) {
      winEnd--;
    }
    return fullBuf.subarray(s.byteStart, winEnd).toString('utf8');
  };

  const picked = [];
  let usedTokens = 0;
  let truncated = false;

  for (const s of candidates) {
    if (usedTokens >= maxTokens) {
      truncated = true;
      break;
    }

    const sectionTokens = Number.isFinite(s.estimatedTokens)
      ? s.estimatedTokens
      : estimateTokens(decodeSection(s));

    // Pre-check token budget BEFORE decoding section bytes to UTF-8
    if (usedTokens + sectionTokens <= maxTokens) {
      const content = decodeSection(s);
      picked.push({
        sectionId: s.sectionId,
        heading: s.heading,
        byteStart: s.byteStart,
        byteEnd: s.byteEnd,
        estimatedTokens: sectionTokens,
        content
      });
      usedTokens += sectionTokens;
    } else if (picked.length === 0) {
      const remaining = maxTokens - usedTokens;
      const content = decodeSectionWindow(s, remaining);
      const trimmed = truncateToTokenBudget(content, remaining);
      if (trimmed.length > 0) {
        const trimmedTokens = estimateTokens(trimmed);
        picked.push({
          sectionId: s.sectionId,
          heading: s.heading,
          byteStart: s.byteStart,
          byteEnd: s.byteStart + Buffer.byteLength(trimmed, 'utf8'),
          estimatedTokens: trimmedTokens,
          content: trimmed,
          truncated: true
        });
        usedTokens += trimmedTokens;
      }
      truncated = true;
      break;
    } else {
      truncated = true;
    }
  }

  return {
    contentHash: index.contentHash,
    budgetTokens: maxTokens,
    usedTokens,
    savedTokensVsFullDoc: Math.max(0, index.totalEstimatedTokens - usedTokens),
    truncated,
    slices: picked
  };
}

module.exports = { estimateTokens, indexDocument, sliceDocument };
