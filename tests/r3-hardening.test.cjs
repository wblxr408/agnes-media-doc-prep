'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  TokenizerCalibrator,
  analyzeDocumentProfile,
  indexDocument,
  sliceDocument,
  parseCsv,
  analyzeBenchmarkCsv
} = require('../src/index.cjs');

const CLI_PATH = path.resolve(__dirname, '../bin/agnes-prep.cjs');

function runCli(args, { input = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    input,
    windowsHide: true
  });
}

// ---------------------------------------------------------------------------
// R3-Fix 1: Safe stale-lock reclamation with .reclaim fencing & pre-rename check
// ---------------------------------------------------------------------------
test('R3-Fix1: enforces .reclaim fencing, re-verifies token/mtime, never unconditionally unlinks on failure, and checks lock ownership before atomic state rename', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r3-lock-'));
  const statePath = path.join(tmpDir, 'calibrator.json');
  const lockPath = `${statePath}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;

  try {
    // 1) Active (non-stale) .reclaim lock prevents another contender from touching stale lockPath
    const stalePayload = JSON.stringify({ pid: 999999, token: 'stale-dead-token', createdAt: Date.now() - 60_000 });
    fs.writeFileSync(lockPath, stalePayload, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    fs.writeFileSync(reclaimPath, JSON.stringify({ pid: 888888, token: 'active-reclaimer', createdAt: Date.now() }), 'utf8');

    const calBlocked = new TokenizerCalibrator({ statePath, lockStaleMs: 200, lockTimeoutMs: 120 });
    assert.throws(
      () => calBlocked.recordObservation('openai-o200k', { estimatedTokens: 100, actualTokens: 120 }),
      /等待超时/
    );
    assert.equal(fs.existsSync(lockPath), true, 'must not delete lockPath while .reclaim is held');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'stale-dead-token');

    // Remove .reclaim -> now stale lock is cleanly reclaimed and only calibrator.json remains
    fs.unlinkSync(reclaimPath);
    const calOk = new TokenizerCalibrator({ statePath, lockStaleMs: 200, lockTimeoutMs: 2000 });
    calOk.recordObservation('openai-o200k', { estimatedTokens: 100, actualTokens: 120 });
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimPath), false);
    assert.deepEqual(fs.readdirSync(tmpDir), ['calibrator.json']);

    // 2) Re-verification aborts reclaim if lockPath token/mtime changed after inspection (e.g. replaced by live owner)
    fs.writeFileSync(lockPath, stalePayload, 'utf8');
    fs.utimesSync(lockPath, oldTime, oldTime);
    const inspected = calOk._readLockSnapshot(lockPath);
    assert.equal(inspected.token, 'stale-dead-token');

    const origOpenSync = fs.openSync;
    let swapped = false;
    fs.openSync = function patchedOpenSync(p, flags, ...rest) {
      const fd = origOpenSync.call(fs, p, flags, ...rest);
      if (p === reclaimPath && flags === 'wx' && !swapped) {
        swapped = true;
        // Simulate another process replacing lockPath with a brand-new live lock right as .reclaim is acquired
        fs.writeFileSync(lockPath, JSON.stringify({ pid: 777777, token: 'fresh-live-token', createdAt: Date.now() }), 'utf8');
      }
      return fd;
    };
    try {
      const reclaimed = calOk._tryReclaimStaleLock(lockPath, inspected);
      assert.equal(reclaimed, false, 'must abort reclaim when lock token/mtime changed');
      assert.equal(swapped, true);
      assert.equal(fs.existsSync(lockPath), true, 'live lock must remain intact');
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'fresh-live-token');
      assert.equal(fs.existsSync(reclaimPath), false, '.reclaim lock must be released');
    } finally {
      fs.openSync = origOpenSync;
    }

    // 3) NEVER unconditionally unlink lockPath when stale-lock rename fails
    fs.writeFileSync(lockPath, stalePayload, 'utf8');
    fs.utimesSync(lockPath, oldTime, oldTime);
    const inspectedFail = calOk._readLockSnapshot(lockPath);

    const origRenameSync = fs.renameSync;
    const origUnlinkSync = fs.unlinkSync;
    let unlinkLockCalls = 0;
    fs.renameSync = function patchedRenameSync(from, to) {
      if (from === lockPath) {
        const e = new Error('Simulated rename failure');
        e.code = 'EPERM';
        throw e;
      }
      return origRenameSync.call(fs, from, to);
    };
    fs.unlinkSync = function patchedUnlinkSync(p) {
      if (p === lockPath) unlinkLockCalls++;
      return origUnlinkSync.call(fs, p);
    };
    try {
      const reclaimed = calOk._tryReclaimStaleLock(lockPath, inspectedFail);
      assert.equal(reclaimed, false);
      assert.equal(unlinkLockCalls, 0, 'must NEVER fall back to unconditionally unlinking lockPath');
      assert.equal(fs.existsSync(lockPath), true, 'lockPath must still exist after failed rename');
      assert.equal(fs.existsSync(reclaimPath), false, '.reclaim must still be cleaned up');
    } finally {
      fs.renameSync = origRenameSync;
      fs.unlinkSync = origUnlinkSync;
    }
    fs.unlinkSync(lockPath);

    // 4) Pre-rename ownership fencing: if lock is taken over before atomic rename, abort with CALIBRATOR_LOCK_LOST
    //    without clobbering the newer state file or deleting the new owner's lock!
    const calFenced = new TokenizerCalibrator({ statePath, lockStaleMs: 5000, lockTimeoutMs: 2000 });
    const newerDiskState = {
      version: 1,
      alpha: 0.25,
      minMultiplier: 0.5,
      maxMultiplier: 2.0,
      maxHistory: 64,
      profiles: {
        'newer-owner-profile': {
          profileName: 'newer-owner-profile',
          multiplier: 1.5,
          observations: 9,
          lastUpdated: new Date().toISOString(),
          history: []
        }
      }
    };
    const origLoadUnlocked = calFenced._loadUnlocked.bind(calFenced);
    calFenced._loadUnlocked = function patchedLoad(p) {
      const res = origLoadUnlocked(p);
      // Simulate lock expiration + takeover by another process right before _saveUnlocked commits
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 666666, token: 'new-owner-fenced-token', createdAt: Date.now() }), 'utf8');
      fs.writeFileSync(statePath, JSON.stringify(newerDiskState, null, 2), 'utf8');
      return res;
    };

    assert.throws(
      () => calFenced.recordObservation('stale-writer-profile', { estimatedTokens: 100, actualTokens: 180 }),
      (err) => {
        assert.equal(err.code, 'CALIBRATOR_LOCK_LOST');
        assert.match(err.message, /CALIBRATOR_LOCK_LOST/);
        return true;
      }
    );

    // Newer on-disk state must be preserved verbatim; new owner's lockPath must stay intact; no leftover .tmp files
    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(onDisk.profiles['newer-owner-profile'].observations, 9);
    assert.equal(onDisk.profiles['stale-writer-profile'], undefined);
    assert.equal(fs.existsSync(lockPath), true, 'must not delete the new owner lockfile');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'new-owner-fenced-token');
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, [], 'aborted save must clean up its temporary file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R3-Fix 2: Eliminate O(N^2) pipe scan in doc-indexer & adaptive-profiles
// ---------------------------------------------------------------------------
test('R3-Fix2: indexes 50,000 punctuation-heavy pipe-free lines in <150ms via single-pass hasPipe tracking while preserving Markdown table detection', () => {
  // Static regression guard: no unbounded raw.indexOf('|', ...) scans remain
  const indexerSrc = fs.readFileSync(path.resolve(__dirname, '../src/doc-indexer.cjs'), 'utf8');
  const profilesSrc = fs.readFileSync(path.resolve(__dirname, '../src/adaptive-profiles.cjs'), 'utf8');
  assert.equal(indexerSrc.includes("indexOf('|'"), false, 'doc-indexer.cjs must not use raw.indexOf("|")');
  assert.equal(profilesSrc.includes("indexOf('|'"), false, 'adaptive-profiles.cjs must not use raw.indexOf("|")');

  // Functional parity: real Markdown tables still counted; pipe-free punctuation lines produce 0 tableRows
  const tableDoc = [
    '# Metrics',
    'const x = fn(a, b) + obj[key]; // no pipe here: {ok}',
    '| Model | Latency | Pass |',
    '|-------|---------|------|',
    '| v1    | 120ms   | 6/10 |',
    '| v2    | 80ms    | 8/10 |'
  ].join('\n');
  const tableIdx = indexDocument(tableDoc);
  assert.equal(tableIdx.sections[0].profile.tableRows, 3);
  assert.equal(analyzeDocumentProfile(tableDoc).totalTableRows, 3);

  // 50,000 punctuation-heavy pipe-free lines (previously quadratic >500ms..2000ms)
  const lines50k = ['# Large Code Punctuation Doc'];
  for (let i = 0; i < 50_000; i++) {
    lines50k.push('const fn_val = calc(a, b) + map[key]; // !@#$%^&*()-+=[]{};:<>,.?/~');
  }
  const buf50k = Buffer.from(lines50k.join('\n'), 'utf8');

  const t0 = performance.now();
  const idx50k = indexDocument(buf50k, { docName: 'punct-50k.md' });
  const indexElapsedMs = performance.now() - t0;

  assert.equal(idx50k.totalLines, 50_001);
  assert.equal(idx50k.sections[0].profile.tableRows, 0);
  assert.ok(idx50k.sections[0].profile.counts.code > 50_000 * 10);
  assert.ok(
    indexElapsedMs < 150,
    `expected 50,000 pipe-free punctuation lines to index in <150ms, took ${indexElapsedMs.toFixed(2)}ms`
  );

  // Raw-text analyzeDocumentProfile must also stay linear (<150ms)
  const t1 = performance.now();
  const rawProf50k = analyzeDocumentProfile(buf50k);
  const profileElapsedMs = performance.now() - t1;
  assert.equal(rawProf50k.totalTableRows, 0);
  assert.ok(
    profileElapsedMs < 150,
    `expected analyzeDocumentProfile on 50,000 lines in <150ms, took ${profileElapsedMs.toFixed(2)}ms`
  );
});

// ---------------------------------------------------------------------------
// R3-Fix 3: Strict UTF-8 Buffer validation (INVALID_UTF8_INPUT)
// ---------------------------------------------------------------------------
test('R3-Fix3: rejects invalid UTF-8 Buffers with INVALID_UTF8_INPUT instead of expanding to U+FFFD and shifting byte offsets', () => {
  const invalidBuffers = [
    {
      label: 'lone 0xff byte between headings',
      buf: Buffer.concat([
        Buffer.from('# Sec 1\n', 'utf8'),
        Buffer.from([0xff]),
        Buffer.from('\n## Sec 2\nbody\n', 'utf8')
      ])
    },
    {
      label: 'truncated 3-byte CJK sequence',
      buf: Buffer.concat([
        Buffer.from('# Title\n', 'utf8'),
        Buffer.from([0xe4, 0xb8]),
        Buffer.from('\n## Next\n', 'utf8')
      ])
    },
    {
      label: 'overlong UTF-8 slash 0xc0 0xaf',
      buf: Buffer.from([0x23, 0x20, 0x41, 0x0a, 0xc0, 0xaf, 0x0a])
    },
    {
      label: 'lone continuation byte 0x80',
      buf: Buffer.from([0x23, 0x20, 0x41, 0x0a, 0x80, 0x0a])
    }
  ];

  for (const { label, buf } of invalidBuffers) {
    assert.throws(
      () => indexDocument(buf, { docName: 'corrupt.md' }),
      (err) => {
        assert.equal(err.code, 'INVALID_UTF8_INPUT', `${label}: expected INVALID_UTF8_INPUT code`);
        assert.match(err.message, /INVALID_UTF8_INPUT/, `${label}: message should include INVALID_UTF8_INPUT`);
        return true;
      }
    );
  }

  // sliceDocument must also reject invalid UTF-8 Buffer slices cleanly
  const craftedInvalid = Buffer.from([0x23, 0x20, 0x41, 0x0a, 0xff, 0x0a]);
  const fakeIdx = {
    contentHash: 'deadbeef',
    modelProfile: 'generic-bpe',
    totalEstimatedTokens: 5,
    sections: [{ sectionId: 'SEC-01', level: 1, heading: 'A', byteStart: 0, byteEnd: craftedInvalid.length, estimatedTokens: 5 }]
  };
  assert.throws(
    () => sliceDocument(craftedInvalid, fakeIdx, { sectionIds: ['SEC-01'], maxTokens: 100 }),
    (err) => err.code === 'INVALID_UTF8_INPUT'
  );

  // CLI rejects invalid UTF-8 file with exit code 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r3-utf8-'));
  try {
    const badPath = path.join(tmpDir, 'bad-utf8.md');
    fs.writeFileSync(badPath, invalidBuffers[0].buf);
    const cliRes = runCli(['index', badPath]);
    assert.equal(cliRes.status, 1);
    assert.match(cliRes.stderr, /INVALID_UTF8_INPUT/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Valid UTF-8 Buffer with BOM + CRLF + CJK + 4-byte emoji + Ext-B round-trips exact byte offsets
  const validBuf = Buffer.from('\uFEFF# 标题 🚀\r\n正文 𠮷\r\n## 第二节\r\n内容 123\r\n', 'utf8');
  const idx = indexDocument(validBuf, { docName: 'valid-bom.md' });
  assert.equal(idx.totalBytes, validBuf.length);
  assert.equal(idx.sectionCount, 2);
  assert.equal(idx.sections[0].byteStart, 0);
  assert.equal(idx.sections[1].byteEnd, validBuf.length);
  for (const s of idx.sections) {
    const sliced = sliceDocument(validBuf, idx, { sectionIds: [s.sectionId], maxTokens: 500 });
    assert.equal(validBuf.subarray(s.byteStart, s.byteEnd).toString('utf8'), sliced.slices[0].content);
  }
});

// ---------------------------------------------------------------------------
// R3-Fix 4: Duplicate CSV header rejection & header-only zero-denominator safety
// ---------------------------------------------------------------------------
test('R3-Fix4: rejects duplicate normalized CSV headers with CSV_DUPLICATE_HEADER and returns null rates/deltas + EMPTY_CSV_DATA warning on header-only CSV in API and CLI', () => {
  // 1) Duplicate headers: exact, whitespace-normalized, and quoted-vs-unquoted
  const dupCases = [
    { label: 'exact duplicate', csv: 'task_id,score,score\nT1,10,99\n', dupName: 'score', indices: [1, 2] },
    { label: 'trimmed duplicate', csv: 'task_id, score ,score\nT1,10,99\n', dupName: 'score', indices: [1, 2] },
    { label: 'quoted vs unquoted duplicate', csv: 'task_id,"score",score\nT1,10,99\n', dupName: 'score', indices: [1, 2] }
  ];

  for (const { label, csv, dupName, indices } of dupCases) {
    assert.throws(
      () => parseCsv(csv),
      (err) => {
        assert.equal(err.code, 'CSV_DUPLICATE_HEADER', `${label}: expected CSV_DUPLICATE_HEADER`);
        assert.match(err.message, /CSV_DUPLICATE_HEADER/);
        assert.match(err.message, new RegExp(dupName));
        assert.deepEqual(err.duplicates[0].indices, indices);
        return true;
      }
    );
    assert.throws(
      () => analyzeBenchmarkCsv(csv, { metricCol: 'score' }),
      (err) => err.code === 'CSV_DUPLICATE_HEADER'
    );
  }

  // CLI duplicate header exits with code 1 and reports CSV_DUPLICATE_HEADER + offending column name
  const dupCli = runCli(['csv', '-', '--metric', 'score'], { input: 'task_id,score,score\nT1,10,99\n' });
  assert.equal(dupCli.status, 1);
  assert.match(dupCli.stderr, /CSV_DUPLICATE_HEADER/);
  assert.match(dupCli.stderr, /score/);

  // 2) Header-only CSV (totalRows === 0): null rates/deltas + EMPTY_CSV_DATA warning (NEVER fabricated 0% / 0 pp)
  const headerOnlyCsv = 'task_id,latency_sec,v2_pass,v1_pass\n';
  const out = analyzeBenchmarkCsv(headerOnlyCsv, {
    metricCol: 'latency_sec',
    passCol: 'v2_pass',
    baselineCol: 'v1_pass'
  });

  assert.equal(out.totalRows, 0);
  assert.equal(out.numeric.validCount, 0);
  assert.equal(out.numeric.meanOverValid, null);
  assert.equal(out.numeric.meanIncludingFailuresAsZero, null);
  assert.equal(out.passRate.denominator, 0);
  assert.equal(out.passRate.exactFraction, '0/0');
  assert.equal(out.passRate.ratePct, null, 'header-only passRate.ratePct must be null, not 0');
  assert.equal(out.comparisonVsBaseline.baselinePct, null, 'header-only baselinePct must be null, not 0');
  assert.equal(out.comparisonVsBaseline.percentagePointDelta, null, 'header-only percentagePointDelta must be null, not 0');
  assert.equal(out.comparisonVsBaseline.relativeDeltaPct, null);
  assert.ok(
    out.auditWarnings.some((w) => w.includes('EMPTY_CSV_DATA')),
    `expected EMPTY_CSV_DATA warning, got: ${JSON.stringify(out.auditWarnings)}`
  );

  // CLI --json & human output on header-only CSV
  const cliJson = runCli(
    ['csv', '-', '--metric', 'latency_sec', '--pass', 'v2_pass', '--baseline', 'v1_pass', '--json'],
    { input: headerOnlyCsv }
  );
  assert.equal(cliJson.status, 0, cliJson.stderr);
  const cliData = JSON.parse(cliJson.stdout);
  assert.equal(cliData.totalRows, 0);
  assert.equal(cliData.passRate.ratePct, null);
  assert.equal(cliData.comparisonVsBaseline.percentagePointDelta, null);
  assert.equal(cliData.comparisonVsBaseline.relativeDeltaPct, null);
  assert.ok(cliData.auditWarnings.some((w) => w.includes('EMPTY_CSV_DATA')));

  const cliHuman = runCli(
    ['csv', '-', '--metric', 'latency_sec', '--pass', 'v2_pass', '--baseline', 'v1_pass'],
    { input: headerOnlyCsv }
  );
  assert.equal(cliHuman.status, 0, cliHuman.stderr);
  assert.match(cliHuman.stdout, /EMPTY_CSV_DATA/);
  assert.match(cliHuman.stdout, /Pass Rate: 0\/0 \(N\/A\)/);
  assert.doesNotMatch(cliHuman.stdout, /null%|null pp/);
});

// ---------------------------------------------------------------------------
// R3-Fix 5: O(N) suffixMinTokens peer-fitting lookup in sliceDocument
// ---------------------------------------------------------------------------
test('R3-Fix5: slices 2,000 oversized sections + 1 fitting peer in O(N) via suffixMinTokens while preserving score-qualification cutoff', () => {
  // Static regression guard: no O(N^2) rankedCandidates.slice(i + 1) scan remains
  const indexerSrc = fs.readFileSync(path.resolve(__dirname, '../src/doc-indexer.cjs'), 'utf8');
  assert.equal(indexerSrc.includes('rankedCandidates\n          .slice('), false);
  assert.equal(indexerSrc.includes('rankedCandidates.slice('), false);

  // 1) 1 fitting leading section + 2,000 oversized equal-score sections + 1 fitting trailing peer
  const parts = ['## Section 0\nneedle short lead match\n'];
  const bigBody = 'needle ' + 'oversized section body content words '.repeat(80) + '\n';
  for (let i = 1; i <= 2000; i++) {
    parts.push(`## Section ${i}\n${bigBody}`);
  }
  parts.push('## Section 2001\nneedle final fitting peer\n');
  const buf = Buffer.from(parts.join(''), 'utf8');
  const idx = indexDocument(buf, { docName: 'many-oversized.md' });
  assert.equal(idx.sectionCount, 2002);

  const t0 = performance.now();
  const sliced = sliceDocument(buf, idx, { query: 'needle', maxTokens: 120 });
  const elapsedMs = performance.now() - t0;

  assert.deepEqual(
    sliced.slices.map((s) => s.sectionId),
    ['SEC-01', 'SEC-2002'],
    'must skip 2,000 oversized sections in O(1) each and pick the score-qualified fitting trailing peer'
  );
  assert.equal(sliced.truncated, true);
  assert.ok(sliced.usedTokens <= 120);
  assert.ok(
    elapsedMs < 250,
    `expected O(N) slicing across 2,002 sections in <250ms, took ${elapsedMs.toFixed(2)}ms`
  );

  // 2) Score-qualification cutoff check: a low-score (< 0.7x) tiny trailing section must NOT prevent
  //    allocating remaining budget to a much higher-ranked oversized section!
  const cutoffDoc = [
    '## Alpha Beta Gamma',
    'alpha beta gamma short fit.',
    '## Alpha Beta Oversized',
    'alpha beta gamma ' + 'detailed high relevance explanation text '.repeat(80),
    '## Unrelated Tail',
    'alpha tiny low score match.'
  ].join('\n');
  const cutoffBuf = Buffer.from(cutoffDoc, 'utf8');
  const cutoffIdx = indexDocument(cutoffBuf, { docName: 'cutoff.md' });
  const cutoffRes = sliceDocument(cutoffBuf, cutoffIdx, {
    query: 'alpha beta gamma',
    maxTokens: 120
  });

  // SEC-01 (score ~12) fits whole (~15 tokens); remainingBudget > 40.
  // SEC-02 (score ~9) is oversized, while SEC-03 (score ~1 < 0.7 * 9) is NOT score-qualified.
  // Therefore SEC-02 must receive the remaining budget (truncated) instead of jumping to SEC-03!
  assert.deepEqual(
    cutoffRes.slices.map((s) => s.sectionId),
    ['SEC-01', 'SEC-02'],
    'low-score trailing section below 0.7x cutoff must not be treated as a score-qualified fitting peer'
  );
  assert.equal(cutoffRes.slices[1].truncated, true);
  assert.ok(cutoffRes.usedTokens <= 120);
});
