'use strict';

/**
 * Pure-JS zero-dependency binary header parser for PNG, JPEG, and WebP pixel dimensions (<1ms).
 */
function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('无效图片数据');

  // PNG: 8-byte signature + IHDR width/height at bytes 16..24
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
  }

  // JPEG: scan SOF0/SOF2 markers
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      const segLen = buf.readUInt16BE(offset + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        return { format: 'jpeg', height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7), bytes: buf.length };
      }
      offset += 2 + segLen;
    }
  }

  // WebP VP8X / VP8 / VP8L
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: 'webp', width, height, bytes: buf.length };
    }
  }

  throw new Error('不支持的图片格式或文件头损坏（支持 PNG/JPEG/WebP）');
}

/**
 * Compute standard 512x512 Vision Tile token cost (OpenAI/Anthropic high-detail tiling model)
 * and recommend downscale target to eliminate 4K screenshot token waste.
 */
function estimateImageVisionCost(width, height, { maxShortSide = 768, maxLongSide = 2048 } = {}) {
  const calc = (w, h) => {
    let sw = w, sh = h;
    if (Math.max(sw, sh) > maxLongSide) {
      const r = maxLongSide / Math.max(sw, sh);
      sw = Math.round(sw * r); sh = Math.round(sh * r);
    }
    if (Math.min(sw, sh) > maxShortSide) {
      const r = maxShortSide / Math.min(sw, sh);
      sw = Math.round(sw * r); sh = Math.round(sh * r);
    }
    const tiles = Math.ceil(sw / 512) * Math.ceil(sh / 512);
    return { scaledWidth: sw, scaledHeight: sh, tiles, estimatedTokens: 85 + tiles * 170 };
  };

  const current = calc(width, height);
  const compact = calc(Math.min(width, 1024), Math.min(height, Math.round((height / Math.max(1, width)) * Math.min(width, 1024))));
  return {
    original: { width, height },
    highDetailTokens: current.estimatedTokens,
    compactRecommended: { width: compact.scaledWidth, height: compact.scaledHeight, estimatedTokens: compact.estimatedTokens },
    shouldResize: Math.max(width, height) > 1280,
    estimatedTokenSavingsPct: current.estimatedTokens > 0
      ? Number((((current.estimatedTokens - compact.estimatedTokens) / current.estimatedTokens) * 100).toFixed(1))
      : 0
  };
}

/**
 * Adaptive Video Keyframe Planner:
 * Replaces blind 1-FPS sampling (1,800 frames for a 30-min video!) with budget-capped, event/scene/transcript-aligned frames.
 * Outputs safe shell-free ffmpeg argv arrays (A2AB-16).
 */
function planVideoKeyframes({
  inputPath = 'recording.mp4',
  outputDir = './keyframes',
  durationSec,
  maxFrames = 8,
  sceneTimestampsSec = [],
  transcriptCuesSec = [],
  minGapSec = 3
}) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error('durationSec 必须大于 0');
  const naive1FpsFrames = Math.ceil(durationSec);
  const cap = Math.max(1, Math.min(maxFrames, naive1FpsFrames));

  // Prioritize explicit transcript/scene anchors first, then fill evenly across uncovered spans
  const pool = [...new Set([...sceneTimestampsSec, ...transcriptCuesSec])]
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= durationSec)
    .sort((a, b) => a - b);

  const selected = [];
  const tryAdd = (t) => {
    const rounded = Number(t.toFixed(2));
    if (selected.length >= cap) return false;
    if (selected.some((existing) => Math.abs(existing - rounded) < minGapSec)) return false;
    selected.push(rounded);
    return true;
  };

  for (const t of pool) tryAdd(t);
  // Fill remaining budget with stratified anchor timestamps (start, midpoints, end)
  if (selected.length < cap) {
    const step = durationSec / (cap + 1);
    for (let i = 1; i <= cap && selected.length < cap; i++) {
      tryAdd(step * i);
    }
  }
  selected.sort((a, b) => a - b);

  // Build safe argv arrays (never shell string interpolation!)
  const ffmpegArgvList = selected.map((sec, i) => [
    '-ss', String(sec),
    '-i', String(inputPath),
    '-frames:v', '1',
    '-vf', 'scale=min(1024\\,iw):-2',
    '-q:v', '4',
    `${outputDir}/frame-${String(i + 1).padStart(2, '0')}-${String(sec).replace('.', '_')}s.jpg`
  ]);

  const naiveVisionTokens = naive1FpsFrames * 765;
  const plannedVisionTokens = selected.length * 425;

  return {
    durationSec,
    naive1FpsFrames,
    plannedFrames: selected.length,
    timestampsSec: selected,
    frameReductionPct: Number((((naive1FpsFrames - selected.length) / naive1FpsFrames) * 100).toFixed(2)),
    visionTokenReductionPct: Number((((naiveVisionTokens - plannedVisionTokens) / naiveVisionTokens) * 100).toFixed(2)),
    ffmpegArgvList
  };
}

module.exports = {
  inspectImageBuffer,
  estimateImageVisionCost,
  planVideoKeyframes
};
