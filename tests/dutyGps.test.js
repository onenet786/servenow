// Distance on duty: counted from check in to Going Home, never across rest, lunch or personal time.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const { dutyPath, samplePath } = require('../utils/dutyGps');
const hr = require('../routes/hr');

test.beforeEach(() => clearAccountStatusCache());
fs.promises.mkdir = async () => {};
fs.promises.writeFile = async () => {};

const MIN = 60000;
// `km` north of a place in Karachi, `min` minutes after the start
const at = (km, min, accuracy = 10) => ({ latitude: 24.86 + km / 111.195, longitude: 67.0, accuracy, at: min * MIN });
const total = (points, pauses, last = null) => Math.round(dutyPath(last, points, pauses).reduce((sum, p) => sum + p.meters, 0));

test('the way between points is added up', () => {
  assert.equal(total([at(0, 0), at(1, 2), at(2, 4), at(1, 6)]), 3000);
  assert.equal(total([at(1, 2)], [], at(0, 0)), 1000, 'goes on from the last point saved');
  assert.equal(total([at(2, 4), at(0, 0), at(1, 2)]), 2000, 'in time order');
});

test('a still phone, a bad fix, an old point and a GPS jump add nothing', () => {
  const desk = Array.from({ length: 200 }, (_, i) => at((i % 2) * 0.015, i));
  assert.equal(total(desk), 0, '15 m of drift for hours');
  assert.equal(dutyPath(null, desk).length, 1, 'and is not stored either');
  assert.equal(total([at(0, 0), at(3, 5, 900), at(0, 6)]), 0, 'mobile tower guess');
  assert.equal(total([at(0, 0), at(40, 1), at(1, 3)]), 1000, 'jump of 40 km in a minute');
  assert.equal(total([at(5, 1)], [], at(0, 3)), 0, 'older than what is saved');
});

test('rest is left out, and so is the way travelled during it', () => {
  const rest = [{ from: 10 * MIN, to: 40 * MIN }];
  // 1 km on duty, 5 km away for rest, back on duty from there and 2 km more
  assert.equal(total([at(0, 0), at(1, 5), at(3, 15), at(6, 30), at(6, 41), at(8, 46)], rest), 3000);
  assert.equal(total([at(6, 41)], rest, at(1, 5)), 0, 'the first point after rest starts again');
  assert.equal(total([at(9, 60)], [{ from: 50 * MIN, to: Infinity }], at(8, 46)), 0, 'gone home');
});

test('a route link gets at most ten points, with both ends', () => {
  const points = Array.from({ length: 95 }, (_, i) => i);
  const some = samplePath(points);
  assert.equal(some.length, 10);
  assert.deepEqual([some[0], some[9]], [0, 94]);
  assert.deepEqual(samplePath([1, 2]), [1, 2]);
});

// ---------------------------------------------------------------- the routes

const rider = { id: 7, user_type: 'rider', email: 'r@servenow.pk' };
const admin = { id: 1, user_type: 'admin', email: 'admin@servenow.com' };

/** One employee and one day, answered from `day` and `trips`. Remembers the points and kilometres saved. */
function dutyDb(day, trips = []) {
  const saved = { points: [], km: 0, heard: false };
  const { db } = fakeDb((q, p) => {
    const a = activeAccount(q, 'admin');
    if (a) return a;
    if (/FROM employees WHERE (rider_id|user_id)/.test(q)) return [[{ id: 3, name: 'Ali', branch_id: 1, rider_id: 7 }]];
    if (/FROM attendance WHERE id = \? FOR UPDATE/.test(q)) return [[day]];
    if (/FROM attendance WHERE employee_id = \? AND check_in_at IS NOT NULL AND check_out_at IS NULL/.test(q)) return [day && !day.check_out_at ? [day] : []];
    if (/FROM attendance WHERE employee_id = \? AND work_date/.test(q)) return [day ? [day] : []];
    if (/FROM attendance_trips/.test(q)) return [trips];
    if (/^INSERT INTO attendance_gps/.test(q)) { saved.points.push(...p[0]); return [{ affectedRows: 1 }]; }
    if (/^UPDATE attendance SET gps_km/.test(q)) { saved.km += p[0]; saved.heard = /gps_last_at/.test(q); return [{ affectedRows: 1 }]; }
    return undefined;
  });
  return { db, saved };
}
const send = (db, points, user = rider) => request(hr, '/api/hr', db, { method: 'POST', path: '/api/hr/attendance/gps', user, body: { points } });
const point = (km, age) => ({ latitude: 24.86 + km / 111.195, longitude: 67.0, accuracy: 8, age });
const ago = (min) => new Date(Date.now() - min * MIN);
const onDuty = (extra = {}) => ({ id: 5, check_in_at: ago(120), check_out_at: null, check_out_reason: null, gps_km: '4.500', ...extra });

test('points on duty are added to the day', async () => {
  const { db, saved } = dutyDb(onDuty());
  const { status, body } = await send(db, [point(0, 300), point(1, 180), point(2, 60)]);
  assert.equal(status, 200);
  assert.deepEqual(body.gps, { tracking: true, km: 6.5 });
  assert.equal(saved.points.length, 3);
  assert.equal(saved.km, 2);
  assert.ok(saved.heard);
});

test('rest, lunch, personal work and going home stop the phone; bank and delivery do not', async () => {
  for (const [reason, tracking] of [['rest', false], ['lunch', false], ['personal', false], ['home', false], ['reopened', false], ['bank', true], ['market', true], ['delivery', true], ['office', true]]) {
    const { db, saved } = dutyDb(onDuty({ check_out_at: ago(10), check_out_reason: reason }));
    const { body } = await send(db, [point(0, 300), point(3, 60)]);
    assert.equal(body.gps.tracking, tracking, reason);
    assert.equal(saved.km, tracking ? 3 : 0, reason);
  }
});

test('points that arrive late still count up to the moment of leaving', async () => {
  const { db, saved } = dutyDb(onDuty({ check_out_at: ago(5), check_out_reason: 'home' }));
  const { body } = await send(db, [point(0, 900), point(1, 600), point(4, 30)]);
  assert.equal(saved.km, 1);
  assert.deepEqual(body.gps, { tracking: false, km: 5.5 });
});

test('nothing is kept for somebody who has not checked in', async () => {
  const { db, saved } = dutyDb(null);
  const { body } = await send(db, [point(0, 300), point(3, 60)]);
  assert.deepEqual(body.gps, { tracking: false, km: 0 });
  assert.equal(saved.points.length, 0);
  assert.equal((await send(db, 'x')).status, 400);
  assert.equal((await send(db, Array(501).fill(point(0, 1)))).status, 400);
});

test('a delivery ping counts for a rider whose app does not, only on duty', async () => {
  const on = dutyDb(onDuty());
  await hr.addRiderGps(on.db, 7, { latitude: 24.86, longitude: 67, accuracy: 10 });
  assert.equal(on.saved.points.length, 1);
  const resting = dutyDb(onDuty({ check_out_at: ago(5), check_out_reason: 'rest' }));
  await hr.addRiderGps(resting.db, 7, { latitude: 24.86, longitude: 67, accuracy: 10 });
  assert.equal(resting.saved.points.length, 0);
});

test('the distance of others is for HR only', async () => {
  const { db } = dutyDb(onDuty());
  const get = (path, user) => request(hr, '/api/hr', db, { path: `/api/hr${path}`, user });
  assert.equal((await get('/attendance/gps?employee_id=3', rider)).status, 403);
  assert.equal((await get('/attendance/5/route', rider)).status, 403);
  assert.equal((await get('/attendance/gps?employee_id=99', admin)).status, 404);
});
