export const SLA_BY_BRAND = Object.freeze({
  'Panda': 40,
  'Danube': 40,
  'Othaim': 40,
});

export const DURATION_LABELS = Object.freeze({
  unassigned_duration: 'Unassigned',
  to_pickup_duration: 'To pickup',
  at_pickup_duration: 'At pickup / branch wait',
  picked_up_duration: 'Pickup handoff',
  in_delivery_duration: 'In delivery',
  at_delivery_duration: 'At delivery',
  trip_duration: 'Total delivery time',
});

const MINUTES = 60;
const DAY = 24 * 60;
const norm = (v) => String(v ?? '').trim().toLocaleLowerCase();

// Date-only arithmetic must not depend on the browser's timezone.
function shiftDate(date, days) {
  const [year, month, day] = String(date).split('-').map(Number);
  if (!year || !month || !day) return null;
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function canonicalBrand(value) {
  const raw = String(value ?? '').trim();
  if (raw.toLowerCase() === 'nashxpanda') return 'Panda';
  if (raw.toLowerCase() === 'nashxdominos') return "Domino's Pizza";
  return raw;
}

export function deriveCompany(driver, provider) {
  const name = String(driver ?? '').trim();
  if (!name) return '';
  const match = name.match(/^([A-Za-z]+)-/);
  if (match) return match[1].toUpperCase().startsWith('C') ? 'Captain Hub' : match[1].toUpperCase();
  return String(provider ?? '').trim() || 'Unmapped';
}

export function brandSla(brand, rules = {}) {
  const name = canonicalBrand(brand);
  return Number.isFinite(Number(rules?.[name])) ? Number(rules[name]) : SLA_BY_BRAND[name] ?? 30;
}

export function reportDay(order) {
  if (!order?.date || !Number.isFinite(order.minute)) return null;
  // Weekly-report business day: 07:00 inclusive to 04:00 next day exclusive.
  if (order.minute >= 4 * MINUTES && order.minute < 7 * MINUTES) return null;
  if (order.minute < 4 * MINUTES) {
    return shiftDate(order.date, -1);
  }
  return order.date;
}

export function filterOrders(orders, filters = {}) {
  const from = filters.from || '';
  const to = filters.to || '';
  const hourFrom = Number.isFinite(+filters.hourFrom) ? +filters.hourFrom : 0;
  const hourTo = Number.isFinite(+filters.hourTo) ? +filters.hourTo : 24;
  const minMinute = Math.max(0, Math.min(DAY, hourFrom * MINUTES));
  const maxMinute = Math.max(minMinute, Math.min(DAY, hourTo * MINUTES));
  const brand = filters.brand || '';
  const company = filters.company || '';
  const branch = filters.branch || '';
  const driver = filters.driver || '';
  const status = filters.status || '';
  const matches = (value, selected) => !selected || (Array.isArray(selected) ? !selected.length || selected.includes(value) : value === selected);
  return orders.filter((o) => {
    if (!o.date || !Number.isFinite(o.minute)) return false;
    if (from && o.date < from) return false;
    if (to && o.date > to) return false;
    // This is intentionally based on createdAtDate + createdAtTime, not stage timestamps.
    if (o.minute < minMinute || o.minute >= maxMinute) return false;
    if (!matches(o.brand, brand)) return false;
    if (!matches(o.company, company)) return false;
    if (!matches(o.branch, branch)) return false;
    if (!matches(o.driver, driver)) return false;
    if (!matches(o.status, status)) return false;
    return true;
  });
}

export function average(values) {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0);
  if (!v.length) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function percentile(values, p = 0.9) {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const index = Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1));
  return v[index];
}

export function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function getDur(o, key) {
  const v = o?.dur?.[key];
  return Number.isFinite(v) && v >= 0 ? v : null;
}
function avgDuration(rows, key) { return average(rows.map((o) => getDur(o, key))); }
function timeArray(rows, key) { return rows.map((o) => getDur(o, key)).filter((x) => x !== null); }
function uniqueCount(rows, key) { return new Set(rows.map((o) => o[key]).filter(Boolean)).size; }
function countStatus(rows, values) { return rows.filter((o) => values.includes(norm(o.status))).length; }

export function summarize(rows, slaRules = {}) {
  const total = rows.length;
  const deliveredRows = rows.filter((o) => norm(o.status) === 'delivered');
  const cancelled = countStatus(rows, ['cancelled', 'canceled', 'provider_cancelled']);
  const rejected = countStatus(rows, ['rejected']);
  const returned = countStatus(rows, ['returned']);
  const partial = countStatus(rows, ['partial-delivered', 'partially_delivered', 'partial delivered']);
  const transferred = countStatus(rows, ['transferred', 'transfer', 'transferred_out', 'transferred-out']);
  const tripValues = timeArray(deliveredRows, 'trip_duration');
  const waitValues = timeArray(deliveredRows, 'at_pickup_duration');
  const avgTrip = average(tripValues);
  const avgWait = average(waitValues);
  const avgByStage = {};
  for (const key of Object.keys(DURATION_LABELS)) avgByStage[key] = avgDuration(deliveredRows, key);

  let onTime = 0;
  let onTimeExWait = 0;
  let lateOnlyBecauseWait = 0;
  let withSla = 0;
  let uniform30 = 0;
  let late = 0;
  for (const o of deliveredRows) {
    const trip = getDur(o, 'trip_duration');
    if (trip === null) continue;
    const sla = brandSla(o.brand, slaRules);
    withSla++;
    if (trip <= sla) onTime++;
    else late++;
    if (trip <= 30) uniform30++;
    const wait = getDur(o, 'at_pickup_duration');
    if (wait !== null) {
      if (trip - wait <= sla) onTimeExWait++;
      if (trip > sla && trip - wait <= sla) lateOnlyBecauseWait++;
    }
  }

  const brandOrders = rows.filter((o) => /domino/i.test(o.brand || ''));
  const dominoRejected = brandOrders.filter((o) => norm(o.status) === 'rejected').length;
  return {
    total, delivered: deliveredRows.length, cancelled, rejected, returned, partial, transferred,
    deliveredRate: rate(deliveredRows.length, total), cancelRate: rate(cancelled, total),
    rejectionRate: rate(rejected, total),
    avgTrip, avgDeliveryTime: avgTrip, medianTrip: median(tripValues), p90Trip: percentile(tripValues, .9),
    avgWait, medianWait: median(waitValues), p90Wait: percentile(waitValues, .9),
    avgTimeExWait: avgTrip !== null && avgWait !== null ? avgTrip - avgWait : null,
    waitingShare: avgTrip > 0 && avgWait !== null ? avgWait / avgTrip : null,
    avgByStage,
    onTimeRate: rate(onTime, withSla), lateRate: rate(late, withSla), uniform30Rate: rate(uniform30, withSla),
    onTimeExWaitRate: rate(onTimeExWait, deliveredRows.length),
    lateOnlyBecauseWait, lateOnlyBecauseWaitRate: rate(lateOnlyBecauseWait, deliveredRows.length),
    dominoOrders: brandOrders.length, dominoRejected, dominoRejectionRate: rate(dominoRejected, brandOrders.length),
    drivers: uniqueCount(rows, 'driver'), brands: uniqueCount(rows, 'brand'), companies: uniqueCount(rows, 'company'), branches: uniqueCount(rows, 'branch'),
    statusCounts: Object.fromEntries([...new Set(rows.map((o) => norm(o.status)).filter(Boolean))].sort().map((s) => [s, rows.filter((o) => norm(o.status) === s).length])),
  };
}

export function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (key === null || key === undefined || key === '') continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

export function aggregateBy(rows, keyFn, labelFn = (x) => x) {
  return [...groupBy(rows, keyFn)].map(([key, values]) => ({ key, label: labelFn(key, values), ...summarize(values), rows: values }))
    .sort((a, b) => b.total - a.total || String(a.label).localeCompare(String(b.label)));
}

export function buildDailyTrend(rows) {
  const map = groupBy(rows, (o) => o.date);
  return [...map].sort(([a], [b]) => a.localeCompare(b)).map(([date, values]) => ({ date, ...summarize(values) }));
}

export function buildHourly(rows) {
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0, delivered: 0, durations: [] }));
  for (const o of rows) {
    if (!Number.isFinite(o.minute)) continue;
    const h = Math.floor(o.minute / MINUTES);
    const bucket = hours[h];
    bucket.orders++;
    if (norm(o.status) === 'delivered') {
      bucket.delivered++;
      const t = getDur(o, 'trip_duration');
      if (t !== null) bucket.durations.push(t);
    }
  }
  return hours.map((x) => ({ ...x, avgDelivery: average(x.durations) }));
}

export function buildArrivalHourly(rows) {
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, arrivals: 0, trips: [] }));
  for (const o of rows) {
    if (String(o.status || '').toLowerCase() !== 'delivered') continue;
    const stamp = o?.milestones?.delivered;
    if (!stamp) continue;
    const d = new Date(stamp);
    if (Number.isNaN(d.getTime())) continue;
    const bucket = hours[d.getHours()];
    bucket.arrivals++;
    const trip = getDur(o, 'trip_duration');
    if (trip !== null) bucket.trips.push(trip);
  }
  return hours.map((x) => ({ ...x, avgTrip: average(x.trips) }));
}

export function compareSummaries(a, b) {
  const metrics = [
    ['Total orders', 'total', 'count', false],
    ['Delivered orders', 'delivered', 'count', false],
    ['Delivered rate', 'deliveredRate', 'rate', true],
    ['Cancelled orders', 'cancelled', 'count', false],
    ['Cancellation rate', 'cancelRate', 'rate', false],
    ['Rejected orders', 'rejected', 'count', false],
    ['Rejection rate', 'rejectionRate', 'rate', false],
    ['Transferred orders', 'transferred', 'count', false],
    ['Average delivery time', 'avgTrip', 'minutes', false],
    ['Median delivery time', 'medianTrip', 'minutes', false],
    ['P90 delivery time', 'p90Trip', 'minutes', false],
    ['Average trip duration', 'avgTrip', 'minutes', false],
    ['Average to pickup time', 'to_pickup_duration', 'stage', false],
    ['Average at pickup / wait', 'at_pickup_duration', 'stage', false],
    ['Average in delivery time', 'in_delivery_duration', 'stage', false],
    ['Average at delivery time', 'at_delivery_duration', 'stage', false],
    ['Average unassigned time', 'unassigned_duration', 'stage', false],
    ['Service efficiency (on-time SLA)', 'onTimeRate', 'rate', true],
    ['Late rate', 'lateRate', 'rate', false],
    ['Uniform 30-minute delivery rate', 'uniform30Rate', 'rate', true],
    ['Average time excluding branch wait', 'avgTimeExWait', 'minutes', false],
    ['Branch wait share of trip', 'waitingShare', 'rate', false],
    ['Unique drivers', 'drivers', 'count', false],
  ];
  return metrics.map(([label, key, type, higherBetter]) => {
    const get = (s) => type === 'stage' ? s.avgByStage?.[key] ?? null : s[key] ?? null;
    const av = get(a); const bv = get(b);
    const delta = av === null || bv === null ? null : bv - av;
    const rel = av === null || bv === null || av === 0 ? null : delta / Math.abs(av);
    const isRate = type === 'rate';
    const better = delta === null || Math.abs(delta) < 1e-10 ? 'neutral' : ((delta > 0) === higherBetter ? 'good' : 'bad');
    return { label, key, type: isRate ? 'rate' : type === 'stage' ? 'minutes' : type, a: av, b: bv, delta, relative: rel, percentagePointDelta: isRate && delta !== null ? delta * 100 : null, impact: better };
  });
}

export function weeklyWindow(rows, from = '2026-11-12', to = '2026-11-18') {
  const start = `${from}T07:00`;
  const end = `${shiftDate(to, 1)}T04:00`;
  return rows.filter((o) => {
    if (!o.date || !Number.isFinite(o.minute)) return false;
    const ts = `${o.date}T${String(o.time || '00:00:00').slice(0, 5)}`;
    return ts >= start && ts < end;
  });
}

export function buildWeeklyDaily(rows, from, to) {
  const byDay = groupBy(rows, reportDay);
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  const result = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const date = d.toISOString().slice(0, 10);
    const dayRows = byDay.get(date) || [];
    const s = summarize(dayRows);
    result.push({ date, ...s });
  }
  return result;
}

export function buildCompanyDailyDrivers(rows, from, to) {
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  const days = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) days.push(d.toISOString().slice(0, 10));
  const byDayCompany = groupBy(rows, (o) => {
    const day = reportDay(o);
    return day && o.company ? `${day}||${o.company}` : null;
  });
  const companies = [...new Set(rows.map((o) => o.company).filter(Boolean))].sort();
  return companies.map((company) => {
    const values = days.map((date) => {
      const found = byDayCompany.get(`${date}||${company}`) || [];
      return { date, drivers: uniqueCount(found, 'driver'), orders: found.length };
    });
    return { company, values, avgDrivers: average(values.map((x) => x.drivers)), maxDrivers: Math.max(0, ...values.map((x) => x.drivers)), minDrivers: values.length ? Math.min(...values.map((x) => x.drivers)) : 0 };
  }).sort((a, b) => b.maxDrivers - a.maxDrivers || a.company.localeCompare(b.company));
}

export function branchCityInfo(branchMap, brand, branchRaw) {
  const canonical = canonicalBrand(brand);
  const raw = String(branchRaw ?? '').trim();
  const exact = branchMap.find((b) => norm(b.brand) === norm(canonical) && norm(b.branch) === norm(raw));
  if (exact) return exact;
  const code = raw.match(/\b(\d{5})\b/)?.[1];
  return code ? branchMap.find((b) => norm(b.brand) === norm(canonical) && String(b.branch).includes(code)) || null : null;
}
