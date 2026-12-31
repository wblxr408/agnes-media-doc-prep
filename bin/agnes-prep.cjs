#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { indexDocument, sliceDocument, analyzeBenchmarkCsv, planVideoKeyframes } = require('../src/index.cjs');

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'index-doc' && rest[0]) {
  const raw = fs.readFileSync(rest[0], 'utf8');
  console.log(JSON.stringify(indexDocument(raw, { docName: path.basename(rest[0]) }), null, 2));
} else if (cmd === 'slice-doc' && rest[0] && rest[1]) {
  const raw = fs.readFileSync(rest[0], 'utf8');
  const idx = indexDocument(raw, { docName: path.basename(rest[0]) });
  console.log(JSON.stringify(sliceDocument(raw, idx, { sectionIds: rest[1].split(','), maxTokens: Number(rest[2] || 2000) }), null, 2));
} else if (cmd === 'audit-csv' && rest[0]) {
  const raw = fs.readFileSync(rest[0], 'utf8');
  console.log(JSON.stringify(analyzeBenchmarkCsv(raw, { metricCol: rest[1], passCol: rest[2], baselineCol: rest[3] }), null, 2));
} else if (cmd === 'plan-video' && rest[0]) {
  console.log(JSON.stringify(planVideoKeyframes({ durationSec: Number(rest[0]), maxFrames: Number(rest[1] || 8) }), null, 2));
} else {
  console.log('Usage:\n  agnes-prep index-doc <file>\n  agnes-prep slice-doc <file> <SEC-01,SEC-02> [maxTokens]\n  agnes-prep audit-csv <file> [metricCol] [passCol] [baselineCol]\n  agnes-prep plan-video <durationSec> [maxFrames]');
}
