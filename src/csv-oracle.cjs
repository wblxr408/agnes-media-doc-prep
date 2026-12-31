'use strict';

function csvError(message, row, col) {
  const err = new Error(`${message} (row ${row}, col ${col})`);
  err.row = row;
  err.col = col;
  return err;
}

/**
 * RFC-4180 compliant quote-aware CSV/TSV parser supporting multiline quoted fields,
 * escaped quotes, BOM, CRLF/LF preservation inside quotes, empty records vs blank lines,
 * and strict syntax error reporting with 1-based row/col.
 */
function parseCsv(text, delimiter = ',') {
  if (typeof delimiter !== 'string' || delimiter.length !== 1 || delimiter === '"' || delimiter === '\r' || delimiter === '\n') {
    throw new Error('无效 CSV 分隔符：必须是单个非引号/非换行字符');
  }

  let src = Buffer.isBuffer(text) ? text.toString('utf8') : String(text || '');
  if (src.startsWith('\uFEFF')) src = src.slice(1);
  if (src.length === 0) return { headers: [], records: [] };

  const START = 0;
  const UNQUOTED = 1;
  const QUOTED = 2;
  const AFTER_QUOTE = 3;

  const rows = [];
  let currentRow = [];
  let field = '';
  let state = START;
  let row = 1;
  let col = 1;
  let quoteStartRow = 1;
  let quoteStartCol = 1;

  const flushRow = () => {
    const isBlankLine =
      currentRow.length === 1 &&
      !currentRow[0].quoted &&
      currentRow[0].value.trim() === '';
    if (!isBlankLine && currentRow.length > 0) {
      rows.push(currentRow);
    }
    currentRow = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (state === START) {
      if (ch === '"') {
        quoteStartRow = row;
        quoteStartCol = col;
        state = QUOTED;
        col++;
      } else if (ch === delimiter) {
        currentRow.push({ value: '', quoted: false });
        col++;
      } else if (ch === '\r') {
        if (src[i + 1] === '\n') i++;
        currentRow.push({ value: '', quoted: false });
        flushRow();
        row++;
        col = 1;
      } else if (ch === '\n') {
        currentRow.push({ value: '', quoted: false });
        flushRow();
        row++;
        col = 1;
      } else {
        field = ch;
        state = UNQUOTED;
        col++;
      }
    } else if (state === UNQUOTED) {
      if (ch === delimiter) {
        currentRow.push({ value: field, quoted: false });
        field = '';
        state = START;
        col++;
      } else if (ch === '\r') {
        if (src[i + 1] === '\n') i++;
        currentRow.push({ value: field, quoted: false });
        field = '';
        flushRow();
        state = START;
        row++;
        col = 1;
      } else if (ch === '\n') {
        currentRow.push({ value: field, quoted: false });
        field = '';
        flushRow();
        state = START;
        row++;
        col = 1;
      } else if (ch === '"') {
        throw csvError('Malformed CSV: unexpected quote inside unquoted field', row, col);
      } else {
        field += ch;
        col++;
      }
    } else if (state === QUOTED) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
          col += 2;
        } else {
          state = AFTER_QUOTE;
          col++;
        }
      } else if (ch === '\r') {
        if (src[i + 1] === '\n') {
          field += '\r\n';
          i++;
        } else {
          field += '\r';
        }
        row++;
        col = 1;
      } else if (ch === '\n') {
        field += '\n';
        row++;
        col = 1;
      } else {
        field += ch;
        col++;
      }
    } else if (state === AFTER_QUOTE) {
      if (ch === delimiter) {
        currentRow.push({ value: field, quoted: true });
        field = '';
        state = START;
        col++;
      } else if (ch === '\r') {
        if (src[i + 1] === '\n') i++;
        currentRow.push({ value: field, quoted: true });
        field = '';
        flushRow();
        state = START;
        row++;
        col = 1;
      } else if (ch === '\n') {
        currentRow.push({ value: field, quoted: true });
        field = '';
        flushRow();
        state = START;
        row++;
        col = 1;
      } else {
        throw csvError(
          `Malformed CSV: unexpected character ${JSON.stringify(ch)} after closing quote`,
          row,
          col
        );
      }
    }
  }

  if (state === QUOTED) {
    throw csvError('Malformed CSV: unterminated quoted field', quoteStartRow, quoteStartCol);
  }
  if (state === AFTER_QUOTE) {
    currentRow.push({ value: field, quoted: true });
    flushRow();
  } else if (state === UNQUOTED) {
    currentRow.push({ value: field, quoted: false });
    flushRow();
  } else if (state === START && currentRow.length > 0) {
    currentRow.push({ value: '', quoted: false });
    flushRow();
  }

  if (!rows.length) return { headers: [], records: [] };

  const headers = rows[0].map((cell) => (cell.quoted ? cell.value : cell.value.trim()));
  const headerPositions = new Map();
  for (let idx = 0; idx < headers.length; idx++) {
    const h = headers[idx];
    let positions = headerPositions.get(h);
    if (!positions) {
      positions = [];
      headerPositions.set(h, positions);
    }
    positions.push(idx);
  }
  const duplicates = [];
  for (const [name, indices] of headerPositions.entries()) {
    if (indices.length > 1) {
      duplicates.push({ name, indices, columns: indices.map((i) => i + 1) });
    }
  }
  if (duplicates.length > 0) {
    const desc = duplicates
      .map((d) => `${JSON.stringify(d.name)} (indices [${d.indices.join(', ')}], columns [${d.columns.join(', ')}])`)
      .join('; ');
    const err = new Error(`CSV_DUPLICATE_HEADER: 检测到重复规范化表头列，禁止后列静默覆盖前列: ${desc}`);
    err.code = 'CSV_DUPLICATE_HEADER';
    err.duplicates = duplicates;
    err.headers = headers;
    throw err;
  }

  const records = rows.slice(1).map((cols) =>
    Object.fromEntries(
      headers.map((h, idx) => {
        const cell = cols[idx];
        const val = cell ? (cell.quoted ? cell.value : cell.value.trim()) : '';
        return [h, val];
      })
    )
  );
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

  const requestedColumns = [
    ['metricCol', metricCol],
    ['passCol', passCol],
    ['baselineCol', baselineCol]
  ];
  const missingColumns = [];
  for (const [paramName, colName] of requestedColumns) {
    if (colName === undefined || colName === null || colName === '') continue;
    if (typeof colName !== 'string' || !headers.includes(colName)) {
      missingColumns.push({ paramName, colName: String(colName) });
    }
  }
  if (missingColumns.length > 0) {
    const missingDesc = missingColumns.map((m) => `${m.paramName}="${m.colName}"`).join(', ');
    const availableDesc = headers.length > 0 ? headers.join(', ') : '(无可用表头)';
    const err = new Error(`CSV 缺少指定列: ${missingDesc}。可用表头: ${availableDesc}`);
    err.code = 'CSV_COLUMN_NOT_FOUND';
    err.missingColumns = missingColumns;
    err.availableHeaders = headers;
    throw err;
  }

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

  if (totalRows === 0) {
    result.auditWarnings.push(
      headers.length > 0
        ? 'EMPTY_CSV_DATA: CSV 仅包含表头，数据行数为 0（分母为 0），已跳过比率与差值计算（返回 null）。'
        : 'EMPTY_CSV_DATA: CSV 内容为空，数据行数为 0（分母为 0）。'
    );
  }

  const hasPassCol = Boolean(passCol);
  const passSet = hasPassCol ? new Set(passValues.map((x) => String(x).trim().toLowerCase())) : null;
  const rowPassFlags = records.map((r) =>
    hasPassCol ? passSet.has(String(r[passCol] ?? '').trim().toLowerCase()) : true
  );

  if (metricCol && headers.includes(metricCol)) {
    const nums = [];
    let failedCount = 0;
    let invalidNumericCount = 0;
    let missingOrFailed = 0;

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const isPass = rowPassFlags[i];
      const rawMetric = String(r[metricCol] ?? '').trim();
      const v = rawMetric !== '' ? Number(rawMetric) : NaN;
      const isValidNum = rawMetric !== '' && Number.isFinite(v);

      if (!isPass) failedCount++;
      if (!isValidNum) invalidNumericCount++;

      if (isPass && isValidNum) {
        nums.push(v);
      } else {
        missingOrFailed++;
      }
    }

    const sorted = [...nums].sort((a, b) => a - b);
    const sum = nums.reduce((a, b) => a + b, 0);
    result.numeric = {
      validCount: nums.length,
      failedCount,
      invalidNumericCount,
      missingOrFailedCount: missingOrFailed,
      meanOverValid: nums.length ? Number((sum / nums.length).toFixed(4)) : null,
      meanIncludingFailuresAsZero: totalRows ? Number((sum / totalRows).toFixed(4)) : null,
      min: sorted[0] ?? null,
      median: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? null
    };
    if (missingOrFailed > 0) {
      const parts = [];
      if (failedCount > 0) parts.push(`失败 ${failedCount} 行`);
      if (invalidNumericCount > 0) parts.push(`数值缺失/无效 ${invalidNumericCount} 行`);
      const breakdown = parts.length ? `（${parts.join('，')}）` : '';
      result.auditWarnings.push(
        `列 ${metricCol} 存在 ${missingOrFailed}/${totalRows} 行缺失或失败${breakdown}；严禁静默剔除分母直接汇报均值。`
      );
    }
  }

  if (hasPassCol) {
    let passed = 0;
    let failed = 0;
    for (const isPass of rowPassFlags) {
      if (isPass) passed++;
      else failed++;
    }
    const ratePct = totalRows > 0 ? Number(((passed / totalRows) * 100).toFixed(2)) : null;
    result.passRate = {
      passed,
      failed,
      denominator: totalRows,
      ratePct,
      exactFraction: `${passed}/${totalRows}`
    };

    if (baselineCol && headers.includes(baselineCol)) {
      let basePassed = 0;
      for (const r of records) {
        if (passSet.has(String(r[baselineCol] ?? '').trim().toLowerCase())) basePassed++;
      }
      const basePct = totalRows > 0 ? Number(((basePassed / totalRows) * 100).toFixed(2)) : null;
      const ppDelta = totalRows > 0 ? Number((((passed - basePassed) / totalRows) * 100).toFixed(2)) || 0 : null;
      const relDelta = totalRows > 0 && basePassed > 0
        ? Number((((passed - basePassed) / basePassed) * 100).toFixed(2)) || 0
        : null;
      result.comparisonVsBaseline = {
        baselineFraction: `${basePassed}/${totalRows}`,
        baselinePct: basePct,
        percentagePointDelta: ppDelta,
        relativeDeltaPct: relDelta,
        safeStatement: totalRows > 0
          ? `同组 ${totalRows} 题下，通过率从 ${basePassed}/${totalRows}（${basePct}%）变化为 ${passed}/${totalRows}（${ratePct}%），相差 ${ppDelta} 个百分点。`
          : 'CSV 仅包含表头（0 行数据），分母为 0，无法计算通过率及相对基线差值。'
      };
    }
  }

  return result;
}

module.exports = { parseCsv, analyzeBenchmarkCsv };
