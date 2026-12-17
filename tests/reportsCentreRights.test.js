const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const { REPORTS } = require('../services/reportsCentre');
const { RIGHTS, SPLITS, CENTRE_RIGHTS, centreRight, isRight } = require('../utils/rightsCatalog');
const financial = require('../routes/financial');
const ledger = require('../services/ledger');

test.beforeEach(() => clearAccountStatusCache());

const staff = { id: 7, user_type: 'standard_user', email: 's@x.pk' };
const staffDb = (held, extra = () => undefined) => fakeDb((q, p) => {
  const account = activeAccount(q, 'standard_user');
  if (account) return account;
  if (/FROM user_permissions/.test(q) && /LIKE 'report/.test(q)) return [held.some((k) => k.startsWith('report_')) ? [{ 1: 1 }] : []];
  if (/FROM user_permissions WHERE user_id = \? AND permission_key/.test(q)) return [p.slice(1).some((k) => held.includes(k)) ? [{ 1: 1 }] : []];
  return extra(q, p);
});
const get = (held, url) => request(financial, '/api/financial', staffDb(held).db, { path: `/api/financial/${url}`, user: staff });

// Reports made after the group rights were split: nobody gets them until an admin ticks them.
const ADDED_LATER = ['cash-only-profit'];

test('every Reports Centre report has its own right, and holders of the group right keep them all', () => {
  assert.deepEqual([...CENTRE_RIGHTS].sort(), REPORTS.map((r) => centreRight(r.key)).sort());
  for (const report of REPORTS) {
    const right = RIGHTS.find((r) => r.key === centreRight(report.key));
    assert.ok(right.label.startsWith(`${report.group}: `), report.key);
    const split = SPLITS.find((s) => s.add.includes(right.key));
    if (ADDED_LATER.includes(report.key)) { assert.equal(split, undefined, `${report.key} must be given by hand`); continue; }
    assert.deepEqual(split.from, [`report_centre_${report.group.toLowerCase()}`]);
    assert.ok(!isRight(split.from[0]), 'the group right itself is gone');
  }
  const menu = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8').match(/REPORTS_CENTRE_RIGHT_KEYS = \[([^\]]+)\]/)[1];
  assert.deepEqual([...menu.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort(), [...CENTRE_RIGHTS].sort());
});

test('staff see and open only the reports they were given', async () => {
  const list = await get(['report_centre_day_book', 'report_centre_sales_by_day'], 'reports-centre');
  assert.deepEqual(list.body.reports.map((r) => r.key), ['day-book', 'sales-by-day']);
  assert.equal((await get(['report_centre_sales_by_day'], 'reports-centre/day-book')).status, 403);
  assert.equal((await get(['report_centre_sales_by_day'], 'reports-centre/day-book/lines/orders')).status, 403);
  assert.equal((await get(['report_centre_accounts'], 'reports-centre/day-book')).status, 403, 'the old group right no longer opens reports');
  assert.equal((await get(['report_centre_day_book'], 'reports-centre/day-book/lines/orders')).status, 200);
  assert.equal((await get(['report_centre_day_book'], 'reports-centre/day-book/lines/unknown')).status, 404);
});

test('Day Book buttons follow the voucher rights', async (t) => {
  t.mock.method(ledger, 'syncLedgerIfStale', async () => {});
  const { status, body } = await get(['report_centre_day_book', 'menu_financial_cpv', 'menu_financial_expenses'], 'reports-centre/day-book');
  assert.equal(status, 200);
  assert.deepEqual(body.actions, ['expense', 'cpv']);
});

test('the employee list has the HR staff, by name only', async () => {
  const { db } = staffDb(['menu_financial_cpv'], (q) => {
    if (/user_type IN \("admin", "staff"\)/.test(q)) return [[{ id: 1, name: 'Owner One' }]];
    if (/FROM employees/.test(q)) return [[{ id: 3, name: 'Rider Boss' }, { id: 4, name: 'owner one' }]];
    return undefined;
  });
  const { body } = await request(financial, '/api/financial', db, { path: '/api/financial/entities?type=employee', user: staff });
  assert.deepEqual(body.data, [{ id: 'emp-3', name: 'Rider Boss' }, { id: 1, name: 'Owner One' }]);
});

test('a payment voucher from the Day Book keeps its date, never a future one', async () => {
  const dates = [];
  for (const voucher_date of ['2026-01-05', '2999-01-01']) {
    const { db } = staffDb(['menu_financial_cpv'], (q, p) => {
      if (/INSERT INTO cash_payment_vouchers/.test(q)) { dates.push(p[3]); return [{ insertId: 5 }]; }
      if (/FROM branches/.test(q)) return [[{ id: 1, is_active: 1, name: 'Main' }]];
      return undefined;
    });
    const body = { voucher_date, payee_type: 'vendor', payee_name: 'PTCL', amount: 10, purpose: 'Internet', payment_method: 'cash' };
    const r = await request(financial, '/api/financial', db, { method: 'POST', path: '/api/financial/payment-vouchers', user: staff, body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  assert.equal(dates[0], '2026-01-05');
  assert.notEqual(dates[1], '2999-01-01');
});
