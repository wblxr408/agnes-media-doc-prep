'use strict';
const { sha256Buffer } = require('./cache-store.cjs');

/**
 * Calibrated mixed CJK + Latin token estimator (much closer to real BPE tokenizers than naive chars/4).
 * CJK characters average ~1.35 tokens/char on mixed UTF-8/GPT/Claude tokenizers; Latin/code ~0.28 tokens/char.
 */
function estimateTokens(text) {
  const s = String(text || '');
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.35 + other * 0.28);
}

/**
 * Progressive Disclosure Structural Indexer for Markdown & plain docs.
 * Produces a tiny TOC manifest with exact UTF-8 byte offsets (ContextRail compatible) so Agents fetch ONLY needed sections.
 */
function indexDocument(rawText, { docName = 'document.md' } = {}) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  const fullBuf = Buffer.from(normalized, 'utf8');
  const lines = normalized.split('\n');

  const sections = [];
  let cur = null;
  let byteCursor = 0;

  const flush = (endLine, endByte) => {
    if (!cur) return;
    const sliceText = fullBuf.subarray(cur.byteStart, endByte).toString('utf8');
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
      preview: sliceText.replace(/^#+[^\n]*\n?/, '').trim().slice(0, 110)
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + (i < lines.length - 1 ? 1 : 0);
    const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (hMatch) {
      flush(i, byteCursor);
      cur = { level: hMatch[1].length, heading: hMatch[2], lineStart: i + 1, byteStart: byteCursor };
    } else if (!cur && line.trim()) {
      cur = { level: 0, heading: '(导语/前置内容)', lineStart: i + 1, byteStart: byteCursor };
    }
    byteCursor += lineBytes;
  }
  flush(lines.length, fullBuf.length);

  const totalTokens = estimateTokens(normalized);
  const tocManifest = {
    docName,
    contentHash: sha256Buffer(fullBuf),
    totalBytes: fullBuf.length,
    totalLines: lines.length,
    totalEstimatedTokens: totalTokens,
    sectionCount: sections.length,
    sections
  };
  tocManifest.tocEstimatedTokens = estimateTokens(JSON.stringify(sections.map((s) => ({ id: s.sectionId, h: s.heading, tok: s.estimatedTokens }))));
  return tocManifest;
}

/**
 * Fetch exact section(s) within a strict token budget (progressive disclosure).
 */
function sliceDocument(rawText, index, { sectionIds = [], query = '', maxTokens = 2000 } = {}) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  const fullBuf = Buffer.from(normalized, 'utf8');
  let candidates = index.sections;

  if (sectionIds.length > 0) {
    const wanted = new Set(sectionIds);
    candidates = candidates.filter((s) => wanted.has(s.sectionId));
  } else if (query && query.trim()) {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    candidates = candidates
      .map((s) => {
        const text = fullBuf.subarray(s.byteStart, s.byteEnd).toString('utf8').toLowerCase();
        const score = terms.reduce((acc, t) => acc + (s.heading.toLowerCase().includes(t) ? 3 : 0) + (text.includes(t) ? 1 : 0), 0);
        return { section: s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.section);
  }

  const picked = [];
  let usedTokens = 0;
  let truncated = false;

  for (const s of candidates) {
    const content = fullBuf.subarray(s.byteStart, s.byteEnd).toString('utf8');
    if (usedTokens + s.estimatedTokens <= maxTokens) {
      picked.push({ sectionId: s.sectionId, heading: s.heading, byteStart: s.byteStart, byteEnd: s.byteEnd, estimatedTokens: s.estimatedTokens, content });
      usedTokens += s.estimatedTokens;
    } else if (picked.length === 0) {
      // Fit partial head of first requested section rather than returning empty
      const ratio = Math.max(0.1, maxTokens / Math.max(1, s.estimatedTokens));
      const trimmed = content.slice(0, Math.floor(content.length * ratio));
      picked.push({ sectionId: s.sectionId, heading: s.heading, byteStart: s.byteStart, byteEnd: s.byteStart + Buffer.byteLength(trimmed, 'utf8'), estimatedTokens: estimateTokens(trimmed), content: trimmed, truncated: true });
      usedTokens += estimateTokens(trimmed);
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
