const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb } = require('./helpers');
const { cashDayBook, dayBookLine } = require('../services/cashDayBook');
const { REPORTS } = require('../services/reportsCentre');

// A cash store (owed cost price, paid by the rider at pickup) and a credit store (10% discount).
function dayBookDb({ opening = { amount: '100', date: '2026-11-01' }, riderPay = false } = {}) {
  const settings = new Map(opening ? [['daybook_opening_amount', opening.amount], ['daybook_opening_date', opening.date]] : []);
  const stores = [
    { id: 1, name: 'Cash Bakery', payment_term: 'Cash Only', store_discount_percent: 0, store_discount_apply_all_products: 0, commission_rate: 0, payment_grace_days: 0, is_active: 1 },
    { id: 2, name: 'Credit Mart', payment_term: 'Credit with Discount', store_discount_percent: 10, store_discount_apply_all_products: 1, commission_rate: 0, payment_grace_days: 0, is_active: 1 },
  ];
  const item = (id, orderId, storeId, day, value, payable) => ({
    id, order_id: orderId, order_number: `Ord${orderId}`, store_id: storeId, quantity: 1, price: value, item_value: value,
    store_payable: payable, settlement_id: null, payment_status: 'paid',
    order_created_ts: `${day} 10:00:00`, order_updated_ts: `${day} 12:00:00`, manual_product: 0,
  });
  const items = [
    item(1, 101, 1, '2026-11-02', 500, 400),
    item(2, 101, 2, '2026-11-02', 1000, 900),
    item(3, 102, 2, '2026-11-02', 300, 270),
    item(4, 103, 2, '2026-11-01', 800, 720), // the day before: carried into the opening balance
  ];
  const settlements = [{
    id: 9, settlement_number: 'SET-9', store_id: 2, status: 'paid', settlement_date: '2026-11-02',
    paid_ts: '2026-11-02 18:00:00', created_ts: '2026-11-02 17:00:00', total_orders_amount: 720, commissions: 0,
    deductions: 0, net_amount: 720, payment_method: 'cash', notes: '', settlement_kind: 'manual', credit_applied: 0, linked_items: 0,
  }];
  // A voucher to the cash store is not counted again: its cost is already cash out.
  const storeVouchers = [{ id: 5, voucher_number: 'CPV-5', store_id: 1, payee_name: 'Cash Bakery', purpose: 'Bread', amount: 400, payment_method: 'cash', status: 'paid', voucher_date: '2026-11-02' }];
  const journals = [
    { id: 30, voucher_number: 'JV-RESET-20261102', voucher_date: '2026-11-02', account_name: 'Store payables', store_id: '2', entry_type: 'debit', amount: 99999 },
    { id: 31, voucher_number: 'JV-0031', voucher_date: '2026-11-02', account_name: 'Store payables', store_id: '2', entry_type: 'debit', amount: 50 },
  ];
  const delivered = [
    { id: 101, total_amount: 1600, delivery_fee: 100, method: 'cash', updated: '2026-11-03' },
    { id: 102, total_amount: 400, delivery_fee: 100, method: 'wallet', updated: '2026-11-02' },
    { id: 103, total_amount: 900, delivery_fee: 100, method: 'cash', updated: '2026-11-01' },
    { id: 104, total_amount: 100, delivery_fee: 100, method: 'cash', updated: '2026-11-02' },
  ];
  // The 1 Nov entry belongs to the opening balance, not to 2 Nov's fuel by rider.
  const fuel = [{ rider_id: 7, date: '2026-11-02', fuel_cost: 350, distance: 40, start_meter: '1000', end_meter: '1040', petrol_rate: 260, rider: 'Ali Raza' }, { rider_id: 7, date: '2026-11-01', fuel_cost: 100, distance: 10, rider: 'Ali Raza' }];
  const ping = (day, time, latitude) => ({ rider_id: 7, latitude, longitude: 70.96, created_at: `${day} ${time}`, date: day });
  const pings = [ping('2026-11-01', '10:00:00', 30.40), ping('2026-11-01', '10:05:00', 30.44), ping('2026-11-02', '10:00:00', 30.46), ping('2026-11-02', '10:01:00', 30.47), ping('2026-11-02', '10:01:00', 30.47), ping('2026-11-02', '10:02:00', 30.48)];
  const expenses = [
    { id: 1, ref: 'EXP-1', date: '2026-11-02', category: 'rent', description: 'November', vendor_name: 'Landlord', amount: 14000, status: 'paid', payment_method: 'cash' },
    { id: 2, ref: 'EXP-2', date: '2026-11-02', category: 'maintenance', description: 'Fan repair', vendor_name: '', amount: 500, status: 'pending', payment_method: 'cash' },
  ];
  const vouchers = [{ ref: 'CPV-9', date: '2026-11-02', payee_name: 'PTCL', payee_type: 'vendor', purpose: 'Internet', description: '', amount: 250, status: 'paid', payment_method: 'cash' }];
  if (riderPay) vouchers.push(
    { ref: 'CPV-10', date: '2026-11-02', payee_name: 'Ali Raza', payee_type: 'rider', purpose: 'Salary October', description: '', amount: 5000, status: 'approved', payment_method: 'cash' },
    { ref: 'CPV-11', date: '2026-11-02', payee_name: 'Ali Raza', payee_type: 'rider', purpose: 'Petrol', description: '', amount: 1000, status: 'approved', payment_method: 'cash' });
  const receipts = [{ ref: 'CRV-3', date: '2026-11-02', payer_name: 'Scrap dealer', description: 'Old boxes', amount: 1000, status: 'draft', payment_method: 'cash' }];
  const inDates = (rows, params) => rows.filter((r) => (!params[0] || r.date >= params[params.length - 2]) && (!params[1] || r.date <= params[params.length - 1]));

  return fakeDb((q, params) => {
    if (/FROM system_settings WHERE setting_key IN/.test(q)) return [[...settings].map(([setting_key, setting_value]) => ({ setting_key, setting_value }))];
    if (/INSERT INTO system_settings/.test(q)) { settings.set(params[0], params[1]); return [{ affectedRows: 1 }]; }
    if (/information_schema/.test(q)) return [[{ cnt: 1 }]];
    if (/SELECT id, name, payment_term, store_discount_percent/.test(q)) return [stores];
    if (/SELECT id, name, payment_term FROM stores/.test(q)) return [stores];
    if (/AS store_payable/.test(q)) return [items];
    if (/FROM store_settlements ss/.test(q)) return [settlements];
    if (/FROM cash_payment_vouchers/.test(q) && /payee_type IN/.test(q)) return [inDates(vouchers, params)];
    if (/FROM cash_payment_vouchers/.test(q)) return [storeVouchers];
    if (/FROM journal_vouchers jv/.test(q)) return [journals];
    if (/FROM cash_receipt_vouchers/.test(q) && /payer_type IN/.test(q)) return [inDates(receipts, params)];
    if (/FROM orders o WHERE o.status = 'delivered'/.test(q)) return [delivered];
    if (q.includes("'%Y-%m-%d') AS first_collect")) return [[{ order_id: '101', first_collect: '2026-11-02' }]];
    if (/FROM riders_fuel_history/.test(q)) return [fuel.filter((e) => (!params[0] || e.date >= params[0]) && (!params[1] || e.date <= params[1]))];
    // The same ping saved twice (one per carried order) counts once: 0.01 degree of latitude is 1.1 km.
    if (/FROM rider_location_logs/.test(q)) return [pings.filter((p) => params.slice(0, -2).includes(p.rider_id) && p.date >= params[params.length - 2] && p.date <= params[params.length - 1])];
    if (/FROM admin_expenses/.test(q)) return [inDates(expenses, params)];
    return undefined;
  });
}

const line = (r, detail) => r.rows.find((x) => x.detail === detail);

test('day book: opening, cash in and out in the owner\'s order, closing', async () => {
  const { db } = dayBookDb();
  const r = await cashDayBook(db, { from: '2026-11-02', to: '2026-11-02' });

  // Opening 100 set on 1 Nov, plus 1 Nov: credit sale 800 and delivery 100, less fuel 100.
  assert.equal(line(r, 'Opening Balance').balance, 900);
  assert.equal(line(r, 'Total Cash Purchase (Cost Price)').cash_out, 400);
  assert.equal(line(r, 'Total Cash Purchase Sold (Sale Price)').cash_in, 500);
  assert.equal(line(r, 'Total Store Credit Sale (Sale Rate)').cash_in, 1300);
  const orders = line(r, 'Total Orders and Delivery Charges');
  assert.equal(orders.cash_in, 300);
  assert.equal(orders.info, '3 orders');
  assert.equal(line(r, 'Less: Wallet / Card Orders').cash_out, 400);
  const fuel = line(r, 'Fuel Charges by Riders');
  assert.equal(fuel.cash_out, 350);
  assert.equal(fuel.info, 'Manual 40 km, GPS 2.2 km');
  assert.equal(line(r, 'Paid to Credit Stores').cash_out, 770); // settlement 720 + journal 50; reset and cash-store voucher left out
  assert.equal(line(r, 'Office Rent').cash_out, 14000);
  assert.equal(line(r, 'Other Expenses').cash_out, 750); // pending expense 500 + voucher 250
  assert.equal(line(r, 'Other Income').cash_in, 1000);

  const closing = line(r, 'Closing Balance');
  assert.equal(closing.balance, 900 + 3100 - 16670);
  assert.deepEqual(
    { opening: r.summary.opening, in: r.summary.cash_in, out: r.summary.cash_out, closing: r.summary.closing },
    { opening: 900, in: 3100, out: 16670, closing: -12670 });
  // The running Net Total of the last movement line equals the closing balance.
  const movements = r.rows.filter((x) => !x._kind);
  assert.equal(movements[movements.length - 1].balance, closing.balance);

  // Profit: margins 100 + 130, delivery 300, less fuel, rent, expenses, plus income.
  assert.equal(r.summary.profit, 100 + 130 + 300 - 350 - 14000 - 750 + 1000);
  const [, profit, days, entries, riders] = r.sections;
  assert.equal(profit.rows.find((x) => x._kind === 'closing').amount, r.summary.profit);
  assert.equal(days.rows.length, 1);
  assert.equal(days.rows[0].closing, -12670);
  assert.equal(days.rows[0]._kind, 'negative');
  assert.deepEqual(entries.rows.map((e) => [e.reference, e.type]), [['CPV-9', 'Payment voucher'], ['CRV-3', 'Income'], ['EXP-1', 'Office rent'], ['EXP-2', 'Expense']]);
  assert.match(entries.rows.find((e) => e.reference === 'EXP-2').status, /not approved yet/);
  assert.match(entries.rows.find((e) => e.reference === 'CRV-3').status, /draft \(not approved yet\)/); // a new receipt counts while it waits
  assert.equal(line(r, 'Office Rent').info, '1 entry');
  assert.deepEqual(riders.rows[0], { rider: 'Ali Raza', entries: 1, km: 40, gps_km: 2.2, diff: -37.8, amount: 350, per_km: 8.75, _line: 'fuel', _rider: 7 });
});

test('day book: paying a rider is an expense; a rider fuel voucher is not, fuel is counted from the fuel entries', async () => {
  const period = { from: '2026-11-02', to: '2026-11-02' };
  const before = await cashDayBook(dayBookDb().db, period);
  const after = await cashDayBook(dayBookDb({ riderPay: true }).db, period);
  assert.equal(after.summary.cash_out - before.summary.cash_out, 5000);
  assert.equal(line(after, 'Fuel Charges by Riders').cash_out, 350);
  assert.ok(after.sections[3].rows.some((e) => e.reference === 'CPV-10' && e.type === 'Rider pay'));
});

test('day book: a period carries each day forward; no opening set starts from zero', async () => {
  const { db } = dayBookDb();
  const both = await cashDayBook(db, { from: '2026-11-01', to: '2026-11-02' });
  const [, , days] = both.sections;
  assert.deepEqual(days.rows.map((d) => [d.date, d.opening, d.closing]), [['2026-11-01', 100, 900], ['2026-11-02', 900, -12670]]);
  assert.equal(both.summary.closing, -12670);

  const { db: fresh } = dayBookDb({ opening: null });
  const r = await cashDayBook(fresh, { from: '2026-11-02', to: '2026-11-02' });
  assert.equal(r.summary.opening, 0);
  assert.equal(r.summary.opening_set, false);
  assert.equal(line(r, 'Opening Balance').info, 'Not set yet');
  assert.equal(r.notes, undefined, 'no explanatory texts on the Day Book');
});

test('day book: no dates means today, and it is listed under Accounts with its buttons', async () => {
  const { db } = dayBookDb();
  const r = await cashDayBook(db, {}, { today: '2026-11-01' });
  assert.equal(r.summary.from, '2026-11-01');
  assert.equal(r.summary.closing, 900);
  assert.deepEqual(r.actions, ['opening', 'expense', 'income', 'cpv', 'crv', 'bpv', 'brv', 'jnv']);
  const entry = REPORTS.find((x) => x.key === 'day-book');
  assert.equal(entry.group, 'Accounts');
  assert.deepEqual(entry.filters, []);
});

test('day book opening balance: only an admin can set it, staff with the Day Book right can read it', async () => {
  const { request, activeAccount } = require('./helpers');
  const financial = require('../routes/financial');
  const staff = { id: 7, user_type: 'standard_user', email: 's@x.pk' };
  const { db } = fakeDb((q, p) => {
    const a = activeAccount(q, 'standard_user');
    if (a) return a;
    if (/FROM user_permissions WHERE user_id = \? AND permission_key/.test(q)) return [p.slice(1).includes('report_centre_day_book') ? [{ 1: 1 }] : []];
    return undefined;
  });
  assert.equal((await request(financial, '/api/financial', db, { path: '/api/financial/daybook-opening', user: staff })).status, 200);
  assert.equal((await request(financial, '/api/financial', db, { method: 'PUT', path: '/api/financial/daybook-opening', user: staff, body: { amount: 5, date: '2026-11-01' } })).status, 403);
  const admin = { id: 1, user_type: 'admin', email: 'admin@servenow.com' };
  const { db: adb } = fakeDb((q) => activeAccount(q, 'admin'));
  assert.equal((await request(financial, '/api/financial', adb, { method: 'PUT', path: '/api/financial/daybook-opening', user: admin, body: { amount: 'x', date: '2026-11-01' } })).status, 400);
  assert.equal((await request(financial, '/api/financial', adb, { method: 'PUT', path: '/api/financial/daybook-opening', user: admin, body: { amount: 2500, date: '2026-11-01' } })).status, 200);
});

test('day book details: every row lists entries that add up to it', async () => {
  for (const period of [{ from: '2026-11-02', to: '2026-11-02' }, { from: '2026-11-01', to: '2026-11-02' }]) {
    const { db } = dayBookDb({ riderPay: true });
    const r = await cashDayBook(db, period);
    const column = { cash_items: null, orders: 'delivery', not_cash: 'total' };
    for (const row of r.rows.filter((x) => !x._kind)) {
      const d = await dayBookLine(db, row._line, period);
      assert.ok(d, `${row.detail} has details`);
      const key = row._line === 'cash_items' ? (row.cash_out ? 'cost' : 'sale') : row._line === 'credit_items' ? 'sale' : column[row._line] || 'amount';
      const sum = d.rows.reduce((s, x) => s + x[key], 0);
      assert.ok(Math.abs(sum - (row.cash_in + row.cash_out)) < 0.005, `${row.detail}: ${sum}`);
    }
    for (const row of r.sections[1].rows) assert.ok(await dayBookLine(db, row._line, period), row.detail);
    const total = await dayBookLine(db, r.rows.find((x) => x._kind === 'closing')._line, period);
    assert.equal(total.rows[total.rows.length - 1].closing, r.summary.closing);
  }
});

test('day book details: opening shows the days before the period; fuel can be one rider; unknown rows have none', async () => {
  const period = { from: '2026-11-02', to: '2026-11-02' };
  const opening = await dayBookLine(dayBookDb().db, 'opening', period);
  assert.deepEqual(opening.rows.map((d) => [d.date, d.opening, d.closing]), [['2026-11-01', 100, 900]]);
  assert.equal((await dayBookLine(dayBookDb().db, 'fuel', period, { riderId: 8 })).rows.length, 0);
  assert.equal((await dayBookLine(dayBookDb().db, 'fuel', period, { riderId: 7 })).rows.length, 1);
  assert.equal(await dayBookLine(dayBookDb().db, 'nothing', period), null);
});

test('day book fuel: meter readings, manual km and GPS km side by side; two entries on one day share its GPS km', async () => {
  const fuel = await dayBookLine(dayBookDb().db, 'fuel', { from: '2026-11-02', to: '2026-11-02' });
  assert.deepEqual(fuel.rows, [{ date: '2026-11-02', rider: 'Ali Raza', start: '1000', end: '1040', km: 40, gps_km: 2.2, diff: -37.8, rate: 260, amount: 350 }]);
  assert.deepEqual(fuel.totals, { km: 40, gps_km: 2.2, diff: -37.8, amount: 350 });

  const { db } = dayBookDb();
  const query = db.query.bind(db);
  db.query = async (q, params) => (/FROM riders_fuel_history/.test(q)
    ? [[20, 25].map((distance) => ({ rider_id: 7, date: '2026-11-02', fuel_cost: 100, distance, rider: 'Ali Raza' }))]
    : query(q, params));
  const two = await dayBookLine(db, 'fuel', { from: '2026-11-02', to: '2026-11-02' });
  assert.deepEqual(two.rows.map((r) => [r.km, r.gps_km, r.diff]), [[20, '', ''], [25, 2.2, -42.8]]);
  assert.deepEqual([two.totals.km, two.totals.gps_km, two.totals.diff], [45, 2.2, -42.8]);
});
