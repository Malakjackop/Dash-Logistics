import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import {
  summarize, filterOrders, reportDay, weeklyWindow, compareSummaries,
  buildHourly, buildWeeklyDaily
} from '../analytics.js';

const seedPath = new URL('../data/orders.ndjson.gz', import.meta.url);
const lines = zlib.gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 800 * 1024 * 1024 }).toString('utf8').trim().split('\n');
const orders = lines.map((line) => JSON.parse(line));
assert.equal(orders.length, 213920, 'initial sanitized seed order count');

const week = weeklyWindow(orders, '2026-11-12', '2026-11-18');
const s = summarize(week, { Panda: 40, Danube: 40, Othaim: 40 });
assert.equal(week.length, 18466, 'weekly reference total');
assert.equal(s.total, 18466);
assert.equal(s.delivered, 17737);
assert.ok(Math.abs(s.avgTrip - 35.78090545188035) < 1e-9);
assert.ok(Math.abs(s.onTimeRate - 0.6636409764898236) < 1e-9);
assert.equal(s.dominoOrders, 2806);
assert.equal(s.dominoRejected, 117);
assert.equal(s.drivers, 1118);

// Operational day is 07:00 inclusive to 04:00 next day exclusive.
assert.equal(reportDay({ date: '2026-11-13', minute: 3 * 60 + 59 }), '2026-11-12');
assert.equal(reportDay({ date: '2026-11-13', minute: 4 * 60 }), null);
assert.equal(reportDay({ date: '2026-11-13', minute: 6 * 60 + 59 }), null);
assert.equal(reportDay({ date: '2026-11-13', minute: 7 * 60 }), '2026-11-13');
assert.deepEqual(buildWeeklyDaily(week, '2026-11-12', '2026-11-18').map((x) => x.date), [
  '2026-11-12','2026-11-13','2026-11-14','2026-11-15','2026-11-16','2026-11-17','2026-11-18'
]);

// Creation time is the only order-membership filter; delivery stage may be later.
const testRows = [
  { id: 'A', date: '2026-11-20', time: '14:30:00', minute: 870, status: 'delivered', dur: { trip_duration: 90 }, milestones: { delivered: '2026-11-20T16:00:00' } },
  { id: 'B', date: '2026-11-20', time: '12:30:00', minute: 750, status: 'delivered', dur: { trip_duration: 90 }, milestones: { delivered: '2026-11-20T14:00:00' } },
];
const selected = filterOrders(testRows, { from: '2026-11-20', to: '2026-11-20', hourFrom: 13, hourTo: 15 });
assert.deepEqual(selected.map((x) => x.id), ['A']);
assert.equal(buildHourly(selected)[14].orders, 1);

// Compare rates in percentage points, and treat slower delivery as deterioration.
const a = summarize([{ status: 'delivered', brand: 'Default', dur: { trip_duration: 20, at_pickup_duration: 2 } }, { status: 'cancelled', brand: 'Default', dur: {} }]);
const b = summarize([{ status: 'delivered', brand: 'Default', dur: { trip_duration: 40, at_pickup_duration: 2 } }, { status: 'delivered', brand: 'Default', dur: { trip_duration: 40, at_pickup_duration: 2 } }]);
const comparison = compareSummaries(a, b);
const time = comparison.find((x) => x.key === 'avgTrip');
const cancellation = comparison.find((x) => x.key === 'cancelRate');
assert.equal(time.impact, 'bad');
assert.equal(time.delta, 20);
assert.ok(cancellation.percentagePointDelta < 0);
assert.equal(cancellation.impact, 'good');

console.log(JSON.stringify({
  seedOrders: orders.length,
  weeklyOrders: s.total,
  delivered: s.delivered,
  averageTripMinutes: s.avgTrip,
  onTimeRate: s.onTimeRate,
  weeklyDominoOrders: s.dominoOrders,
  weeklyDominoRejected: s.dominoRejected,
  tests: 'passed'
}, null, 2));
