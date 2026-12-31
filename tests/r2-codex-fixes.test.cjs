'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  sha256Buffer,
  CACHE_ENTRY_FILENAME_RE,
  isCacheEntryFilename,
  ContentAddressedCache,
  resolveValidatedMultiplier,
  estimateTokens,
  TokenizerCalibrator,
  classifyQueryIntent,
  analyzeDocumentProfile,
  indexDocument,
  sliceDocument,
  analyzeBenchmarkCsv,
  inspectImageBuffer,
  estimateImageVisionCost,
  planVideoKeyframes
} = require('../src/index.cjs');

const CLI_PATH = path.resolve(__dirname, '../bin/agnes-prep.cjs');
const SRC_INDEX_PATH = path.resolve(__dirname, '../src/index.cjs');

function runCli(args, { input = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    input,
    windowsHide: true
  });
}

function simulateFfmpegDecreaseBox(iw, ih, maxW, maxH) {
  const boxW = Math.min(maxW, iw);
  const boxH = Math.min(maxH, ih);
  const scale = Math.min(boxW / iw, boxH / ih);
  return {
    width: Math.max(1, Math.floor(iw * scale)),
    height: Math.max(1, Math.floor(ih * scale))
  };
}

// ---------------------------------------------------------------------------
// R2-Codex Fix 1: Validated calibrator multiplier [0.5, 2.0] + post-slice verification
// ---------------------------------------------------------------------------
test('R2-Codex-Fix1: enforces strict 10-token budget even with NaN/zero/negative/huge/throwing calibrator multipliers', () => {
  const longDoc = '# 评测报告\n' + '这是一段用于测试严格预算截断的长中文与英文混合内容 benchmark latency 12345。'.repeat(40);
  const idx = indexDocument(longDoc, { docName: 'budget-test.md', modelProfile: 'openai-o200k' });

  // Direct resolveValidatedMultiplier unit checks
  assert.equal(resolveValidatedMultiplier('openai-o200k', null), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', {}), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => NaN }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 0 }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => -3.5 }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => Infinity }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => -Infinity }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 'bad' }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => { throw new Error('boom'); } }), 1.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 1e-6 }), 0.5);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 0.1 }), 0.5);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 50 }), 2.0);
  assert.equal(resolveValidatedMultiplier('openai-o200k', { getMultiplier: () => 1.35 }), 1.35);

  const badCalibrators = [
    { label: 'NaN', cal: { getMultiplier: () => NaN } },
    { label: 'zero', cal: { getMultiplier: () => 0 } },
    { label: 'negative', cal: { getMultiplier: () => -1 } },
    { label: 'tiny-rounded-to-zero', cal: { getMultiplier: () => 1e-9 } },
    { label: 'Infinity', cal: { getMultiplier: () => Infinity } },
    { label: 'huge-100x', cal: { getMultiplier: () => 100 } },
    { label: 'throwing', cal: { getMultiplier: () => { throw new Error('corrupted'); } } }
  ];

  for (const { label, cal } of badCalibrators) {
    const sliced = sliceDocument(longDoc, idx, {
      sectionIds: ['SEC-01'],
      maxTokens: 10,
      modelProfile: 'openai-o200k',
      calibrator: cal
    });
    assert.equal(sliced.truncated, true, `${label}: must mark truncated`);
    assert.equal(sliced.slices.length, 1, `${label}: must return 1 slice`);
    const s = sliced.slices[0];
    assert.ok(s.estimatedTokens <= 10, `${label}: slice estimatedTokens ${s.estimatedTokens} > 10`);
    assert.ok(sliced.usedTokens <= 10, `${label}: usedTokens ${sliced.usedTokens} > 10`);
    assert.equal(
      s.estimatedTokens,
      estimateTokens(s.content, { modelProfile: 'openai-o200k', calibrator: cal }),
      `${label}: slice tokens must match re-verified estimateTokens`
    );
    // Even uncalibrated base tokens cannot blow up (at most 2x for 0.5 clamp)
    assert.ok(
      estimateTokens(s.content, { modelProfile: 'openai-o200k' }) <= 20,
      `${label}: base tokens must remain tightly bounded (no 280-token overflow)`
    );
  }

  // Also test stale/underestimated section.estimatedTokens metadata: post-slice re-verification must still clamp <= budget
  const poisonedIdx = {
    ...idx,
    sections: idx.sections.map((s) => ({
      sectionId: s.sectionId,
      level: s.level,
      heading: s.heading,
      byteStart: s.byteStart,
      byteEnd: s.byteEnd,
      estimatedTokens: 3 // deliberately lied about token count, no profile.counts
    }))
  };
  const guarded = sliceDocument(longDoc, poisonedIdx, {
    sectionIds: ['SEC-01'],
    maxTokens: 10,
    modelProfile: 'openai-o200k'
  });
  assert.ok(guarded.usedTokens <= 10, `expected <= 10 even with stale index metadata, got ${guarded.usedTokens}`);
  assert.equal(guarded.truncated, true);
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 2: Bounded FFmpeg scale box & worst-case per-frame token budget
// ---------------------------------------------------------------------------
test('R2-Codex-Fix2: FFmpeg scale filter strictly bounds 16:9 and arbitrary aspect ratios inside budgeted vision token box', () => {
  const highFilter = "scale='min(1024,iw)':'min(512,ih)':force_original_aspect_ratio=decrease";
  const lowFilter = "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease";

  for (const profileName of ['generic-bpe', 'openai-o200k', 'deepseek-v3', 'anthropic-claude', 'google-gemini']) {
    const highPlan = planVideoKeyframes({
      durationSec: 120,
      maxFrames: 4,
      modelProfile: profileName,
      imageDetail: 'high'
    });
    assert.equal(highPlan.imageDetail, 'high');
    assert.ok(highPlan.ffmpegArgvList[0].includes(highFilter), `${profileName}: missing high bounding-box scale filter`);

    // Every realistic aspect ratio scaled inside 1024x512 must stay <= highPlan.tokensPerFrame
    const sourceDims = [
      [1920, 1080], // 16:9 -> 910x512 (NOT 1024x576!)
      [3840, 2160], // 4K 16:9 -> 910x512
      [1080, 1920], // 9:16 portrait -> 288x512
      [1600, 1200], // 4:3 -> 682x512
      [2560, 1080], // 21:9 -> 1024x432
      [2048, 1024], // 2:1 -> 1024x512
      [1000, 1000], // 1:1 -> 512x512
      [640, 360]    // smaller than box -> 640x360 (no upscaling)
    ];
    for (const [iw, ih] of sourceDims) {
      const scaled = simulateFfmpegDecreaseBox(iw, ih, 1024, 512);
      assert.ok(scaled.width <= 1024 && scaled.height <= 512);
      const actualCost = estimateImageVisionCost(scaled.width, scaled.height, { modelProfile: profileName });
      assert.ok(
        actualCost.highDetailTokens <= highPlan.tokensPerFrame,
        `${profileName} ${iw}x${ih} -> ${scaled.width}x${scaled.height}: actual ${actualCost.highDetailTokens} > budgeted ${highPlan.tokensPerFrame}`
      );
    }

    const lowPlan = planVideoKeyframes({
      durationSec: 120,
      maxFrames: 4,
      modelProfile: profileName,
      imageDetail: 'low'
    });
    assert.equal(lowPlan.imageDetail, 'low');
    assert.ok(lowPlan.ffmpegArgvList[0].includes(lowFilter), `${profileName}: missing low bounding-box scale filter`);
    for (const [iw, ih] of sourceDims) {
      const scaled = simulateFfmpegDecreaseBox(iw, ih, 512, 512);
      assert.ok(scaled.width <= 512 && scaled.height <= 512);
      const actualCost = estimateImageVisionCost(scaled.width, scaled.height, { modelProfile: profileName });
      assert.ok(
        actualCost.lowDetailTokens <= lowPlan.tokensPerFrame,
        `${profileName} low ${iw}x${ih}: actual ${actualCost.lowDetailTokens} > budgeted ${lowPlan.tokensPerFrame}`
      );
    }
  }

  // If ffmpeg is available on PATH, also verify live FFmpeg actually accepts the emitted filter and outputs <= 1024x512 (<= 425 tokens)
  const ffmpegProbe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
  if (!ffmpegProbe.error && ffmpegProbe.status === 0) {
    const plan = planVideoKeyframes({ durationSec: 30, maxFrames: 1, modelProfile: 'generic-bpe', imageDetail: 'high' });
    const vfIdx = plan.ffmpegArgvList[0].indexOf('-vf');
    assert.ok(vfIdx >= 0);
    const vf = plan.ffmpegArgvList[0][vfIdx + 1];
    const render = spawnSync(
      'ffmpeg',
      ['-f', 'lavfi', '-i', 'color=c=black:s=1920x1080:d=0.1', '-frames:v', '1', '-vf', vf, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'],
      { windowsHide: true }
    );
    assert.equal(render.status, 0, String(render.stderr || ''));
    const meta = inspectImageBuffer(render.stdout);
    assert.ok(meta.width <= 1024 && meta.height <= 512, `expected 16:9 scaled <= 1024x512, got ${meta.width}x${meta.height}`);
    const actualTokens = estimateImageVisionCost(meta.width, meta.height, { modelProfile: 'generic-bpe' }).highDetailTokens;
    assert.ok(actualTokens <= plan.tokensPerFrame, `live FFmpeg frame ${actualTokens} tokens exceeded budgeted ${plan.tokensPerFrame}`);
  }
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 3: Strict CSV column validation & actionable header list + CLI exit code
// ---------------------------------------------------------------------------
test('R2-Codex-Fix3: throws actionable error listing available headers for misspelled metric/pass/baseline columns in API and CLI', () => {
  const csv = [
    'task_id,score,passed,baseline_passed',
    'T1,1,pass,pass',
    'T2,99,fail,fail'
  ].join('\n');

  // Misspelled passCol must NOT silently treat failed T2 (score=99) as passing (mean=50 instead of 1)
  assert.throws(
    () => analyzeBenchmarkCsv(csv, { metricCol: 'score', passCol: 'pased' }),
    (err) => {
      assert.equal(err.code, 'CSV_COLUMN_NOT_FOUND');
      assert.match(err.message, /pased/);
      assert.match(err.message, /task_id/);
      assert.match(err.message, /passed/);
      assert.match(err.message, /baseline_passed/);
      assert.deepEqual(err.availableHeaders, ['task_id', 'score', 'passed', 'baseline_passed']);
      return true;
    }
  );

  // Misspelled metricCol
  assert.throws(
    () => analyzeBenchmarkCsv(csv, { metricCol: 'scroe', passCol: 'passed' }),
    (err) => {
      assert.equal(err.code, 'CSV_COLUMN_NOT_FOUND');
      assert.match(err.message, /scroe/);
      assert.match(err.message, /score/);
      return true;
    }
  );

  // Misspelled baselineCol
  assert.throws(
    () => analyzeBenchmarkCsv(csv, { metricCol: 'score', passCol: 'passed', baselineCol: 'base_typo' }),
    (err) => {
      assert.equal(err.code, 'CSV_COLUMN_NOT_FOUND');
      assert.match(err.message, /base_typo/);
      assert.match(err.message, /baseline_passed/);
      return true;
    }
  );

  // Valid call computes exact mean = 1 (NOT 50)
  const valid = analyzeBenchmarkCsv(csv, { metricCol: 'score', passCol: 'passed', baselineCol: 'baseline_passed' });
  assert.equal(valid.numeric.meanOverValid, 1);

  // CLI propagation: misspelled --pass, --metric, --baseline cleanly exit with code 2 and list headers on stderr
  for (const args of [
    ['csv', '-', '--metric', 'score', '--pass', 'pased'],
    ['csv', '-', '--metric', 'scroe', '--pass', 'passed'],
    ['csv', '-', '--metric', 'score', '--pass', 'passed', '--baseline', 'base_typo']
  ]) {
    const res = runCli(args, { input: csv });
    assert.equal(res.status, 2, `expected exit code 2 for ${args.join(' ')}, got ${res.status}`);
    assert.match(res.stderr, /task_id, score, passed, baseline_passed/);
  }
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 4: Cache ownership filename guard in cache-store & doctor
// ---------------------------------------------------------------------------
test('R2-Codex-Fix4: ContentAddressedCache prune/stats and CLI doctor ignore non-cache JSON files in shared directories', () => {
  assert.equal(CACHE_ENTRY_FILENAME_RE.test('0123456789abcdef0123456789abcdef.json'), true);
  assert.equal(isCacheEntryFilename('0123456789ABCDEF0123456789abcdef.json'), true);
  assert.equal(isCacheEntryFilename('calibrator.json'), false);
  assert.equal(isCacheEntryFilename('config.json'), false);
  assert.equal(isCacheEntryFilename('0123456789abcdef0123456789abcde.json'), false); // 31 hex chars
  assert.equal(isCacheEntryFilename('0123456789abcdef0123456789abcdef0.json'), false); // 33 hex chars
  assert.equal(isCacheEntryFilename('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.json'), false); // non-hex

  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-shared-'));
  try {
    const calibratorPath = path.join(sharedDir, 'calibrator.json');
    const configPath = path.join(sharedDir, 'config.json');
    fs.writeFileSync(calibratorPath, JSON.stringify({ version: 1, keep: true }), 'utf8');
    fs.writeFileSync(configPath, JSON.stringify({ team: 'agnes' }), 'utf8');

    const cache = new ContentAddressedCache(sharedDir, { maxEntries: 1, maxTotalBytes: 1024 * 1024 });
    cache.getOrCompute('payload-1', 'index', () => ({ a: 1 }));
    cache.getOrCompute('payload-2', 'index', () => ({ a: 2 }));

    // Stats only count cache-owned 32-hex JSON entries (1 kept after eviction)
    const st = cache.stats();
    assert.equal(st.entries, 1);

    // Aggressive prune({ maxEntries: 0 }) deletes cache entries only; calibrator.json & config.json remain untouched!
    const pruned = cache.prune({ maxEntries: 0 });
    assert.equal(pruned.remainingEntries, 0);
    assert.equal(fs.existsSync(calibratorPath), true, 'calibrator.json must NOT be deleted by cache prune');
    assert.equal(fs.existsSync(configPath), true, 'config.json must NOT be deleted by cache prune');
    assert.deepEqual(JSON.parse(fs.readFileSync(calibratorPath, 'utf8')), { version: 1, keep: true });

    // Re-add one cache entry and verify CLI doctor counts ONLY cache-owned files (1, NOT 3)
    cache.getOrCompute('payload-3', 'index', () => ({ a: 3 }));
    const doctorRes = runCli(['doctor', '--cache-dir', sharedDir, '--json']);
    assert.equal(doctorRes.status, 0, doctorRes.stderr);
    const report = JSON.parse(doctorRes.stdout);
    assert.equal(report.cache.entries, 1, 'doctor must count only 32-hex cache entries, ignoring calibrator.json & config.json');
  } finally {
    fs.rmSync(sharedDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 5: Cross-process lockfile serialization for TokenizerCalibrator
// ---------------------------------------------------------------------------
test('R2-Codex-Fix5: serializes concurrent TokenizerCalibrator instances across processes without clobbering EWMA updates and recovers stale locks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-lock-'));
  const statePath = path.join(tmpDir, 'calibrator.json');
  const lockPath = `${statePath}.lock`;

  try {
    // 1) Two separate in-process instances sharing one statePath must preserve both profiles & sequential observations
    const calA = new TokenizerCalibrator({ statePath, alpha: 0.25 });
    const calB = new TokenizerCalibrator({ statePath, alpha: 0.25 });

    calA.recordObservation('openai-o200k', { estimatedTokens: 100, actualTokens: 140 });
    calB.recordObservation('deepseek-v3', { estimatedTokens: 100, actualTokens: 80 });
    calA.recordObservation('openai-o200k', { estimatedTokens: 100, actualTokens: 140 });
    calB.recordObservation('openai-o200k', { estimatedTokens: 100, actualTokens: 140 });

    const reloadedInProc = new TokenizerCalibrator({ statePath });
    assert.equal(reloadedInProc.getStats('openai-o200k').observations, 3);
    assert.equal(reloadedInProc.getStats('deepseek-v3').observations, 1);
    assert.equal(fs.existsSync(lockPath), false, 'lockfile must be cleaned up after transaction');

    // 2) Stale-lock recovery: a crashed lockfile older than lockStaleMs is recovered automatically
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'stale-dead-owner' }), 'utf8');
    const staleDate = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, staleDate, staleDate);

    const calRecovery = new TokenizerCalibrator({ statePath, lockStaleMs: 500, lockTimeoutMs: 3000 });
    calRecovery.recordObservation('google-gemini', { estimatedTokens: 100, actualTokens: 120 });
    assert.equal(fs.existsSync(lockPath), false, 'stale lockfile must be recovered and unlinked');
    assert.equal(new TokenizerCalibrator({ statePath }).getStats('google-gemini').observations, 1);

    // 3) True multi-process concurrency: 4 child processes concurrently write 5 observations each (20 total)
    const workerScript = [
      "const { TokenizerCalibrator } = require(process.argv[1]);",
      "const statePath = process.argv[2];",
      "const profile = process.argv[3];",
      "const count = Number(process.argv[4]);",
      "const cal = new TokenizerCalibrator({ statePath, alpha: 0.25, lockTimeoutMs: 10000 });",
      "for (let i = 0; i < count; i++) {",
      "  cal.recordObservation(profile, { estimatedTokens: 100, actualTokens: 130 });",
      "  cal.recordObservation('shared-concurrent-profile', { estimatedTokens: 100, actualTokens: 125 });",
      "}"
    ].join('\n');

    const runWorker = (profileName) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['-e', workerScript, SRC_INDEX_PATH, statePath, profileName, '5'],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${profileName} exited with ${code}: ${stderr}`));
        });
      });

    await Promise.all([
      runWorker('worker-alpha'),
      runWorker('worker-beta'),
      runWorker('worker-gamma'),
      runWorker('worker-delta')
    ]);

    const finalCal = new TokenizerCalibrator({ statePath });
    assert.equal(finalCal.getStats('worker-alpha').observations, 5);
    assert.equal(finalCal.getStats('worker-beta').observations, 5);
    assert.equal(finalCal.getStats('worker-gamma').observations, 5);
    assert.equal(finalCal.getStats('worker-delta').observations, 5);
    assert.equal(finalCal.getStats('shared-concurrent-profile').observations, 20);
    assert.equal(finalCal.getStats('openai-o200k').observations, 3);
    assert.equal(finalCal.getStats('deepseek-v3').observations, 1);
    assert.equal(finalCal.getStats('google-gemini').observations, 1);

    // No leftover .lock or .tmp files in directory
    assert.deepEqual(fs.readdirSync(tmpDir), ['calibrator.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 6: Streaming zero-line-array indexing on large CRLF/UTF-8 doc
// ---------------------------------------------------------------------------
test('R2-Codex-Fix6: indexes large multi-thousand-line CRLF/UTF-8 document without splitLinesPreserveEol array materialization', () => {
  // Static check: ensure splitLinesPreserveEol was removed from src/doc-indexer.cjs
  const indexerSource = fs.readFileSync(path.resolve(__dirname, '../src/doc-indexer.cjs'), 'utf8');
  assert.equal(indexerSource.includes('splitLinesPreserveEol'), false, 'splitLinesPreserveEol must be eliminated');

  // Build a 6,000+ line document with BOM, CRLF, CJK, 4-byte emoji/Ext-B UTF-8, code fences with fake headings, and tables
  const parts = ['\uFEFF# Large Streaming Benchmark 🚀\r\nIntro line with 𠮷 UTF-8 bytes.\r\n'];
  const expectedHeadings = ['Large Streaming Benchmark 🚀'];
  for (let s = 1; s <= 20; s++) {
    const heading = `Section ${s}: 性能测试 ${s} 🧪`;
    expectedHeadings.push(heading);
    parts.push(`## ${heading}\r\n`);
    parts.push('| Metric | Value |\r\n|--------|-------|\r\n| p95 | 12.5 |\r\n');
    parts.push('```js\r\n# Fake heading inside fence\r\nconst x = 42;\r\n```\r\n');
    for (let l = 0; l < 300; l++) {
      parts.push(`Line ${s}-${l}: 中文与Latin混合内容 latency=12.5ms 🚀𠮷\r\n`);
    }
  }
  const bigDoc = parts.join('');
  const rawBuf = Buffer.from(bigDoc, 'utf8');

  const idx = indexDocument(rawBuf, { docName: 'large-crlf.md', modelProfile: 'openai-o200k' });
  assert.equal(idx.contentHash, sha256Buffer(rawBuf));
  assert.equal(idx.totalBytes, rawBuf.length);
  assert.equal(idx.sectionCount, expectedHeadings.length);
  assert.ok(idx.totalLines > 6000, `expected > 6000 lines, got ${idx.totalLines}`);
  assert.deepEqual(idx.sections.map((s) => s.heading), expectedHeadings);
  assert.equal(idx.sections[0].byteStart, 0);
  assert.equal(idx.sections[idx.sections.length - 1].byteEnd, rawBuf.length);

  // Verify contiguous exact byte offsets, round-trip UTF-8 content, and exact token parity on every section
  for (let i = 0; i < idx.sections.length; i++) {
    const sec = idx.sections[i];
    if (i > 0) {
      assert.equal(sec.byteStart, idx.sections[i - 1].byteEnd, `section ${sec.sectionId} byteStart must be contiguous`);
      assert.equal(sec.lineStart, idx.sections[i - 1].lineEnd + 1, `section ${sec.sectionId} lineStart must be contiguous`);
    }
    const rawSlice = rawBuf.subarray(sec.byteStart, sec.byteEnd).toString('utf8');
    assert.equal(sec.chars, rawSlice.length);
    assert.equal(sec.estimatedTokens, estimateTokens(rawSlice, { modelProfile: 'openai-o200k' }));
    if (i > 0) {
      assert.ok(rawSlice.startsWith(`## ${sec.heading}\r\n`));
      assert.equal(sec.profile.codeBlocks, 1);
      assert.ok(sec.profile.tableRows >= 2);
    }
  }

  // Raw-string analyzeDocumentProfile also matches streaming index profile counts
  const rawProf = analyzeDocumentProfile(rawBuf);
  assert.equal(rawProf.totalCodeBlocks, 20);
  assert.ok(rawProf.totalTableRows >= 40);
});

// ---------------------------------------------------------------------------
// R2-Codex Fix 7: Exclude decimal numbers from file extension detection
// ---------------------------------------------------------------------------
test('R2-Codex-Fix7: routes decimal numbers to exact-metric while keeping real filenames routed to code-lookup', () => {
  // Decimals must route to exact-metric (never code-lookup!)
  for (const metricQuery of [
    'latency 12.5 ms',
    '99.9%',
    '3.14',
    'p95 12.5ms',
    'cost 0.0025 usd'
  ]) {
    const res = classifyQueryIntent(metricQuery);
    assert.equal(
      res.intent,
      'exact-metric',
      `expected "${metricQuery}" to route to exact-metric, got ${res.intent} (signals: ${res.signals.join(',')})`
    );
  }

  // Real filenames must still classify as code-lookup
  for (const codeQuery of [
    'server.cjs',
    'config.yaml',
    'app.ts',
    'src/app.cjs',
    'index.mjs',
    'app2.ts',
    'schema.json'
  ]) {
    const res = classifyQueryIntent(codeQuery);
    assert.equal(
      res.intent,
      'code-lookup',
      `expected "${codeQuery}" to route to code-lookup, got ${res.intent} (signals: ${res.signals.join(',')})`
    );
  }
});
