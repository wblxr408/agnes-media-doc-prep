'use strict';

/**
 * RFC-4180 compliant CSV/TSV parser supporting quoted fields, escaped quotes, BOM, and CRLF.
 */
function parseCsv(text, delimiter = ',') {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].map((h) => h.trim());
  const records = rows.slice(1).map((cols) => Object.fromEntries(headers.map((h, idx) => [h, (cols[idx] ?? '').trim()])));
  return { headers, records };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * 0-Token Deterministic Benchmark & Table Arithmetic Oracle.
 * Eliminates LLM arithmetic hallucinations and explicitly audits failed/missing rows in denominators.
 */
function analyzeBenchmarkCsv(csvText, {
  metricCol,
  passCol = null,
  passValues = ['1', 'true', 'pass', 'yes', 'ok', '成功'],
  baselineCol = null,
  delimiter = ','
} = {}) {
  const { headers, records } = parseCsv(csvText, delimiter);
  const totalRows = records.length;
  const result = {
    totalRows,
    headers,
    metricCol,
    numeric: null,
    passRate: null,
    comparisonVsBaseline: null,
    auditWarnings: []
  };

  if (metricCol && headers.includes(metricCol)) {
    const nums = [];
    let missingOrFailed = 0;
    for (const r of records) {
      const v = Number(r[metricCol]);
      if (r[metricCol] !== '' && Number.isFinite(v)) nums.push(v);
      else missingOrFailed++;
    }
    const sorted = [...nums].sort((a, b) => a - b);
    const sum = nums.reduce((a, b) => a + b, 0);
    result.numeric = {
      validCount: nums.length,
      missingOrFailedCount: missingOrFailed,
      meanOverValid: nums.length ? Number((sum / nums.length).toFixed(4)) : null,
      meanIncludingFailuresAsZero: totalRows ? Number((sum / totalRows).toFixed(4)) : null,
      min: sorted[0] ?? null,
      median: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? null
    };
    if (missingOrFailed > 0) {
      result.auditWarnings.push(`列 ${metricCol} 存在 ${missingOrFailed}/${totalRows} 行缺失或失败；严禁静默剔除分母直接汇报均值。`);
    }
  }

  if (passCol && headers.includes(passCol)) {
    const passSet = new Set(passValues.map((x) => String(x).toLowerCase()));
    let passed = 0;
    let failed = 0;
    for (const r of records) {
      if (passSet.has(String(r[passCol]).toLowerCase())) passed++;
      else failed++;
    }
    result.passRate = {
      passed,
      failed,
      denominator: totalRows,
      ratePct: totalRows ? Number(((passed / totalRows) * 100).toFixed(2)) : 0,
      exactFraction: `${passed}/${totalRows}`
    };

    if (baselineCol && headers.includes(baselineCol)) {
      let basePassed = 0;
      for (const r of records) {
        if (passSet.has(String(r[baselineCol]).toLowerCase())) basePassed++;
      }
      const basePct = totalRows ? Number(((basePassed / totalRows) * 100).toFixed(2)) : 0;
      const ppDelta = Number((result.passRate.ratePct - basePct).toFixed(2));
      const relDelta = basePct > 0 ? Number((((result.passRate.ratePct - basePct) / basePct) * 100).toFixed(2)) : null;
      result.comparisonVsBaseline = {
        baselineFraction: `${basePassed}/${totalRows}`,
        baselinePct: basePct,
        percentagePointDelta: ppDelta,
        relativeDeltaPct: relDelta,
        safeStatement: `同组 ${totalRows} 题下，通过率从 ${basePassed}/${totalRows}（${basePct}%）变化为 ${passed}/${totalRows}（${result.passRate.ratePct}%），相差 ${ppDelta} 个百分点。`
      };
    }
  }

  return result;
}

module.exports = { parseCsv, analyzeBenchmarkCsv };
