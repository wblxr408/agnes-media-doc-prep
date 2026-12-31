'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  ContentAddressedCache,
  MODEL_PROFILES,
  TokenizerProfileRegistry,
  getModelProfile,
  registerModelProfile,
  listModelProfiles,
  estimateTokens,
  estimateTextCostUsd,
  usdBudgetToTokenCap,
  TokenizerCalibrator,
  classifyQueryIntent,
  analyzeDocumentProfile,
  indexDocument,
  sliceDocument,
  readIndexedSection,
  inspectImageFileHeader,
  estimateImageVisionCost,
  planVideoKeyframes
} = require('../src/index.cjs');

const CLI_PATH = path.resolve(__dirname, '../bin/agnes-prep.cjs');

function runCli(args, { input = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    input,
    windowsHide: true
  });
}

function createValidPngBuffer(width, height, extraPayloadBytes = 0) {
  const buf = Buffer.alloc(33 + extraPayloadBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

// ---------------------------------------------------------------------------
// 1. Model-Family Tokenizer Profiles, Custom Registration & USD Costing
// ---------------------------------------------------------------------------
test('R2-Profiles: supports all 5 built-in profiles, custom registration, vision rules, and USD cost estimation', () => {
  const expectedNames = [
    'generic-bpe',
    'openai-o200k',
    'anthropic-claude',
    'google-gemini',
    'deepseek-v3'
  ];
  for (const name of expectedNames) {
    assert.ok(MODEL_PROFILES[name], `built-in profile ${name} must exist in MODEL_PROFILES`);
    const p = getModelProfile(name);
    assert.equal(p.name, name);
    assert.ok(p.coefficients.cjk > 0 && p.coefficients.latin > 0);
    assert.ok(p.coefficients.code > 0 && p.coefficients.digit > 0);
    assert.ok(p.pricingUsdPer1M.input >= 0 && p.pricingUsdPer1M.output >= 0);
  }

  // Backward compatibility: omitted profile === generic-bpe === legacy 1.35 / 0.28
  const mixedText = 'Agnes-3D V2.0 技术报告：首轮 8/10（80%），const ok = fn(123);';
  assert.equal(estimateTokens(mixedText), estimateTokens(mixedText, { modelProfile: 'generic-bpe' }));

  // CJK compression order: deepseek-v3 < google-gemini < openai-o200k < anthropic-claude < generic-bpe
  const cjkSample = '深度评测报告与渐进式文档切片索引系统。'.repeat(25);
  const tDeepSeek = estimateTokens(cjkSample, { modelProfile: 'deepseek-v3' });
  const tGemini = estimateTokens(cjkSample, { modelProfile: 'google-gemini' });
  const tOpenai = estimateTokens(cjkSample, { modelProfile: 'openai-o200k' });
  const tClaude = estimateTokens(cjkSample, { modelProfile: 'anthropic-claude' });
  const tGeneric = estimateTokens(cjkSample, { modelProfile: 'generic-bpe' });
  assert.ok(tDeepSeek < tGemini && tGemini < tOpenai && tOpenai < tClaude && tClaude < tGeneric);

  // USD pricing & budget conversion reflect real profile cost ratios
  const costClaude = estimateTextCostUsd(100_000, 'anthropic-claude', 'input');
  const costDeepSeek = estimateTextCostUsd(100_000, 'deepseek-v3', 'input');
  assert.ok(costClaude > costDeepSeek * 5, 'Claude input USD must be significantly higher than DeepSeek-V3');
  assert.equal(usdBudgetToTokenCap(0.0025, 'openai-o200k', 'input'), 1000);
  assert.ok(usdBudgetToTokenCap(0.001, 'deepseek-v3', 'input') > usdBudgetToTokenCap(0.001, 'openai-o200k', 'input'));

  // Vision pricing rules per family: Google Gemini uses fixed image token pricing regardless of 4K vs VGA
  const gemini4k = estimateImageVisionCost(3840, 2160, { modelProfile: 'google-gemini' });
  const geminiVga = estimateImageVisionCost(640, 480, { modelProfile: 'google-gemini' });
  assert.equal(gemini4k.visionMode, 'fixed');
  assert.equal(gemini4k.highDetailTokens, 258);
  assert.equal(geminiVga.highDetailTokens, 258);
  assert.equal(gemini4k.lowDetailTokens, 66);

  // Anthropic Claude pixel-area pricing scales with image pixel area
  const claude4k = estimateImageVisionCost(3840, 2160, { modelProfile: 'anthropic-claude' });
  const claudeSmall = estimateImageVisionCost(640, 480, { modelProfile: 'anthropic-claude' });
  assert.equal(claude4k.visionMode, 'pixel-area');
  assert.ok(claude4k.highDetailTokens > claudeSmall.highDetailTokens);
  assert.ok(claude4k.highDetailTokens <= 1600);

  // Isolated TokenizerProfileRegistry & global registerModelProfile
  const isolated = new TokenizerProfileRegistry();
  isolated.register('local-qwen', {
    family: 'Local Qwen3',
    coefficients: { cjk: 0.65, latin: 0.25, code: 0.30, digit: 0.33 },
    pricingUsdPer1M: { input: 0.15, output: 0.45 }
  });
  assert.equal(isolated.has('local-qwen'), true);
  assert.throws(() => getModelProfile('local-qwen'), /未知模型配置/);

  const customName = 'custom-test-model-r2';
  const registered = registerModelProfile(customName, {
    family: 'Custom Test LLM',
    coefficients: { cjk: 0.5, latin: 0.2, code: 0.25, digit: 0.3 },
    pricingUsdPer1M: { input: 0.5, output: 1.5 },
    vision: { mode: 'fixed', fixedTokens: 128, lowDetailTokens: 64 }
  });
  assert.equal(registered.name, customName);
  assert.ok(listModelProfiles().some((p) => p.name === customName));
  assert.equal(estimateTokens('测试测试测试测试测试', { modelProfile: customName }), 5);
  assert.equal(estimateTextCostUsd(1_000_000, customName, 'input'), 0.5);
  assert.equal(estimateImageVisionCost(1920, 1080, { modelProfile: customName }).highDetailTokens, 128);
});

// ---------------------------------------------------------------------------
// 2. Runtime EWMA Tokenizer Feedback Calibrator & Persistence Round-Trip
// ---------------------------------------------------------------------------
test('R2-Calibrator: EWMA converges onto actual API tokens, clamps [0.5, 2.0], bounds history, and persists atomically', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-cal-'));
  const statePath = path.join(tmpDir, 'nested', 'calibrator-state.json');

  try {
    const cal = new TokenizerCalibrator({ alpha: 0.25, maxHistory: 8, statePath });
    assert.equal(cal.getMultiplier('openai-o200k'), 1.0);

    const sample = 'Agnes 工程文档与 Token 校准测试。'.repeat(40);
    const baseEst = estimateTokens(sample, { modelProfile: 'openai-o200k' });
    const targetActual = Math.round(baseEst * 1.4);

    // Feed 18 live API observations => EWMA should smoothly converge close to 1.4x
    let prev = cal.getMultiplier('openai-o200k');
    for (let i = 0; i < 18; i++) {
      const update = cal.recordObservation('openai-o200k', {
        estimatedTokens: baseEst,
        actualTokens: targetActual
      });
      assert.ok(update.multiplier >= prev, 'multiplier should move monotonically toward 1.4');
      prev = update.multiplier;
    }

    const convergedMult = cal.getMultiplier('openai-o200k');
    assert.ok(Math.abs(convergedMult - 1.4) < 0.015, `expected multiplier ~1.4, got ${convergedMult}`);
    const calibratedEst = estimateTokens(sample, { modelProfile: 'openai-o200k', calibrator: cal });
    assert.ok(Math.abs(calibratedEst - targetActual) / targetActual < 0.02, 'calibrated estimate must converge within 2% of actual');

    // Bounded history check
    const stats = cal.getStats('openai-o200k');
    assert.equal(stats.observations, 18);
    assert.equal(stats.history.length, 8);

    // Calibrated-input feedback mode (calibrated: true) also converges cleanly
    for (let i = 0; i < 15; i++) {
      const estWithCal = estimateTokens(sample, { modelProfile: 'deepseek-v3', calibrator: cal });
      const baseDs = estimateTokens(sample, { modelProfile: 'deepseek-v3' });
      cal.recordObservation('deepseek-v3', {
        estimatedTokens: estWithCal,
        actualTokens: Math.round(baseDs * 0.8),
        calibrated: true
      });
    }
    assert.ok(Math.abs(cal.getMultiplier('deepseek-v3') - 0.8) < 0.02);

    // Clamp bounds: extreme high & extreme low ratios never escape [0.5, 2.0]
    for (let i = 0; i < 20; i++) {
      cal.recordObservation('anthropic-claude', { estimatedTokens: 100, actualTokens: 99999 });
      cal.recordObservation('google-gemini', { estimatedTokens: 10000, actualTokens: 1 });
    }
    assert.ok(cal.getMultiplier('anthropic-claude') <= 2.0 && cal.getMultiplier('anthropic-claude') > 1.95);
    assert.ok(cal.getMultiplier('google-gemini') >= 0.5 && cal.getMultiplier('google-gemini') < 0.55);

    // Verify atomic persistence left no leftover .tmp files and round-trips identically
    const dirFiles = fs.readdirSync(path.dirname(statePath));
    assert.deepEqual(dirFiles, ['calibrator-state.json']);

    const reloaded = new TokenizerCalibrator({ statePath });
    assert.equal(reloaded.getMultiplier('openai-o200k'), cal.getMultiplier('openai-o200k'));
    assert.equal(reloaded.getMultiplier('deepseek-v3'), cal.getMultiplier('deepseek-v3'));
    assert.equal(reloaded.getStats('openai-o200k').observations, 18);
    assert.equal(reloaded.getStats('openai-o200k').history.length, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Intent-Adaptive Slicing, Density Profiling, USD Budget & Bounded Range Read
// ---------------------------------------------------------------------------
test('R2-Slicing: classifies intents, adapts ranking to table/code/summary sections, enforces maxCostUsd, and performs bounded disk range reads', () => {
  assert.equal(classifyQueryIntent('p95 latency benchmark table 80% 8/10').intent, 'exact-metric');
  assert.equal(classifyQueryIntent('overview of latency p95 benchmark table').intent, 'exact-metric');
  assert.equal(classifyQueryIntent('estimateTokens function code implementation').intent, 'code-lookup');
  assert.equal(classifyQueryIntent('TLDR architecture summary conclusion').intent, 'summary-overview');
  assert.equal(classifyQueryIntent('hello banana widget').intent, 'general');

  // Construct a balanced doc where ALL sections mention the shared token "AgnesEngine"
  const doc = [
    '# AgnesEngine Executive Summary',
    'AgnesEngine is a zero-dependency document and media preprocessing architecture.',
    'Its core goal is eliminating redundant token inflation across multi-agent pipelines.',
    '',
    '## Section A: AgnesEngine General Narrative',
    'Teams often discuss AgnesEngine during sprint reviews and design walkthroughs. ' +
      'General prose narrative describing workflow habits and team adoption. '.repeat(12),
    '',
    '## Section B: AgnesEngine Benchmark Results',
    'AgnesEngine evaluation numbers across 10 tasks:',
    '| Version | Latency (ms) | P95 (ms) | Pass Rate | Savings |',
    '|---------|--------------|----------|-----------|---------|',
    '| v1.0    | 142          | 185      | 6/10 60%  | 71.2%   |',
    '| v2.0    | 82           | 95       | 8/10 80%  | 93.7%   |',
    '',
    '## Section C: AgnesEngine Reference Usage',
    'Use AgnesEngine via the following snippet:',
    '```js',
    'const { indexDocument, sliceDocument } = require("agnes-media-doc-prep");',
    'function runAgnesEngine(rawBuffer, query) {',
    '  const idx = indexDocument(rawBuffer, { modelProfile: "openai-o200k" });',
    '  return sliceDocument(rawBuffer, idx, { query, maxCostUsd: 0.002 });',
    '}',
    'module.exports = { runAgnesEngine };',
    '```',
    '',
    '## Section D: Conclusion',
    'In conclusion, AgnesEngine cuts token bills while keeping deterministic precision.'
  ].join('\r\n');

  const idx = indexDocument(doc, { docName: 'agnes-spec.md', modelProfile: 'openai-o200k' });
  assert.equal(idx.modelProfile, 'openai-o200k');
  assert.equal(idx.sectionCount, 5);
  assert.ok(idx.docProfile.totalCodeBlocks >= 1);
  assert.ok(idx.docProfile.totalTableRows >= 3);
  assert.equal(analyzeDocumentProfile(idx).sectionCount, 5);

  // Verify section density profiles detected table vs code vs summary accurately
  const tableSec = idx.sections[2];
  const codeSec = idx.sections[3];
  const summarySec = idx.sections[0];
  assert.ok(tableSec.profile.tableRows >= 3 && tableSec.profile.tableNumericDensity > 0.3);
  assert.ok(codeSec.profile.codeBlocks === 1 && codeSec.profile.codeRatio > 0.4);
  assert.equal(summarySec.profile.isIntro, true);
  assert.equal(summarySec.profile.isSummaryHeading, true);

  // 1) exact-metric query hits the table/numeric section as #1
  const metricSlice = sliceDocument(doc, idx, {
    query: 'AgnesEngine p95 latency benchmark 80%',
    maxTokens: 120,
    modelProfile: 'openai-o200k'
  });
  assert.equal(metricSlice.queryIntent.intent, 'exact-metric');
  assert.equal(metricSlice.slices[0].sectionId, tableSec.sectionId);

  // 2) code-lookup query hits the fenced-code section as #1
  const codeSlice = sliceDocument(doc, idx, {
    query: 'AgnesEngine runAgnesEngine function code',
    maxTokens: 140,
    modelProfile: 'openai-o200k'
  });
  assert.equal(codeSlice.queryIntent.intent, 'code-lookup');
  assert.equal(codeSlice.slices[0].sectionId, codeSec.sectionId);

  // 3) summary-overview query (even with zero literal "TLDR" hit!) hits summary/conclusion
  const summarySlice = sliceDocument(doc, idx, {
    query: 'TLDR',
    maxTokens: 120,
    modelProfile: 'openai-o200k'
  });
  assert.equal(summarySlice.queryIntent.intent, 'summary-overview');
  assert.ok(
    summarySlice.slices.some((s) => s.sectionId === summarySec.sectionId || s.sectionId === idx.sections[4].sectionId),
    'summary-overview fallback must return intro or conclusion section'
  );

  // 4) Strict maxCostUsd enforcement & profile cost sensitivity
  const claudeTight = sliceDocument(doc, idx, {
    query: 'AgnesEngine',
    maxCostUsd: 0.00015, // $0.00015 @ $3/1M => 50 tokens max
    modelProfile: 'anthropic-claude'
  });
  assert.ok(claudeTight.budgetTokens <= 50);
  assert.ok(claudeTight.usedTokens <= claudeTight.budgetTokens);
  assert.ok(claudeTight.estimatedCostUsd <= 0.00015);

  const deepseekSameUsd = sliceDocument(doc, idx, {
    query: 'AgnesEngine',
    maxCostUsd: 0.00015, // $0.00015 @ $0.27/1M => 555 tokens max
    modelProfile: 'deepseek-v3'
  });
  assert.ok(deepseekSameUsd.budgetTokens > claudeTight.budgetTokens * 8);
  assert.ok(deepseekSameUsd.estimatedCostUsd <= 0.00015);

  // 4b) Dynamic proportional budget split when #1 exceeds budget alongside a strong co-leader
  const splitDoc = [
    '## Co-Leader Alpha Metrics',
    'AgnesSplit 指标 80% 延迟 95ms。' + '详细性能分析段落与数值 123。'.repeat(50),
    '## Co-Leader Beta Metrics',
    'AgnesSplit 指标 90% 延迟 72ms。' + '对照实验数据段落与数值 456。'.repeat(50)
  ].join('\n');
  const splitBuf = Buffer.from(splitDoc, 'utf8');
  const splitIdx = indexDocument(splitBuf, { modelProfile: 'openai-o200k' });
  const splitRes = sliceDocument(splitBuf, splitIdx, {
    query: 'AgnesSplit 指标 延迟',
    maxTokens: 200,
    modelProfile: 'openai-o200k'
  });
  assert.equal(splitRes.slices.length, 2, 'should dynamically allocate budget across both strong co-leaders');
  assert.ok(splitRes.usedTokens <= 200);
  for (const s of splitRes.slices) {
    assert.equal(s.content.isWellFormed(), true);
    assert.equal(splitBuf.subarray(s.byteStart, s.byteEnd).toString('utf8'), s.content);
  }

  // 4c) Zero wasted decode across model profile switch (uses precomputed O(1) section char counts)
  let decodeCalls = 0;
  const origSub = splitBuf.subarray.bind(splitBuf);
  const trackedSplitBuf = Buffer.from(splitBuf);
  trackedSplitBuf.subarray = (...args) => {
    decodeCalls++;
    return origSub(...args);
  };
  const sec1TokensDs = estimateTokens(splitDoc.split('\n## Co-Leader Beta')[0] + '\n', { modelProfile: 'deepseek-v3' });
  const crossProfileSlice = sliceDocument(trackedSplitBuf, splitIdx, {
    maxTokens: sec1TokensDs,
    modelProfile: 'deepseek-v3'
  });
  assert.equal(crossProfileSlice.slices.length, 1);
  assert.equal(crossProfileSlice.modelProfile, 'deepseek-v3');
  assert.equal(decodeCalls, 1, 'cross-profile budget pre-check must not decode skipped sections');

  // 5) Bounded disk range read (readIndexedSection) on a >1.5MB file fetches ONLY target bytes
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-range-'));
  try {
    const bigFile = path.join(tmpDir, 'large-doc.md');
    const bigPrefix = '# Giant Header\r\n' + 'Padding line for large file range read test.\r\n'.repeat(35000);
    const targetSectionText = '## Target Metrics Section\r\n精确区间读取验证：demo-020 首轮 8/10（80%）。\r\n';
    const bigSuffix = '## Trailing Appendix\r\nEnd of file.\r\n';
    const fullContent = bigPrefix + targetSectionText + bigSuffix;
    fs.writeFileSync(bigFile, fullContent, 'utf8');

    const bigIdx = indexDocument(fullContent, { docName: 'large-doc.md', modelProfile: 'openai-o200k' });
    const targetSec = bigIdx.sections.find((s) => s.heading === 'Target Metrics Section');
    assert.ok(targetSec && targetSec.byteStart > 1_000_000);

    const rangeResult = readIndexedSection('large-doc.md', targetSec, tmpDir, { modelProfile: 'openai-o200k' });
    assert.equal(rangeResult.bytesRead, targetSec.byteEnd - targetSec.byteStart);
    assert.ok(rangeResult.fileTotalBytes > 1_500_000);
    assert.ok(rangeResult.bytesRead < 256, 'must read only exact target section bytes, not full file');
    assert.equal(rangeResult.content, targetSectionText);

    // Security guards: path traversal blocked (A2AB-16) and maxBytes ceiling enforced (A2AB-05)
    assert.throws(() => readIndexedSection('../escape.md', targetSec, tmpDir), /路径越界/);
    assert.throws(() => readIndexedSection('large-doc.md', targetSec, tmpDir, { maxBytes: 10 }), /安全体积上限/);
    assert.throws(
      () => readIndexedSection('large-doc.md', { byteStart: 0, byteEnd: rangeResult.fileTotalBytes + 100 }, tmpDir),
      /区间越界/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Budget-Capped Adaptive Video Keyframe Planner
// ---------------------------------------------------------------------------
test('R2-VideoBudget: downscales detail and frame count under maxVisionTokens/maxCostUsd while prioritizing coincident scene+transcript anchors', () => {
  // High detail for openai-o200k is 425 tok/frame (8 frames = 3400 tokens); low detail is 85 tok/frame (8 frames = 680 tokens)
  // 1) Budget = 1000 tokens -> downscales detail 'high' -> 'low', retains all 8 frames (680 <= 1000)
  const detailDownscaled = planVideoKeyframes({
    durationSec: 1800,
    maxFrames: 8,
    maxVisionTokens: 1000,
    modelProfile: 'openai-o200k',
    sceneTimestampsSec: [15, 120, 600],
    transcriptCuesSec: [121, 900]
  });
  assert.equal(detailDownscaled.imageDetail, 'low');
  assert.equal(detailDownscaled.plannedFrames, 8);
  assert.equal(detailDownscaled.budgetDownscaled, true);
  assert.ok(detailDownscaled.plannedVisionTokens <= 1000);
  assert.ok(detailDownscaled.ffmpegArgvList[0].includes("scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease"));

  // 2) Tight budget = 200 tokens -> downscales BOTH detail ('high'->'low') AND maxFrames (8 -> 2 frames = 170 <= 200)
  // Coincident scene(120)+transcript(121) anchor MUST be prioritized over non-coincident earlier timestamp 15!
  const bothDownscaled = planVideoKeyframes({
    durationSec: 1800,
    maxFrames: 8,
    maxVisionTokens: 200,
    modelProfile: 'openai-o200k',
    sceneTimestampsSec: [15, 120, 600],
    transcriptCuesSec: [121, 900]
  });
  assert.equal(bothDownscaled.imageDetail, 'low');
  assert.equal(bothDownscaled.plannedFrames, 2);
  assert.ok(bothDownscaled.plannedVisionTokens <= 200);
  assert.ok(bothDownscaled.timestampsSec.includes(120), 'coincident scene+transcript anchor at 120s must be prioritized');

  // 3) Strict maxCostUsd enforcement on anthropic-claude ($3/1M input)
  // $0.002 @ $3/1M = 666 tokens; high detail ~700 tok/frame -> switches to low (256 tok/frame) & caps to 2 frames (512 tok <= 666)
  const usdCapped = planVideoKeyframes({
    durationSec: 900,
    maxFrames: 10,
    maxCostUsd: 0.002,
    modelProfile: 'anthropic-claude',
    sceneTimestampsSec: [30, 300, 600],
    transcriptCuesSec: [301]
  });
  assert.equal(usdCapped.modelProfile, 'anthropic-claude');
  assert.equal(usdCapped.imageDetail, 'low');
  assert.equal(usdCapped.plannedFrames, 2);
  assert.ok(usdCapped.estimatedCostUsd <= 0.002);
  assert.ok(usdCapped.timestampsSec.includes(300));

  // 4) Google Gemini fixed vs low-res video token pricing (258 high / 66 low)
  const geminiPlan = planVideoKeyframes({
    durationSec: 600,
    maxFrames: 6,
    maxVisionTokens: 300,
    modelProfile: 'google-gemini'
  });
  assert.equal(geminiPlan.imageDetail, 'low');
  assert.equal(geminiPlan.tokensPerFrame, 66);
  assert.equal(geminiPlan.plannedFrames, 4);
  assert.ok(geminiPlan.plannedVisionTokens <= 300);
});

// ---------------------------------------------------------------------------
// 5. CLI End-to-End Tests via spawnSync (subcommands, stdin '-', human vs --json, exit codes)
// ---------------------------------------------------------------------------
test('R2-CLI: profiles, index, slice via stdin -, csv via stdin -, inspect-image (64KB bounded), video-plan, doctor, and error exit codes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-cli-'));
  try {
    // 1) profiles (human & --json)
    const profHuman = runCli(['profiles']);
    assert.equal(profHuman.status, 0);
    assert.match(profHuman.stdout, /openai-o200k/);
    assert.match(profHuman.stdout, /deepseek-v3/);

    const profJson = runCli(['profiles', '--json']);
    assert.equal(profJson.status, 0);
    const profData = JSON.parse(profJson.stdout);
    assert.ok(profData.count >= 5);
    assert.ok(profData.profiles.some((p) => p.name === 'google-gemini'));

    // 2) index from file (human & --json)
    const docPath = path.join(tmpDir, 'report.md');
    const sampleDoc = [
      '# Agnes Overview',
      'Architecture introduction and key conclusions.',
      '## Metrics Table',
      '| Task | Latency | Pass |',
      '|------|---------|------|',
      '| T01  | 80ms    | 8/10 80% |',
      '## Implementation Code',
      '```js',
      'function computeBudget(x) { return x * 2; }',
      '```'
    ].join('\n');
    fs.writeFileSync(docPath, sampleDoc, 'utf8');

    const idxHuman = runCli(['index', docPath, '--model-profile', 'deepseek-v3']);
    assert.equal(idxHuman.status, 0);
    assert.match(idxHuman.stdout, /Document Index: report\.md/);
    assert.match(idxHuman.stdout, /SEC-01/);

    const idxJson = runCli(['index', '-', '--model-profile', 'openai-o200k', '--json'], { input: sampleDoc });
    assert.equal(idxJson.status, 0);
    const idxData = JSON.parse(idxJson.stdout);
    assert.equal(idxData.docName, '<stdin>');
    assert.equal(idxData.modelProfile, 'openai-o200k');
    assert.equal(idxData.sectionCount, 3);

    // 3) slice via stdin '-' with --query, --max-cost-usd, --model-profile (--json & human)
    const sliceJson = runCli(
      ['slice', '-', '--query', 'computeBudget function code', '--max-tokens', '200', '--max-cost-usd', '0.01', '--model-profile', 'openai-o200k', '--json'],
      { input: sampleDoc }
    );
    assert.equal(sliceJson.status, 0, sliceJson.stderr);
    const sliceData = JSON.parse(sliceJson.stdout);
    assert.equal(sliceData.queryIntent.intent, 'code-lookup');
    assert.equal(sliceData.slices[0].heading, 'Implementation Code');
    assert.ok(sliceData.estimatedCostUsd <= 0.01);

    const sliceHuman = runCli(
      ['slice', '-', '--query', '8/10 80% latency', '--max-tokens', '200'],
      { input: sampleDoc }
    );
    assert.equal(sliceHuman.status, 0, sliceHuman.stderr);
    assert.match(sliceHuman.stdout, /Document Slice: <stdin>/);
    assert.match(sliceHuman.stdout, /exact-metric/);

    // 4) csv via stdin '-'
    const csvSample = 'task,lat,v2,v1\nT1,80,pass,pass\nT2,90,pass,fail\nT3,,fail,fail\n';
    const csvJson = runCli(['csv', '-', '--metric', 'lat', '--pass', 'v2', '--baseline', 'v1', '--json'], { input: csvSample });
    assert.equal(csvJson.status, 0, csvJson.stderr);
    const csvData = JSON.parse(csvJson.stdout);
    assert.equal(csvData.passRate.exactFraction, '2/3');
    assert.equal(csvData.numeric.validCount, 2);

    // 5) inspect-image reads ONLY first 64KB from a 200KB PNG file!
    const largePngPath = path.join(tmpDir, 'large-4k.png');
    fs.writeFileSync(largePngPath, createValidPngBuffer(3840, 2160, 200 * 1024));
    const directHeader = inspectImageFileHeader(largePngPath);
    assert.equal(directHeader.headerBytesRead, 65536);
    assert.ok(directHeader.bytes > 200 * 1024);

    const imgJson = runCli(['inspect-image', largePngPath, '--model-profile', 'google-gemini', '--json']);
    assert.equal(imgJson.status, 0, imgJson.stderr);
    const imgData = JSON.parse(imgJson.stdout);
    assert.equal(imgData.format, 'png');
    assert.equal(imgData.width, 3840);
    assert.equal(imgData.height, 2160);
    assert.equal(imgData.headerBytesRead, 65536);
    assert.equal(imgData.visionCost.highDetailTokens, 258);

    const imgHuman = runCli(['inspect-image', largePngPath]);
    assert.equal(imgHuman.status, 0);
    assert.match(imgHuman.stdout, /3840 x 2160/);

    // 6) video-plan with budget cap (--json & human)
    const vidJson = runCli([
      'video-plan',
      '--duration', '1800',
      '--max-frames', '8',
      '--max-cost-usd', '0.001',
      '--model-profile', 'openai-o200k',
      '--scene', '10,120,500',
      '--transcript', '121',
      '--json'
    ]);
    assert.equal(vidJson.status, 0, vidJson.stderr);
    const vidData = JSON.parse(vidJson.stdout);
    assert.equal(vidData.imageDetail, 'low');
    assert.ok(vidData.estimatedCostUsd <= 0.001);
    assert.ok(vidData.timestampsSec.includes(120));

    const vidHuman = runCli(['video-plan', '--duration', '600', '--max-frames', '4']);
    assert.equal(vidHuman.status, 0);
    assert.match(vidHuman.stdout, /Video Keyframe Plan/);

    // 7) doctor reports cache utilization, ffmpeg status, and model profiles
    const cacheDir = path.join(tmpDir, 'cache');
    const cache = new ContentAddressedCache(cacheDir);
    cache.getOrCompute('sample doc', 'idx', () => ({ ok: true }));

    const docJson = runCli(['doctor', '--cache-dir', cacheDir, '--json']);
    assert.equal(docJson.status, 0, docJson.stderr);
    const docReport = JSON.parse(docJson.stdout);
    assert.equal(docReport.status, 'ok');
    assert.equal(docReport.cache.exists, true);
    assert.equal(docReport.cache.entries, 1);
    assert.ok(docReport.cache.totalBytes > 0);
    assert.equal(typeof docReport.ffmpeg.available, 'boolean');
    assert.ok(docReport.modelProfiles.length >= 5);

    const docHuman = runCli(['doctor', '--cache-dir', cacheDir]);
    assert.equal(docHuman.status, 0);
    assert.match(docHuman.stdout, /agnes-prep Doctor Report/);
    assert.match(docHuman.stdout, /1 \/ 256/);

    // 8) Strict usage validation (exit code 2) & I/O/parse error handling (exit code 1)
    assert.equal(runCli([]).status, 2);
    assert.equal(runCli(['unknown-cmd']).status, 2);
    assert.equal(runCli(['index', docPath, '--bogus-flag']).status, 2);
    assert.equal(runCli(['slice', docPath]).status, 2); // missing --query
    assert.equal(runCli(['slice', docPath, '--query', 'test', '--max-tokens', '-5']).status, 2);
    assert.equal(runCli(['video-plan']).status, 2); // missing --duration
    assert.equal(runCli(['video-plan', '--duration', 'abc']).status, 2);
    assert.equal(runCli(['index', docPath, '--model-profile', 'no-such-model']).status, 2);
    assert.equal(runCli(['inspect-image', '-']).status, 2);

    const missingFile = runCli(['index', path.join(tmpDir, 'does-not-exist.md')]);
    assert.equal(missingFile.status, 1);
    assert.match(missingFile.stderr, /Error:/);

    const badImg = path.join(tmpDir, 'bad.png');
    fs.writeFileSync(badImg, Buffer.from('not a valid image header at all'));
    assert.equal(runCli(['inspect-image', badImg]).status, 1);

    const badCsv = runCli(['csv', '-'], { input: 'a,b\n1,"unterminated' });
    assert.equal(badCsv.status, 1);
    assert.match(badCsv.stderr, /Error:/);

    // Help exits cleanly with 0
    assert.equal(runCli(['--help']).status, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
