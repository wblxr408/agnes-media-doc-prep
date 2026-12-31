'use strict';
const { indexDocument, sliceDocument, planVideoKeyframes } = require('../src/index.cjs');

// Simulate 60-page (~36,000 CJK chars) tech report + 30-min product recording
const sections = Array.from({ length: 16 }, (_, i) =>
  `## ${i + 1}. 第 ${i + 1} 节技术说明\n` + (i === 9 ? '实测关键指标：demo-020 首轮通过 8/10（80%）。\n' : '') + '这里是模型研发与实验分析的详细正文段落。'.repeat(110)
).join('\n');

const t0 = performance.now();
const idx = indexDocument(sections, { docName: '60-page-tech-report.md' });
const sliced = sliceDocument(sections, idx, { query: 'demo-020 8/10', maxTokens: 3500 });
const video = planVideoKeyframes({ durationSec: 1800, maxFrames: 8, sceneTimestampsSec: [12, 125, 640] });
const elapsedMs = Number((performance.now() - t0).toFixed(2));

console.log(JSON.stringify({
  benchmark: 'agnes-media-doc-prep (60-page report + 30-min recording)',
  elapsedMs,
  fullDocEstimatedTokens: idx.totalEstimatedTokens,
  tocTokens: idx.tocEstimatedTokens,
  slicedTokens: sliced.usedTokens,
  docTokenReductionPct: Number((((idx.totalEstimatedTokens - sliced.usedTokens) / idx.totalEstimatedTokens) * 100).toFixed(1)),
  videoVisionTokenReductionPct: video.visionTokenReductionPct
}, null, 2));
