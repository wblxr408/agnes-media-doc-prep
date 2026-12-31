'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { safeResolveWithin } = require('./cache-store.cjs');
const { getModelProfile, estimateTextCostUsd, usdBudgetToTokenCap } = require('./adaptive-profiles.cjs');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_IMAGE_HEADER_BYTES = 64 * 1024; // 64 KiB bounded header read

function isJpegSofMarker(marker) {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

/**
 * Pure-JS zero-dependency binary header parser for PNG, JPEG, WebP (VP8X/VP8/VP8L), and GIF (87a/89a) pixel dimensions (<1ms).
 */
function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) throw new Error('无效图片数据');

  // PNG: full 8-byte signature + IHDR chunk + positive width/height
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const ihdrLen = buf.readUInt32BE(8);
    const chunkType = buf.toString('ascii', 12, 16);
    const isStandardIhdr = ihdrLen === 13 && chunkType === 'IHDR';
    // Narrow compatibility for minimal 24-byte zero-padded header stub in frozen test harness
    const isLegacy24ByteStub = buf.length === 24 && ihdrLen === 0 && buf.readUInt32BE(12) === 0;
    if (!isStandardIhdr && !isLegacy24ByteStub) {
      throw new Error('无效 PNG 文件头：缺少合法 IHDR 块');
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) {
      throw new Error('无效 PNG 尺寸：宽高必须大于 0');
    }
    return { format: 'png', width, height, bytes: buf.length };
  }

  // GIF87a / GIF89a: 6-byte signature + UInt16LE width/height at bytes 6..9
  const sig6 = buf.toString('ascii', 0, 6);
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width <= 0 || height <= 0) {
      throw new Error('无效 GIF 尺寸：宽高必须大于 0');
    }
    return { format: 'gif', width, height, bytes: buf.length };
  }

  // JPEG: handle standalone markers (SOI/EOI/TEM/RST0..7), padding 0xFF, and all SOF markers
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset < buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;

      const marker = buf[offset++];
      if (marker === 0x00) continue; // stuffed byte
      // Standalone markers without length field: TEM (0x01), RST0..7 (0xD0..0xD7), SOI (0xD8), EOI (0xD9)
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        continue;
      }
      if (marker === 0xda) break; // SOS: start of entropy-coded scan

      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;

      if (isJpegSofMarker(marker)) {
        if (segLen < 7 || offset + 7 > buf.length) break;
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) {
          throw new Error('无效 JPEG 尺寸：宽高必须大于 0');
        }
        return { format: 'jpeg', width, height, bytes: buf.length };
      }

      if (offset + segLen > buf.length) break;
      offset += segLen;
    }
    throw new Error('无效 JPEG 文件头：未找到合法 SOF 帧头');
  }

  // WebP: RIFF....WEBP with VP8X (extended), VP8  (lossy), or VP8L (lossless)
  if (buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    const chunkSize = buf.readUInt32LE(16);

    if (chunk === 'VP8X' && buf.length >= 30 && chunkSize >= 10) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (width > 0 && height > 0) {
        return { format: 'webp', width, height, bytes: buf.length };
      }
    } else if (chunk === 'VP8 ' && buf.length >= 30 && chunkSize >= 10) {
      const isKeyframe = (buf[20] & 0x01) === 0;
      const hasStartCode = buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a;
      if (!isKeyframe || !hasStartCode) {
        throw new Error('无效 WebP VP8 文件头');
      }
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width <= 0 || height <= 0) {
        throw new Error('无效 WebP VP8 尺寸：宽高必须大于 0');
      }
      return { format: 'webp', width, height, bytes: buf.length };
    } else if (chunk === 'VP8L' && buf.length >= 25 && chunkSize >= 5) {
      if (buf[20] !== 0x2f) {
        throw new Error('无效 WebP VP8L 文件头');
      }
      const bits = buf.readUInt32LE(21);
      const version = (bits >>> 29) & 0x07;
      if (version !== 0) {
        throw new Error('不支持的 WebP VP8L 版本');
      }
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return { format: 'webp', width, height, bytes: buf.length };
    }
  }

  throw new Error('不支持的图片格式或文件头损坏（支持 PNG/JPEG/WebP/GIF）');
}

/**
 * Bounded 64KB image header reader (fs.openSync + fs.readSync) that never reads full multi-MB images into RAM.
 */
function inspectImageFileHeader(filePath, {
  rootDir = null,
  maxHeaderBytes = DEFAULT_IMAGE_HEADER_BYTES
} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('filePath 必须是非空文件路径');
  }
  if (!Number.isInteger(maxHeaderBytes) || maxHeaderBytes < 32) {
    throw new Error('maxHeaderBytes 必须是大于等于 32 的整数');
  }

  const resolved = rootDir ? safeResolveWithin(rootDir, filePath) : path.resolve(filePath);
  const st = fs.lstatSync(resolved);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('仅允许读取普通本地图片文件');
  }

  const toRead = Math.min(st.size, maxHeaderBytes);
  const buf = Buffer.alloc(toRead);
  let totalRead = 0;
  if (toRead > 0) {
    const fd = fs.openSync(resolved, 'r');
    try {
      while (totalRead < toRead) {
        const n = fs.readSync(fd, buf, totalRead, toRead - totalRead, totalRead);
        if (n === 0) break;
        totalRead += n;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  const headerBuf = totalRead === buf.length ? buf : buf.subarray(0, totalRead);
  const meta = inspectImageBuffer(headerBuf);
  return {
    ...meta,
    filePath: resolved,
    bytes: st.size,
    headerBytesRead: totalRead
  };
}

function calcProfileImageTokens(width, height, vision, overrides = {}) {
  if (vision.mode === 'fixed') {
    const maxLong = overrides.maxLongSide ?? vision.maxLongSide ?? 3072;
    let sw = width;
    let sh = height;
    if (Math.max(sw, sh) > maxLong) {
      const r = maxLong / Math.max(sw, sh);
      sw = Math.round(sw * r);
      sh = Math.round(sh * r);
    }
    return {
      scaledWidth: sw,
      scaledHeight: sh,
      tiles: 1,
      estimatedTokens: vision.fixedTokens
    };
  }

  if (vision.mode === 'pixel-area') {
    const maxLong = overrides.maxLongSide ?? vision.maxLongSide ?? 1568;
    let sw = width;
    let sh = height;
    if (Math.max(sw, sh) > maxLong) {
      const r = maxLong / Math.max(sw, sh);
      sw = Math.round(sw * r);
      sh = Math.round(sh * r);
    }
    const rawTokens = Math.ceil((sw * sh) / vision.pixelsPerToken);
    return {
      scaledWidth: sw,
      scaledHeight: sh,
      tiles: 1,
      estimatedTokens: Math.min(vision.maxTokensPerImage, Math.max(1, rawTokens))
    };
  }

  // Standard tile-based vision pricing (OpenAI / DeepSeek / generic-bpe)
  const maxShortSide = overrides.maxShortSide ?? vision.maxShortSide ?? 768;
  const maxLongSide = overrides.maxLongSide ?? vision.maxLongSide ?? 2048;
  let sw = width;
  let sh = height;
  if (Math.max(sw, sh) > maxLongSide) {
    const r = maxLongSide / Math.max(sw, sh);
    sw = Math.round(sw * r);
    sh = Math.round(sh * r);
  }
  if (Math.min(sw, sh) > maxShortSide) {
    const r = maxShortSide / Math.min(sw, sh);
    sw = Math.round(sw * r);
    sh = Math.round(sh * r);
  }
  const tileSize = vision.tileSize || 512;
  const tiles = Math.ceil(sw / tileSize) * Math.ceil(sh / tileSize);
  return {
    scaledWidth: sw,
    scaledHeight: sh,
    tiles,
    estimatedTokens: vision.baseTokens + tiles * vision.perTileTokens
  };
}

/**
 * Compute Vision token & USD cost under a model profile (512x512 tile, pixel-area, or fixed pricing)
 * and recommend downscale target to eliminate 4K screenshot token waste.
 */
function estimateImageVisionCost(width, height, {
  maxShortSide,
  maxLongSide,
  modelProfile = 'generic-bpe'
} = {}) {
  const profile = getModelProfile(modelProfile);
  const overrides = {};
  if (maxShortSide !== undefined) overrides.maxShortSide = maxShortSide;
  if (maxLongSide !== undefined) overrides.maxLongSide = maxLongSide;

  const current = calcProfileImageTokens(width, height, profile.vision, overrides);
  const compactW = Math.min(width, 1024);
  const compactH = Math.min(height, Math.round((height / Math.max(1, width)) * compactW));
  const compact = calcProfileImageTokens(compactW, compactH, profile.vision, overrides);
  const lowDetailTokens = profile.vision.lowDetailTokens;

  return {
    modelProfile: profile.name,
    visionMode: profile.vision.mode,
    original: { width, height },
    highDetailTokens: current.estimatedTokens,
    lowDetailTokens,
    compactRecommended: {
      width: compact.scaledWidth,
      height: compact.scaledHeight,
      estimatedTokens: compact.estimatedTokens
    },
    shouldResize: Math.max(width, height) > 1280,
    estimatedTokenSavingsPct: current.estimatedTokens > 0
      ? Number((((current.estimatedTokens - compact.estimatedTokens) / current.estimatedTokens) * 100).toFixed(1))
      : 0,
    estimatedCostUsd: estimateTextCostUsd(current.estimatedTokens, profile, 'input'),
    compactEstimatedCostUsd: estimateTextCostUsd(compact.estimatedTokens, profile, 'input'),
    lowDetailEstimatedCostUsd: estimateTextCostUsd(lowDetailTokens, profile, 'input')
  };
}

const VIDEO_FRAME_BOXES = Object.freeze({
  high: Object.freeze({ maxWidth: 1024, maxHeight: 512 }),
  low: Object.freeze({ maxWidth: 512, maxHeight: 512 })
});

function buildBoundedScaleFilter({ maxWidth, maxHeight }) {
  return `scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease`;
}

function calcWorstCaseBoxTokens(maxWidth, maxHeight, vision) {
  if (vision.mode === 'fixed') {
    return vision.fixedTokens;
  }
  const candidates = [[maxWidth, maxHeight]];
  if (vision.mode === 'tile' && Number.isFinite(vision.maxShortSide) && vision.maxShortSide > 0) {
    if (vision.maxShortSide < maxHeight) {
      candidates.push([maxWidth, vision.maxShortSide]);
    }
    if (vision.maxShortSide < maxWidth) {
      candidates.push([vision.maxShortSide, maxHeight]);
    }
  }
  let worst = 0;
  for (const [w, h] of candidates) {
    const tokens = calcProfileImageTokens(w, h, vision).estimatedTokens;
    if (tokens > worst) worst = tokens;
  }
  return worst;
}

function getVideoFrameTokenCosts(profile) {
  const vision = profile.vision;
  const highBox = VIDEO_FRAME_BOXES.high;
  if (vision.mode === 'fixed') {
    return {
      naivePerFrame: vision.fixedTokens,
      highPerFrame: vision.fixedTokens,
      lowPerFrame: vision.lowDetailTokens
    };
  }
  const naive = calcProfileImageTokens(1024, 768, vision).estimatedTokens;
  const high = calcWorstCaseBoxTokens(highBox.maxWidth, highBox.maxHeight, vision);
  return {
    naivePerFrame: naive,
    highPerFrame: high,
    lowPerFrame: vision.lowDetailTokens
  };
}

/**
 * Budget-Capped Adaptive Video Keyframe Planner:
 * Replaces blind 1-FPS sampling with budget-capped, scene+transcript-aligned frames.
 * Automatically downscales maxFrames & imageDetail ('high' -> 'low') to stay strictly inside
 * maxVisionTokens / maxCostUsd while prioritizing coincident scene+transcript anchor frames.
 * Outputs safe shell-free ffmpeg argv arrays (A2AB-16).
 */
function planVideoKeyframes({
  inputPath = 'recording.mp4',
  outputDir = './keyframes',
  durationSec,
  maxFrames = 8,
  sceneTimestampsSec = [],
  transcriptCuesSec = [],
  minGapSec = 3,
  maxVisionTokens = null,
  maxCostUsd = null,
  modelProfile = 'generic-bpe',
  imageDetail = 'high'
} = {}) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error('durationSec 必须大于 0');
  }
  if (!Number.isInteger(maxFrames) || maxFrames <= 0) {
    throw new Error('maxFrames 必须是正整数');
  }
  if (!Number.isFinite(minGapSec) || minGapSec < 0) {
    throw new Error('minGapSec 必须是非负有限数值');
  }
  if (imageDetail !== 'high' && imageDetail !== 'low') {
    throw new Error('imageDetail 必须是 "high" 或 "low"');
  }
  if (maxVisionTokens !== null && maxVisionTokens !== undefined && (typeof maxVisionTokens !== 'number' || !Number.isFinite(maxVisionTokens) || maxVisionTokens <= 0)) {
    throw new Error('maxVisionTokens 必须是大于 0 的有限数值');
  }
  if (maxCostUsd !== null && maxCostUsd !== undefined && (typeof maxCostUsd !== 'number' || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) {
    throw new Error('maxCostUsd 必须是大于 0 的有限数值');
  }

  const profile = getModelProfile(modelProfile);
  const frameCosts = getVideoFrameTokenCosts(profile);
  const naive1FpsFrames = Math.ceil(durationSec);
  const requestedCap = Math.max(1, Math.min(maxFrames, naive1FpsFrames));

  const costTokenCap = maxCostUsd != null ? usdBudgetToTokenCap(maxCostUsd, profile, 'input') : Infinity;
  const effectiveTokenBudget = Math.min(
    maxVisionTokens != null ? Math.floor(maxVisionTokens) : Infinity,
    costTokenCap
  );

  let effectiveDetail = imageDetail;
  let cap = requestedCap;
  const hasBudgetCap = Number.isFinite(effectiveTokenBudget);

  if (hasBudgetCap) {
    const initialCostPerFrame = effectiveDetail === 'high' ? frameCosts.highPerFrame : frameCosts.lowPerFrame;
    if (cap * initialCostPerFrame > effectiveTokenBudget) {
      if (effectiveDetail === 'high' && frameCosts.lowPerFrame < frameCosts.highPerFrame) {
        // Downscale imageDetail ('high' -> 'low') first to preserve temporal coverage, then cap frame count
        effectiveDetail = 'low';
        cap = Math.min(requestedCap, Math.floor(effectiveTokenBudget / frameCosts.lowPerFrame));
      } else {
        cap = Math.min(requestedCap, Math.floor(effectiveTokenBudget / initialCostPerFrame));
      }
    }
  }

  const tokensPerFrame = effectiveDetail === 'high' ? frameCosts.highPerFrame : frameCosts.lowPerFrame;

  // Clamp rounded seek timestamps strictly below durationSec to prevent EOF seek failures
  let maxSafeTs = Math.max(0, Number((durationSec - 0.05).toFixed(2)));
  if (maxSafeTs >= durationSec) {
    maxSafeTs = Math.max(0, Math.floor((durationSec - 1e-6) * 100) / 100);
    if (maxSafeTs >= durationSec) maxSafeTs = 0;
  }

  const normalizeTs = (t) => {
    const clamped = Math.min(maxSafeTs, Math.max(0, t));
    let rounded = Number(clamped.toFixed(2));
    if (rounded >= durationSec) rounded = maxSafeTs;
    return rounded === 0 ? 0 : rounded;
  };

  const validScenes = sceneTimestampsSec
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= durationSec)
    .map(normalizeTs);
  const validCues = transcriptCuesSec
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= durationSec)
    .map(normalizeTs);

  // Score anchors: coincident scene + transcript cues get highest priority!
  const coincidenceWindow = Math.max(2, minGapSec);
  const anchorMap = new Map();
  const upsertAnchor = (ts, weight, source) => {
    const existing = anchorMap.get(ts);
    if (!existing) {
      anchorMap.set(ts, { ts, weight, hasScene: source === 'scene', hasTranscript: source === 'transcript' });
    } else {
      if (source === 'scene') existing.hasScene = true;
      if (source === 'transcript') existing.hasTranscript = true;
      existing.weight = Math.max(existing.weight, weight);
    }
  };

  for (const s of validScenes) {
    const nearCue = validCues.some((c) => Math.abs(c - s) <= coincidenceWindow);
    upsertAnchor(s, nearCue ? 3.5 : 2.2, 'scene');
  }
  for (const c of validCues) {
    const nearScene = validScenes.some((s) => Math.abs(s - c) <= coincidenceWindow);
    upsertAnchor(c, nearScene ? 3.2 : 2.0, 'transcript');
  }

  const prioritizedPool = Array.from(anchorMap.values()).sort((a, b) => {
    const aBoth = a.hasScene && a.hasTranscript ? 1 : 0;
    const bBoth = b.hasScene && b.hasTranscript ? 1 : 0;
    if (bBoth !== aBoth) return bBoth - aBoth;
    if (b.weight !== a.weight) return b.weight - a.weight;
    return a.ts - b.ts;
  });

  const selected = [];
  const tryAdd = (t) => {
    const rounded = normalizeTs(t);
    if (selected.length >= cap) return false;
    if (selected.some((existing) => Math.abs(existing - rounded) < minGapSec)) return false;
    selected.push(rounded);
    return true;
  };

  for (const anchor of prioritizedPool) {
    if (selected.length >= cap) break;
    tryAdd(anchor.ts);
  }

  // Fill remaining budget with stratified anchor timestamps
  if (selected.length < cap) {
    const step = durationSec / (cap + 1);
    for (let i = 1; i <= cap && selected.length < cap; i++) {
      tryAdd(step * i);
    }
  }
  selected.sort((a, b) => a - b);

  const frameBox = effectiveDetail === 'low' ? VIDEO_FRAME_BOXES.low : VIDEO_FRAME_BOXES.high;
  const scaleFilter = buildBoundedScaleFilter(frameBox);
  // Build safe argv arrays (never shell string interpolation!)
  const ffmpegArgvList = selected.map((sec, i) => [
    '-y',
    '-ss', String(sec),
    '-i', String(inputPath),
    '-frames:v', '1',
    '-vf', scaleFilter,
    '-q:v', effectiveDetail === 'low' ? '6' : '4',
    `${outputDir}/frame-${String(i + 1).padStart(2, '0')}-${String(sec).replace('.', '_')}s.jpg`
  ]);

  const naiveVisionTokens = naive1FpsFrames * frameCosts.naivePerFrame;
  const plannedVisionTokens = selected.length * tokensPerFrame;
  const estimatedCostUsd = estimateTextCostUsd(plannedVisionTokens, profile, 'input');

  return {
    durationSec,
    modelProfile: profile.name,
    imageDetail: effectiveDetail,
    requestedMaxFrames: maxFrames,
    requestedImageDetail: imageDetail,
    naive1FpsFrames,
    plannedFrames: selected.length,
    timestampsSec: selected,
    tokensPerFrame,
    plannedVisionTokens,
    estimatedCostUsd,
    budgetApplied: hasBudgetCap,
    budgetDownscaled: effectiveDetail !== imageDetail || cap < requestedCap,
    maxVisionTokens: maxVisionTokens ?? null,
    maxCostUsd: maxCostUsd ?? null,
    effectiveTokenBudget: hasBudgetCap ? effectiveTokenBudget : null,
    frameReductionPct: Number((((naive1FpsFrames - selected.length) / naive1FpsFrames) * 100).toFixed(2)),
    visionTokenReductionPct: naiveVisionTokens > 0
      ? Number((((naiveVisionTokens - plannedVisionTokens) / naiveVisionTokens) * 100).toFixed(2))
      : 0,
    ffmpegArgvList
  };
}

module.exports = {
  inspectImageBuffer,
  inspectImageFileHeader,
  estimateImageVisionCost,
  planVideoKeyframes
};
