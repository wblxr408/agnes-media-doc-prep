'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { safeResolveWithin } = require('./cache-store.cjs');

const DEFAULT_PDF_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB ceiling (A2AB-05)
const DEFAULT_VIDEO_TIMEOUT_MS = 60_000;
const DEFAULT_PDF_TIMEOUT_MS = 30_000;

const INSTALL_GUIDANCE = Object.freeze({
  ffmpeg: Object.freeze({
    macos: 'brew install ffmpeg',
    windows: 'winget install Gyan.FFmpeg',
    ubuntu: 'sudo apt install ffmpeg'
  }),
  pdftotext: Object.freeze({
    macos: 'brew install poppler',
    windows: 'winget install oschwartz10612.Poppler',
    ubuntu: 'sudo apt install poppler-utils'
  })
});

function formatInstallGuidance(toolName) {
  const g = INSTALL_GUIDANCE[toolName];
  if (!g) return '';
  return `macOS: ${g.macos} | Windows: ${g.windows} | Ubuntu: ${g.ubuntu}`;
}

function validatePositiveTimeout(timeoutMs) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs 必须是大于 0 的有限数值');
  }
}

function sanitizeOutputFilename(rawOutputArg, index) {
  const normalized = String(rawOutputArg || '').replace(/\\/g, '/');
  const base = path.win32.basename(path.posix.basename(normalized)).trim();
  if (!base || base === '.' || base === '..' || base.includes('\0') || base.includes(':')) {
    return `frame-${String(index + 1).padStart(2, '0')}.jpg`;
  }
  return base;
}

function checkNoSymlinkPath(filePath, label) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`禁止访问符号链接: ${label}`);
  }
  return st;
}

function buildRewrittenFfmpegCommands(planArgvList, resolvedVideo, resolvedOutDir, rootDir) {
  return planArgvList.map((rawArgv, idx) => {
    if (!Array.isArray(rawArgv) || rawArgv.length < 2) {
      throw new Error(`plan.ffmpegArgvList[${idx}] 必须是非空参数数组`);
    }
    const argv = rawArgv.map((tok) => String(tok));
    const inputFlagIdx = argv.indexOf('-i');
    if (inputFlagIdx >= 0 && inputFlagIdx + 1 < argv.length) {
      argv[inputFlagIdx + 1] = resolvedVideo;
    } else {
      argv.unshift('-i', resolvedVideo);
    }

    const filename = sanitizeOutputFilename(argv[argv.length - 1], idx);
    const candidateOut = path.join(resolvedOutDir, filename);
    const outFile = rootDir ? safeResolveWithin(rootDir, candidateOut) : candidateOut;
    argv[argv.length - 1] = outFile;

    return {
      bin: 'ffmpeg',
      argv,
      outputFile: outFile
    };
  });
}

function isMissingBinaryResult(res) {
  return Boolean(res && res.error && res.error.code === 'ENOENT');
}

/**
 * Shell-free production FFmpeg keyframe extractor adapter.
 * Guards videoPath & outDir via safeResolveWithin (A2AB-16), rewrites plan.ffmpegArgvList
 * onto resolved paths, probes ffmpeg availability cleanly, and supports dryRun mode.
 */
function extractVideoKeyframes({
  videoPath,
  rootDir = null,
  plan,
  outDir,
  dryRun = false,
  timeoutMs = DEFAULT_VIDEO_TIMEOUT_MS,
  execImpl = spawnSync
} = {}) {
  if (typeof videoPath !== 'string' || !videoPath.trim()) {
    throw new Error('videoPath 必须是非空文件路径');
  }
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('outDir 必须是非空输出目录路径');
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.ffmpegArgvList)) {
    throw new Error('plan 必须是包含 ffmpegArgvList 数组的有效视频抽帧计划');
  }
  validatePositiveTimeout(timeoutMs);
  if (typeof execImpl !== 'function') {
    throw new Error('execImpl 必须是可执行函数');
  }

  const resolvedVideo = rootDir ? safeResolveWithin(rootDir, videoPath) : path.resolve(videoPath);
  const resolvedOutDir = rootDir ? safeResolveWithin(rootDir, outDir) : path.resolve(outDir);

  if (!rootDir) {
    checkNoSymlinkPath(resolvedVideo, videoPath);
    checkNoSymlinkPath(resolvedOutDir, outDir);
  }

  const commands = buildRewrittenFfmpegCommands(plan.ffmpegArgvList, resolvedVideo, resolvedOutDir, rootDir);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      videoPath: resolvedVideo,
      outDir: resolvedOutDir,
      extractedFiles: [],
      commands,
      skipped: commands.map((c) => ({ outputFile: c.outputFile, reason: 'dry-run' }))
    };
  }

  if (commands.length === 0) {
    return {
      ok: true,
      dryRun: false,
      videoPath: resolvedVideo,
      outDir: resolvedOutDir,
      extractedFiles: [],
      commands: [],
      skipped: []
    };
  }

  // Probe ffmpeg binary availability before creating output directories or running extraction
  const probe = execImpl('ffmpeg', ['-version'], {
    encoding: 'utf8',
    timeout: Math.min(timeoutMs, 5000),
    shell: false,
    windowsHide: true
  });
  if (isMissingBinaryResult(probe)) {
    return {
      ok: false,
      dryRun: false,
      code: 'FFMPEG_NOT_FOUND',
      videoPath: resolvedVideo,
      outDir: resolvedOutDir,
      error: `未检测到 ffmpeg 可执行文件。安装方式 — ${formatInstallGuidance('ffmpeg')}`,
      installGuidance: INSTALL_GUIDANCE.ffmpeg,
      extractedFiles: [],
      commands,
      skipped: commands.map((c) => ({ outputFile: c.outputFile, reason: 'ffmpeg-not-found' }))
    };
  }
  if (probe.error || probe.status !== 0) {
    const detail = probe.error ? probe.error.message : (String(probe.stderr || '').trim() || `exit code ${probe.status}`);
    return {
      ok: false,
      dryRun: false,
      code: 'FFMPEG_UNAVAILABLE',
      videoPath: resolvedVideo,
      outDir: resolvedOutDir,
      error: `ffmpeg 探测失败 (${detail})。安装方式 — ${formatInstallGuidance('ffmpeg')}`,
      installGuidance: INSTALL_GUIDANCE.ffmpeg,
      extractedFiles: [],
      commands,
      skipped: commands.map((c) => ({ outputFile: c.outputFile, reason: 'ffmpeg-unavailable' }))
    };
  }

  const videoStat = fs.lstatSync(resolvedVideo);
  if (!videoStat.isFile() || videoStat.isSymbolicLink()) {
    throw new Error('仅允许读取普通本地视频文件');
  }

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const outStat = fs.lstatSync(resolvedOutDir);
  if (!outStat.isDirectory() || outStat.isSymbolicLink()) {
    throw new Error('outDir 必须是普通本地目录');
  }

  const extractedFiles = [];
  const skipped = [];

  for (const cmd of commands) {
    checkNoSymlinkPath(cmd.outputFile, cmd.outputFile);
    const res = execImpl(cmd.bin, cmd.argv, {
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true
    });
    if (res.error) {
      skipped.push({ outputFile: cmd.outputFile, reason: res.error.message || String(res.error) });
      continue;
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || '').trim() || `exit code ${res.status}`;
      skipped.push({ outputFile: cmd.outputFile, reason: detail });
      continue;
    }
    if (execImpl === spawnSync && !fs.existsSync(cmd.outputFile)) {
      skipped.push({ outputFile: cmd.outputFile, reason: 'output-file-missing' });
      continue;
    }
    extractedFiles.push(cmd.outputFile);
  }

  return {
    ok: skipped.length === 0,
    dryRun: false,
    videoPath: resolvedVideo,
    outDir: resolvedOutDir,
    extractedFiles,
    commands,
    skipped
  };
}

/**
 * Shell-free production Poppler `pdftotext` adapter (`['-layout', resolvedPdf, '-']`).
 * Enforces A2AB-16 path/symlink sandbox and A2AB-05 input + extracted-output maxBytes ceilings,
 * returning actionable cross-platform Poppler install instructions when pdftotext is absent.
 */
function extractPdfText({
  pdfPath,
  rootDir = null,
  maxBytes = DEFAULT_PDF_MAX_BYTES,
  timeoutMs = DEFAULT_PDF_TIMEOUT_MS,
  execImpl = spawnSync
} = {}) {
  if (typeof pdfPath !== 'string' || !pdfPath.trim()) {
    throw new Error('pdfPath 必须是非空 PDF 文件路径');
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('maxBytes 必须是正整数');
  }
  validatePositiveTimeout(timeoutMs);
  if (typeof execImpl !== 'function') {
    throw new Error('execImpl 必须是可执行函数');
  }

  const resolvedPdf = rootDir ? safeResolveWithin(rootDir, pdfPath) : path.resolve(pdfPath);
  const st = fs.lstatSync(resolvedPdf);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('仅允许读取普通本地 PDF 文件');
  }
  if (st.size > maxBytes) {
    const err = new Error(`PDF 文件超出安全体积上限 (${st.size} > ${maxBytes})`);
    err.code = 'PDF_MAX_BYTES_EXCEEDED';
    throw err;
  }

  const argv = ['-layout', resolvedPdf, '-'];
  const command = { bin: 'pdftotext', argv };

  const res = execImpl('pdftotext', argv, {
    shell: false,
    timeout: timeoutMs,
    maxBuffer: maxBytes + 1,
    windowsHide: true
  });

  if (isMissingBinaryResult(res)) {
    return {
      ok: false,
      code: 'PDFTOTEXT_NOT_FOUND',
      filePath: resolvedPdf,
      text: null,
      bytes: 0,
      error: `未检测到 pdftotext (Poppler)。安装方式 — ${formatInstallGuidance('pdftotext')}`,
      installGuidance: INSTALL_GUIDANCE.pdftotext,
      command
    };
  }

  if (res.error) {
    if (res.error.code === 'ENOBUFS') {
      const err = new Error(`PDF 提取文本超出安全体积上限 (> ${maxBytes} 字节)`);
      err.code = 'PDF_MAX_BYTES_EXCEEDED';
      throw err;
    }
    return {
      ok: false,
      code: res.error.code === 'ETIMEDOUT' ? 'PDFTOTEXT_TIMEOUT' : 'PDFTOTEXT_ERROR',
      filePath: resolvedPdf,
      text: null,
      bytes: 0,
      error: `pdftotext 执行失败: ${res.error.message}`,
      command
    };
  }

  if (res.status !== 0) {
    const stderrText = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8').trim() : String(res.stderr || '').trim();
    return {
      ok: false,
      code: 'PDFTOTEXT_FAILED',
      filePath: resolvedPdf,
      text: null,
      bytes: 0,
      status: res.status,
      error: `pdftotext 退出码 ${res.status}${stderrText ? `: ${stderrText}` : ''}`,
      command
    };
  }

  const outBuf = Buffer.isBuffer(res.stdout)
    ? res.stdout
    : Buffer.from(String(res.stdout || ''), 'utf8');

  if (outBuf.length > maxBytes) {
    const err = new Error(`PDF 提取文本超出安全体积上限 (${outBuf.length} > ${maxBytes})`);
    err.code = 'PDF_MAX_BYTES_EXCEEDED';
    throw err;
  }

  return {
    ok: true,
    filePath: resolvedPdf,
    text: outBuf.toString('utf8'),
    bytes: outBuf.length,
    command
  };
}

module.exports = {
  INSTALL_GUIDANCE,
  extractVideoKeyframes,
  extractPdfText
};
