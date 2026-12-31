'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  sha256Buffer,
  ContentAddressedCache,
  estimateTokens,
  indexDocument,
  sliceDocument,
  parseCsv,
  analyzeBenchmarkCsv,
  inspectImageBuffer,
  planVideoKeyframes
} = require('../src/index.cjs');

// ---------------------------------------------------------------------------
// Fix 1: doc-indexer CRLF exact offsets/hashes, BOM first heading, code fences
// ---------------------------------------------------------------------------
test('R1-Fix1: CRLF exact UTF-8 byte offsets/hashes, BOM heading, and fenced code headings ignored', () => {
  const rawCrlf = [
    '\uFEFF# 报告标题',
    '首段说明内容。',
    '```markdown',
    '# 假标题1 (inside backtick fence)',
    '## 假标题2',
    '```',
    '## 真实章节一',
    '正文第一段。',
    '~~~~bash',
    '# 假标题3 (inside tilde fence)',
    '~~~',
    '# 假标题4 (still inside 4-tilde fence)',
    '~~~~',
    '## 真实章节二',
    '最终结论 8/10。'
  ].join('\r\n');

  const rawBuf = Buffer.from(rawCrlf, 'utf8');
  const idx = indexDocument(rawCrlf, { docName: 'crlf-bom.md' });

  // Hash & totalBytes must match ORIGINAL unmodified CRLF+BOM bytes
  assert.equal(idx.contentHash, sha256Buffer(rawBuf));
  assert.equal(idx.totalBytes, rawBuf.length);

  // BOM-prefixed heading recognized; all fenced '#' headings ignored => exactly 3 sections
  assert.equal(idx.sectionCount, 3);
  assert.deepEqual(
    idx.sections.map((s) => ({ id: s.sectionId, level: s.level, heading: s.heading })),
    [
      { id: 'SEC-01', level: 1, heading: '报告标题' },
      { id: 'SEC-02', level: 2, heading: '真实章节一' },
      { id: 'SEC-03', level: 2, heading: '真实章节二' }
    ]
  );

  // Every section's byteStart..byteEnd round-trips exact unmodified CRLF bytes
  for (const s of idx.sections) {
    const sliced = sliceDocument(rawBuf, idx, { sectionIds: [s.sectionId], maxTokens: 1000 });
    assert.equal(sliced.slices.length, 1);
    const roundTrip = rawBuf.subarray(sliced.slices[0].byteStart, sliced.slices[0].byteEnd).toString('utf8');
    assert.equal(roundTrip, sliced.slices[0].content);
    assert.equal(sliced.slices[0].byteStart, s.byteStart);
    assert.equal(sliced.slices[0].byteEnd, s.byteEnd);
  }
  assert.equal(idx.sections[0].byteStart, 0);
  assert.equal(idx.sections[idx.sections.length - 1].byteEnd, rawBuf.length);
  assert.ok(rawBuf.subarray(idx.sections[0].byteStart, idx.sections[0].byteEnd).toString('utf8').includes('\r\n'));
});

// ---------------------------------------------------------------------------
// Fix 2: doc-indexer strict maxTokens budget, surrogate-safe truncation, Buffer reuse
// ---------------------------------------------------------------------------
test('R1-Fix2: strict maxTokens enforcement, surrogate-pair-safe truncation, and pre-check validation', () => {
  const emojiAndExtB = '# 🚀 评测报告\n' + '🚀🧪𠮷测试内容'.repeat(80);
  const rawBuf = Buffer.from(emojiAndExtB, 'utf8');
  const idx = indexDocument(rawBuf, { docName: 'emoji.md' });

  // Invalid maxTokens must be rejected
  assert.throws(() => sliceDocument(rawBuf, idx, { maxTokens: 0 }));
  assert.throws(() => sliceDocument(rawBuf, idx, { maxTokens: -10 }));
  assert.throws(() => sliceDocument(rawBuf, idx, { maxTokens: NaN }));
  assert.throws(() => sliceDocument(rawBuf, idx, { maxTokens: Infinity }));

  // Strict maxTokens: 10 must NEVER return > 10 tokens (no 10% floor violation)
  for (const budget of [5, 10, 15, 25]) {
    const sliced = sliceDocument(rawBuf, idx, { sectionIds: ['SEC-01'], maxTokens: budget });
    assert.equal(sliced.truncated, true);
    assert.equal(sliced.slices.length, 1);
    const s = sliced.slices[0];
    assert.ok(s.estimatedTokens <= budget, `expected ${s.estimatedTokens} <= ${budget}`);
    assert.ok(sliced.usedTokens <= budget, `expected usedTokens ${sliced.usedTokens} <= ${budget}`);
    assert.equal(s.estimatedTokens, estimateTokens(s.content));
    // Must never split UTF-16 surrogate pairs (emoji / CJK Extension B)
    assert.equal(s.content.isWellFormed(), true, 'truncated UTF-16 string must be well-formed');
    // Byte offsets must round-trip exact UTF-8 bytes
    assert.equal(rawBuf.subarray(s.byteStart, s.byteEnd).toString('utf8'), s.content);
  }

  // Budget pre-check skips decoding oversized subsequent sections
  const multiDoc = '# S1\nshort\n## S2\n' + '很长的第二章节内容。'.repeat(200);
  const multiBuf = Buffer.from(multiDoc, 'utf8');
  const multiIdx = indexDocument(multiBuf);
  let subarrayCalls = 0;
  const origSubarray = multiBuf.subarray.bind(multiBuf);
  const trackedBuf = Buffer.from(multiBuf);
  trackedBuf.subarray = (...args) => {
    subarrayCalls++;
    return origSubarray(...args);
  };
  const tight = sliceDocument(trackedBuf, multiIdx, { maxTokens: multiIdx.sections[0].estimatedTokens });
  assert.equal(tight.slices.length, 1);
  assert.equal(tight.slices[0].sectionId, 'SEC-01');
  assert.equal(tight.truncated, true);
  assert.equal(subarrayCalls, 1, 'should only decode sections that fit within budget');
});

// ---------------------------------------------------------------------------
// Fix 3: csv-oracle RFC-4180 quote-aware state machine & strict row/col errors
// ---------------------------------------------------------------------------
test('R1-Fix3: RFC-4180 multiline quoted CSV, whitespace preservation, empty records vs blank lines, and row/col errors', () => {
  const csv = [
    'id,note,tag',
    '1,"line1\r\nline2","  keep spaces  "',
    '',
    '2,"escaped ""quote""","   "',
    ',,',
    '3,"plain",ok',
    ''
  ].join('\r\n');

  const parsed = parseCsv(csv);
  assert.deepEqual(parsed.headers, ['id', 'note', 'tag']);
  assert.equal(parsed.records.length, 4);
  assert.deepEqual(parsed.records[0], {
    id: '1',
    note: 'line1\r\nline2',
    tag: '  keep spaces  '
  });
  assert.deepEqual(parsed.records[1], {
    id: '2',
    note: 'escaped "quote"',
    tag: '   '
  });
  // Empty multi-column record ',,' must NOT disappear
  assert.deepEqual(parsed.records[2], { id: '', note: '', tag: '' });
  assert.deepEqual(parsed.records[3], { id: '3', note: 'plain', tag: 'ok' });

  // Single-column quoted empty string is kept while true blank line is ignored
  const singleCol = 'col\r\n""\r\n\r\n"  "\r\n';
  const parsedSingle = parseCsv(singleCol);
  assert.deepEqual(parsedSingle.records, [{ col: '' }, { col: '  ' }]);

  // Unterminated quote reports 1-based row and col of opening quote
  assert.throws(
    () => parseCsv('a,b\n1,"unterminated\nstill open'),
    (err) => {
      assert.equal(err.row, 2);
      assert.equal(err.col, 3);
      assert.match(err.message, /row 2, col 3/);
      return true;
    }
  );

  // Malformed trailing characters after closing quote reports 1-based row and col
  assert.throws(
    () => parseCsv('a,b\n1,"closed"bad'),
    (err) => {
      assert.equal(err.row, 2);
      assert.equal(err.col, 11);
      assert.match(err.message, /row 2, col 11/);
      return true;
    }
  );

  // Unexpected quote inside unquoted field reports 1-based row and col
  assert.throws(
    () => parseCsv('a,b\n1,un"quoted'),
    (err) => {
      assert.equal(err.row, 2);
      assert.equal(err.col, 5);
      assert.match(err.message, /row 2, col 5/);
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// Fix 4: csv-oracle failed-row separation & raw-count baseline delta
// ---------------------------------------------------------------------------
test('R1-Fix4: failed rows with finite stray metrics count as 0, separate failedCount/invalidNumericCount, raw-count deltas', () => {
  // 4 rows: 2 passed valid (100, 200), 1 failed WITH stray latency 999, 1 passed with blank metric
  const csv = [
    'task_id,latency_sec,v2_pass,v1_pass',
    'T01,100,pass,pass',
    'T02,200,pass,fail',
    'T03,999,fail,fail',
    'T04,,pass,fail'
  ].join('\n');

  const out = analyzeBenchmarkCsv(csv, {
    metricCol: 'latency_sec',
    passCol: 'v2_pass',
    baselineCol: 'v1_pass'
  });

  assert.equal(out.totalRows, 4);
  assert.equal(out.numeric.validCount, 2);
  assert.equal(out.numeric.failedCount, 1);
  assert.equal(out.numeric.invalidNumericCount, 1);
  assert.equal(out.numeric.missingOrFailedCount, 2);
  // Stray 999 on failed T03 must NOT pollute meanOverValid or meanIncludingFailuresAsZero
  assert.equal(out.numeric.meanOverValid, 150);
  assert.equal(out.numeric.meanIncludingFailuresAsZero, 75);
  assert.equal(out.numeric.max, 200);

  // Raw-count baseline delta precision: 2/3 vs 1/3 => ppDelta = 33.33 (not 33.34), relDelta = 100 (not 100.03)
  const ratioCsv = [
    'task,v2,v1',
    'A,pass,pass',
    'B,pass,fail',
    'C,fail,fail'
  ].join('\n');
  const ratioOut = analyzeBenchmarkCsv(ratioCsv, { passCol: 'v2', baselineCol: 'v1' });
  assert.equal(ratioOut.passRate.ratePct, 66.67);
  assert.equal(ratioOut.comparisonVsBaseline.baselinePct, 33.33);
  assert.equal(ratioOut.comparisonVsBaseline.percentagePointDelta, 33.33);
  assert.equal(ratioOut.comparisonVsBaseline.relativeDeltaPct, 100);
});

// ---------------------------------------------------------------------------
// Fix 5: media-budgeter full PNG/JPEG/WebP/GIF header parsing & validation
// ---------------------------------------------------------------------------
test('R1-Fix5: validates full PNG/IHDR, JPEG standalone markers + SOF1/SOF9, WebP VP8/VP8L/VP8X, and GIF87a/89a', () => {
  // 1. Valid PNG with full 8-byte signature + IHDR chunk length 13 + 'IHDR'
  const validPng = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(validPng, 0);
  validPng.writeUInt32BE(13, 8);
  validPng.write('IHDR', 12, 'ascii');
  validPng.writeUInt32BE(1920, 16);
  validPng.writeUInt32BE(1080, 20);
  assert.deepEqual(inspectImageBuffer(validPng), { format: 'png', width: 1920, height: 1080, bytes: 33 });

  // Reject 4-byte-only PNG signature
  const badPngSig = Buffer.from(validPng);
  badPngSig[4] = 0x00;
  assert.throws(() => inspectImageBuffer(badPngSig));

  // Reject non-IHDR chunk
  const badPngChunk = Buffer.from(validPng);
  badPngChunk.write('IDAT', 12, 'ascii');
  assert.throws(() => inspectImageBuffer(badPngChunk));

  // Reject zero PNG dimension
  const zeroPng = Buffer.from(validPng);
  zeroPng.writeUInt32BE(0, 16);
  assert.throws(() => inspectImageBuffer(zeroPng));

  // 2. JPEG with standalone markers (TEM 0x01, RST0 0xD0), padding 0xFF, APP0, and SOF1 (0xC1)
  const jpegSof1 = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0x01, // TEM standalone marker (no length)
    0xff, 0xd0, // RST0 standalone marker (no length)
    0xff, 0xff, 0xe0, 0x00, 0x04, 0xaa, 0xbb, // padded APP0
    0xff, 0xc1, 0x00, 0x0b, 0x08, // SOF1, len=11, precision=8
    0x02, 0xd0, // height = 720
    0x05, 0x00, // width = 1280
    0x01, 0x01, 0x11, 0x00
  ]);
  assert.deepEqual(inspectImageBuffer(jpegSof1), { format: 'jpeg', width: 1280, height: 720, bytes: jpegSof1.length });

  // JPEG SOF9 (0xC9, extended sequential arithmetic)
  const jpegSof9 = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc9, 0x00, 0x0b, 0x08,
    0x01, 0xe0, // height = 480
    0x02, 0x80, // width = 640
    0x01, 0x01, 0x11, 0x00
  ]);
  assert.deepEqual(inspectImageBuffer(jpegSof9), { format: 'jpeg', width: 640, height: 480, bytes: jpegSof9.length });

  // 3. WebP VP8X (extended), VP8 (lossy), and VP8L (lossless)
  const webpVp8x = Buffer.alloc(30);
  webpVp8x.write('RIFF', 0, 'ascii');
  webpVp8x.writeUInt32LE(22, 4);
  webpVp8x.write('WEBP', 8, 'ascii');
  webpVp8x.write('VP8X', 12, 'ascii');
  webpVp8x.writeUInt32LE(10, 16);
  const wMinus1 = 2560 - 1;
  const hMinus1 = 1440 - 1;
  webpVp8x[24] = wMinus1 & 0xff;
  webpVp8x[25] = (wMinus1 >> 8) & 0xff;
  webpVp8x[26] = (wMinus1 >> 16) & 0xff;
  webpVp8x[27] = hMinus1 & 0xff;
  webpVp8x[28] = (hMinus1 >> 8) & 0xff;
  webpVp8x[29] = (hMinus1 >> 16) & 0xff;
  assert.deepEqual(inspectImageBuffer(webpVp8x), { format: 'webp', width: 2560, height: 1440, bytes: 30 });

  const webpVp8 = Buffer.alloc(30);
  webpVp8.write('RIFF', 0, 'ascii');
  webpVp8.writeUInt32LE(22, 4);
  webpVp8.write('WEBP', 8, 'ascii');
  webpVp8.write('VP8 ', 12, 'ascii');
  webpVp8.writeUInt32LE(10, 16);
  webpVp8[20] = 0x10; // bit 0 = 0 => keyframe
  webpVp8[23] = 0x9d;
  webpVp8[24] = 0x01;
  webpVp8[25] = 0x2a;
  webpVp8.writeUInt16LE(1440, 26);
  webpVp8.writeUInt16LE(900, 28);
  assert.deepEqual(inspectImageBuffer(webpVp8), { format: 'webp', width: 1440, height: 900, bytes: 30 });

  // 4. WebP VP8L (lossless)
  const webpVp8l = Buffer.alloc(25);
  webpVp8l.write('RIFF', 0, 'ascii');
  webpVp8l.writeUInt32LE(17, 4);
  webpVp8l.write('WEBP', 8, 'ascii');
  webpVp8l.write('VP8L', 12, 'ascii');
  webpVp8l.writeUInt32LE(5, 16);
  webpVp8l[20] = 0x2f; // VP8L signature
  const packed = ((800 - 1) | ((600 - 1) << 14)) >>> 0;
  webpVp8l.writeUInt32LE(packed, 21);
  assert.deepEqual(inspectImageBuffer(webpVp8l), { format: 'webp', width: 800, height: 600, bytes: 25 });

  // 5. GIF87a and GIF89a
  const gif89 = Buffer.alloc(13);
  gif89.write('GIF89a', 0, 'ascii');
  gif89.writeUInt16LE(320, 6);
  gif89.writeUInt16LE(240, 8);
  assert.deepEqual(inspectImageBuffer(gif89), { format: 'gif', width: 320, height: 240, bytes: 13 });

  const gif87 = Buffer.alloc(10);
  gif87.write('GIF87a', 0, 'ascii');
  gif87.writeUInt16LE(64, 6);
  gif87.writeUInt16LE(48, 8);
  assert.deepEqual(inspectImageBuffer(gif87), { format: 'gif', width: 64, height: 48, bytes: 10 });
});

// ---------------------------------------------------------------------------
// Fix 6: media-budgeter maxFrames/minGapSec validation, EOF seek clamp, -y flag
// ---------------------------------------------------------------------------
test('R1-Fix6: rejects invalid maxFrames/minGapSec, clamps 9.999s on 10s video below EOF, includes -y in ffmpegArgvList', () => {
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: 0 }));
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: -3 }));
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: 2.5 }));
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: NaN }));
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: 4, minGapSec: -1 }));
  assert.throws(() => planVideoKeyframes({ durationSec: 10, maxFrames: 4, minGapSec: Infinity }));

  const plan = planVideoKeyframes({
    durationSec: 10,
    maxFrames: 4,
    sceneTimestampsSec: [9.999],
    minGapSec: 2
  });
  assert.ok(plan.timestampsSec.length >= 1);
  for (const ts of plan.timestampsSec) {
    assert.ok(ts >= 0 && ts < 10, `timestamp ${ts} must be strictly below durationSec 10`);
  }
  assert.ok(plan.timestampsSec.includes(9.95), '9.999s on 10s video should clamp to 9.95s');

  // Very short clip (< 0.05s) must also stay strictly below durationSec
  const tiny = planVideoKeyframes({ durationSec: 0.03, maxFrames: 2, sceneTimestampsSec: [0.029], minGapSec: 0 });
  for (const ts of tiny.timestampsSec) {
    assert.ok(ts >= 0 && ts < 0.03, `tiny clip timestamp ${ts} must be < 0.03`);
  }

  // Every ffmpeg argv array must include -y overwrite flag
  for (const argv of plan.ffmpegArgvList) {
    assert.equal(argv[0], '-y');
    assert.ok(argv.includes('-ss'));
  }
});

// ---------------------------------------------------------------------------
// Fix 7: cache-store bounded disk cache (maxEntries, maxTotalBytes, LRU, prune, stats)
// ---------------------------------------------------------------------------
test('R1-Fix7: bounded ContentAddressedCache enforces maxEntries/maxTotalBytes with LRU eviction, prune(), and stats()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r1-cache-'));
  try {
    // Verify defaults
    const defaultCache = new ContentAddressedCache(path.join(tmpDir, 'defaults'));
    const defaultStats = defaultCache.stats();
    assert.equal(defaultStats.maxEntries, 256);
    assert.equal(defaultStats.maxTotalBytes, 64 * 1024 * 1024);
    assert.equal(defaultStats.entries, 0);

    // LRU eviction by maxEntries = 2
    const lruDir = path.join(tmpDir, 'lru');
    const lruCache = new ContentAddressedCache(lruDir, { maxEntries: 2, maxTotalBytes: 1024 * 1024 });
    let runs = 0;
    lruCache.getOrCompute('doc-A', 'idx', () => ({ k: 'A', run: ++runs }));
    lruCache.getOrCompute('doc-B', 'idx', () => ({ k: 'B', run: ++runs }));
    // Hit doc-A so doc-B becomes least-recently-used
    const hitA = lruCache.getOrCompute('doc-A', 'idx', () => ({ k: 'A', run: ++runs }));
    assert.equal(hitA.cached, true);
    // Write doc-C => must evict doc-B, keeping doc-A and doc-C
    lruCache.getOrCompute('doc-C', 'idx', () => ({ k: 'C', run: ++runs }));
    const st = lruCache.stats();
    assert.equal(st.entries, 2);
    assert.equal(st.hits, 1);
    assert.equal(st.misses, 3);
    assert.equal(st.evictions, 1);

    // doc-A should still be cached; doc-B should have been evicted (miss)
    const stillA = lruCache.getOrCompute('doc-A', 'idx', () => ({ k: 'A', run: ++runs }));
    assert.equal(stillA.cached, true);
    const evictedB = lruCache.getOrCompute('doc-B', 'idx', () => ({ k: 'B', run: ++runs }));
    assert.equal(evictedB.cached, false);

    // Eviction by maxTotalBytes + explicit prune()
    const bytesDir = path.join(tmpDir, 'bytes');
    const byteCache = new ContentAddressedCache(bytesDir, { maxEntries: 100, maxTotalBytes: 300 });
    for (let i = 0; i < 6; i++) {
      byteCache.getOrCompute(`item-${i}`, 'op', () => ({ id: i, payload: 'x'.repeat(80) }));
    }
    const byteStats = byteCache.stats();
    assert.ok(byteStats.totalBytes <= 300, `expected totalBytes ${byteStats.totalBytes} <= 300`);
    assert.ok(byteStats.evictions > 0);

    const pruned = byteCache.prune({ maxEntries: 1 });
    assert.equal(pruned.remainingEntries, 1);
    assert.equal(byteCache.stats().entries, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
