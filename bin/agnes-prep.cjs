#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  readBoundedFile,
  isCacheEntryFilename,
  listModelProfiles,
  getModelProfile,
  indexDocument,
  sliceDocument,
  analyzeBenchmarkCsv,
  inspectImageFileHeader,
  estimateImageVisionCost,
  planVideoKeyframes
} = require('../src/index.cjs');

const MAX_STDIN_BYTES = 20 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

class CliError extends Error {
  constructor(message, exitCode = 1, hint = null) {
    super(message);
    this.exitCode = exitCode;
    this.hint = hint;
  }
}

function usageError(message, hint = null) {
  return new CliError(message, 2, hint);
}

function ioOrParseError(message, hint = null) {
  return new CliError(message, 1, hint);
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    const isWide =
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x20000 && cp <= 0x323af);
    w += isWide ? 2 : 1;
  }
  return w;
}

function truncateDisplay(str, maxWidth) {
  const s = String(str ?? '');
  if (displayWidth(s) <= maxWidth) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw + 1 > maxWidth) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function padDisplay(str, width, alignRight = false) {
  const s = String(str ?? '');
  const pad = Math.max(0, width - displayWidth(s));
  return alignRight ? ' '.repeat(pad) + s : s + ' '.repeat(pad);
}

function formatTable(headers, rows, rightAlignCols = new Set()) {
  const widths = headers.map((h, idx) => {
    let maxW = displayWidth(h);
    for (const row of rows) {
      maxW = Math.max(maxW, displayWidth(row[idx] ?? ''));
    }
    return maxW;
  });

  const formatRow = (cols) =>
    cols.map((c, idx) => padDisplay(c ?? '', widths[idx], rightAlignCols.has(idx))).join('  ');

  const divider = widths.map((w) => '-'.repeat(w)).join('  ');
  return [formatRow(headers), divider, ...rows.map(formatRow)].join('\n');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatUsd(usd) {
  if (usd == null) return '-';
  return `$${Number(usd).toFixed(6)}`;
}

function readStdinBounded(maxBytes = MAX_STDIN_BYTES) {
  const chunks = [];
  let total = 0;
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(0, chunkBuf, 0, chunkBuf.length, null);
    } catch (err) {
      if (err && err.code === 'EAGAIN') continue;
      if (err && err.code === 'EOF') break;
      throw ioOrParseError(`读取标准输入失败: ${err.message}`);
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw ioOrParseError(`标准输入超出安全体积上限 (${total} > ${maxBytes} 字节)`);
    }
    chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

function readFileOrStdin(target) {
  if (target === '-') {
    return { buf: readStdinBounded(), docName: '<stdin>', source: 'stdin' };
  }
  try {
    const resolved = path.resolve(target);
    const buf = readBoundedFile(resolved);
    return { buf, docName: path.basename(resolved), source: resolved };
  } catch (err) {
    throw ioOrParseError(`无法读取文件 "${target}": ${err.message}`);
  }
}

/**
 * Strict CLI flag parser supporting --flag value, --flag=value, boolean flags, and bare '-' stdin positional.
 */
function parseArgs(argv, { valueFlags = [], boolFlags = [], maxPositionals = 1, minPositionals = 0 } = {}) {
  const valueSet = new Set(valueFlags);
  const boolSet = new Set(['json', 'help', 'h', ...boolFlags]);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j]);
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;

      if (boolSet.has(key)) {
        if (inlineVal !== null) {
          throw usageError(`布尔选项 --${key} 不接受参数值`);
        }
        flags[key] = true;
        continue;
      }
      if (valueSet.has(key)) {
        if (inlineVal !== null) {
          if (inlineVal === '') throw usageError(`选项 --${key} 的值不能为空`);
          flags[key] = inlineVal;
        } else {
          if (i + 1 >= argv.length) {
            throw usageError(`选项 --${key} 缺少参数值`);
          }
          const next = argv[++i];
          if (next === '--json' || next === '--help' || next === '-h') {
            throw usageError(`选项 --${key} 缺少参数值`);
          }
          flags[key] = next;
        }
        continue;
      }
      throw usageError(`未知选项: --${key}`);
    }
    if (token.startsWith('-') && token.length > 1) {
      throw usageError(`未知短选项: ${token}`);
    }
    positionals.push(token);
  }

  if (!flags.help) {
    if (positionals.length < minPositionals) {
      throw usageError(`缺少必需的位置参数（需要至少 ${minPositionals} 个）`);
    }
    if (positionals.length > maxPositionals) {
      throw usageError(`多余的位置参数: ${positionals.slice(maxPositionals).join(' ')}`);
    }
  }

  return { flags, positionals };
}

function parsePositiveNumber(raw, flagName) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw usageError(`选项 ${flagName} 必须是大于 0 的有限数值，收到 "${raw}"`);
  }
  return n;
}

function parseNonNegativeNumber(raw, flagName) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw usageError(`选项 ${flagName} 必须是非负有限数值，收到 "${raw}"`);
  }
  return n;
}

function parsePositiveInt(raw, flagName) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw usageError(`选项 ${flagName} 必须是正整数，收到 "${raw}"`);
  }
  return n;
}

function parseCsvNumbers(raw, flagName) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n < 0) {
        throw usageError(`选项 ${flagName} 包含无效非负时间戳: "${s}"`);
      }
      return n;
    });
}

function validateModelProfileFlag(name) {
  if (!name) return 'generic-bpe';
  try {
    return getModelProfile(name).name;
  } catch (err) {
    throw usageError(err.message, '运行 `agnes-prep profiles` 查看所有可用模型配置');
  }
}

const HELP_TEXT = [
  'agnes-prep — Zero-dependency adaptive document, CSV & media budgeter',
  '',
  'Usage:',
  '  agnes-prep index <file|-> [--model-profile <name>] [--json]',
  '  agnes-prep slice <file|-> --query <q> [--max-tokens N] [--max-cost-usd X] [--model-profile <name>] [--json]',
  '  agnes-prep csv <file|-> [--metric col] [--pass col] [--baseline col] [--delimiter ch] [--json]',
  '  agnes-prep inspect-image <file> [--model-profile <name>] [--json]',
  '  agnes-prep video-plan --duration <sec> [--max-frames N] [--max-vision-tokens N] [--max-cost-usd X] [--model-profile <name>] [--json]',
  '  agnes-prep profiles [--json]',
  '  agnes-prep doctor [--cache-dir <dir>] [--json]',
  '',
  'Exit codes:',
  '  0  Success',
  '  1  I/O, file, or parse error',
  '  2  Invalid CLI usage or arguments'
].join('\n');

const SUBCOMMAND_HELP = {
  index: 'Usage: agnes-prep index <file|-> [--model-profile <name>] [--json]',
  slice: 'Usage: agnes-prep slice <file|-> (--query <q> | --sections <SEC-01,SEC-02>) [--max-tokens N] [--max-cost-usd X] [--model-profile <name>] [--json]',
  csv: 'Usage: agnes-prep csv <file|-> [--metric col] [--pass col] [--baseline col] [--delimiter ch] [--json]',
  'inspect-image': 'Usage: agnes-prep inspect-image <file> [--model-profile <name>] [--json]',
  'video-plan': 'Usage: agnes-prep video-plan --duration <sec> [--max-frames N] [--max-vision-tokens N] [--max-cost-usd X] [--model-profile <name>] [--scene t1,t2] [--transcript t1,t2] [--min-gap sec] [--detail high|low] [--input path] [--output-dir dir] [--json]',
  profiles: 'Usage: agnes-prep profiles [--json]',
  doctor: 'Usage: agnes-prep doctor [--cache-dir <dir>] [--json]'
};

function cmdProfiles(argv) {
  const { flags } = parseArgs(argv, { maxPositionals: 0 });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP.profiles);
    return;
  }
  const profiles = listModelProfiles();
  if (flags.json) {
    console.log(JSON.stringify({ count: profiles.length, profiles }, null, 2));
    return;
  }
  const rows = profiles.map((p) => [
    p.name,
    p.family,
    String(p.coefficients.cjk),
    String(p.coefficients.latin),
    String(p.coefficients.code),
    String(p.coefficients.digit),
    `$${p.pricingUsdPer1M.input}`,
    `$${p.pricingUsdPer1M.output}`,
    p.vision.mode
  ]);
  console.log(`Model Profiles (${profiles.length})\n`);
  console.log(
    formatTable(
      ['Profile', 'Family', 'CJK', 'Latin', 'Code', 'Digit', 'In $/1M', 'Out $/1M', 'Vision'],
      rows,
      new Set([2, 3, 4, 5, 6, 7])
    )
  );
}

function cmdIndex(argv) {
  const { flags, positionals } = parseArgs(argv, {
    valueFlags: ['model-profile'],
    minPositionals: 1,
    maxPositionals: 1
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP.index);
    return;
  }
  const modelProfile = validateModelProfileFlag(flags['model-profile']);
  const { buf, docName } = readFileOrStdin(positionals[0]);
  const idx = indexDocument(buf, { docName, modelProfile });

  if (flags.json) {
    console.log(JSON.stringify(idx, null, 2));
    return;
  }

  console.log(`Document Index: ${idx.docName}`);
  console.log(
    `Profile: ${idx.modelProfile} | Hash: ${idx.contentHash.slice(0, 12)} | Size: ${formatBytes(idx.totalBytes)} (${idx.totalLines} lines)`
  );
  console.log(
    `Tokens: ${idx.totalEstimatedTokens} total / ${idx.tocEstimatedTokens} TOC | Est. Full Cost: ${formatUsd(idx.estimatedFullDocCostUsd)} | Script: ${idx.docProfile.dominantScript} | Recommended: ${idx.docProfile.recommendedModelProfile}`
  );
  console.log('');
  const rows = idx.sections.map((s) => [
    s.sectionId,
    `H${s.level}`,
    truncateDisplay(s.heading, 38),
    `${s.lineStart}-${s.lineEnd}`,
    `${s.byteStart}..${s.byteEnd}`,
    String(s.estimatedTokens),
    `${Math.round((s.profile?.codeRatio || 0) * 100)}%`,
    String(s.profile?.numericTokens || 0)
  ]);
  console.log(
    formatTable(
      ['Section', 'Lv', 'Heading', 'Lines', 'Bytes', 'Tokens', 'Code%', 'Nums'],
      rows,
      new Set([5, 6, 7])
    )
  );
}

function cmdSlice(argv) {
  const { flags, positionals } = parseArgs(argv, {
    valueFlags: ['query', 'sections', 'max-tokens', 'max-cost-usd', 'model-profile'],
    minPositionals: 1,
    maxPositionals: 1
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP.slice);
    return;
  }
  const query = (flags.query || '').trim();
  const sectionIds = flags.sections
    ? String(flags.sections).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (!query && sectionIds.length === 0) {
    throw usageError('slice 子命令必须提供非空 --query <关键词> 或 --sections <SEC-01,SEC-02>', SUBCOMMAND_HELP.slice);
  }
  const modelProfile = validateModelProfileFlag(flags['model-profile']);
  const maxTokens = flags['max-tokens'] !== undefined ? parsePositiveNumber(flags['max-tokens'], '--max-tokens') : undefined;
  const maxCostUsd = flags['max-cost-usd'] !== undefined ? parsePositiveNumber(flags['max-cost-usd'], '--max-cost-usd') : null;

  const { buf, docName } = readFileOrStdin(positionals[0]);
  const idx = indexDocument(buf, { docName, modelProfile });
  const result = sliceDocument(buf, idx, {
    sectionIds,
    query,
    maxTokens,
    maxCostUsd,
    modelProfile
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const intentLabel = result.queryIntent ? `${result.queryIntent.intent} (${result.queryIntent.confidence})` : 'direct-sections';
  console.log(`Document Slice: ${docName}`);
  console.log(
    `Profile: ${result.modelProfile} | Intent: ${intentLabel} | Used: ${result.usedTokens}/${result.budgetTokens} tokens | Saved: ${result.savedTokensVsFullDoc} tokens`
  );
  console.log(
    `Est. Cost: ${formatUsd(result.estimatedCostUsd)} | Truncated: ${result.truncated ? 'yes' : 'no'} | Slices: ${result.slices.length}`
  );
  if (result.slices.length === 0) {
    console.log('\n(未命中符合条件或预算的章节)');
    return;
  }
  console.log('');
  const rows = result.slices.map((s) => [
    s.sectionId,
    truncateDisplay(s.heading, 40),
    `${s.byteStart}..${s.byteEnd}`,
    String(s.estimatedTokens),
    s.score != null ? String(s.score) : '-',
    s.truncated ? 'yes' : 'no'
  ]);
  console.log(
    formatTable(['Section', 'Heading', 'Bytes', 'Tokens', 'Score', 'Truncated'], rows, new Set([3, 4]))
  );
  for (const s of result.slices) {
    console.log(`\n--- [${s.sectionId}] ${s.heading} (${s.estimatedTokens} tokens) ---`);
    console.log(s.content);
  }
}

function cmdCsv(argv) {
  const { flags, positionals } = parseArgs(argv, {
    valueFlags: ['metric', 'pass', 'baseline', 'delimiter'],
    minPositionals: 1,
    maxPositionals: 1
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP.csv);
    return;
  }
  const delimiter = flags.delimiter === '\\t' ? '\t' : (flags.delimiter || ',');
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === '\r' || delimiter === '\n') {
    throw usageError('选项 --delimiter 必须是单个非引号/非换行字符（支持 \\t）');
  }

  const { buf, docName } = readFileOrStdin(positionals[0]);
  let result;
  try {
    result = analyzeBenchmarkCsv(buf, {
      metricCol: flags.metric || undefined,
      passCol: flags.pass || null,
      baselineCol: flags.baseline || null,
      delimiter
    });
  } catch (err) {
    if (err && err.code === 'CSV_COLUMN_NOT_FOUND') {
      throw usageError(err.message, '请检查 --metric / --pass / --baseline 列名是否与 CSV 表头一致');
    }
    throw ioOrParseError(`CSV 解析失败: ${err.message}`);
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`CSV Oracle: ${docName}`);
  console.log(`Rows: ${result.totalRows} | Columns (${result.headers.length}): ${result.headers.join(', ')}`);
  if (result.numeric) {
    const n = result.numeric;
    console.log('');
    console.log(
      formatTable(
        ['Metric Col', 'Valid', 'Failed', 'InvalidNum', 'Mean(Valid)', 'Mean(ZeroFail)', 'Min', 'Median', 'P95', 'Max'],
        [[
          result.metricCol,
          String(n.validCount),
          String(n.failedCount),
          String(n.invalidNumericCount),
          String(n.meanOverValid ?? '-'),
          String(n.meanIncludingFailuresAsZero ?? '-'),
          String(n.min ?? '-'),
          String(n.median ?? '-'),
          String(n.p95 ?? '-'),
          String(n.max ?? '-')
        ]],
        new Set([1, 2, 3, 4, 5, 6, 7, 8, 9])
      )
    );
  }
  if (result.passRate) {
    const pctStr = result.passRate.ratePct != null ? `${result.passRate.ratePct}%` : 'N/A';
    console.log(`\nPass Rate: ${result.passRate.exactFraction} (${pctStr})`);
  }
  if (result.comparisonVsBaseline) {
    const c = result.comparisonVsBaseline;
    const basePctStr = c.baselinePct != null ? `${c.baselinePct}%` : 'N/A';
    const ppDeltaStr = c.percentagePointDelta != null ? `${c.percentagePointDelta} pp` : 'N/A';
    const relDeltaStr = c.relativeDeltaPct != null ? `${c.relativeDeltaPct}%` : 'N/A';
    console.log(`Baseline: ${c.baselineFraction} (${basePctStr}) | Delta: ${ppDeltaStr} (rel: ${relDeltaStr})`);
    console.log(`Summary: ${c.safeStatement}`);
  }
  if (result.auditWarnings.length > 0) {
    console.log('\nAudit Warnings:');
    for (const w of result.auditWarnings) console.log(`  - ${w}`);
  }
}

function cmdInspectImage(argv) {
  const { flags, positionals } = parseArgs(argv, {
    valueFlags: ['model-profile'],
    minPositionals: 1,
    maxPositionals: 1
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP['inspect-image']);
    return;
  }
  if (positionals[0] === '-') {
    throw usageError('inspect-image 仅支持本地文件路径以执行 64KB 有界文件头读取，不支持 stdin "-"');
  }
  const modelProfile = validateModelProfileFlag(flags['model-profile']);
  let meta;
  try {
    meta = inspectImageFileHeader(positionals[0]);
  } catch (err) {
    throw ioOrParseError(`图片头解析失败: ${err.message}`);
  }
  const visionCost = estimateImageVisionCost(meta.width, meta.height, { modelProfile });
  const output = {
    file: meta.filePath,
    format: meta.format,
    width: meta.width,
    height: meta.height,
    bytes: meta.bytes,
    headerBytesRead: meta.headerBytesRead,
    visionCost
  };

  if (flags.json) {
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  console.log(`Image Inspect: ${path.basename(output.file)}`);
  console.log(
    formatTable(
      ['Field', 'Value'],
      [
        ['Format', output.format.toUpperCase()],
        ['Dimensions', `${output.width} x ${output.height}`],
        ['File Size', `${formatBytes(output.bytes)} (header read: ${formatBytes(output.headerBytesRead)})`],
        ['Model Profile', `${visionCost.modelProfile} (${visionCost.visionMode})`],
        ['High Detail Tokens', `${visionCost.highDetailTokens} (${formatUsd(visionCost.estimatedCostUsd)})`],
        ['Compact Target', `${visionCost.compactRecommended.width}x${visionCost.compactRecommended.height} -> ${visionCost.compactRecommended.estimatedTokens} tokens (${formatUsd(visionCost.compactEstimatedCostUsd)})`],
        ['Low Detail Tokens', `${visionCost.lowDetailTokens} (${formatUsd(visionCost.lowDetailEstimatedCostUsd)})`],
        ['Should Resize', `${visionCost.shouldResize ? 'yes' : 'no'} (est. savings: ${visionCost.estimatedTokenSavingsPct}%)`]
      ]
    )
  );
}

function cmdVideoPlan(argv) {
  const { flags } = parseArgs(argv, {
    valueFlags: [
      'duration',
      'max-frames',
      'max-vision-tokens',
      'max-cost-usd',
      'model-profile',
      'scene',
      'transcript',
      'min-gap',
      'detail',
      'input',
      'output-dir'
    ],
    maxPositionals: 0
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP['video-plan']);
    return;
  }
  if (flags.duration === undefined) {
    throw usageError('video-plan 必须提供 --duration <秒数>', SUBCOMMAND_HELP['video-plan']);
  }
  const durationSec = parsePositiveNumber(flags.duration, '--duration');
  const maxFrames = flags['max-frames'] !== undefined ? parsePositiveInt(flags['max-frames'], '--max-frames') : 8;
  const maxVisionTokens = flags['max-vision-tokens'] !== undefined
    ? parsePositiveNumber(flags['max-vision-tokens'], '--max-vision-tokens')
    : null;
  const maxCostUsd = flags['max-cost-usd'] !== undefined
    ? parsePositiveNumber(flags['max-cost-usd'], '--max-cost-usd')
    : null;
  const minGapSec = flags['min-gap'] !== undefined ? parseNonNegativeNumber(flags['min-gap'], '--min-gap') : 3;
  const imageDetail = flags.detail || 'high';
  if (imageDetail !== 'high' && imageDetail !== 'low') {
    throw usageError(`选项 --detail 必须是 "high" 或 "low"，收到 "${imageDetail}"`);
  }
  const modelProfile = validateModelProfileFlag(flags['model-profile']);
  const sceneTimestampsSec = parseCsvNumbers(flags.scene, '--scene');
  const transcriptCuesSec = parseCsvNumbers(flags.transcript, '--transcript');

  const plan = planVideoKeyframes({
    inputPath: flags.input || 'recording.mp4',
    outputDir: flags['output-dir'] || './keyframes',
    durationSec,
    maxFrames,
    sceneTimestampsSec,
    transcriptCuesSec,
    minGapSec,
    maxVisionTokens,
    maxCostUsd,
    modelProfile,
    imageDetail
  });

  if (flags.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`Video Keyframe Plan (${plan.durationSec}s)`);
  console.log(
    `Profile: ${plan.modelProfile} | Detail: ${plan.imageDetail}${plan.budgetDownscaled ? ' (downscaled)' : ''} | Frames: ${plan.plannedFrames}/${plan.requestedMaxFrames} (vs ${plan.naive1FpsFrames} @ 1 FPS, -${plan.frameReductionPct}%)`
  );
  console.log(
    `Vision Tokens: ${plan.plannedVisionTokens} (${plan.tokensPerFrame}/frame, -${plan.visionTokenReductionPct}%) | Est. Cost: ${formatUsd(plan.estimatedCostUsd)}`
  );
  if (plan.timestampsSec.length > 0) {
    console.log('');
    const rows = plan.timestampsSec.map((ts, i) => [
      `#${String(i + 1).padStart(2, '0')}`,
      `${ts}s`,
      plan.ffmpegArgvList[i][plan.ffmpegArgvList[i].length - 1]
    ]);
    console.log(formatTable(['Frame', 'Timestamp', 'Output Path'], rows, new Set([1])));
  } else {
    console.log('\n(预算不足以抽取任何关键帧)');
  }
}

function inspectCacheReadOnly(cacheDir) {
  const resolved = path.resolve(cacheDir);
  if (!fs.existsSync(resolved)) {
    return {
      cacheDir: resolved,
      exists: false,
      entries: 0,
      totalBytes: 0,
      maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
      maxTotalBytes: DEFAULT_CACHE_MAX_TOTAL_BYTES,
      entryUtilizationPct: 0,
      byteUtilizationPct: 0
    };
  }
  const dirStat = fs.lstatSync(resolved);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw ioOrParseError(`缓存路径不是普通目录: ${resolved}`);
  }
  let entries = 0;
  let totalBytes = 0;
  for (const name of fs.readdirSync(resolved)) {
    if (!isCacheEntryFilename(name)) continue;
    const file = path.join(resolved, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      entries++;
      totalBytes += st.size;
    } catch (_) {
      // Ignore transient/vanished files during inspection
    }
  }
  return {
    cacheDir: resolved,
    exists: true,
    entries,
    totalBytes,
    maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
    maxTotalBytes: DEFAULT_CACHE_MAX_TOTAL_BYTES,
    entryUtilizationPct: Number(((entries / DEFAULT_CACHE_MAX_ENTRIES) * 100).toFixed(2)),
    byteUtilizationPct: Number(((totalBytes / DEFAULT_CACHE_MAX_TOTAL_BYTES) * 100).toFixed(2))
  };
}

function checkFfmpegAvailability() {
  const res = spawnSync('ffmpeg', ['-version'], {
    encoding: 'utf8',
    timeout: 3000,
    shell: false,
    windowsHide: true
  });
  if (!res.error && res.status === 0) {
    const firstLine = String(res.stdout || '').split(/\r?\n/)[0]?.trim() || 'ffmpeg';
    return { available: true, version: firstLine, error: null };
  }
  return {
    available: false,
    version: null,
    error: res.error ? res.error.message : (String(res.stderr || '').trim() || `exit code ${res.status}`)
  };
}

function cmdDoctor(argv) {
  const { flags } = parseArgs(argv, {
    valueFlags: ['cache-dir'],
    maxPositionals: 0
  });
  if (flags.help) {
    console.log(SUBCOMMAND_HELP.doctor);
    return;
  }
  const cacheDir = flags['cache-dir'] || process.env.AGNES_PREP_CACHE_DIR || path.join(os.tmpdir(), 'agnes-media-doc-prep-cache');
  const cache = inspectCacheReadOnly(cacheDir);
  const ffmpeg = checkFfmpegAvailability();
  const profiles = listModelProfiles().map((p) => ({
    name: p.name,
    family: p.family,
    inputUsdPer1M: p.pricingUsdPer1M.input,
    outputUsdPer1M: p.pricingUsdPer1M.output,
    visionMode: p.vision.mode
  }));

  const report = {
    status: 'ok',
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch
    },
    cache,
    ffmpeg,
    modelProfiles: profiles
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('agnes-prep Doctor Report\n');
  console.log(
    formatTable(
      ['Check', 'Status / Value'],
      [
        ['Node.js', `${report.runtime.nodeVersion} (${report.runtime.platform}/${report.runtime.arch})`],
        ['Cache Dir', `${cache.cacheDir} (${cache.exists ? 'exists' : 'not created yet'})`],
        ['Cache Entries', `${cache.entries} / ${cache.maxEntries} (${cache.entryUtilizationPct}%)`],
        ['Cache Bytes', `${formatBytes(cache.totalBytes)} / ${formatBytes(cache.maxTotalBytes)} (${cache.byteUtilizationPct}%)`],
        ['FFmpeg', ffmpeg.available ? `available (${truncateDisplay(ffmpeg.version, 55)})` : `unavailable (${ffmpeg.error})`],
        ['Model Profiles', `${profiles.length} loaded: ${profiles.map((p) => p.name).join(', ')}`]
      ]
    )
  );
}

function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    throw usageError('缺少子命令', '支持子命令: index, slice, csv, inspect-image, video-plan, profiles, doctor；运行 `agnes-prep --help` 查看帮助');
  }
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') {
    console.log(HELP_TEXT);
    return;
  }

  switch (cmd) {
    case 'index':
      cmdIndex(rest);
      break;
    case 'slice':
      cmdSlice(rest);
      break;
    case 'csv':
      cmdCsv(rest);
      break;
    case 'inspect-image':
      cmdInspectImage(rest);
      break;
    case 'video-plan':
      cmdVideoPlan(rest);
      break;
    case 'profiles':
      cmdProfiles(rest);
      break;
    case 'doctor':
      cmdDoctor(rest);
      break;
    default:
      throw usageError(`未知子命令: "${cmd}"`, '支持子命令: index, slice, csv, inspect-image, video-plan, profiles, doctor');
  }
}

try {
  main();
} catch (err) {
  const exitCode = err instanceof CliError ? err.exitCode : 1;
  process.stderr.write(`Error: ${err.message}\n`);
  if (err instanceof CliError && err.hint) {
    process.stderr.write(`Hint: ${err.hint}\n`);
  }
  process.exit(exitCode);
}
