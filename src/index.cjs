'use strict';
const {
  sha256Buffer,
  safeResolveWithin,
  readBoundedFile,
  CACHE_ENTRY_FILENAME_RE,
  isCacheEntryFilename,
  ContentAddressedCache
} = require('./cache-store.cjs');
const {
  MODEL_PROFILES,
  TokenizerProfileRegistry,
  getModelProfile,
  registerModelProfile,
  listModelProfiles,
  resolveValidatedMultiplier,
  estimateTokens,
  estimateTokensFromCounts,
  estimateTextCostUsd,
  usdBudgetToTokenCap,
  TokenizerCalibrator,
  classifyQueryIntent,
  analyzeDocumentProfile
} = require('./adaptive-profiles.cjs');
const { indexDocument, sliceDocument, readIndexedSection } = require('./doc-indexer.cjs');
const { parseCsv, analyzeBenchmarkCsv } = require('./csv-oracle.cjs');
const {
  inspectImageBuffer,
  inspectImageFileHeader,
  estimateImageVisionCost,
  planVideoKeyframes
} = require('./media-budgeter.cjs');
const {
  extractVideoKeyframes,
  extractPdfText
} = require('./adapters.cjs');

module.exports = {
  sha256Buffer,
  safeResolveWithin,
  readBoundedFile,
  CACHE_ENTRY_FILENAME_RE,
  isCacheEntryFilename,
  ContentAddressedCache,
  MODEL_PROFILES,
  TokenizerProfileRegistry,
  getModelProfile,
  registerModelProfile,
  listModelProfiles,
  resolveValidatedMultiplier,
  estimateTokens,
  estimateTokensFromCounts,
  estimateTextCostUsd,
  usdBudgetToTokenCap,
  TokenizerCalibrator,
  classifyQueryIntent,
  analyzeDocumentProfile,
  indexDocument,
  sliceDocument,
  readIndexedSection,
  parseCsv,
  analyzeBenchmarkCsv,
  inspectImageBuffer,
  inspectImageFileHeader,
  estimateImageVisionCost,
  planVideoKeyframes,
  extractVideoKeyframes,
  extractPdfText
};
