'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CALIBRATOR_ALPHA = 0.25;
const DEFAULT_MIN_MULTIPLIER = 0.5;
const DEFAULT_MAX_MULTIPLIER = 2.0;
const DEFAULT_MAX_HISTORY = 64;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_STALE_MS = 30000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isCjkCodePoint(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x323af)
  );
}

function isCodeSymbolCodePoint(cp) {
  // Code operators, delimiters, brackets, and structural syntax symbols
  return (
    cp === 0x21 || // !
    cp === 0x23 || // #
    cp === 0x24 || // $
    cp === 0x25 || // %
    cp === 0x26 || // &
    cp === 0x28 || // (
    cp === 0x29 || // )
    cp === 0x2a || // *
    cp === 0x2b || // +
    cp === 0x2f || // /
    cp === 0x3a || // :
    cp === 0x3b || // ;
    cp === 0x3c || // <
    cp === 0x3d || // =
    cp === 0x3e || // >
    cp === 0x40 || // @
    cp === 0x5b || // [
    cp === 0x5c || // \
    cp === 0x5d || // ]
    cp === 0x5e || // ^
    cp === 0x5f || // _
    cp === 0x60 || // `
    cp === 0x7b || // {
    cp === 0x7c || // |
    cp === 0x7d || // }
    cp === 0x7e    // ~
  );
}

const ASCII_CHAR_CLASS = new Uint8Array(128);
for (let cp = 0; cp < 128; cp++) {
  if (cp >= 0x30 && cp <= 0x39) {
    ASCII_CHAR_CLASS[cp] = 1;
  } else if (cp === 0x7c) {
    ASCII_CHAR_CLASS[cp] = 3;
  } else if (isCodeSymbolCodePoint(cp)) {
    ASCII_CHAR_CLASS[cp] = 2;
  }
}

/**
 * Single-pass O(N) character class scanner (UTF-16 surrogate-pair safe) that also tracks
 * whether an ASCII pipe ('|') occurred in the scanned range without an extra indexOf pass.
 */
function scanCharClassesWithPipe(text, target = null, start = 0, end = undefined) {
  const s = String(text || '');
  const counts = target || { cjk: 0, latin: 0, code: 0, digit: 0 };
  const lo = Math.max(0, start | 0);
  const hi = end === undefined ? s.length : Math.min(s.length, end | 0);
  let cjk = counts.cjk;
  let latin = counts.latin;
  let code = counts.code;
  let digit = counts.digit;
  let hasPipe = false;

  for (let i = lo; i < hi; ) {
    const ch = s.charCodeAt(i);
    if (ch < 0x80) {
      const cls = ASCII_CHAR_CLASS[ch];
      if (cls === 0) {
        latin++;
      } else if (cls === 1) {
        digit++;
      } else {
        code++;
        if (cls === 3) hasPipe = true;
      }
      i++;
    } else {
      let cp = ch;
      let step = 1;
      if (ch >= 0xd800 && ch <= 0xdbff && i + 1 < hi) {
        const low = s.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = ((ch - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          step = 2;
        }
      }
      if (isCjkCodePoint(cp)) {
        cjk++;
      } else {
        latin++;
      }
      i += step;
    }
  }

  counts.cjk = cjk;
  counts.latin = latin;
  counts.code = code;
  counts.digit = digit;
  return hasPipe;
}

/**
 * Single-pass O(N) character class counter (UTF-16 surrogate-pair safe).
 */
function countCharClasses(text, target = null, start = 0, end = undefined) {
  const counts = target || { cjk: 0, latin: 0, code: 0, digit: 0 };
  scanCharClassesWithPipe(text, counts, start, end);
  return counts;
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    if (obj[key] && typeof obj[key] === 'object' && !Object.isFrozen(obj[key])) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

const BUILTIN_MODEL_PROFILES = deepFreeze({
  'generic-bpe': {
    name: 'generic-bpe',
    family: 'Generic BPE (backward-compatible default)',
    coefficients: { cjk: 1.35, latin: 0.28, code: 0.28, digit: 0.28 },
    pricingUsdPer1M: { input: 2.0, output: 8.0 },
    vision: {
      mode: 'tile',
      tileSize: 512,
      baseTokens: 85,
      perTileTokens: 170,
      lowDetailTokens: 85,
      maxShortSide: 768,
      maxLongSide: 2048
    }
  },
  'openai-o200k': {
    name: 'openai-o200k',
    family: 'OpenAI GPT-4o / GPT-5 / GPT-6 (o200k_base)',
    coefficients: { cjk: 0.82, latin: 0.25, code: 0.34, digit: 0.36 },
    pricingUsdPer1M: { input: 2.5, output: 10.0 },
    vision: {
      mode: 'tile',
      tileSize: 512,
      baseTokens: 85,
      perTileTokens: 170,
      lowDetailTokens: 85,
      maxShortSide: 768,
      maxLongSide: 2048
    }
  },
  'anthropic-claude': {
    name: 'anthropic-claude',
    family: 'Anthropic Claude 3.5 / 4',
    coefficients: { cjk: 1.25, latin: 0.27, code: 0.36, digit: 0.42 },
    pricingUsdPer1M: { input: 3.0, output: 15.0 },
    vision: {
      mode: 'pixel-area',
      pixelsPerToken: 750,
      maxLongSide: 1568,
      lowDetailTokens: 256,
      maxTokensPerImage: 1600
    }
  },
  'google-gemini': {
    name: 'google-gemini',
    family: 'Google Gemini 2.5 / 3',
    coefficients: { cjk: 0.70, latin: 0.24, code: 0.32, digit: 0.38 },
    pricingUsdPer1M: { input: 1.25, output: 10.0 },
    vision: {
      mode: 'fixed',
      fixedTokens: 258,
      lowDetailTokens: 66,
      maxLongSide: 3072
    }
  },
  'deepseek-v3': {
    name: 'deepseek-v3',
    family: 'DeepSeek V3 / R1 (compact Chinese BPE)',
    coefficients: { cjk: 0.60, latin: 0.26, code: 0.31, digit: 0.35 },
    pricingUsdPer1M: { input: 0.27, output: 1.10 },
    vision: {
      mode: 'tile',
      tileSize: 384,
      baseTokens: 64,
      perTileTokens: 144,
      lowDetailTokens: 64,
      maxShortSide: 768,
      maxLongSide: 1536
    }
  }
});

const MODEL_PROFILES = BUILTIN_MODEL_PROFILES;

function validateFinitePositive(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} 必须是大于 0 的有限数值`);
  }
}

function validateFiniteNonNegative(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负有限数值`);
  }
}

function normalizeProfileSpec(name, spec) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('模型配置名称必须是非空字符串');
  }
  const cleanName = name.trim();
  if (!spec || typeof spec !== 'object') {
    throw new Error(`模型配置 "${cleanName}" 必须是对象`);
  }
  const coeffInput = spec.coefficients || {};
  validateFinitePositive(coeffInput.cjk, `${cleanName}.coefficients.cjk`);
  validateFinitePositive(coeffInput.latin, `${cleanName}.coefficients.latin`);
  const code = coeffInput.code !== undefined ? coeffInput.code : coeffInput.latin;
  const digit = coeffInput.digit !== undefined ? coeffInput.digit : coeffInput.latin;
  validateFinitePositive(code, `${cleanName}.coefficients.code`);
  validateFinitePositive(digit, `${cleanName}.coefficients.digit`);

  const pricingInput = spec.pricingUsdPer1M || { input: 0, output: 0 };
  validateFiniteNonNegative(pricingInput.input, `${cleanName}.pricingUsdPer1M.input`);
  const outputPrice = pricingInput.output !== undefined ? pricingInput.output : pricingInput.input;
  validateFiniteNonNegative(outputPrice, `${cleanName}.pricingUsdPer1M.output`);

  const visionInput = spec.vision || BUILTIN_MODEL_PROFILES['generic-bpe'].vision;
  const mode = visionInput.mode || 'tile';
  if (!['tile', 'pixel-area', 'fixed'].includes(mode)) {
    throw new Error(`不支持的 vision.mode "${mode}"（支持 tile | pixel-area | fixed）`);
  }

  let vision;
  if (mode === 'tile') {
    const tileSize = visionInput.tileSize ?? 512;
    const baseTokens = visionInput.baseTokens ?? 85;
    const perTileTokens = visionInput.perTileTokens ?? 170;
    const lowDetailTokens = visionInput.lowDetailTokens ?? baseTokens;
    const maxShortSide = visionInput.maxShortSide ?? 768;
    const maxLongSide = visionInput.maxLongSide ?? 2048;
    validateFinitePositive(tileSize, `${cleanName}.vision.tileSize`);
    validateFiniteNonNegative(baseTokens, `${cleanName}.vision.baseTokens`);
    validateFinitePositive(perTileTokens, `${cleanName}.vision.perTileTokens`);
    validateFinitePositive(lowDetailTokens, `${cleanName}.vision.lowDetailTokens`);
    validateFinitePositive(maxShortSide, `${cleanName}.vision.maxShortSide`);
    validateFinitePositive(maxLongSide, `${cleanName}.vision.maxLongSide`);
    vision = { mode, tileSize, baseTokens, perTileTokens, lowDetailTokens, maxShortSide, maxLongSide };
  } else if (mode === 'pixel-area') {
    const pixelsPerToken = visionInput.pixelsPerToken ?? 750;
    const maxLongSide = visionInput.maxLongSide ?? 1568;
    const lowDetailTokens = visionInput.lowDetailTokens ?? 256;
    const maxTokensPerImage = visionInput.maxTokensPerImage ?? 1600;
    validateFinitePositive(pixelsPerToken, `${cleanName}.vision.pixelsPerToken`);
    validateFinitePositive(maxLongSide, `${cleanName}.vision.maxLongSide`);
    validateFinitePositive(lowDetailTokens, `${cleanName}.vision.lowDetailTokens`);
    validateFinitePositive(maxTokensPerImage, `${cleanName}.vision.maxTokensPerImage`);
    vision = { mode, pixelsPerToken, maxLongSide, lowDetailTokens, maxTokensPerImage };
  } else {
    const fixedTokens = visionInput.fixedTokens ?? 258;
    const lowDetailTokens = visionInput.lowDetailTokens ?? fixedTokens;
    const maxLongSide = visionInput.maxLongSide ?? 3072;
    validateFinitePositive(fixedTokens, `${cleanName}.vision.fixedTokens`);
    validateFinitePositive(lowDetailTokens, `${cleanName}.vision.lowDetailTokens`);
    validateFinitePositive(maxLongSide, `${cleanName}.vision.maxLongSide`);
    vision = { mode, fixedTokens, lowDetailTokens, maxLongSide };
  }

  return deepFreeze({
    name: cleanName,
    family: typeof spec.family === 'string' && spec.family.trim() ? spec.family.trim() : cleanName,
    coefficients: {
      cjk: coeffInput.cjk,
      latin: coeffInput.latin,
      code,
      digit
    },
    pricingUsdPer1M: {
      input: pricingInput.input,
      output: outputPrice
    },
    vision
  });
}

/**
 * Pluggable tokenizer & cost profile registry.
 */
class TokenizerProfileRegistry {
  constructor(initialProfiles = BUILTIN_MODEL_PROFILES) {
    this._profiles = new Map();
    for (const [name, profile] of Object.entries(initialProfiles)) {
      this._profiles.set(name, normalizeProfileSpec(name, profile));
    }
  }

  has(name) {
    return typeof name === 'string' && this._profiles.has(name.trim());
  }

  get(nameOrProfile = 'generic-bpe') {
    if (nameOrProfile == null || nameOrProfile === '') {
      return this._profiles.get('generic-bpe');
    }
    if (typeof nameOrProfile === 'object' && nameOrProfile.coefficients) {
      return normalizeProfileSpec(nameOrProfile.name || 'custom-inline', nameOrProfile);
    }
    if (typeof nameOrProfile !== 'string') {
      throw new Error('modelProfile 必须是配置名称字符串或合法配置对象');
    }
    const key = nameOrProfile.trim();
    const found = this._profiles.get(key);
    if (!found) {
      throw new Error(`未知模型配置 "${key}"，可用配置: ${this.list().map((p) => p.name).join(', ')}`);
    }
    return found;
  }

  register(name, spec) {
    const normalized = normalizeProfileSpec(name, spec);
    this._profiles.set(normalized.name, normalized);
    return normalized;
  }

  unregister(name) {
    if (typeof name !== 'string' || !name.trim()) return false;
    const key = name.trim();
    if (Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_PROFILES, key)) {
      throw new Error(`禁止注销内置模型配置 "${key}"`);
    }
    return this._profiles.delete(key);
  }

  list() {
    return Array.from(this._profiles.values());
  }
}

const defaultRegistry = new TokenizerProfileRegistry(BUILTIN_MODEL_PROFILES);

function getModelProfile(nameOrProfile = 'generic-bpe') {
  return defaultRegistry.get(nameOrProfile);
}

function registerModelProfile(name, spec) {
  return defaultRegistry.register(name, spec);
}

function listModelProfiles() {
  return defaultRegistry.list();
}

/**
 * Shared validated calibrator multiplier resolver.
 * Guarantees a finite positive multiplier strictly clamped to [0.5, 2.0],
 * safely defaulting to 1.0 on missing or corrupted calibrator output.
 */
function resolveValidatedMultiplier(profileName, calibrator) {
  if (!calibrator || typeof calibrator.getMultiplier !== 'function') {
    return 1.0;
  }
  const key = typeof profileName === 'string'
    ? profileName
    : (profileName && typeof profileName.name === 'string' ? profileName.name : 'generic-bpe');
  let raw;
  try {
    raw = calibrator.getMultiplier(key);
  } catch (_) {
    return 1.0;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 1.0;
  }
  return clamp(raw, DEFAULT_MIN_MULTIPLIER, DEFAULT_MAX_MULTIPLIER);
}

/**
 * Compute exact token estimate directly from pre-counted character classes in O(1).
 */
function estimateTokensFromCounts(counts, options = {}) {
  const cjk = counts?.cjk || 0;
  const latin = counts?.latin || 0;
  const code = counts?.code || 0;
  const digit = counts?.digit || 0;
  if (cjk + latin + code + digit === 0) return 0;

  const opts = typeof options === 'string' ? { modelProfile: options } : (options || {});
  const profile = getModelProfile(opts.modelProfile || 'generic-bpe');
  const c = profile.coefficients;
  let raw;
  if (c.latin === c.code && c.latin === c.digit) {
    // Exact bit-for-bit match with legacy generic-bpe formula: cjk * 1.35 + other * 0.28
    raw = cjk * c.cjk + (latin + code + digit) * c.latin;
  } else {
    raw = cjk * c.cjk + latin * c.latin + code * c.code + digit * c.digit;
  }
  const mult = resolveValidatedMultiplier(profile.name, opts.calibrator);
  return Math.ceil(raw * mult);
}

/**
 * Backward-compatible mixed CJK + Latin + Code + Digit token estimator with optional modelProfile & EWMA calibrator.
 */
function estimateTokens(text, options = {}) {
  const s = String(text || '');
  if (!s.length) return 0;
  const counts = countCharClasses(s);
  return estimateTokensFromCounts(counts, options);
}

/**
 * Estimate USD cost for a token count under a model profile.
 */
function estimateTextCostUsd(tokens, modelProfile = 'generic-bpe', direction = 'input') {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) {
    throw new Error('tokens 必须是非负有限数值');
  }
  const profile = getModelProfile(modelProfile);
  const rate = direction === 'output' ? profile.pricingUsdPer1M.output : profile.pricingUsdPer1M.input;
  return Number(((tokens / 1_000_000) * rate).toFixed(8));
}

/**
 * Convert a strict USD budget into an integer token ceiling under a model profile.
 */
function usdBudgetToTokenCap(maxCostUsd, modelProfile = 'generic-bpe', direction = 'input') {
  validateFinitePositive(maxCostUsd, 'maxCostUsd');
  const profile = getModelProfile(modelProfile);
  const rate = direction === 'output' ? profile.pricingUsdPer1M.output : profile.pricingUsdPer1M.input;
  if (rate <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.floor((maxCostUsd / rate) * 1_000_000 + 1e-9);
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Runtime EWMA Tokenizer Feedback Calibrator.
 * Smoothly converges a clamped per-profile multiplier ([0.5, 2.0]) onto live API billing counts,
 * with cross-process lockfile-serialized reload -> update -> atomic temp-rename persistence.
 */
class TokenizerCalibrator {
  constructor({
    alpha = DEFAULT_CALIBRATOR_ALPHA,
    minMultiplier = DEFAULT_MIN_MULTIPLIER,
    maxMultiplier = DEFAULT_MAX_MULTIPLIER,
    maxHistory = DEFAULT_MAX_HISTORY,
    statePath = null,
    autoPersist = Boolean(statePath),
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs = DEFAULT_LOCK_STALE_MS
  } = {}) {
    if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
      throw new Error('alpha 必须在 (0, 1] 范围内');
    }
    if (typeof minMultiplier !== 'number' || !Number.isFinite(minMultiplier) || minMultiplier <= 0) {
      throw new Error('minMultiplier 必须大于 0');
    }
    if (typeof maxMultiplier !== 'number' || !Number.isFinite(maxMultiplier) || maxMultiplier < minMultiplier) {
      throw new Error('maxMultiplier 必须大于等于 minMultiplier');
    }
    if (!Number.isInteger(maxHistory) || maxHistory <= 0) {
      throw new Error('maxHistory 必须是正整数');
    }
    validateFinitePositive(lockTimeoutMs, 'lockTimeoutMs');
    validateFinitePositive(lockStaleMs, 'lockStaleMs');
    this.alpha = alpha;
    this.minMultiplier = minMultiplier;
    this.maxMultiplier = maxMultiplier;
    this.maxHistory = maxHistory;
    this.statePath = statePath ? path.resolve(statePath) : null;
    this.autoPersist = Boolean(autoPersist && this.statePath);
    this.lockTimeoutMs = lockTimeoutMs;
    this.lockStaleMs = lockStaleMs;
    this._seq = 0;
    this._profiles = new Map();

    if (this.statePath && fs.existsSync(this.statePath)) {
      this.load(this.statePath);
    }
  }

  _ensureEntry(profileName) {
    if (typeof profileName !== 'string' || !profileName.trim()) {
      throw new Error('profileName 必须是非空字符串');
    }
    const key = profileName.trim();
    let entry = this._profiles.get(key);
    if (!entry) {
      entry = {
        profileName: key,
        multiplier: 1.0,
        observations: 0,
        lastUpdated: null,
        history: []
      };
      this._profiles.set(key, entry);
    }
    return entry;
  }

  getMultiplier(profileName) {
    if (typeof profileName !== 'string' || !profileName.trim()) return 1.0;
    const entry = this._profiles.get(profileName.trim());
    if (!entry || typeof entry.multiplier !== 'number' || !Number.isFinite(entry.multiplier) || entry.multiplier <= 0) {
      return 1.0;
    }
    return clamp(entry.multiplier, this.minMultiplier, this.maxMultiplier);
  }

  apply(profileName, baseTokens) {
    if (typeof baseTokens !== 'number' || !Number.isFinite(baseTokens) || baseTokens < 0) {
      throw new Error('baseTokens 必须是非负有限数值');
    }
    if (baseTokens === 0) return 0;
    return Math.ceil(baseTokens * resolveValidatedMultiplier(profileName, this));
  }

  _applyObservationInMemory(profileName, { estimatedTokens, actualTokens, calibrated = false }) {
    const entry = this._ensureEntry(profileName);
    const previousMultiplier = this.getMultiplier(entry.profileName);
    const rawRatio = calibrated
      ? (actualTokens / estimatedTokens) * previousMultiplier
      : actualTokens / estimatedTokens;
    const clampedRatio = clamp(rawRatio, this.minMultiplier, this.maxMultiplier);
    const nextMultiplier = Number(
      clamp(
        (1 - this.alpha) * previousMultiplier + this.alpha * clampedRatio,
        this.minMultiplier,
        this.maxMultiplier
      ).toFixed(6)
    );

    const now = new Date().toISOString();
    entry.multiplier = nextMultiplier;
    entry.observations += 1;
    entry.lastUpdated = now;
    entry.history.push({
      timestamp: now,
      estimatedTokens,
      actualTokens,
      calibrated: Boolean(calibrated),
      observedRatio: Number(rawRatio.toFixed(6)),
      clampedRatio: Number(clampedRatio.toFixed(6)),
      multiplierAfter: nextMultiplier
    });
    if (entry.history.length > this.maxHistory) {
      entry.history.splice(0, entry.history.length - this.maxHistory);
    }

    return {
      profileName: entry.profileName,
      previousMultiplier,
      multiplier: nextMultiplier,
      observedRatio: Number(rawRatio.toFixed(6)),
      clampedRatio: Number(clampedRatio.toFixed(6)),
      observations: entry.observations
    };
  }

  recordObservation(profileName, { estimatedTokens, actualTokens, calibrated = false } = {}) {
    if (typeof profileName !== 'string' || !profileName.trim()) {
      throw new Error('profileName 必须是非空字符串');
    }
    validateFinitePositive(estimatedTokens, 'estimatedTokens');
    validateFinitePositive(actualTokens, 'actualTokens');

    if (this.autoPersist && this.statePath) {
      return this._withLock(this.statePath, (lockCtx) => {
        if (fs.existsSync(this.statePath)) {
          this._loadUnlocked(this.statePath);
        }
        const update = this._applyObservationInMemory(profileName, {
          estimatedTokens,
          actualTokens,
          calibrated
        });
        this._saveUnlocked(this.statePath, lockCtx);
        return update;
      });
    }

    return this._applyObservationInMemory(profileName, {
      estimatedTokens,
      actualTokens,
      calibrated
    });
  }

  getStats(profileName = null) {
    if (profileName != null) {
      const entry = this._profiles.get(String(profileName).trim());
      if (!entry) {
        return {
          profileName: String(profileName).trim(),
          multiplier: 1.0,
          observations: 0,
          lastUpdated: null,
          history: []
        };
      }
      return {
        profileName: entry.profileName,
        multiplier: entry.multiplier,
        observations: entry.observations,
        lastUpdated: entry.lastUpdated,
        history: entry.history.map((h) => ({ ...h }))
      };
    }

    const out = {};
    for (const [k, v] of this._profiles.entries()) {
      out[k] = {
        profileName: v.profileName,
        multiplier: v.multiplier,
        observations: v.observations,
        lastUpdated: v.lastUpdated,
        history: v.history.map((h) => ({ ...h }))
      };
    }
    return out;
  }

  reset(profileName = null) {
    if (this.autoPersist && this.statePath) {
      this._withLock(this.statePath, (lockCtx) => {
        if (profileName != null && fs.existsSync(this.statePath)) {
          this._loadUnlocked(this.statePath);
        }
        if (profileName == null) {
          this._profiles.clear();
        } else {
          this._profiles.delete(String(profileName).trim());
        }
        this._saveUnlocked(this.statePath, lockCtx);
      });
      return;
    }

    if (profileName == null) {
      this._profiles.clear();
    } else {
      this._profiles.delete(String(profileName).trim());
    }
  }

  toJSON() {
    return {
      version: 1,
      alpha: this.alpha,
      minMultiplier: this.minMultiplier,
      maxMultiplier: this.maxMultiplier,
      maxHistory: this.maxHistory,
      profiles: this.getStats()
    };
  }

  _readLockSnapshot(lockPath) {
    let st;
    try {
      st = fs.lstatSync(lockPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, stat: null, readOk: false, raw: null, token: null };
      }
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      return { exists: true, stat: st, readOk: false, raw: null, token: null };
    }
    let raw = null;
    let token = null;
    try {
      raw = fs.readFileSync(lockPath, 'utf8');
    } catch (_) {
      return { exists: true, stat: st, readOk: false, raw: null, token: null };
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.token === 'string' && parsed.token.length > 0) {
        token = parsed.token;
      }
    } catch (_) {
      // Partial or corrupted lock payload left by a crashed process
    }
    return { exists: true, stat: st, readOk: true, raw, token };
  }

  _releaseOwnedLockFile(filePath, expectedToken) {
    let ownsLock = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && parsed.token === expectedToken) {
          ownsLock = true;
        }
        break;
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') return;
        if (
          readErr &&
          (readErr.code === 'EPERM' || readErr.code === 'EACCES' || readErr.code === 'EBUSY') &&
          attempt < 3
        ) {
          sleepSync(5);
          continue;
        }
        break;
      }
    }
    if (!ownsLock) return;
    for (let r = 0; r < 4; r++) {
      try {
        fs.unlinkSync(filePath);
        break;
      } catch (unlinkErr) {
        if (unlinkErr && unlinkErr.code === 'ENOENT') break;
        if (r < 3) sleepSync(5);
      }
    }
  }

  _assertLockOwnership(lockCtx) {
    if (!lockCtx || !lockCtx.lockPath || !lockCtx.lockToken) return;
    let raw = null;
    let readErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        raw = fs.readFileSync(lockCtx.lockPath, 'utf8');
        readErr = null;
        break;
      } catch (err) {
        readErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') && attempt < 3) {
          sleepSync(5);
          continue;
        }
        break;
      }
    }
    if (readErr) {
      const err = new Error(
        `CALIBRATOR_LOCK_LOST: 校准器锁所有权校验失败 (${lockCtx.lockPath})：锁已丢失或不可读 (${readErr.code || readErr.message})`
      );
      err.code = 'CALIBRATOR_LOCK_LOST';
      err.lockPath = lockCtx.lockPath;
      err.expectedToken = lockCtx.lockToken;
      throw err;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      parsed = null;
    }
    if (!parsed || parsed.token !== lockCtx.lockToken) {
      const err = new Error(
        `CALIBRATOR_LOCK_LOST: 校准器锁所有权校验失败 (${lockCtx.lockPath})：锁已被其他持有者接管`
      );
      err.code = 'CALIBRATOR_LOCK_LOST';
      err.lockPath = lockCtx.lockPath;
      err.expectedToken = lockCtx.lockToken;
      err.actualToken = parsed && typeof parsed.token === 'string' ? parsed.token : null;
      throw err;
    }
  }

  _tryReclaimStaleLock(lockPath, inspected) {
    if (!inspected || !inspected.exists || !inspected.readOk || !inspected.stat) {
      return false;
    }
    const reclaimPath = `${lockPath}.reclaim`;
    const reclaimToken = `${process.pid}-${Date.now()}-${++this._seq}-${Math.random().toString(36).slice(2, 10)}`;
    let acquiredReclaim = false;

    try {
      const rfd = fs.openSync(reclaimPath, 'wx');
      try {
        fs.writeSync(rfd, JSON.stringify({ pid: process.pid, token: reclaimToken, createdAt: Date.now() }));
      } finally {
        fs.closeSync(rfd);
      }
      acquiredReclaim = true;
    } catch (reclaimErr) {
      if (reclaimErr && reclaimErr.code === 'EEXIST') {
        // Recover an abandoned .reclaim lock only if it is itself stale; never unlink unconditionally
        try {
          const rst = fs.lstatSync(reclaimPath);
          if (rst.isFile() && !rst.isSymbolicLink() && Date.now() - rst.mtimeMs >= this.lockStaleMs) {
            const reclaimTombstone = `${reclaimPath}.stale.${process.pid}.${Date.now()}.${++this._seq}`;
            try {
              fs.renameSync(reclaimPath, reclaimTombstone);
              try { fs.unlinkSync(reclaimTombstone); } catch (_) {}
            } catch (_) {
              // Never unconditionally unlink reclaimPath on recovery failure
            }
          }
        } catch (_) {
          // Another process already finished/removed reclaimPath
        }
        return false;
      }
      if (reclaimErr && (reclaimErr.code === 'EPERM' || reclaimErr.code === 'EACCES' || reclaimErr.code === 'EBUSY')) {
        return false;
      }
      throw reclaimErr;
    }

    try {
      // Re-verify lockPath still exists, is still stale, and matches the inspected token/mtime/content
      const current = this._readLockSnapshot(lockPath);
      if (!current.exists || !current.readOk || !current.stat) {
        return false;
      }
      if (Date.now() - current.stat.mtimeMs < this.lockStaleMs) {
        return false;
      }
      if (
        current.stat.mtimeMs !== inspected.stat.mtimeMs ||
        current.stat.size !== inspected.stat.size ||
        current.token !== inspected.token ||
        current.raw !== inspected.raw
      ) {
        return false;
      }

      const staleTombstone = `${lockPath}.stale.${process.pid}.${Date.now()}.${++this._seq}`;
      try {
        fs.renameSync(lockPath, staleTombstone);
        try {
          fs.unlinkSync(staleTombstone);
        } catch (_) {
          // Tombstone unlink is best-effort; lockPath has already been atomically moved aside
        }
        return true;
      } catch (_) {
        // Never unconditionally unlink lockPath on recovery failure
        return false;
      }
    } finally {
      if (acquiredReclaim) {
        this._releaseOwnedLockFile(reclaimPath, reclaimToken);
      }
    }
  }

  _withLock(targetPath, fn) {
    const resolved = path.resolve(targetPath);
    const lockPath = `${resolved}.lock`;
    fs.mkdirSync(path.dirname(resolved), { recursive: true });

    const deadline = Date.now() + this.lockTimeoutMs;
    const lockToken = `${process.pid}-${Date.now()}-${++this._seq}-${Math.random().toString(36).slice(2, 10)}`;
    let acquired = false;
    let attempt = 0;

    let permErrorStreak = 0;

    while (!acquired) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
        break;
      } catch (err) {
        if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES')) {
          throw err;
        }

        if (Date.now() >= deadline) {
          throw new Error(`无法获取校准器锁文件 (${lockPath})：等待超时 (${this.lockTimeoutMs}ms)`);
        }

        // Check and recover stale lockfile left behind by a crashed process (fenced via .reclaim lock)
        let lockExists = true;
        try {
          const inspected = this._readLockSnapshot(lockPath);
          if (!inspected.exists) {
            lockExists = false;
            if (err.code === 'EPERM' || err.code === 'EACCES') {
              permErrorStreak++;
              if (permErrorStreak >= 4) throw err;
            }
          } else {
            permErrorStreak = 0;
            if (
              inspected.readOk &&
              Date.now() - inspected.stat.mtimeMs >= this.lockStaleMs &&
              this._tryReclaimStaleLock(lockPath, inspected)
            ) {
              continue;
            }
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            lockExists = false;
            if (err.code === 'EPERM' || err.code === 'EACCES') {
              permErrorStreak++;
              if (permErrorStreak >= 4) throw err;
            }
          }
        }

        attempt++;
        const delayMs = lockExists
          ? Math.min(25, 4 + Math.floor(Math.random() * 8) + Math.min(10, attempt))
          : 5;
        sleepSync(delayMs);
      }
    }

    const lockCtx = { lockPath, lockToken };
    try {
      return fn(lockCtx);
    } finally {
      if (acquired) {
        this._releaseOwnedLockFile(lockPath, lockToken);
      }
    }
  }

  _saveUnlocked(resolved, lockCtx = null) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const payload = JSON.stringify(this.toJSON(), null, 2);
    const tmp = `${resolved}.${process.pid}.${Date.now()}.${++this._seq}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      let renamed = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        this._assertLockOwnership(lockCtx);
        try {
          fs.renameSync(tmp, resolved);
          renamed = true;
          break;
        } catch (renameErr) {
          lastErr = renameErr;
          if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EACCES' || renameErr.code === 'EBUSY')) {
            sleepSync(5 * (attempt + 1));
            continue;
          }
          throw renameErr;
        }
      }
      if (!renamed && lastErr) throw lastErr;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw err;
    }
    return resolved;
  }

  _loadUnlocked(resolved) {
    let raw;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        raw = fs.readFileSync(resolved, 'utf8');
        break;
      } catch (readErr) {
        if (readErr && (readErr.code === 'EPERM' || readErr.code === 'EACCES' || readErr.code === 'EBUSY') && attempt < 5) {
          sleepSync(5 * (attempt + 1));
          continue;
        }
        throw readErr;
      }
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || typeof data.profiles !== 'object') {
      throw new Error('校准器状态文件格式无效');
    }
    this._profiles.clear();
    for (const [key, item] of Object.entries(data.profiles)) {
      if (!item || typeof item !== 'object') continue;
      const mult = typeof item.multiplier === 'number' && Number.isFinite(item.multiplier) && item.multiplier > 0
        ? clamp(item.multiplier, this.minMultiplier, this.maxMultiplier)
        : 1.0;
      const obs = Number.isInteger(item.observations) && item.observations >= 0 ? item.observations : 0;
      const history = Array.isArray(item.history)
        ? item.history.slice(-this.maxHistory).map((h) => ({ ...h }))
        : [];
      this._profiles.set(key, {
        profileName: key,
        multiplier: mult,
        observations: obs,
        lastUpdated: typeof item.lastUpdated === 'string' ? item.lastUpdated : null,
        history
      });
    }
    return this;
  }

  save(targetPath = this.statePath) {
    if (!targetPath) {
      throw new Error('未指定校准器持久化文件路径');
    }
    const resolved = path.resolve(targetPath);
    return this._withLock(resolved, (lockCtx) => this._saveUnlocked(resolved, lockCtx));
  }

  load(sourcePath = this.statePath) {
    if (!sourcePath) {
      throw new Error('未指定校准器状态文件路径');
    }
    const resolved = path.resolve(sourcePath);
    return this._loadUnlocked(resolved);
  }
}

// ---------------------------------------------------------------------------
// Intent Classification & Content Density Profiling
// ---------------------------------------------------------------------------

const METRIC_PATTERNS = [
  { re: /\d+\s*\/\s*\d+/g, label: 'fraction', baseWeight: 2.2, extraWeight: 0.6 },
  { re: /\d+(?:\.\d+)?\s*%/g, label: 'percentage', baseWeight: 2.2, extraWeight: 0.6 },
  { re: /(?<![a-zA-Z0-9_.])\d+\.\d+(?!\.\d)/g, label: 'decimal', baseWeight: 1.6, extraWeight: 0.5 },
  { re: /\b(?:p50|p90|p95|p99|latency|throughput|qps|rps|fps|benchmark|benchmarks|metric|metrics|table|csv|pass\s*rate|accuracy|recall|f1|delta|baseline|cost|usd|score|ratio|mean|median|tokens?)\b/gi, label: 'metric-keyword', baseWeight: 1.5, extraWeight: 0.65 },
  { re: /指标|数据|通过率|均值|中位数|百分点|对比|评测|回放|基准|延迟|耗时|成本|表格|比例|分数|统计|吞吐/g, label: 'metric-cjk', baseWeight: 1.5, extraWeight: 0.65 }
];

const CODE_PATTERNS = [
  { re: /\b[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*\b/g, label: 'camelCase', baseWeight: 2.0, extraWeight: 0.6 },
  { re: /\b[a-zA-Z][a-zA-Z0-9]*_[a-zA-Z0-9_]+\b/g, label: 'snake_case', baseWeight: 2.0, extraWeight: 0.6 },
  { re: /(?:\.[a-z][a-z0-9]{0,4}\b|\(\)|=>|::|--[a-z0-9-]+|`[^`]+`)/gi, label: 'code-syntax', baseWeight: 2.0, extraWeight: 0.6 },
  { re: /\b(?:api|function|func|method|class|interface|schema|config|configure|configuration|implementation|impl|code|snippet|cli|flag|flags|export|import|module|endpoint|payload|argv|regex|script|bug|stack|error|exception)\b/gi, label: 'code-keyword', baseWeight: 1.5, extraWeight: 0.65 },
  { re: /代码|函数|接口|配置|实现|方法|参数|源码|脚本|命令|报错|调用|示例|签名|模块/g, label: 'code-cjk', baseWeight: 1.5, extraWeight: 0.65 }
];

const SUMMARY_PATTERNS = [
  { re: /\b(?:tl;?dr|summary|summarize|overview|architecture|conclusion|conclusions|abstract|intro|introduction|background|takeaway|takeaways|highlights|executive|roadmap|design\s*goal|recap)\b/gi, label: 'summary-keyword', baseWeight: 1.6, extraWeight: 0.65 },
  { re: /总结|概述|综述|架构|结论|背景|简介|要点|核心|总览|全景|摘要|设计目标|导语|概览/g, label: 'summary-cjk', baseWeight: 1.6, extraWeight: 0.65 }
];

const INTENT_WEIGHTS = deepFreeze({
  'exact-metric': { heading: 3.0, lexical: 1.0, codeBoost: 0.2, tableNumericBoost: 4.5, summaryPositionBoost: 0.2 },
  'code-lookup': { heading: 3.0, lexical: 1.0, codeBoost: 4.8, tableNumericBoost: 0.2, summaryPositionBoost: 0.2 },
  'summary-overview': { heading: 3.2, lexical: 1.0, codeBoost: 0.1, tableNumericBoost: 0.3, summaryPositionBoost: 4.2 },
  general: { heading: 3.0, lexical: 1.0, codeBoost: 0.0, tableNumericBoost: 0.0, summaryPositionBoost: 0.0 }
});

function scorePatterns(text, patterns) {
  let score = 0;
  const signals = [];
  for (const p of patterns) {
    const matches = text.match(p.re);
    if (matches && matches.length > 0) {
      const uniqueCount = new Set(matches.map((m) => m.toLowerCase())).size;
      score += p.baseWeight + Math.min(4, uniqueCount - 1) * p.extraWeight;
      signals.push(p.label);
    }
  }
  return { score, signals };
}

/**
 * Automatically classify incoming query intent into:
 * 'exact-metric' | 'code-lookup' | 'summary-overview' | 'general'.
 */
function classifyQueryIntent(query) {
  const q = String(query || '').trim();
  if (!q) {
    return {
      intent: 'general',
      confidence: 1,
      signals: [],
      weights: INTENT_WEIGHTS.general
    };
  }

  const metricRes = scorePatterns(q, METRIC_PATTERNS);
  const codeRes = scorePatterns(q, CODE_PATTERNS);
  const summaryRes = scorePatterns(q, SUMMARY_PATTERNS);

  const scores = {
    'exact-metric': metricRes.score,
    'code-lookup': codeRes.score,
    'summary-overview': summaryRes.score
  };
  const signalsByIntent = {
    'exact-metric': metricRes.signals,
    'code-lookup': codeRes.signals,
    'summary-overview': summaryRes.signals
  };

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topIntent, topScore] = ranked[0];
  const secondScore = ranked[1][1];

  if (topScore <= 0) {
    return {
      intent: 'general',
      confidence: 0.6,
      signals: [],
      weights: INTENT_WEIGHTS.general
    };
  }

  const totalSignalScore = topScore + secondScore + ranked[2][1];
  const confidence = Number(Math.min(0.99, Math.max(0.5, topScore / Math.max(1, totalSignalScore))).toFixed(2));
  return {
    intent: topIntent,
    confidence,
    signals: signalsByIntent[topIntent],
    weights: INTENT_WEIGHTS[topIntent]
  };
}

const SUMMARY_HEADING_RE = /(?:summary|overview|abstract|introduction|intro|background|architecture|conclusion|takeaway|highlights|tl;?dr|总结|概述|综述|架构|结论|背景|简介|导语|摘要|总览|核心)/i;
const CONCLUSION_HEADING_RE = /(?:conclusion|conclusions|summary|takeaway|takeaways|recap|结论|总结|小结|展望)/i;
const INTRO_HEADING_RE = /(?:intro|introduction|overview|abstract|background|导语|简介|概述|背景|前置内容)/i;
const NUMERIC_TOKEN_RE = /(?<![A-Za-z0-9_])\d+(?:[.,:/]\d+)*%?/g;
const TABLE_DIVIDER_RE = /^\s*\|?[\s:-]+(?:\|[\s:-]+)+\|?\s*$/;

function isMarkdownTableDataRow(line) {
  if (!line.includes('|')) return false;
  const trimmed = line.trim();
  if (TABLE_DIVIDER_RE.test(trimmed)) return false;
  // Require at least two pipe-separated cells (e.g. `| a | b |` or `a | b`)
  const pipeCount = (trimmed.match(/\|/g) || []).length;
  return pipeCount >= 2 || (pipeCount === 1 && !trimmed.startsWith('|') && !trimmed.endsWith('|'));
}

function countNumericTokensInLine(line) {
  const matches = line.match(NUMERIC_TOKEN_RE);
  return matches ? matches.length : 0;
}

/**
 * Build normalized per-section content density profile from single-pass accumulators.
 */
function finalizeSectionProfile(acc, { heading = '', level = 0, index = 0, totalSections = 1 } = {}) {
  const counts = acc.counts || { cjk: 0, latin: 0, code: 0, digit: 0 };
  const totalChars = counts.cjk + counts.latin + counts.code + counts.digit;
  const lineCount = Math.max(1, acc.lineCount || 1);
  const cjkRatio = totalChars > 0 ? Number((counts.cjk / totalChars).toFixed(4)) : 0;
  const latinRatio = totalChars > 0 ? Number(((counts.latin + counts.code + counts.digit) / totalChars).toFixed(4)) : 0;
  const codeRatio = totalChars > 0 ? Number(Math.min(1, (acc.fencedChars || 0) / totalChars).toFixed(4)) : 0;
  const tableRows = acc.tableRows || 0;
  const numericTokens = acc.numericTokens || 0;
  const numericDensity = Number(Math.min(1, numericTokens / Math.max(3, lineCount * 2)).toFixed(4));
  const tableDensity = Number(Math.min(1, tableRows / Math.max(2, lineCount * 0.6)).toFixed(4));
  const tableNumericDensity = Number(Math.min(1, tableDensity * 0.6 + numericDensity * 0.6).toFixed(4));
  const isSummaryHeading = SUMMARY_HEADING_RE.test(heading);
  const isIntro = index === 0 || level === 1 || INTRO_HEADING_RE.test(heading);
  const isConclusion = (totalSections > 1 && index === totalSections - 1) || CONCLUSION_HEADING_RE.test(heading);

  return {
    counts: {
      cjk: counts.cjk,
      latin: counts.latin,
      code: counts.code,
      digit: counts.digit
    },
    cjkRatio,
    latinRatio,
    codeRatio,
    codeBlocks: acc.codeBlocks || 0,
    tableRows,
    numericTokens,
    numericDensity,
    tableNumericDensity,
    isSummaryHeading,
    isIntro,
    isConclusion
  };
}

/**
 * Analyze document-wide content density profile from either an indexed manifest or raw text.
 */
function analyzeDocumentProfile(indexOrRawText) {
  if (indexOrRawText && typeof indexOrRawText === 'object' && Array.isArray(indexOrRawText.sections)) {
    const sections = indexOrRawText.sections;
    const totals = { cjk: 0, latin: 0, code: 0, digit: 0 };
    let fencedCharsWeighted = 0;
    let totalChars = 0;
    let totalCodeBlocks = 0;
    let totalTableRows = 0;
    let totalNumericTokens = 0;

    for (const s of sections) {
      const p = s.profile;
      if (!p) continue;
      totals.cjk += p.counts.cjk;
      totals.latin += p.counts.latin;
      totals.code += p.counts.code;
      totals.digit += p.counts.digit;
      const sChars = p.counts.cjk + p.counts.latin + p.counts.code + p.counts.digit;
      totalChars += sChars;
      fencedCharsWeighted += p.codeRatio * sChars;
      totalCodeBlocks += p.codeBlocks;
      totalTableRows += p.tableRows;
      totalNumericTokens += p.numericTokens;
    }

    const cjkRatio = totalChars > 0 ? Number((totals.cjk / totalChars).toFixed(4)) : 0;
    const latinRatio = totalChars > 0 ? Number(((totals.latin + totals.code + totals.digit) / totalChars).toFixed(4)) : 0;
    const codeRatio = totalChars > 0 ? Number(Math.min(1, fencedCharsWeighted / totalChars).toFixed(4)) : 0;
    const lineCount = Math.max(1, indexOrRawText.totalLines || sections.length);
    const tableNumericDensity = Number(
      Math.min(1, (totalTableRows / Math.max(3, lineCount * 0.4)) * 0.5 + (totalNumericTokens / Math.max(5, lineCount * 2)) * 0.5).toFixed(4)
    );
    const dominantScript = cjkRatio >= 0.4 ? 'cjk' : cjkRatio <= 0.1 ? 'latin' : 'mixed';
    const recommendedModelProfile =
      dominantScript === 'cjk'
        ? 'deepseek-v3'
        : codeRatio >= 0.35
          ? 'openai-o200k'
          : 'google-gemini';

    return {
      dominantScript,
      counts: totals,
      cjkRatio,
      latinRatio,
      codeRatio,
      tableNumericDensity,
      totalCodeBlocks,
      totalTableRows,
      totalNumericTokens,
      sectionCount: sections.length,
      recommendedModelProfile
    };
  }

  // Raw string/Buffer fallback: streaming O(1) auxiliary-line-memory pass
  const raw = Buffer.isBuffer(indexOrRawText) ? indexOrRawText.toString('utf8') : String(indexOrRawText || '');
  const rawLen = raw.length;
  const counts = { cjk: 0, latin: 0, code: 0, digit: 0 };
  let activeFence = null;
  let fencedChars = 0;
  let totalCodeBlocks = 0;
  let totalTableRows = 0;
  let totalNumericTokens = 0;
  let lineCount = 0;

  let pos = 0;
  let done = false;
  while (!done) {
    let lineEnd = pos;
    while (lineEnd < rawLen) {
      const ch = raw.charCodeAt(lineEnd);
      if (ch === 0x0d || ch === 0x0a) break;
      lineEnd++;
    }
    let nextPos = lineEnd;
    if (lineEnd < rawLen) {
      nextPos =
        raw.charCodeAt(lineEnd) === 0x0d && lineEnd + 1 < rawLen && raw.charCodeAt(lineEnd + 1) === 0x0a
          ? lineEnd + 2
          : lineEnd + 1;
    } else {
      done = true;
    }

    const matchStart = lineCount === 0 && pos < lineEnd && raw.charCodeAt(pos) === 0xfeff ? pos + 1 : pos;
    const prevDigits = counts.digit;
    const hasPipe = scanCharClassesWithPipe(raw, counts, matchStart, lineEnd);
    const lineLen = lineEnd - matchStart;

    let lead = matchStart;
    const maxLead = Math.min(lineEnd, matchStart + 3);
    while (lead < maxLead && raw.charCodeAt(lead) === 0x20) lead++;
    const firstCh = lead < lineEnd ? raw.charCodeAt(lead) : -1;

    if (activeFence) {
      fencedChars += lineLen;
      if (firstCh === activeFence.charCode) {
        const line = raw.slice(matchStart, lineEnd);
        const m = line.match(activeFence.closeRe);
        if (m && m[1].length >= activeFence.len) activeFence = null;
      }
    } else {
      let opened = false;
      if (firstCh === 0x60 || firstCh === 0x7e) {
        const line = raw.slice(matchStart, lineEnd);
        const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
          const fc = open[1][0];
          activeFence = {
            char: fc,
            charCode: fc.charCodeAt(0),
            len: open[1].length,
            closeRe: fc === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/
          };
          totalCodeBlocks++;
          fencedChars += lineLen;
          opened = true;
        }
      }
      if (!opened) {
        let line = null;
        if (hasPipe) {
          line = raw.slice(matchStart, lineEnd);
          if (isMarkdownTableDataRow(line)) totalTableRows++;
        }
        if (counts.digit > prevDigits) {
          if (line === null) line = raw.slice(matchStart, lineEnd);
          totalNumericTokens += countNumericTokensInLine(line);
        }
      }
    }

    lineCount++;
    pos = nextPos;
  }

  const totalChars = counts.cjk + counts.latin + counts.code + counts.digit;
  const cjkRatio = totalChars > 0 ? Number((counts.cjk / totalChars).toFixed(4)) : 0;
  const latinRatio = totalChars > 0 ? Number(((counts.latin + counts.code + counts.digit) / totalChars).toFixed(4)) : 0;
  const codeRatio = totalChars > 0 ? Number(Math.min(1, fencedChars / totalChars).toFixed(4)) : 0;
  const tableNumericDensity = Number(
    Math.min(1, (totalTableRows / Math.max(3, lineCount * 0.4)) * 0.5 + (totalNumericTokens / Math.max(5, lineCount * 2)) * 0.5).toFixed(4)
  );
  const dominantScript = cjkRatio >= 0.4 ? 'cjk' : cjkRatio <= 0.1 ? 'latin' : 'mixed';
  const recommendedModelProfile =
    dominantScript === 'cjk'
      ? 'deepseek-v3'
      : codeRatio >= 0.35
        ? 'openai-o200k'
        : 'google-gemini';

  return {
    dominantScript,
    counts,
    cjkRatio,
    latinRatio,
    codeRatio,
    tableNumericDensity,
    totalCodeBlocks,
    totalTableRows,
    totalNumericTokens,
    sectionCount: 1,
    recommendedModelProfile
  };
}

module.exports = {
  isCjkCodePoint,
  isCodeSymbolCodePoint,
  countCharClasses,
  MODEL_PROFILES,
  TokenizerProfileRegistry,
  getModelProfile,
  registerModelProfile,
  listModelProfiles,
  resolveValidatedMultiplier,
  estimateTokensFromCounts,
  estimateTokens,
  estimateTextCostUsd,
  usdBudgetToTokenCap,
  TokenizerCalibrator,
  classifyQueryIntent,
  isMarkdownTableDataRow,
  countNumericTokensInLine,
  finalizeSectionProfile,
  analyzeDocumentProfile
};
