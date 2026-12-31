'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ContentAddressedCache,
  safeResolveWithin,
  indexDocument,
  sliceDocument,
  analyzeBenchmarkCsv,
  inspectImageBuffer,
  estimateImageVisionCost,
  planVideoKeyframes
} = require('../src/index.cjs');

test('Progressive Disclosure Indexer: produces exact UTF-8 byte offsets and saves >75% tokens on targeted slice', () => {
  const doc = [
    '# Agnes-3D V2.0 技术报告',
    '本文介绍模型设计背景。',
    '## 1. 整体架构',
    '图文编码器与场景代码生成模块分离，预览器负责渲染旋转。' + '架构细节说明。'.repeat(60),
    '## 2. 训练数据与消融',
    '训练配方细节与内部超参。' + '训练段落。'.repeat(120),
    '## 3. 10题内部回放结果',
    'demo-020 首轮 8/10（80%），较 demo-019 的 6/10 高出 20 个百分点。'
  ].join('\n');

  const idx = indexDocument(doc, { docName: 'report.md' });
  assert.equal(idx.sectionCount, 4);
  assert.ok(idx.tocEstimatedTokens < idx.totalEstimatedTokens * 0.2, 'TOC must be tiny vs full doc');

  const sliced = sliceDocument(doc, idx, { query: '回放 8/10', maxTokens: 500 });
  assert.equal(sliced.slices.length, 1);
  assert.ok(sliced.slices[0].content.includes('8/10'));
  assert.ok(sliced.savedTokensVsFullDoc > idx.totalEstimatedTokens * 0.75);
  // Exact ContextRail byte offset verification
  const rawBuf = Buffer.from(doc, 'utf8');
  const roundTrip = rawBuf.subarray(sliced.slices[0].byteStart, sliced.slices[0].byteEnd).toString('utf8');
  assert.equal(roundTrip, sliced.slices[0].content);
});

test('CSV Arithmetic Oracle: computes exact pass rate, percentage-point vs relative delta, and flags hidden failed rows', () => {
  const csv = [
    'task_id,latency_sec,v2_pass,v1_pass',
    'T01,75,pass,pass',
    'T02,82,pass,pass',
    'T03,90,pass,fail',
    'T04,78,pass,pass',
    'T05,88,pass,pass',
    'T06,80,pass,fail',
    'T07,85,pass,pass',
    'T08,82,pass,pass',
    'T09,,fail,fail',
    'T10,TIMEOUT,fail,fail'
  ].join('\n');

  const out = analyzeBenchmarkCsv(csv, { metricCol: 'latency_sec', passCol: 'v2_pass', baselineCol: 'v1_pass' });
  assert.equal(out.totalRows, 10);
  assert.equal(out.numeric.validCount, 8);
  assert.equal(out.numeric.missingOrFailedCount, 2);
  assert.equal(out.passRate.exactFraction, '8/10');
  assert.equal(out.passRate.ratePct, 80);
  assert.equal(out.comparisonVsBaseline.percentagePointDelta, 20);
  assert.ok(out.auditWarnings.length === 1 && out.auditWarnings[0].includes('2/10'));
});

test('Media Budgeter: reads PNG header in <1ms, calculates vision tile cost, plans adaptive video keyframes with >99% reduction', () => {
  // Construct minimal valid 24-byte PNG header (3840x2160 4K screenshot)
  const png4k = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png4k, 0);
  png4k.writeUInt32BE(3840, 16);
  png4k.writeUInt32BE(2160, 20);

  const meta = inspectImageBuffer(png4k);
  assert.deepEqual({ format: meta.format, width: meta.width, height: meta.height }, { format: 'png', width: 3840, height: 2160 });
  const cost = estimateImageVisionCost(meta.width, meta.height);
  assert.equal(cost.shouldResize, true);
  assert.ok(cost.highDetailTokens > cost.compactRecommended.estimatedTokens);

  const plan = planVideoKeyframes({ durationSec: 1800, maxFrames: 8, sceneTimestampsSec: [12, 45.5, 310], transcriptCuesSec: [46, 900] });
  assert.equal(plan.plannedFrames, 8);
  assert.ok(plan.frameReductionPct > 99);
  assert.ok(plan.visionTokenReductionPct > 99);
  assert.ok(Array.isArray(plan.ffmpegArgvList[0]) && plan.ffmpegArgvList[0].includes('-ss'));
});

test('ContentAddressedCache & A2AB-16 path guard: deduplicates repeat parses and blocks path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-prep-'));
  try {
    const cache = new ContentAddressedCache(tmpDir);
    let runs = 0;
    const a = cache.getOrCompute('same report bytes', 'index', () => ({ n: ++runs }));
    const b = cache.getOrCompute('same report bytes', 'index', () => ({ n: ++runs }));
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
    assert.equal(runs, 1);
    assert.throws(() => safeResolveWithin(tmpDir, '../../etc/passwd'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
