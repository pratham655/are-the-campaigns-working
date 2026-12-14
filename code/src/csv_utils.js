export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch !== '\r') {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) {
      obj[header[i]] = r[i] ?? '';
    }
    return obj;
  });
}

export function escapeCSVField(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export const OUTPUT_COLUMNS = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
];

export function formatOutputRow(record) {
  const vals = [
    record.case_id,
    JSON.stringify(record.allocations_json ?? []),
    String(record.unallocated_budget_usd),
    JSON.stringify(record.decision_metrics_json ?? []),
    JSON.stringify(record.creative_recommendations_json ?? []),
    JSON.stringify(record.comparisons_json ?? []),
    JSON.stringify(record.evidence_refs_json ?? []),
    String(record.rationale ?? '').replace(/\r?\n+/g, ' ').trim(),
  ];
  return vals.map(escapeCSVField).join(',');
}
