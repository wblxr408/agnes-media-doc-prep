'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha256Buffer, safeResolveWithin } = require('./cache-store.cjs');
const {
  isCjkCodePoint,
  isCodeSymbolCodePoint,
  getModelProfile,
  resolveValidatedMultiplier,
  estimateTokensFromCounts,
  estimateTokens,
  estimateTextCostUsd,
  usdBudgetToTokenCap,
  classifyQueryIntent,
  isMarkdownTableDataRow,
  countNumericTokensInLine,
  finalizeSectionProfile,
  analyzeDocumentProfile
} = require('./adaptive-profiles.cjs');

const DEFAULT_RANGE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB single-slice safety ceiling (A2AB-05)
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const ASCII_CHAR_CLASS = new Uint8Array(128);
for (let cp = 0; cp < 128; cp++) {
  if (cp >= 0x30 && cp <= 0x39) {
    ASCII_CHAR_CLASS[cp] = 1;
  } else if (cp === 0x7c) {
    ASCII_CHAR_CLASS[cp] = 3;
  } else if (isCodeSymbolCodePoint(cp)) {
    ASCII_CHAR_CLASS[cp] = 2;
  }
}

function decodeStrictUtf8Buffer(buf) {
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch (cause) {
    const err = new Error(`INVALID_UTF8_INPUT: 输入 Buffer 包含无效 UTF-8 字节序列，无法保证精确字节偏移 (${cause.message})`);
    err.code = 'INVALID_UTF8_INPUT';
    err.cause = cause;
    throw err;
  }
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

function truncateToTokenBudget(text, maxTokens, { modelProfile = 'generic-bpe', calibrator = null } = {}) {
  if (maxTokens <= 0 || !text) return '';
  const profile = getModelProfile(modelProfile);
  const c = profile.coefficients;
  const sameNonCjk = c.latin === c.code && c.latin === c.digit;
  const mult = resolveValidatedMultiplier(profile.name, calibrator);

  let cjk = 0;
  let latin = 0;
  let code = 0;
  let digit = 0;
  let cutIndex = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    let nextCjk = cjk;
    let nextLatin = latin;
    let nextCode = code;
    let nextDigit = digit;

    if (isCjkCodePoint(cp)) {
      nextCjk++;
    } else if (cp >= 0x30 && cp <= 0x39) {
      nextDigit++;
    } else if (isCodeSymbolCodePoint(cp)) {
      nextCode++;
    } else {
      nextLatin++;
    }

    const raw = sameNonCjk
      ? nextCjk * c.cjk + (nextLatin + nextCode + nextDigit) * c.latin
      : nextCjk * c.cjk + nextLatin * c.latin + nextCode * c.code + nextDigit * c.digit;

    if (Math.ceil(raw * mult) > maxTokens) break;

    cjk = nextCjk;
    latin = nextLatin;
    code = nextCode;
    digit = nextDigit;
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

  let result = text.slice(0, cutIndex);
  const tokenOpts = { modelProfile: profile, calibrator };
  while (result.length > 0 && estimateTokens(result, tokenOpts) > maxTokens) {
    let trimEnd = result.length - 1;
    if (
      trimEnd > 0 &&
      result.charCodeAt(trimEnd) >= 0xdc00 &&
      result.charCodeAt(trimEnd) <= 0xdfff &&
      result.charCodeAt(trimEnd - 1) >= 0xd800 &&
      result.charCodeAt(trimEnd - 1) <= 0xdbff
    ) {
      trimEnd--;
    }
    if (
      trimEnd > 0 &&
      trimEnd < text.length &&
      text.charCodeAt(trimEnd - 1) === 0x0d &&
      text.charCodeAt(trimEnd) === 0x0a
    ) {
      trimEnd--;
    }
    result = result.slice(0, trimEnd);
  }

  return result;
}

function scanRangeCharClassesAndUtf8Bytes(str, start, end, out) {
  let cjk = 0;
  let latin = 0;
  let code = 0;
  let digit = 0;
  let utf8Bytes = 0;
  let hasPipe = false;

  for (let i = start; i < end; ) {
    const ch = str.charCodeAt(i);
    if (ch < 0x80) {
      utf8Bytes += 1;
      const cls = ASCII_CHAR_CLASS[ch];
      if (cls === 0) {
        latin++;
      } else if (cls === 1) {
        digit++;
      } else {
        code++;
        if (cls === 3) hasPipe = true;
      }
      i++;
    } else {
      let cp = ch;
      let step = 1;
      if (ch >= 0xd800 && ch <= 0xdbff && i + 1 < end) {
        const low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = ((ch - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          step = 2;
        }
      }
      if (isCjkCodePoint(cp)) {
        cjk++;
      } else {
        latin++;
      }
      utf8Bytes += step === 2 ? 4 : (ch <= 0x7ff ? 2 : 3);
      i += step;
    }
  }

  out.cjk = cjk;
  out.latin = latin;
  out.code = code;
  out.digit = digit;
  out.bytes = utf8Bytes;
  out.hasPipe = hasPipe;
  return utf8Bytes;
}

function hasNonWhitespaceInRange(str, start, end) {
  for (let i = start; i < end; i++) {
    const ch = str.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0b && ch !== 0x0c && ch !== 0xa0 && ch !== 0xfeff) {
      if (!/\s/.test(str[i])) return true;
    }
  }
  return false;
}

function createSectionAccumulator() {
  return {
    counts: { cjk: 0, latin: 0, code: 0, digit: 0 },
    chars: 0,
    lineCount: 0,
    fencedChars: 0,
    codeBlocks: 0,
    tableRows: 0,
    numericTokens: 0
  };
}

function decodeUtf8Prefix(fullBuf, startByte, endByte, maxBytes = 4096) {
  if (endByte - startByte <= maxBytes) {
    return fullBuf.subarray(startByte, endByte).toString('utf8');
  }
  let winEnd = startByte + maxBytes;
  while (winEnd > startByte && winEnd < endByte && (fullBuf[winEnd] & 0xc0) === 0x80) {
    winEnd--;
  }
  return fullBuf.subarray(startByte, winEnd).toString('utf8');
}

/**
 * Progressive Disclosure Structural Indexer for Markdown & plain docs.
 * Produces a tiny TOC manifest with exact UTF-8 byte offsets (ContextRail compatible)
 * and single-pass O(N) per-section content density profiles so Agents fetch ONLY needed sections.
 */
function indexDocument(rawText, {
  docName = 'document.md',
  modelProfile = 'generic-bpe',
  calibrator = null
} = {}) {
  const profile = getModelProfile(modelProfile);
  const isBuf = Buffer.isBuffer(rawText);
  const raw = isBuf ? decodeStrictUtf8Buffer(rawText) : String(rawText || '');
  const fullBuf = isBuf ? rawText : Buffer.from(raw, 'utf8');
  const rawLen = raw.length;

  const sections = [];
  const totalCounts = { cjk: 0, latin: 0, code: 0, digit: 0 };
  let cur = null;
  let byteCursor = 0;
  let activeFence = null; // { char: '`' | '~', charCode: number, len: number, closeRe: RegExp }

  const flush = (endLine, endByte) => {
    if (!cur) return;
    let previewSrc = decodeUtf8Prefix(fullBuf, cur.byteStart, endByte, 4096);
    let previewBody = previewSrc.replace(/^\uFEFF? {0,3}#+[^\r\n]*(?:\r\n|\n|\r)?/, '').trim();
    if (previewBody.length < 110 && endByte - cur.byteStart > 4096) {
      previewSrc = fullBuf.subarray(cur.byteStart, endByte).toString('utf8');
      previewBody = previewSrc.replace(/^\uFEFF? {0,3}#+[^\r\n]*(?:\r\n|\n|\r)?/, '').trim();
    }
    const sectionTokens = estimateTokensFromCounts(cur.acc.counts, { modelProfile: profile, calibrator });
    sections.push({
      sectionId: `SEC-${String(sections.length + 1).padStart(2, '0')}`,
      level: cur.level,
      heading: cur.heading,
      lineStart: cur.lineStart,
      lineEnd: endLine,
      byteStart: cur.byteStart,
      byteEnd: endByte,
      chars: cur.acc.chars,
      estimatedTokens: sectionTokens,
      preview: sliceByCodePoints(previewBody, 110),
      _acc: cur.acc
    });
  };

  const lineCounts = { cjk: 0, latin: 0, code: 0, digit: 0, bytes: 0, hasPipe: false };
  let pos = 0;
  let lineIndex = 0;
  let done = false;

  // Streaming O(1)-auxiliary-memory line cursor over raw (no lines[] array materialization)
  while (!done) {
    let lineEnd = pos;
    while (lineEnd < rawLen) {
      const ch = raw.charCodeAt(lineEnd);
      if (ch === 0x0d || ch === 0x0a) break;
      lineEnd++;
    }

    let nextPos = lineEnd;
    if (lineEnd < rawLen) {
      if (raw.charCodeAt(lineEnd) === 0x0d) {
        nextPos = lineEnd + 1 < rawLen && raw.charCodeAt(lineEnd + 1) === 0x0a ? lineEnd + 2 : lineEnd + 1;
      } else {
        nextPos = lineEnd + 1;
      }
    } else {
      done = true;
    }

    const lineChars = nextPos - pos;
    const matchStart = lineIndex === 0 && pos < lineEnd && raw.charCodeAt(pos) === 0xfeff ? pos + 1 : pos;

    // Single-pass exact char-class count + pipe detection + UTF-8 byte length across [pos, nextPos)
    const lineBytes = scanRangeCharClassesAndUtf8Bytes(raw, pos, nextPos, lineCounts);
    totalCounts.cjk += lineCounts.cjk;
    totalCounts.latin += lineCounts.latin;
    totalCounts.code += lineCounts.code;
    totalCounts.digit += lineCounts.digit;

    let lead = matchStart;
    const maxLead = Math.min(lineEnd, matchStart + 3);
    while (lead < maxLead && raw.charCodeAt(lead) === 0x20) lead++;
    const firstCh = lead < lineEnd ? raw.charCodeAt(lead) : -1;

    let cachedMatchLine = null;
    const getMatchLine = () => {
      if (cachedMatchLine === null) {
        cachedMatchLine = raw.slice(matchStart, lineEnd);
      }
      return cachedMatchLine;
    };

    let isFencedLine = false;
    let openedFence = false;

    if (activeFence) {
      isFencedLine = true;
      if (firstCh === activeFence.charCode) {
        const closeMatch = getMatchLine().match(activeFence.closeRe);
        if (closeMatch && closeMatch[1].length >= activeFence.len) {
          activeFence = null;
        }
      }
    } else {
      if (firstCh === 0x60 || firstCh === 0x7e) {
        const openFence = getMatchLine().match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (openFence && (openFence[1][0] === '~' || !openFence[2].includes('`'))) {
          if (!cur) {
            cur = {
              level: 0,
              heading: '(导语/前置内容)',
              lineStart: lineIndex + 1,
              byteStart: byteCursor,
              acc: createSectionAccumulator()
            };
          }
          const fenceChar = openFence[1][0];
          activeFence = {
            char: fenceChar,
            charCode: fenceChar.charCodeAt(0),
            len: openFence[1].length,
            closeRe: fenceChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/
          };
          isFencedLine = true;
          openedFence = true;
        }
      }
      if (!openedFence) {
        let matchedHeading = false;
        if (firstCh === 0x23) {
          const hMatch = getMatchLine().match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
          if (hMatch) {
            flush(lineIndex, byteCursor);
            cur = {
              level: hMatch[1].length,
              heading: hMatch[2],
              lineStart: lineIndex + 1,
              byteStart: byteCursor,
              acc: createSectionAccumulator()
            };
            matchedHeading = true;
          }
        }
        if (!matchedHeading && !cur && hasNonWhitespaceInRange(raw, matchStart, lineEnd)) {
          cur = {
            level: 0,
            heading: '(导语/前置内容)',
            lineStart: lineIndex + 1,
            byteStart: byteCursor,
            acc: createSectionAccumulator()
          };
        }
      }
    }

    if (cur) {
      const acc = cur.acc;
      acc.counts.cjk += lineCounts.cjk;
      acc.counts.latin += lineCounts.latin;
      acc.counts.code += lineCounts.code;
      acc.counts.digit += lineCounts.digit;
      acc.chars += lineChars;
      acc.lineCount += 1;
      if (openedFence) acc.codeBlocks += 1;
      if (isFencedLine) {
        acc.fencedChars += lineChars;
      } else {
        if (lineCounts.hasPipe && isMarkdownTableDataRow(getMatchLine())) {
          acc.tableRows += 1;
        }
        if (lineCounts.digit > 0) {
          acc.numericTokens += countNumericTokensInLine(getMatchLine());
        }
      }
    }

    byteCursor += lineBytes;
    lineIndex++;
    pos = nextPos;
  }

  const totalLines = lineIndex;
  flush(totalLines, fullBuf.length);

  // Finalize per-section content density profiles in O(sectionCount)
  for (let idx = 0; idx < sections.length; idx++) {
    const s = sections[idx];
    s.profile = finalizeSectionProfile(s._acc, {
      heading: s.heading,
      level: s.level,
      index: idx,
      totalSections: sections.length
    });
    delete s._acc;
  }

  const totalTokens = estimateTokensFromCounts(totalCounts, { modelProfile: profile, calibrator });
  const tocManifest = {
    docName,
    modelProfile: profile.name,
    contentHash: sha256Buffer(fullBuf),
    totalBytes: fullBuf.length,
    totalLines,
    totalEstimatedTokens: totalTokens,
    estimatedFullDocCostUsd: estimateTextCostUsd(totalTokens, profile, 'input'),
    sectionCount: sections.length,
    sections
  };
  tocManifest.docProfile = analyzeDocumentProfile(tocManifest);
  tocManifest.tocEstimatedTokens = estimateTokens(
    JSON.stringify(sections.map((s) => ({ id: s.sectionId, h: s.heading, tok: s.estimatedTokens }))),
    { modelProfile: profile, calibrator }
  );
  return tocManifest;
}

function tokenizeQuery(query) {
  const rawTerms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const terms = [];
  for (const t of rawTerms) {
    const cleaned = t.replace(/^[?!.,;:"'()[\]{}（）？！。，；：“”]+|[?!.,;:"'()[\]{}（）？！。，；：“”]+$/g, '');
    if (cleaned) terms.push(cleaned);
  }
  return [...new Set(terms)];
}

function computeIntentBonus(section, intentInfo) {
  if (!intentInfo || intentInfo.intent === 'general') return 0;
  const p = section.profile;
  if (!p) return 0;
  const w = intentInfo.weights;

  if (intentInfo.intent === 'exact-metric') {
    const tablePart = p.tableRows > 0 ? Math.min(1, p.tableRows / 2) * w.tableNumericBoost * 0.65 : 0;
    const densityPart = p.tableNumericDensity * w.tableNumericBoost * 0.65;
    const numPart = p.numericTokens > 0 && p.tableRows === 0 ? Math.min(1, p.numericTokens / 4) * 1.4 : 0;
    return Number((tablePart + densityPart + numPart).toFixed(4));
  }

  if (intentInfo.intent === 'code-lookup') {
    const blockPart = p.codeBlocks > 0 ? w.codeBoost * 0.55 : 0;
    const ratioPart = Math.min(1, p.codeRatio * 2.2) * w.codeBoost * 0.65;
    return Number((blockPart + ratioPart).toFixed(4));
  }

  if (intentInfo.intent === 'summary-overview') {
    const levelPart = (section.level === 1 ? 0.55 : section.level === 2 ? 0.3 : 0) * w.summaryPositionBoost;
    const introPart = (p.isIntro ? 0.45 : 0) * w.summaryPositionBoost;
    const conclusionPart = (p.isConclusion ? 0.5 : 0) * w.summaryPositionBoost;
    const headingPart = (p.isSummaryHeading ? 0.75 : 0) * w.summaryPositionBoost;
    return Number((levelPart + introPart + conclusionPart + headingPart).toFixed(4));
  }

  return 0;
}

/**
 * Fetch exact section(s) within a strict token or USD budget (progressive disclosure).
 * Adapts scoring weights by query intent & section density profile, supports modelProfile/calibrator/maxCostUsd,
 * and avoids decoding sections outside budget.
 */
function sliceDocument(rawText, index, options = {}) {
  const {
    sectionIds = [],
    query = '',
    maxTokens,
    maxCostUsd = null,
    modelProfile = index?.modelProfile || 'generic-bpe',
    calibrator = null
  } = options || {};

  if (maxTokens !== undefined && (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0)) {
    throw new Error('maxTokens 必须是大于 0 的有限数值');
  }
  if (maxCostUsd !== null && maxCostUsd !== undefined && (typeof maxCostUsd !== 'number' || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) {
    throw new Error('maxCostUsd 必须是大于 0 的有限数值');
  }

  const profile = getModelProfile(modelProfile);
  const costTokenCap = maxCostUsd != null ? usdBudgetToTokenCap(maxCostUsd, profile, 'input') : null;
  let effectiveMaxTokens;
  if (maxTokens !== undefined && costTokenCap !== null) {
    effectiveMaxTokens = Math.min(maxTokens, costTokenCap);
  } else if (maxTokens !== undefined) {
    effectiveMaxTokens = maxTokens;
  } else if (costTokenCap !== null) {
    effectiveMaxTokens = costTokenCap;
  } else {
    effectiveMaxTokens = 2000;
  }

  const fullBuf = Buffer.isBuffer(rawText) ? rawText : Buffer.from(String(rawText || ''), 'utf8');
  const allSections = Array.isArray(index?.sections) ? index.sections : [];
  const decodedCache = new Map();
  let intentInfo = null;
  let rankedCandidates = [];
  const isQueryMode = sectionIds.length === 0 && Boolean(query && query.trim());

  if (sectionIds.length > 0) {
    const wanted = new Set(sectionIds);
    rankedCandidates = allSections
      .filter((s) => wanted.has(s.sectionId))
      .map((s) => ({ section: s, score: 1 }));
  } else if (isQueryMode) {
    intentInfo = classifyQueryIntent(query);
    const terms = tokenizeQuery(query);
    const weights = intentInfo.weights;

    const evaluated = allSections.map((s) => {
      const rawSlice = decodeStrictUtf8Buffer(fullBuf.subarray(s.byteStart, s.byteEnd));
      const textLower = rawSlice.toLowerCase();
      const headingLower = s.heading.toLowerCase();
      const lexicalScore = terms.reduce(
        (acc, t) => acc + (headingLower.includes(t) ? weights.heading : 0) + (textLower.includes(t) ? weights.lexical : 0),
        0
      );
      const intentBonus = computeIntentBonus(s, intentInfo);
      return {
        section: s,
        lexicalScore,
        intentBonus,
        score: Number((lexicalScore + intentBonus).toFixed(4)),
        rawSlice
      };
    });

    const lexicalMatched = evaluated.filter((x) => x.lexicalScore > 0);
    const activePool = lexicalMatched.length > 0
      ? lexicalMatched
      : evaluated.filter((x) => x.intentBonus > 0);

    activePool.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.lexicalScore !== a.lexicalScore) return b.lexicalScore - a.lexicalScore;
      return a.section.byteStart - b.section.byteStart;
    });

    rankedCandidates = activePool.map((x) => {
      decodedCache.set(x.section.sectionId, x.rawSlice);
      return { section: x.section, score: x.score };
    });
  } else {
    rankedCandidates = allSections.map((s) => ({ section: s, score: 1 }));
  }

  const decodeSection = (s) => {
    if (decodedCache.has(s.sectionId)) return decodedCache.get(s.sectionId);
    return decodeStrictUtf8Buffer(fullBuf.subarray(s.byteStart, s.byteEnd));
  };

  const tokenOpts = { modelProfile: profile, calibrator };

  const getSectionTokens = (s) => {
    if (s.profile && s.profile.counts) {
      return estimateTokensFromCounts(s.profile.counts, tokenOpts);
    }
    const mult = resolveValidatedMultiplier(profile.name, calibrator);
    if (Number.isFinite(s.estimatedTokens) && profile.name === (index?.modelProfile || 'generic-bpe') && mult === 1) {
      return s.estimatedTokens;
    }
    return estimateTokens(decodeSection(s), tokenOpts);
  };

  const decodeSectionWindow = (s, remainingTokens) => {
    if (decodedCache.has(s.sectionId)) return decodedCache.get(s.sectionId);
    const c = profile.coefficients;
    const mult = resolveValidatedMultiplier(profile.name, calibrator);
    const minCoeff = Math.max(0.05, Math.min(c.cjk, c.latin, c.code, c.digit) * mult);
    const maxWindowBytes = (Math.floor(remainingTokens / minCoeff) + 4) * 4;
    if (s.byteEnd - s.byteStart <= maxWindowBytes) {
      return decodeStrictUtf8Buffer(fullBuf.subarray(s.byteStart, s.byteEnd));
    }
    let winEnd = Math.min(s.byteEnd, s.byteStart + maxWindowBytes);
    while (winEnd > s.byteStart && winEnd < s.byteEnd && (fullBuf[winEnd] & 0xc0) === 0x80) {
      winEnd--;
    }
    return decodeStrictUtf8Buffer(fullBuf.subarray(s.byteStart, winEnd));
  };

  const acceptVerifiedSlice = (s, candidateContent, capTokens, remainingBudget, {
    score = null,
    includeScore = false,
    wasTruncated = false
  } = {}) => {
    const hardCap = Math.min(capTokens, remainingBudget);
    if (hardCap <= 0 || !candidateContent) return null;

    let finalContent = candidateContent;
    let finalTruncated = wasTruncated;
    let finalTokens = estimateTokens(finalContent, tokenOpts);

    if (finalTokens > hardCap) {
      finalContent = truncateToTokenBudget(finalContent, hardCap, tokenOpts);
      finalTruncated = true;
      finalTokens = finalContent.length > 0 ? estimateTokens(finalContent, tokenOpts) : 0;
    }

    if (!finalContent.length || finalTokens > hardCap) {
      return null;
    }

    const sliceObj = {
      sectionId: s.sectionId,
      heading: s.heading,
      byteStart: s.byteStart,
      byteEnd: finalTruncated ? s.byteStart + Buffer.byteLength(finalContent, 'utf8') : s.byteEnd,
      estimatedTokens: finalTokens,
      content: finalContent
    };
    if (includeScore) sliceObj.score = score;
    if (finalTruncated) sliceObj.truncated = true;
    return sliceObj;
  };

  const picked = [];
  let usedTokens = 0;
  let truncated = false;

  if (effectiveMaxTokens <= 0) {
    truncated = rankedCandidates.length > 0;
  } else if (
    isQueryMode &&
    rankedCandidates.length >= 2 &&
    effectiveMaxTokens >= 80 &&
    getSectionTokens(rankedCandidates[0].section) > effectiveMaxTokens
  ) {
    // Dynamic score-proportional budget split across top co-leading sections when #1 alone exceeds budget
    const topScore = rankedCandidates[0].score;
    const coLeaders = rankedCandidates
      .filter((c) => c.score >= topScore * 0.45)
      .slice(0, 3);
    let remainingScore = coLeaders.reduce((sum, c) => sum + Math.max(0.01, c.score), 0);

    for (let i = 0; i < coLeaders.length; i++) {
      const { section: s, score } = coLeaders[i];
      const remainingBudget = effectiveMaxTokens - usedTokens;
      if (remainingBudget <= 0) {
        truncated = true;
        break;
      }
      const sectionTokens = getSectionTokens(s);
      const isLastLeader = i === coLeaders.length - 1;
      const proportionalCap = isLastLeader
        ? remainingBudget
        : Math.min(
            remainingBudget,
            Math.max(30, Math.floor((remainingBudget * Math.max(0.01, score)) / Math.max(0.01, remainingScore)))
          );
      remainingScore -= Math.max(0.01, score);

      if (sectionTokens <= proportionalCap) {
        const content = decodeSection(s);
        const accepted = acceptVerifiedSlice(s, content, proportionalCap, remainingBudget, {
          score,
          includeScore: true,
          wasTruncated: false
        });
        if (accepted) {
          picked.push(accepted);
          usedTokens += accepted.estimatedTokens;
          if (accepted.truncated) truncated = true;
        } else {
          truncated = true;
        }
      } else {
        const content = decodeSectionWindow(s, proportionalCap);
        const trimmed = truncateToTokenBudget(content, proportionalCap, tokenOpts);
        const accepted = acceptVerifiedSlice(s, trimmed, proportionalCap, remainingBudget, {
          score,
          includeScore: true,
          wasTruncated: true
        });
        if (accepted) {
          picked.push(accepted);
          usedTokens += accepted.estimatedTokens;
        }
        truncated = true;
      }
    }
    if (rankedCandidates.length > coLeaders.length) truncated = true;
  } else {
    let candidateTokens = null;
    let suffixMinTokens = null;
    if (isQueryMode && rankedCandidates.length > 0) {
      const n = rankedCandidates.length;
      candidateTokens = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        candidateTokens[i] = getSectionTokens(rankedCandidates[i].section);
      }
      // Build O(N) suffix-min over score-qualified subsequent peers j > i (score[j] >= score[i] * 0.7).
      // Because rankedCandidates is sorted descending by score, the qualified window (i, right)
      // has monotonically non-decreasing endpoints, so a monotonic deque yields O(1) lookup per candidate.
      suffixMinTokens = new Float64Array(n);
      const deque = new Int32Array(n);
      let head = 0;
      let tail = 0;
      let right = 0;
      for (let i = 0; i < n; i++) {
        const threshold = rankedCandidates[i].score * 0.7;
        if (right <= i) right = i + 1;
        while (right < n && rankedCandidates[right].score >= threshold) {
          const tok = candidateTokens[right];
          while (tail > head && candidateTokens[deque[tail - 1]] >= tok) {
            tail--;
          }
          deque[tail++] = right;
          right++;
        }
        while (head < tail && deque[head] <= i) {
          head++;
        }
        suffixMinTokens[i] = head < tail ? candidateTokens[deque[head]] : Infinity;
      }
    }

    for (let i = 0; i < rankedCandidates.length; i++) {
      const { section: s, score } = rankedCandidates[i];
      const remainingBudget = effectiveMaxTokens - usedTokens;
      if (remainingBudget <= 0) {
        truncated = true;
        break;
      }

      const sectionTokens = candidateTokens ? candidateTokens[i] : getSectionTokens(s);

      // Pre-check token budget BEFORE decoding section bytes to UTF-8
      if (sectionTokens <= remainingBudget) {
        const content = decodeSection(s);
        const accepted = acceptVerifiedSlice(s, content, remainingBudget, remainingBudget, {
          score,
          includeScore: isQueryMode,
          wasTruncated: false
        });
        if (accepted) {
          picked.push(accepted);
          usedTokens += accepted.estimatedTokens;
          if (accepted.truncated) {
            truncated = true;
            break;
          }
        } else {
          truncated = true;
        }
      } else if (picked.length === 0) {
        const content = decodeSectionWindow(s, remainingBudget);
        const trimmed = truncateToTokenBudget(content, remainingBudget, tokenOpts);
        const accepted = acceptVerifiedSlice(s, trimmed, remainingBudget, remainingBudget, {
          score,
          includeScore: isQueryMode,
          wasTruncated: true
        });
        if (accepted) {
          picked.push(accepted);
          usedTokens += accepted.estimatedTokens;
        }
        truncated = true;
        break;
      } else if (isQueryMode && remainingBudget >= 40) {
        // O(1) check via precomputed suffixMinTokens whether a subsequent score-qualified peer fits whole
        const hasFittingPeer = suffixMinTokens[i] <= remainingBudget;
        if (!hasFittingPeer) {
          const content = decodeSectionWindow(s, remainingBudget);
          const trimmed = truncateToTokenBudget(content, remainingBudget, tokenOpts);
          const accepted = acceptVerifiedSlice(s, trimmed, remainingBudget, remainingBudget, {
            score,
            includeScore: true,
            wasTruncated: true
          });
          if (accepted) {
            picked.push(accepted);
            usedTokens += accepted.estimatedTokens;
          }
          truncated = true;
          break;
        }
        truncated = true;
      } else {
        truncated = true;
      }
    }
  }

  const fullDocTokensForProfile = index?.docProfile?.counts
    ? estimateTokensFromCounts(index.docProfile.counts, { modelProfile: profile, calibrator })
    : (Number.isFinite(index?.totalEstimatedTokens) ? index.totalEstimatedTokens : usedTokens);
  const savedTokensVsFullDoc = Math.max(0, fullDocTokensForProfile - usedTokens);

  return {
    contentHash: index.contentHash,
    modelProfile: profile.name,
    queryIntent: intentInfo
      ? { intent: intentInfo.intent, confidence: intentInfo.confidence, signals: intentInfo.signals }
      : null,
    budgetTokens: effectiveMaxTokens,
    maxCostUsd: maxCostUsd ?? null,
    usedTokens,
    estimatedCostUsd: estimateTextCostUsd(usedTokens, profile, 'input'),
    savedTokensVsFullDoc,
    savedCostUsdVsFullDoc: estimateTextCostUsd(savedTokensVsFullDoc, profile, 'input'),
    truncated,
    slices: picked
  };
}

/**
 * Bounded disk range reader using fs.openSync + fs.readSync.
 * Reads ONLY the exact [byteStart, byteEnd) bytes of an indexed section without loading large files into RAM.
 * Enforces A2AB-16 path sandbox (when rootDir provided), symlink rejection, and A2AB-05 slice byte ceiling.
 */
function readIndexedSection(filePath, section, rootDirOrOptions = null, extraOptions = {}) {
  let rootDir = null;
  let opts = extraOptions || {};
  if (typeof rootDirOrOptions === 'string') {
    rootDir = rootDirOrOptions;
  } else if (rootDirOrOptions && typeof rootDirOrOptions === 'object') {
    opts = { ...rootDirOrOptions, ...opts };
    rootDir = opts.rootDir || null;
  }

  const {
    maxBytes = DEFAULT_RANGE_MAX_BYTES,
    modelProfile = 'generic-bpe',
    calibrator = null
  } = opts;

  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('filePath 必须是非空文件路径');
  }
  if (!section || typeof section !== 'object') {
    throw new Error('section 必须是包含 byteStart/byteEnd 的章节对象');
  }
  const { byteStart, byteEnd } = section;
  if (!Number.isInteger(byteStart) || byteStart < 0) {
    throw new Error('section.byteStart 必须是非负整数');
  }
  if (!Number.isInteger(byteEnd) || byteEnd < byteStart) {
    throw new Error('section.byteEnd 必须是大于等于 byteStart 的整数');
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('maxBytes 必须是正整数');
  }

  const resolved = rootDir ? safeResolveWithin(rootDir, filePath) : path.resolve(filePath);
  const st = fs.lstatSync(resolved);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('仅允许读取普通本地文件');
  }
  if (byteEnd > st.size) {
    throw new Error(`区间越界: byteEnd (${byteEnd}) 超出文件实际字节数 (${st.size})`);
  }

  const length = byteEnd - byteStart;
  if (length > maxBytes) {
    throw new Error(`章节区间超出安全体积上限 (${length} > ${maxBytes})`);
  }

  const buf = Buffer.alloc(length);
  let totalRead = 0;
  if (length > 0) {
    const fd = fs.openSync(resolved, 'r');
    try {
      while (totalRead < length) {
        const n = fs.readSync(fd, buf, totalRead, length - totalRead, byteStart + totalRead);
        if (n === 0) break;
        totalRead += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (totalRead !== length) {
      throw new Error(`区间读取不完整: 预期 ${length} 字节，实际读取 ${totalRead} 字节`);
    }
  }

  const profile = getModelProfile(modelProfile);
  const content = decodeStrictUtf8Buffer(buf);
  const estimatedTokens = estimateTokens(content, { modelProfile: profile, calibrator });

  return {
    filePath: resolved,
    sectionId: section.sectionId ?? null,
    heading: section.heading ?? null,
    byteStart,
    byteEnd,
    bytesRead: totalRead,
    fileTotalBytes: st.size,
    modelProfile: profile.name,
    estimatedTokens,
    estimatedCostUsd: estimateTextCostUsd(estimatedTokens, profile, 'input'),
    content
  };
}

module.exports = {
  estimateTokens,
  indexDocument,
  sliceDocument,
  readIndexedSection
};
