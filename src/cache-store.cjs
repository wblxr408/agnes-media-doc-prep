'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB hard ceiling (A2AB-05)
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB bounded disk quota
const CACHE_ENTRY_FILENAME_RE = /^[a-f0-9]{32}\.json$/i;

function isCacheEntryFilename(filename) {
  return typeof filename === 'string' && CACHE_ENTRY_FILENAME_RE.test(filename);
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isEscapingRelative(rel) {
  return rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel);
}

function listPathPrefixes(absPath) {
  const prefixes = [];
  let cur = absPath;
  while (true) {
    prefixes.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  prefixes.reverse();
  return prefixes;
}

/**
 * A2AB-16: Prevent path traversal & interior symlink escape outside allowed root directory,
 * while permitting OS-level root aliases above rootDir (e.g., macOS /var -> /private/var
 * or Windows directory junctions).
 */
function safeResolveWithin(rootDir, targetPath) {
  const rawRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(rawRoot);
  let candidate = null;

  if (path.isAbsolute(targetPath)) {
    const absTarget = path.resolve(targetPath);
    if (!isEscapingRelative(path.relative(realRoot, absTarget))) {
      candidate = absTarget;
    } else {
      const relFromRaw = path.relative(rawRoot, absTarget);
      if (!isEscapingRelative(relFromRaw)) {
        candidate = path.resolve(realRoot, relFromRaw);
      } else {
        // Remap external root/ancestor alias (e.g., macOS /var -> /private/var when rootDir is realRoot)
        // strictly at or above realRoot, stopping at the shallowest match so interior symlinks are never bypassed.
        for (const anc of listPathPrefixes(absTarget)) {
          let realAnc;
          try {
            realAnc = fs.realpathSync(anc);
          } catch (err) {
            if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) break;
            continue;
          }
          if (isEscapingRelative(path.relative(realAnc, realRoot))) continue;
          const tail = path.relative(anc, absTarget);
          const remapped = path.resolve(realAnc, tail);
          if (!isEscapingRelative(path.relative(realRoot, remapped))) {
            candidate = remapped;
            break;
          }
        }
      }
    }
    if (candidate === null) {
      throw new Error(`路径越界拦截: ${targetPath}`);
    }
  } else {
    candidate = path.resolve(realRoot, targetPath);
    if (isEscapingRelative(path.relative(realRoot, candidate))) {
      throw new Error(`路径越界拦截: ${targetPath}`);
    }
  }

  // A2AB-16 Strict Interior Symlink Guard: check EVERY existing path segment strictly inside realRoot.
  const relInside = path.relative(realRoot, candidate);
  if (isEscapingRelative(relInside)) {
    throw new Error(`路径越界拦截: ${targetPath}`);
  }
  if (relInside !== '') {
    const segments = relInside.split(path.sep).filter(Boolean);
    let cur = realRoot;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`禁止访问符号链接: ${targetPath}`);
      }
    }
  }

  return candidate;
}

function readBoundedFile(filePath, maxBytes = DEFAULT_MAX_BYTES) {
  const st = fs.lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('仅允许读取普通本地文件');
  if (st.size > maxBytes) throw new Error(`文件超出安全体积上限 (${st.size} > ${maxBytes})`);
  return fs.readFileSync(filePath);
}

/**
 * Bounded content-addressed SHA-256 deduplicating artifact cache with LRU/mtime eviction.
 * Team-wide parse-once semantics: identical source bytes + opKey return in O(1) without re-parsing.
 */
class ContentAddressedCache {
  constructor(cacheDir, {
    maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    maxTotalBytes = DEFAULT_CACHE_MAX_TOTAL_BYTES
  } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error('maxEntries 必须是正整数');
    }
    if (!Number.isInteger(maxTotalBytes) || maxTotalBytes <= 0) {
      throw new Error('maxTotalBytes 必须是正整数');
    }
    this.cacheDir = path.resolve(cacheDir);
    this.maxEntries = maxEntries;
    this.maxTotalBytes = maxTotalBytes;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
    this._accessSeq = 0;
    this._maxSeenMtimeMs = 0;
    this._accessMap = new Map();
  }

  _keyPath(contentHash, opKey) {
    const digest = createHash('sha256').update(`${opKey}:${contentHash}`).digest('hex').slice(0, 32);
    return path.join(this.cacheDir, `${digest}.json`);
  }

  _listEntries() {
    if (!fs.existsSync(this.cacheDir)) return [];
    const names = fs.readdirSync(this.cacheDir);
    const entries = [];
    for (const name of names) {
      if (!isCacheEntryFilename(name)) continue;
      const file = path.join(this.cacheDir, name);
      let st;
      try {
        st = fs.lstatSync(file);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const rec = this._accessMap.get(file);
      const effectiveMs = rec ? Math.max(st.mtimeMs, rec.effectiveMs) : st.mtimeMs;
      if (effectiveMs > this._maxSeenMtimeMs) this._maxSeenMtimeMs = effectiveMs;
      entries.push({
        file,
        size: st.size,
        mtimeMs: st.mtimeMs,
        effectiveMs,
        seq: rec ? rec.seq : 0
      });
    }
    return entries;
  }

  _recordAccess(file) {
    let fileMtimeMs = 0;
    try {
      fileMtimeMs = fs.lstatSync(file).mtimeMs;
    } catch (_) {
      // Ignore if vanished
    }
    const effectiveMs = Math.max(Date.now(), fileMtimeMs, Math.ceil(this._maxSeenMtimeMs));
    this._maxSeenMtimeMs = effectiveMs;
    this._accessMap.set(file, { seq: ++this._accessSeq, effectiveMs });
    return effectiveMs;
  }

  prune({ maxEntries = this.maxEntries, maxTotalBytes = this.maxTotalBytes } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new Error('maxEntries 必须是非负整数');
    }
    if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 0) {
      throw new Error('maxTotalBytes 必须是非负整数');
    }

    const entries = this._listEntries();
    // Strict total order: oldest effective timestamp first, then lowest in-process LRU seq
    entries.sort((a, b) => {
      if (a.effectiveMs !== b.effectiveMs) return a.effectiveMs - b.effectiveMs;
      if (a.seq !== b.seq) return a.seq - b.seq;
      return a.file.localeCompare(b.file);
    });

    let count = entries.length;
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    let evictedEntries = 0;
    let evictedBytes = 0;

    for (const entry of entries) {
      if (count <= maxEntries && totalBytes <= maxTotalBytes) break;
      try {
        fs.unlinkSync(entry.file);
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
      this._accessMap.delete(entry.file);
      count--;
      totalBytes -= entry.size;
      evictedEntries++;
      evictedBytes += entry.size;
    }

    this._evictions += evictedEntries;
    return {
      evictedEntries,
      evictedBytes,
      remainingEntries: count,
      remainingBytes: totalBytes
    };
  }

  stats() {
    const entries = this._listEntries();
    const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    return {
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
      entries: entries.length,
      totalBytes,
      maxEntries: this.maxEntries,
      maxTotalBytes: this.maxTotalBytes,
      cacheDir: this.cacheDir
    };
  }

  getOrCompute(rawBufferOrStr, opKey, computeFn) {
    const buf = Buffer.isBuffer(rawBufferOrStr) ? rawBufferOrStr : Buffer.from(String(rawBufferOrStr), 'utf8');
    const contentHash = sha256Buffer(buf);
    const file = this._keyPath(contentHash, opKey);
    if (fs.existsSync(file)) {
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        const touchMs = this._recordAccess(file);
        const now = new Date(touchMs);
        try {
          fs.utimesSync(file, now, now);
        } catch (_) {
          // Best-effort LRU mtime update
        }
        this._hits++;
        return { cached: true, contentHash, value };
      } catch (_) {
        // Corrupt cache entry: treat as miss and overwrite
      }
    }

    this._misses++;
    const value = computeFn(buf, contentHash);
    const serialized = JSON.stringify(value, null, 2);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');

    if (serializedBytes <= this.maxTotalBytes) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.${++this._accessSeq}.tmp`;
      try {
        fs.writeFileSync(tmp, serialized, 'utf8');
        fs.renameSync(tmp, file);
        this._recordAccess(file);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw err;
      }
    }

    this.prune();
    return { cached: false, contentHash, value };
  }
}

module.exports = {
  sha256Buffer,
  safeResolveWithin,
  readBoundedFile,
  CACHE_ENTRY_FILENAME_RE,
  isCacheEntryFilename,
  ContentAddressedCache
};
