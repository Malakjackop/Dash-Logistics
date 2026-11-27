import { canonicalBrand, deriveCompany, branchCityInfo } from './analytics.js';

const DURATION_KEYS = [
  'unassigned_duration', 'to_pickup_duration', 'at_pickup_duration',
  'picked_up_duration', 'in_delivery_duration', 'at_delivery_duration', 'trip_duration',
];
const ALIASES = {
  ext_id: ['ext_id', 'extid', 'external_id', 'externalid'],
  order_id: ['order_id', 'orderid', 'id'],
  merchant: ['merchant', 'brand', 'restaurant', 'restaurant_name'],
  third_party_logistics: ['third_party_logistics', 'delivery_company', 'provider', 'logistics_provider'],
  status: ['status', 'order_status'],
  pickup_name: ['pickup_name', 'branch', 'branch_name', 'pickup'],
  driver: ['driver', 'driver_name', 'rider'],
  createdAtDate: ['createdatdate', 'created_at_date', 'created_date', 'order_date'],
  createdAtTime: ['createdattime', 'created_at_time', 'created_time', 'order_time'],
};

function normalizeHeader(v) { return String(v ?? '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s-]+/g, '_'); }
function pick(headers, aliases) {
  const set = new Set(aliases);
  return headers.find((h) => set.has(normalizeHeader(h))) || '';
}
function parseDate(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? '' : t.toISOString().slice(0, 10);
}
function parseTime(value) {
  const s = String(value ?? '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return { time: '', minute: null };
  const hh = Math.min(23, Number(m[1]));
  const mm = Math.min(59, Number(m[2]));
  const ss = Math.min(59, Number(m[3] || 0));
  return { time: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`, minute: hh * 60 + mm };
}
function parseNumber(value) {
  const s = String(value ?? '').trim().replace(/,/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null;
}
function normalize(value) { return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' '); }
function resolveBranch(branchMap, brand, raw) {
  return branchCityInfo(branchMap, brand, raw) || null;
}

function makeMapper(headers) {
  const map = {};
  for (const [key, aliases] of Object.entries(ALIASES)) map[key] = pick(headers, aliases);
  for (const key of DURATION_KEYS) map[key] = pick(headers, [key]);
  return map;
}

function cleanRow(raw, map, branchMap, fileName) {
  const get = (k) => map[k] ? raw[map[k]] : '';
  const extId = String(get('ext_id') ?? '').trim();
  const orderId = String(get('order_id') ?? '').trim();
  if (!extId && !orderId) return null;
  const date = parseDate(get('createdAtDate'));
  const parsedTime = parseTime(get('createdAtTime'));
  const brand = canonicalBrand(get('merchant'));
  const rawBranch = String(get('pickup_name') ?? '').trim();
  const branchRecord = resolveBranch(branchMap, brand, rawBranch);
  const driver = String(get('driver') ?? '').trim();
  const provider = String(get('third_party_logistics') ?? '').trim();
  const dur = {};
  for (const key of DURATION_KEYS) dur[key] = parseNumber(get(key));
  return {
    id: extId ? `E:${extId}` : `O:${orderId}`,
    extId, orderId, date, time: parsedTime.time, minute: parsedTime.minute,
    status: String(get('status') ?? '').trim().toLowerCase(),
    brand, company: deriveCompany(driver, provider), provider,
    branch: branchRecord?.branch || rawBranch,
    branchRaw: rawBranch,
    city: branchRecord?.city || '',
    regionCode: branchRecord?.regionCode || '',
    region: branchRecord?.region || '',
    driver, dur, sourceFile: fileName, isDemo: false,
  };
}

async function parseFile(file, branchMap, hooks) {
  const decoder = new TextDecoder('utf-8');
  const reader = file.stream().getReader();
  let inQuotes = false;
  let quotePending = false;
  let field = '';
  let row = [];
  let headers = null;
  let mapper = null;
  let rowsRead = 0;
  let accepted = 0;
  let skipped = 0;
  let batch = [];
  let bytesRead = 0;
  let previewHeadersSent = false;

  const flushRow = () => {
    row.push(field);
    field = '';
    if (!headers) {
      headers = row.map((x) => String(x ?? '').replace(/^\uFEFF/, '').trim());
      mapper = makeMapper(headers);
      hooks({ type: 'headers', fileName: file.name, headers, mapping: mapper });
      previewHeadersSent = true;
    } else if (row.some((x) => String(x).trim() !== '')) {
      rowsRead++;
      const raw = {};
      for (let i = 0; i < headers.length; i++) raw[headers[i]] = row[i] ?? '';
      const clean = cleanRow(raw, mapper, branchMap, file.name);
      if (clean && clean.date && clean.time) { batch.push(clean); accepted++; }
      else skipped++;
      if (batch.length >= 700) {
        hooks({ type: 'batch', fileName: file.name, records: batch });
        batch = [];
      }
    }
    row = [];
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    const chunk = decoder.decode(value, { stream: true });
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (quotePending) {
        if (ch === '"') { field += '"'; quotePending = false; continue; }
        inQuotes = false;
        quotePending = false;
      }
      if (inQuotes) {
        if (ch === '"') quotePending = true;
        else field += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field); field = '';
      } else if (ch === '\n') {
        flushRow();
      } else if (ch !== '\r') {
        field += ch;
      }
    }
    hooks({ type: 'fileProgress', fileName: file.name, bytesRead, fileSize: file.size });
  }
  const tail = decoder.decode();
  if (tail) {
    for (const ch of tail) {
      if (quotePending) { inQuotes = false; quotePending = false; }
      if (inQuotes) { if (ch === '"') quotePending = true; else field += ch; }
      else if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') flushRow();
      else if (ch !== '\r') field += ch;
    }
  }
  if (quotePending) { inQuotes = false; quotePending = false; }
  if (field.length || row.length) flushRow();
  if (batch.length) hooks({ type: 'batch', fileName: file.name, records: batch });
  if (!previewHeadersSent) hooks({ type: 'headers', fileName: file.name, headers: [], mapping: {} });
  return { fileName: file.name, rowsRead, accepted, skipped, bytesRead };
}

self.onmessage = async (event) => {
  const { type, files, branchMap } = event.data || {};
  if (type !== 'parse') return;
  try {
    let totalBytes = files.reduce((n, file) => n + file.size, 0);
    self.postMessage({ type: 'start', files: files.length, totalBytes });
    const summaries = [];
    for (const file of files) {
      const result = await parseFile(file, branchMap || [], (message) => self.postMessage(message));
      summaries.push(result);
      self.postMessage({ type: 'fileComplete', ...result });
    }
    self.postMessage({ type: 'complete', summaries });
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
