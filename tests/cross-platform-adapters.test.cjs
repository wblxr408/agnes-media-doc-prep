'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  safeResolveWithin,
  planVideoKeyframes,
  extractVideoKeyframes,
  extractPdfText
} = require('../src/index.cjs');

const DIR_SYMLINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

// ---------------------------------------------------------------------------
// 1. Cross-Platform safeResolveWithin (macOS /var -> /private/var & A2AB-16)
// ---------------------------------------------------------------------------
test('CrossPlatform-safeResolveWithin: allows ..notes.md and symlinked/junction root aliases while strictly blocking interior symlinks and traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-xplat-safe-'));
  try {
    const realBase = path.join(tmpDir, 'real-base');
    const aliasBase = path.join(tmpDir, 'alias-base');
    const realParent = path.join(tmpDir, 'private-var');
    const aliasParent = path.join(tmpDir, 'var-alias');
    const realWork = path.join(realParent, 'folders', 'work');
    const outsideDir = path.join(tmpDir, 'outside');

    fs.mkdirSync(path.join(realBase, 'sub'), { recursive: true });
    fs.mkdirSync(realWork, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const dotDotNotes = path.join(realBase, '..notes.md');
    const nestedDotDot = path.join(realBase, 'sub', '..notes.md');
    const docPath = path.join(realBase, 'doc.md');
    const workDocPath = path.join(realWork, 'report.md');
    const outsideFile = path.join(outsideDir, 'secret.txt');

    fs.writeFileSync(dotDotNotes, 'legitimate double-dot prefix file', 'utf8');
    fs.writeFileSync(nestedDotDot, 'nested double-dot prefix file', 'utf8');
    fs.writeFileSync(docPath, '# hello', 'utf8');
    fs.writeFileSync(workDocPath, '# macOS var alias simulation', 'utf8');
    fs.writeFileSync(outsideFile, 'top-secret', 'utf8');

    // Create OS-level root/ancestor directory aliases (junction on Windows, dir symlink on POSIX)
    fs.symlinkSync(realBase, aliasBase, DIR_SYMLINK_TYPE);
    fs.symlinkSync(realParent, aliasParent, DIR_SYMLINK_TYPE);

    const canonicalRealBase = fs.realpathSync(realBase);
    const canonicalRealWork = fs.realpathSync(realWork);

    // 1) Legitimate '..notes.md' filenames MUST NOT be falsely rejected
    assert.equal(safeResolveWithin(realBase, '..notes.md'), path.join(canonicalRealBase, '..notes.md'));
    assert.equal(safeResolveWithin(realBase, path.join(realBase, '..notes.md')), path.join(canonicalRealBase, '..notes.md'));
    assert.equal(safeResolveWithin(realBase, path.join('sub', '..notes.md')), path.join(canonicalRealBase, 'sub', '..notes.md'));

    // 2) Symlinked/junction root directory alias succeeds with BOTH rootDir = aliasBase AND rootDir = realBase
    const aliasedTarget = path.join(aliasBase, 'doc.md');
    assert.equal(safeResolveWithin(aliasBase, aliasedTarget), path.join(canonicalRealBase, 'doc.md'));
    assert.equal(safeResolveWithin(realBase, aliasedTarget), path.join(canonicalRealBase, 'doc.md'));
    assert.equal(safeResolveWithin(aliasBase, 'doc.md'), path.join(canonicalRealBase, 'doc.md'));
    assert.equal(safeResolveWithin(aliasBase, path.join(aliasBase, 'new-dir', 'future.jpg')), path.join(canonicalRealBase, 'new-dir', 'future.jpg'));
    assert.equal(safeResolveWithin(realBase, path.join(aliasBase, 'new-dir', 'future.jpg')), path.join(canonicalRealBase, 'new-dir', 'future.jpg'));

    // 2b) Ancestor alias above rootDir (exact simulation of macOS /var -> /private/var)
    const aliasWork = path.join(aliasParent, 'folders', 'work');
    const aliasWorkDoc = path.join(aliasWork, 'report.md');
    assert.equal(safeResolveWithin(aliasWork, aliasWorkDoc), path.join(canonicalRealWork, 'report.md'));
    assert.equal(safeResolveWithin(realWork, aliasWorkDoc), path.join(canonicalRealWork, 'report.md'));

    // 3) Interior symlinked subdirectory inside rootDir strictly blocked (via realBase, aliasBase, and relative)
    const interiorDirLink = path.join(realBase, 'linked-sub');
    fs.symlinkSync(outsideDir, interiorDirLink, DIR_SYMLINK_TYPE);
    assert.throws(() => safeResolveWithin(realBase, path.join('linked-sub', 'secret.txt')), /禁止访问符号链接/);
    assert.throws(() => safeResolveWithin(realBase, path.join(realBase, 'linked-sub', 'secret.txt')), /禁止访问符号链接/);
    assert.throws(() => safeResolveWithin(aliasBase, path.join(aliasBase, 'linked-sub', 'secret.txt')), /禁止访问符号链接/);
    assert.throws(() => safeResolveWithin(realBase, path.join(aliasBase, 'linked-sub', 'secret.txt')), /禁止访问符号链接/);

    // 3b) Interior symlinked file inside rootDir strictly blocked
    const interiorFileLink = path.join(realBase, 'linked-file.txt');
    let createdOsFileSymlink = false;
    try {
      fs.symlinkSync(outsideFile, interiorFileLink, 'file');
      createdOsFileSymlink = true;
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) throw err;
    }

    if (createdOsFileSymlink) {
      assert.throws(() => safeResolveWithin(realBase, 'linked-file.txt'), /禁止访问符号链接/);
      assert.throws(() => safeResolveWithin(aliasBase, path.join(aliasBase, 'linked-file.txt')), /禁止访问符号链接/);
      assert.throws(() => safeResolveWithin(realBase, path.join(aliasBase, 'linked-file.txt')), /禁止访问符号链接/);
    } else {
      // Unprivileged Windows fallback: verify leaf-file lstatSync isSymbolicLink() guard deterministically
      const leafTarget = path.join(canonicalRealBase, 'simulated-file-link.txt');
      const origLstatSync = fs.lstatSync;
      fs.lstatSync = function patchedLstat(p, ...rest) {
        if (path.resolve(String(p)) === leafTarget) {
          return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
        }
        return origLstatSync.call(fs, p, ...rest);
      };
      try {
        assert.throws(() => safeResolveWithin(realBase, 'simulated-file-link.txt'), /禁止访问符号链接/);
        assert.throws(() => safeResolveWithin(aliasBase, path.join(aliasBase, 'simulated-file-link.txt')), /禁止访问符号链接/);
      } finally {
        fs.lstatSync = origLstatSync;
      }
    }

    // 4) Path traversal and external symlink pointing into a subdirectory strictly blocked
    assert.throws(() => safeResolveWithin(realBase, '../../etc/passwd'), /路径越界拦截/);
    assert.throws(() => safeResolveWithin(aliasBase, '../../etc/passwd'), /路径越界拦截/);
    assert.throws(() => safeResolveWithin(realBase, '..'), /路径越界拦截/);
    assert.throws(() => safeResolveWithin(realBase, outsideFile), /路径越界拦截/);

    const evilSubAlias = path.join(tmpDir, 'evil-sub-alias');
    fs.symlinkSync(path.join(realBase, 'sub'), evilSubAlias, DIR_SYMLINK_TYPE);
    assert.throws(() => safeResolveWithin(realBase, path.join(evilSubAlias, '..notes.md')), /路径越界拦截/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Production Binary Adapter: extractVideoKeyframes
// ---------------------------------------------------------------------------
test('CrossPlatform-Adapters: extractVideoKeyframes supports dryRun, mock execImpl, missing binary guidance, and A2AB-16 path-escape blocks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-xplat-video-'));
  try {
    const videoFile = path.join(tmpDir, 'demo.mp4');
    fs.writeFileSync(videoFile, Buffer.from('fake-mp4-bytes'));
    const plan = planVideoKeyframes({
      durationSec: 120,
      maxFrames: 3,
      sceneTimestampsSec: [10, 50, 95],
      modelProfile: 'openai-o200k'
    });

    // 1) dryRun: true must NOT invoke execImpl and must rewrite -i & output files cleanly
    let dryRunCalls = 0;
    const dryRes = extractVideoKeyframes({
      videoPath: 'demo.mp4',
      rootDir: tmpDir,
      plan,
      outDir: 'frames-dry',
      dryRun: true,
      execImpl: () => {
        dryRunCalls++;
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    assert.equal(dryRunCalls, 0);
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.deepEqual(dryRes.extractedFiles, []);
    assert.equal(dryRes.commands.length, 3);
    assert.equal(dryRes.skipped.length, 3);
    assert.equal(dryRes.skipped[0].reason, 'dry-run');

    const realRoot = fs.realpathSync(tmpDir);
    const expectedVideo = path.join(realRoot, 'demo.mp4');
    const expectedOutDir = path.join(realRoot, 'frames-dry');
    for (const cmd of dryRes.commands) {
      assert.equal(cmd.bin, 'ffmpeg');
      const iIdx = cmd.argv.indexOf('-i');
      assert.ok(iIdx >= 0);
      assert.equal(cmd.argv[iIdx + 1], expectedVideo);
      assert.equal(path.dirname(cmd.outputFile), expectedOutDir);
      assert.equal(cmd.argv[cmd.argv.length - 1], cmd.outputFile);
    }

    // 2) Mock execImpl success: probes ffmpeg -version and executes shell-free argv for every frame
    const invocations = [];
    const mockOkExec = (bin, argv, opts) => {
      invocations.push({ bin, argv: [...argv], opts });
      assert.equal(opts.shell, false, 'must always run shell-free');
      if (argv[0] === '-version') {
        return { status: 0, stdout: 'ffmpeg version 7.1', stderr: '' };
      }
      const outFile = argv[argv.length - 1];
      fs.writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return { status: 0, stdout: '', stderr: '' };
    };

    const okRes = extractVideoKeyframes({
      videoPath: 'demo.mp4',
      rootDir: tmpDir,
      plan,
      outDir: 'frames-ok',
      execImpl: mockOkExec
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.dryRun, false);
    assert.equal(okRes.extractedFiles.length, 3);
    assert.deepEqual(okRes.skipped, []);
    assert.equal(invocations.length, 4); // 1 probe + 3 frames
    assert.deepEqual(invocations[0].argv, ['-version']);
    for (const f of okRes.extractedFiles) {
      assert.equal(fs.existsSync(f), true);
      assert.equal(path.dirname(f), path.join(realRoot, 'frames-ok'));
    }

    // 3) Missing ffmpeg binary returns actionable cross-platform install guidance
    const missingRes = extractVideoKeyframes({
      videoPath: 'demo.mp4',
      rootDir: tmpDir,
      plan,
      outDir: 'frames-missing',
      execImpl: () => ({
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawnSync ffmpeg ENOENT'), { code: 'ENOENT' })
      })
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'FFMPEG_NOT_FOUND');
    assert.deepEqual(missingRes.extractedFiles, []);
    assert.equal(missingRes.skipped.length, 3);
    assert.match(missingRes.error, /brew install ffmpeg/);
    assert.match(missingRes.error, /winget install/);
    assert.match(missingRes.error, /apt install ffmpeg/);

    // 4) A2AB-16 path-escape & interior symlink blocks
    assert.throws(
      () => extractVideoKeyframes({ videoPath: '../../escape.mp4', rootDir: tmpDir, plan, outDir: 'frames', dryRun: true }),
      /路径越界拦截/
    );
    assert.throws(
      () => extractVideoKeyframes({ videoPath: 'demo.mp4', rootDir: tmpDir, plan, outDir: '../evil-out', dryRun: true }),
      /路径越界拦截/
    );

    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-xplat-out-'));
    try {
      const linkedOut = path.join(tmpDir, 'linked-out');
      fs.symlinkSync(outsideTarget, linkedOut, DIR_SYMLINK_TYPE);
      assert.throws(
        () => extractVideoKeyframes({ videoPath: 'demo.mp4', rootDir: tmpDir, plan, outDir: 'linked-out', dryRun: true }),
        /禁止访问符号链接/
      );
    } finally {
      fs.rmSync(outsideTarget, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Production Binary Adapter: extractPdfText
// ---------------------------------------------------------------------------
test('CrossPlatform-Adapters: extractPdfText runs shell-free pdftotext, enforces A2AB-05 maxBytes cap, and provides Poppler install guidance', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-xplat-pdf-'));
  try {
    const pdfFile = path.join(tmpDir, 'spec.pdf');
    fs.writeFileSync(pdfFile, Buffer.from('%PDF-1.4\n% minimal stub\n', 'utf8'));
    const realPdf = fs.realpathSync(pdfFile);

    // 1) Mock execImpl success
    let seenCall = null;
    const okRes = extractPdfText({
      pdfPath: 'spec.pdf',
      rootDir: tmpDir,
      maxBytes: 4096,
      timeoutMs: 15000,
      execImpl: (bin, argv, opts) => {
        seenCall = { bin, argv, opts };
        return {
          status: 0,
          stdout: Buffer.from('# Agnes Technical Spec\n首轮通过 8/10。\n', 'utf8'),
          stderr: Buffer.alloc(0)
        };
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.filePath, realPdf);
    assert.match(okRes.text, /Agnes Technical Spec/);
    assert.equal(okRes.bytes, Buffer.byteLength(okRes.text, 'utf8'));
    assert.equal(seenCall.bin, 'pdftotext');
    assert.deepEqual(seenCall.argv, ['-layout', realPdf, '-']);
    assert.equal(seenCall.opts.shell, false);
    assert.equal(seenCall.opts.timeout, 15000);
    assert.equal(seenCall.opts.maxBuffer, 4097);

    // 2) A2AB-05 maxBytes cap on extracted stdout payload
    assert.throws(
      () =>
        extractPdfText({
          pdfPath: 'spec.pdf',
          rootDir: tmpDir,
          maxBytes: 64,
          execImpl: () => ({
            status: 0,
            stdout: Buffer.from('A'.repeat(128), 'utf8'),
            stderr: Buffer.alloc(0)
          })
        }),
      (err) => err.code === 'PDF_MAX_BYTES_EXCEEDED' && /安全体积上限/.test(err.message)
    );

    // 2b) A2AB-05 maxBytes cap via spawnSync ENOBUFS
    assert.throws(
      () =>
        extractPdfText({
          pdfPath: 'spec.pdf',
          rootDir: tmpDir,
          maxBytes: 64,
          execImpl: () => ({
            status: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            error: Object.assign(new Error('spawnSync pdftotext ENOBUFS'), { code: 'ENOBUFS' })
          })
        }),
      (err) => err.code === 'PDF_MAX_BYTES_EXCEEDED'
    );

    // 2c) A2AB-05 maxBytes cap on input PDF file size before spawning pdftotext
    assert.throws(
      () =>
        extractPdfText({
          pdfPath: 'spec.pdf',
          rootDir: tmpDir,
          maxBytes: 8,
          execImpl: () => {
            throw new Error('must not spawn when input PDF exceeds maxBytes');
          }
        }),
      (err) => err.code === 'PDF_MAX_BYTES_EXCEEDED'
    );

    // 3) Missing pdftotext returns clear Poppler install guidance for macOS, Windows, and Ubuntu
    const missingRes = extractPdfText({
      pdfPath: 'spec.pdf',
      rootDir: tmpDir,
      execImpl: () => ({
        status: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        error: Object.assign(new Error('spawnSync pdftotext ENOENT'), { code: 'ENOENT' })
      })
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'PDFTOTEXT_NOT_FOUND');
    assert.equal(missingRes.text, null);
    assert.match(missingRes.error, /brew install poppler/);
    assert.match(missingRes.error, /winget install oschwartz10612\.Poppler/);
    assert.match(missingRes.error, /apt install poppler-utils/);
    assert.equal(missingRes.installGuidance.macos, 'brew install poppler');
    assert.equal(missingRes.installGuidance.windows, 'winget install oschwartz10612.Poppler');
    assert.equal(missingRes.installGuidance.ubuntu, 'sudo apt install poppler-utils');

    // 4) A2AB-16 path traversal blocked
    assert.throws(
      () => extractPdfText({ pdfPath: '../../etc/passwd', rootDir: tmpDir }),
      /路径越界拦截/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. POSIX LF Shebang Invariant & ATR Manifest Completeness
// ---------------------------------------------------------------------------
test('CrossPlatform-RepoHygiene: bin/agnes-prep.cjs has pure LF shebang (zero CR bytes) and atr-manifest.json declares all 7 deterministic tools', () => {
  const cliPath = path.resolve(__dirname, '../bin/agnes-prep.cjs');
  const rawCli = fs.readFileSync(cliPath);
  assert.equal(rawCli.includes(0x0d), false, 'bin/agnes-prep.cjs must contain zero CR (\\r) bytes');
  assert.equal(
    rawCli.subarray(0, 20).toString('ascii'),
    '#!/usr/bin/env node\n',
    'bin/agnes-prep.cjs must begin with LF-terminated #!/usr/bin/env node\\n shebang'
  );

  const manifestPath = path.resolve(__dirname, '../atr-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const names = manifest.tools.map((t) => t.name);
  assert.deepEqual(names, [
    'prep.index',
    'prep.slice',
    'prep.csv',
    'prep.inspect_image',
    'prep.video_plan',
    'prep.profiles',
    'prep.doctor'
  ]);
  for (const tool of manifest.tools) {
    assert.equal(tool.deterministic, true);
    assert.equal(tool.token_cost, 0);
    assert.equal(tool.entrypoint, 'bin/agnes-prep.cjs');
  }
});
