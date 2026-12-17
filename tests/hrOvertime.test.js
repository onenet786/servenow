// Rest is not work, a 15 hour shift can ask for 12, and overtime starts 30 minutes past the shift end.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const hr = require('../routes/hr');

test.beforeEach(() => clearAccountStatusCache());
// Test files run side by side and share the photo folder, so these tests write no photos at all.
fs.promises.mkdir = async () => {};
fs.promises.writeFile = async () => {};

const admin = { id: 1, user_type: 'admin', email: 'admin@servenow.com' };
const staff = { id: 3, user_type: 'standard_user', email: 's@servenow.pk' };
const at = (text) => new Date(`${text}:00+05:00`); // Karachi time
// 9 am to midnight, 12 hours of work, 3 of rest
const LONG = { shift_start: '09:00:00', shift_end: '00:00:00', shift_work_minutes: 720, shift_overtime_after: 30 };
const row = (checkIn, extra = {}) => ({ id: 5, check_in_at: at(checkIn), ...LONG, ...extra });
const trip = (reason, out, back) => ({ reason, out_at: at(out), back_at: at(back) });
const jpeg = () => `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]).toString('base64')}`;

test('the shift ends at a real time, whenever the person came in', () => {
  const ends = (checkIn, extra) => hr.shiftEndsAt(row(checkIn, extra)).toISOString();
  const midnight = at('2026-12-18T00:00').toISOString();
  assert.equal(ends('2026-12-17T09:00'), midnight);
  assert.equal(ends('2026-12-17T08:30'), midnight, 'early');
  assert.equal(ends('2026-12-17T22:30'), midnight, '13 hours late is still this shift');
  const night = { shift_start: '22:00:00', shift_end: '06:00:00' };
  assert.equal(ends('2026-12-18T00:30', night), at('2026-12-18T06:00').toISOString(), 'came in after midnight');
  const day = { shift_start: '09:00:00', shift_end: '17:00:00' };
  assert.equal(ends('2026-12-17T18:00', day), at('2026-12-17T17:00').toISOString(), 'came in after the shift');
  assert.equal(hr.shiftEndsAt({ check_in_at: at('2026-12-17T09:00') }), null, 'no shift');
});

test('rest and lunch are not work, bank and delivery are', () => {
  const trips = [
    trip('rest', '2026-12-17T14:00', '2026-12-17T16:30'),
    trip('lunch', '2026-12-17T13:00', '2026-12-17T13:30'),
    trip('bank', '2026-12-17T11:00', '2026-12-17T12:00'),
  ];
  const t = hr.dayMinutes(row('2026-12-17T09:00'), trips, at('2026-12-18T00:00'));
  assert.deepEqual(t, { worked: 12 * 60, rest: 150, overtime: 0 });
});

test('overtime needs 30 minutes past the shift end, then every minute counts', () => {
  const overtime = (until, trips = [], extra = {}) => hr.dayMinutes(row('2026-12-17T09:00', extra), trips, at(until)).overtime;
  assert.equal(overtime('2026-12-17T23:50'), 0);
  assert.equal(overtime('2026-12-18T00:29'), 0);
  assert.equal(overtime('2026-12-18T00:30'), 30);
  assert.equal(overtime('2026-12-18T02:10'), 130);
  assert.equal(overtime('2026-12-18T00:45', [], { shift_overtime_after: 60 }), 0, 'the shift can ask for longer');
  // Resting after the shift ended is not overtime, and a rest across the end only loses the part after it.
  assert.equal(overtime('2026-12-18T01:00', [trip('rest', '2026-12-18T00:10', '2026-12-18T00:50')]), 0);
  assert.equal(overtime('2026-12-18T01:30', [trip('rest', '2026-12-17T23:30', '2026-12-18T00:20')]), 70);
  assert.equal(hr.dayMinutes({ check_in_at: at('2026-12-17T09:00') }, [], at('2026-12-18T02:00')).overtime, 0, 'no shift, no overtime');
});

test('going home before the end is early only while working hours are missing', () => {
  const r = row('2026-12-17T09:00');
  assert.equal(hr.earlyMinutes(r, 720, at('2026-12-17T21:00')), 0, '12 hours done without a rest');
  assert.equal(hr.earlyMinutes(r, 600, at('2026-12-17T22:00')), 120);
  assert.equal(hr.earlyMinutes(r, 120, at('2026-12-17T11:00')), 600, '13 hours before the end is still early');
  assert.equal(hr.earlyMinutes({ ...r, shift_work_minutes: null }, 720, at('2026-12-17T21:00')), 180, 'no working hours set: the whole shift');
});

// ------------------------------------------------------------------ marking

const employee = { id: 9, branch_id: 1, user_id: 3, rider_id: null, name: 'Sana', is_active: 1, monthly_salary: 37200, weekly_off: null, joined_on: null };
const hoursAgo = (n) => new Date(Date.now() - n * 3600000);
const clock = (date) => date.toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi', hour12: false });

function markDb({ open = null, today = null, last = null, trips = [] } = {}) {
  const ran = [];
  const { db } = fakeDb((q, p) => {
    ran.push([q, p]);
    const a = activeAccount(q, 'standard_user');
    if (a) return a;
    if (/FROM employees WHERE/.test(q)) return [[employee]];
    if (/check_out_at IS NULL\s+AND check_in_at >= NOW/.test(q)) return [open ? [open] : []];
    if (/SELECT \* FROM attendance WHERE employee_id = \? AND work_date/.test(q)) {
      const found = p[1] === hr.hr.ymdIn() ? today : last;
      return [found ? [found] : []];
    }
    if (/FROM attendance_trips WHERE/.test(q)) return [trips];
    if (/TIMESTAMPDIFF/.test(q)) return [[{ seconds: 3600 }]];
    if (/^\s*(UPDATE|INSERT)/.test(q)) return [{ affectedRows: 1, insertId: 1 }];
    return undefined;
  });
  return { db, ran };
}
const mark = (db, reason) => request(hr, '/api/hr', db, {
  method: 'POST', path: '/api/hr/attendance/mark', user: staff, body: { photo: jpeg(), source: 'pc', reason }, headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36' },
});
// A 10 hour shift that ended `past` hours ago, checked in at its start.
const endedAgo = (past, extra = {}) => ({ id: 5, check_in_at: hoursAgo(10 + past), shift_start: clock(hoursAgo(10 + past)), shift_end: clock(hoursAgo(past)), shift_work_minutes: 480, shift_overtime_after: 30, ...extra });

test('going home saves the overtime and says it', async () => {
  const { db, ran } = markDb({ open: endedAgo(2) });
  const { status, body } = await mark(db, 'home');
  assert.equal(status, 200);
  assert.match(body.message, /Overtime (2h 00m|1h 59m)/);
  const [, params] = ran.find(([q]) => /UPDATE attendance SET check_out_at = NOW\(\)/.test(q));
  assert.equal(params[0], 'home');
  assert.equal(params[1], 0, 'not early');
  assert.ok(params[2] >= 119 && params[2] <= 120, `overtime ${params[2]}`);
});

test('Rest checks out, says how much is left, and coming back says how long it was', async () => {
  const working = { ...endedAgo(-5), shift_work_minutes: 480 }; // 5 hours in, 2 hours of rest allowed
  const out = await mark(markDb({ open: working }).db, 'rest');
  assert.equal(out.body.reason, 'rest');
  assert.equal(out.body.message, 'Rest started. 2h 00m of rest left today.');
  const { db, ran } = markDb({ today: { ...working, check_out_at: hoursAgo(0.75), check_out_reason: 'rest' } });
  const back = await mark(db);
  assert.equal(back.body.action, 'back');
  assert.match(back.body.message, /You rested 0h 45m/);
  assert.ok(ran.some(([q, p]) => /INSERT INTO attendance_trips/.test(q) && p.includes('rest')));
});

test('a rest that passes midnight comes back to the same shift, not a new day', async () => {
  const resting = { ...endedAgo(-1), check_out_at: hoursAgo(0.5), check_out_reason: 'rest' };
  const back = await mark(markDb({ last: resting }).db);
  assert.equal(back.body.action, 'back');
  // Once that shift is long over, the next mark starts a new day.
  const old = { ...endedAgo(9), check_out_at: hoursAgo(10), check_out_reason: 'rest' };
  assert.equal((await mark(markDb({ last: old }).db)).body.action, 'in');
  const home = { ...endedAgo(-1), check_out_at: hoursAgo(0.5), check_out_reason: 'home' };
  assert.equal((await mark(markDb({ last: home }).db)).body.action, 'in', 'went home yesterday');
});

test('/me says someone is resting', async () => {
  const { db } = markDb({ today: { ...endedAgo(-5), check_out_at: hoursAgo(1), check_out_reason: 'rest' } });
  const { body } = await request(hr, '/api/hr', db, { method: 'GET', path: '/api/hr/me', user: staff });
  assert.equal(body.next_action, 'in');
  assert.equal(body.away.reason, 'rest');
  assert.ok(body.reasons.some((r) => r.key === 'rest' && r.label === 'Rest'));
});

// ------------------------------------------------------------------ payroll

const december = Array.from({ length: 31 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
const worked = (date, extra = {}) => ({ date, status: 'present', checked_in: 1, span: 900, away: 180, rest: 180, overtime_minutes: 0, ...extra });
const person = { ...employee, ...LONG, shift_name: 'Long' };
const month = (who, records) => hr.monthFigures(who, records, '2026-12', { today: '2027-01-02' });

test('a 15 hour shift asks for 12 hours a day', () => {
  const f = month(person, december.map((d) => worked(d)));
  assert.equal(f.required_minutes, 31 * 720);
  assert.equal(f.worked_minutes, 31 * 720);
  assert.equal(f.short_minutes, 0);
  assert.equal(f.rest_minutes, 31 * 180);
  assert.equal(f.net, 37200);
});

test('overtime is paid at the rate HR chose', () => {
  // 37,200 / 31 days / 12 hours = Rs 100 an hour. Two days with 90 and 60 minutes = 2.5 hours.
  const records = december.map((d) => worked(d));
  records[0].overtime_minutes = 90;
  records[1].overtime_minutes = 60;
  const pay = (extra) => month({ ...person, ...extra }, records);
  assert.equal(pay({}).overtime_rate, 100);
  assert.equal(pay({}).overtime, 250);
  assert.equal(pay({}).net, 37450);
  assert.equal(pay({ overtime_type: 'salary15' }).overtime, 375);
  assert.equal(pay({ overtime_type: 'salary2' }).overtime, 500);
  assert.equal(pay({ overtime_type: 'fixed', overtime_rate: '180.00' }).overtime, 450);
  assert.equal(pay({ overtime_type: 'none' }).overtime, 0);
  assert.equal(pay({ overtime_type: 'none' }).overtime_minutes, 150, 'still shown');
});

// ------------------------------------------------------------------ HR screens

function adminDb(extra) {
  const ran = [];
  const { db } = fakeDb((q, p) => {
    ran.push([q, p]);
    const a = activeAccount(q, 'admin');
    if (a) return a;
    const own = extra && extra(q, p);
    if (own) return own;
    if (/FROM branches/.test(q)) return [[{ id: 1, is_active: 1 }]];
    if (/SELECT \* FROM employees WHERE id/.test(q)) return [[employee]];
    return undefined;
  });
  return { db, ran };
}
const call = (db, method, path, body) => request(hr, '/api/hr', db, { method, path: `/api/hr${path}`, user: admin, body });

test('a shift keeps its working hours and overtime start', async () => {
  const add = async (extra) => {
    const { db, ran } = adminDb();
    const { status, body } = await call(db, 'POST', '/shifts', { branch_id: 1, name: 'Long', start_time: '09:00', end_time: '00:00', ...extra });
    return { status, body, params: ran.find(([q]) => /INSERT INTO shifts/.test(q))?.[1] };
  };
  const twelve = await add({ work_hours: '12', overtime_after_minutes: '45' });
  assert.equal(twelve.status, 201);
  assert.deepEqual(twelve.params.slice(-2), [720, 45]);
  assert.deepEqual((await add({})).params.slice(-2), [null, 30], 'whole shift, 30 minutes');
  assert.match((await add({ work_hours: '16' })).body.message, /cannot be more than the shift, which is 15 hours/);
  assert.equal((await add({ work_hours: '0' })).status, 400);
  assert.equal((await add({ overtime_after_minutes: '-5' })).status, 400);
});

test('an older page saving a shift does not lose the new settings', async () => {
  const { db, ran } = adminDb((q) => (/FROM shifts WHERE id/.test(q) ? [[{ id: 2, branch_id: 1, work_minutes: 720, overtime_after_minutes: 45 }]] : undefined));
  assert.equal((await call(db, 'PUT', '/shifts/2', { name: 'Long', start_time: '09:00', end_time: '00:00' })).status, 200);
  assert.deepEqual(ran.find(([q]) => /UPDATE shifts SET name/.test(q))[1].slice(-3), [720, 45, 2]);
});

test('HR can set the overtime of a day, and leaving it empty keeps the clock', async () => {
  const save = async (extra) => {
    const { db, ran } = adminDb();
    const { status } = await call(db, 'PUT', '/attendance', { employee_id: 9, date: '2026-12-01', status: 'present', note: 'Stayed for stock', ...extra });
    return { status, sql: ran.find(([q]) => /INSERT INTO attendance/.test(q)) };
  };
  const set = await save({ overtime_minutes: '90' });
  assert.match(set.sql[0], /overtime_minutes = VALUES/);
  assert.deepEqual(set.sql[1].slice(-2), [90, 1]);
  assert.doesNotMatch((await save({ overtime_minutes: '' })).sql[0], /overtime_minutes = VALUES/);
  assert.deepEqual((await save({ status: 'leave' })).sql[1].slice(-2), [0, 0], 'no overtime on leave');
  assert.equal((await save({ overtime_minutes: '900' })).status, 400);
  assert.equal((await save({ overtime_minutes: 'x' })).status, 400);
});

test('overtime pay is checked and needs the payroll right', async () => {
  const save = (body) => call(adminDb().db, 'POST', '/employees', { branch_id: 1, name: 'Ali', ...body });
  assert.equal((await save({ overtime_type: 'fixed', overtime_rate: '150' })).status, 201);
  assert.equal((await save({ overtime_type: 'fixed', overtime_rate: '0' })).status, 400);
  assert.equal((await save({ overtime_type: 'triple' })).status, 400);
  clearAccountStatusCache();
  const { db } = fakeDb((q, p) => {
    const a = activeAccount(q, 'standard_user');
    if (a) return a;
    if (/user_permissions|permission_group/.test(q)) return [(p || []).flat().includes('menu_hr') ? [{ 1: 1 }] : []];
    if (/FROM employees e LEFT JOIN branches/.test(q)) return [[{ ...employee, overtime_type: 'fixed', overtime_rate: 150 }]];
    return undefined;
  });
  const { body } = await request(hr, '/api/hr', db, { method: 'GET', path: '/api/hr/employees', user: staff });
  assert.equal(body.employees[0].overtime_rate, undefined);
  assert.equal(body.employees[0].overtime_type, undefined);
});

test('the daily list shows worked, rest and overtime', async () => {
  const { db } = adminDb((q) => {
    if (/FROM employees e LEFT JOIN attendance a/.test(q)) return [[{ employee_id: 9, name: 'Sana', status: 'present', ...row('2026-12-17T09:00'), check_out_at: at('2026-12-18T01:00'), check_out_reason: 'home', overtime_minutes: 60 }]];
    if (/FROM attendance_trips WHERE/.test(q)) return [[{ id: 1, attendance_id: 5, ...trip('rest', '2026-12-17T14:00', '2026-12-17T17:00') }]];
    return undefined;
  });
  const { body } = await call(db, 'GET', '/attendance?date=2026-12-17');
  const [r] = body.attendance;
  assert.deepEqual([r.required_minutes, r.worked_minutes, r.rest_minutes, r.overtime_minutes], [720, 780, 180, 60]);
  assert.equal(r.trips[0].reason, 'Rest');
  assert.equal(body.summary.resting, 0);
});
