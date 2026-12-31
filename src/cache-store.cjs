'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB hard ceiling (A2AB-05)

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * A2AB-16: Prevent path traversal & symlink escape outside allowed root directory.
 */
function safeResolveWithin(rootDir, targetPath) {
  const root = fs.realpathSync(path.resolve(rootDir));
  const resolved = path.resolve(root, targetPath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界拦截: ${targetPath}`);
  }
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) throw new Error(`禁止访问符号链接: ${targetPath}`);
  }
  return resolved;
}

function readBoundedFile(filePath, maxBytes = DEFAULT_MAX_BYTES) {
  const st = fs.lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('仅允许读取普通本地文件');
  if (st.size > maxBytes) throw new Error(`文件超出安全体积上限 (${st.size} > ${maxBytes})`);
  return fs.readFileSync(filePath);
}

/**
 * Content-addressed SHA-256 deduplicating artifact cache.
 * Team-wide parse-once semantics: identical source bytes + opKey return in O(1) without re-parsing.
 */
class ContentAddressedCache {
  constructor(cacheDir) {
    this.cacheDir = path.resolve(cacheDir);
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.stats = { hits: 0, misses: 0 };
  }

  _keyPath(contentHash, opKey) {
    const digest = createHash('sha256').update(`${opKey}:${contentHash}`).digest('hex').slice(0, 32);
    return path.join(this.cacheDir, `${digest}.json`);
  }

  getOrCompute(rawBufferOrStr, opKey, computeFn) {
    const buf = Buffer.isBuffer(rawBufferOrStr) ? rawBufferOrStr : Buffer.from(String(rawBufferOrStr), 'utf8');
    const contentHash = sha256Buffer(buf);
    const file = this._keyPath(contentHash, opKey);
    if (fs.existsSync(file)) {
      this.stats.hits++;
      return { cached: true, contentHash, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
    this.stats.misses++;
    const value = computeFn(buf, contentHash);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { cached: false, contentHash, value };
  }
}

module.exports = {
  sha256Buffer,
  safeResolveWithin,
  readBoundedFile,
  ContentAddressedCache
};
