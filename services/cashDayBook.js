// Day Book (Cash In / Cash Out): the owner's daily cash statement.
//
// For a day or a period it starts from the opening balance and walks through:
//
//   cash out  Total cash purchase (cost price)     what cash stores are owed for the items sold
//   cash in   Cash purchase sold (sale price)      what customers paid for those items
//   cash in   Store credit sale (sale rate)        what customers paid for credit-store items
//   cash in   Delivery charges                     delivery fees of delivered orders
//   cash out  Wallet / card orders (not cash)      only when some orders were not paid in cash
//   cash out  Fuel charges (meter readings)        riders_fuel_history
//   cash out  Paid to credit stores                settlements, vouchers, journals to credit stores
//   cash out  Office rent                          expenses and payment vouchers named rent
//   cash out  Other expenses                       other expenses and payment vouchers
//   cash in   Other income                         receipt vouchers (not from stores, riders or the bank)
//   cash in   Received from banks                  vouchers between office cash and a bank account (10xx);
//   cash out  Sent to banks                        a transfer, so not in the profit
//             Paid / received through the bank     only when some: takes bank-paid entries back out of cash
//             Closing balance = opening + cash in - cash out
//
// Sales and purchases are dated on delivery, like the ledger and the purchase daybook
// (utils/storeAccount: the rider's first cash collection for the order, else its last update).
//
// Opening balance: the owner sets an amount on a date once (system_settings
// daybook_opening_amount / daybook_opening_date). Every later day opens with the previous
// day's closing, so the balance carries forward by itself.

const storeAccount = require('../utils/storeAccount');
const { gpsKmByRiderDay, riderDay } = require('../utils/gpsDistance');
const ledger = require('./ledger');

const money = (key, label) => ({ key, label, type: 'money' });
const text = (key, label) => ({ key, label });
const count = (key, label) => ({ key, label, type: 'number' });
const date = (key, label) => ({ key, label, type: 'date' });
const fromCents = (c) => Math.round(c) / 100;
const cents = (v) => Math.round(Number(v || 0) * 100);
const inRange = (day, from, to) => (!from || day >= from) && (!to || day <= to);
const localYmd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayBefore = (ymd) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() - 1); return localYmd(d); };
const dmy = (ymd) => (ymd ? `${ymd.slice(8, 10)}-${ymd.slice(5, 7)}-${ymd.slice(0, 4)}` : '');

const PAYMENT_TYPES = { settlement: 'Settlement', on_account: 'On account', voucher: 'Payment voucher', receipt: 'Receipt from store', journal: 'Journal voucher' };
const METHODS = { cash: 'Cash', bank: 'Bank', cheque: 'Cheque', journal: 'Journal' };

const RESET_VOUCHER = /^JV-RESET-/i;
const RENT = /\brent\b|kiraya|کرایہ/i;
// Money that only moves between the office, stores and the bank is not income or expense. A payment
// voucher to a rider is pay (the ledger books it to salaries); rider fuel is counted from the fuel
// entries, so a fuel voucher is left out.
const EXPENSE_PAYEES = ['vendor', 'employee', 'expense', 'other', 'rider'];
const RIDER_FUEL = /fuel|petrol/i;
const INCOME_PAYERS = ['customer', 'vendor', 'employee', 'expense', 'other'];

const OPENING_KEYS = { amount: 'daybook_opening_amount', date: 'daybook_opening_date' };

async function ensureSettings(db) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key VARCHAR(120) PRIMARY KEY,
      setting_value VARCHAR(255) NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
}

async function getOpening(db) {
  await ensureSettings(db);
  const [rows] = await db.query('SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN (?, ?)', [OPENING_KEYS.amount, OPENING_KEYS.date]);
  const map = new Map(rows.map((r) => [r.setting_key, r.setting_value]));
  const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(map.get(OPENING_KEYS.date) || '')) ? map.get(OPENING_KEYS.date) : null;
  return { date: ymd, amount: ymd ? Number(map.get(OPENING_KEYS.amount) || 0) : 0 };
}

async function setOpening(db, { amount, date: ymd }) {
  await ensureSettings(db);
  for (const [key, value] of [[OPENING_KEYS.amount, String(Math.round(Number(amount) * 100) / 100)], [OPENING_KEYS.date, ymd]]) {
    await db.execute(
      `INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`, [key, value]);
  }
  return getOpening(db);
}

const emptyDay = (d) => ({
  date: d, orders: 0, cash_sale: 0, cash_cost: 0, credit_sale: 0, credit_cost: 0, delivery: 0, not_cash: 0,
  fuel: 0, fuel_km: 0, credit_paid: 0, rent: 0, expense: 0, income: 0,
  bank_in: 0, bank_out: 0, by_bank_out: 0, by_bank_in: 0,
});
// by_bank_out: payments above that a bank account made. by_bank_in: receipts above that went into one.
const cashIn = (d) => d.cash_sale + d.credit_sale + d.delivery + d.income + d.bank_in + d.by_bank_out;
const cashOut = (d) => d.cash_cost + d.not_cash + d.fuel + d.credit_paid + d.rent + d.expense + d.bank_out + d.by_bank_in;
const profitOf = (d) => (d.cash_sale - d.cash_cost) + (d.credit_sale - d.credit_cost) + d.delivery - d.fuel - d.rent - d.expense + d.income;

// Everything that moved cash, day by day, from `from` to `to` (both may be null = all time).
// `sources` also keeps what each statement line is made of, for dayBookLine().
async function collect(db, from, to) {
  const days = new Map();
  const day = (d) => { if (!days.has(d)) days.set(d, emptyDay(d)); return days.get(d); };
  const entries = [];
  const fuelEntries = [];
  const sources = { items: [], orders: [], creditPaid: [] };
  // A voucher between office cash and a bank account is a transfer. Returns true when it was one.
  const transfer = (kind, v, c, party, details) => {
    const own = ledger.moneyAccount(v.payment_method, v.bank_account_code);
    const other = ledger.voucherAccountCode(kind, v);
    if (![own, other].every((code) => code === '1000' || ledger.isBankCode(code))) return false;
    if (own !== '1000' && other !== '1000') return true; // bank to bank: no office cash
    const intoCash = (own === '1000') === (kind === 'receipt');
    day(v.date)[intoCash ? 'bank_in' : 'bank_out'] += c;
    entries.push({ date: v.date, type: intoCash ? 'From bank' : 'To bank', reference: v.ref, party, details, status: v.status, method: v.payment_method, cash_in: intoCash ? c : 0, cash_out: intoCash ? 0 : c });
    return true;
  };
  const byBank = (method) => ledger.isBankMethod(method);
  const bankNote = (details, method) => [details, byBank(method) ? '(through the bank)' : ''].filter(Boolean).join(' ');

  // Store items and payments to credit stores.
  const { accounts } = await storeAccount.loadStoreAccounts(db, { storeId: null });
  for (const account of accounts.values()) {
    for (const it of account.items) {
      if (!it.date || !inRange(it.date, from, to)) continue;
      const d = day(it.date);
      sources.items.push({ date: it.date, order: it.order_number, store: account.name, item: it.product, quantity: it.quantity, cost: it.payable_c, sale: it.value_c, cash_store: account.pickup_paid });
      if (account.pickup_paid) { d.cash_sale += it.value_c; d.cash_cost += it.payable_c; }
      else { d.credit_sale += it.value_c; d.credit_cost += it.payable_c; }
    }
    // A cash store's cost is already counted when its items are sold, so only credit-store
    // payments are cash out here. The 30 Oct 2026 balance reset moved no money.
    if (account.pickup_paid) continue;
    for (const p of account.payments) {
      if (!p.date || !inRange(p.date, from, to) || !p.amount_c || p.type === 'pickup') continue;
      if (p.type === 'journal' && RESET_VOUCHER.test(String(p.ref || ''))) continue;
      day(p.date).credit_paid += p.amount_c;
      const bank = p.method === 'bank' || p.method === 'cheque';
      if (bank) day(p.date).by_bank_out += p.amount_c;
      sources.creditPaid.push({ date: p.date, store: account.name, reference: p.ref, type: PAYMENT_TYPES[p.type] || p.type, method: METHODS[p.method] || p.method, amount: p.amount_c, bank });
    }
  }

  // Delivered orders: count, delivery fee, and what was not paid in cash.
  const [delivered] = await db.query(
    `SELECT o.id, o.total_amount, o.delivery_fee, LOWER(COALESCE(o.payment_method, 'cash')) AS method,
            DATE_FORMAT(COALESCE(o.updated_at, o.created_at), '%Y-%m-%d') AS updated
     FROM orders o WHERE o.status = 'delivered'`);
  const [collected] = await db.query(
    `SELECT wt.reference_id AS order_id, DATE_FORMAT(MIN(wt.created_at), '%Y-%m-%d') AS first_collect
     FROM wallet_transactions wt JOIN wallets w ON w.id = wt.wallet_id
     WHERE w.rider_id IS NOT NULL AND wt.type = 'credit' AND wt.reference_type = 'order'
     GROUP BY wt.reference_id`);
  const collectedOn = new Map(collected.map((c) => [String(c.order_id), c.first_collect]));
  for (const o of delivered) {
    const ymd = collectedOn.get(String(o.id)) || o.updated;
    if (!ymd || !inRange(ymd, from, to)) continue;
    const d = day(ymd);
    d.orders += 1;
    d.delivery += cents(o.delivery_fee);
    if (o.method !== 'cash') d.not_cash += cents(o.total_amount);
    sources.orders.push({ id: o.id, date: ymd, method: o.method, total: cents(o.total_amount), delivery: cents(o.delivery_fee) });
  }

  // Fuel, with the manual (meter) distance it was worked out from.
  const fp = [];
  let fw = '';
  if (from) { fw += ' AND fh.entry_date >= ?'; fp.push(from); }
  if (to) { fw += ' AND fh.entry_date <= ?'; fp.push(to); }
  const [fuel] = await db.query(
    `SELECT fh.rider_id, DATE_FORMAT(fh.entry_date, '%Y-%m-%d') AS date, fh.fuel_cost, fh.distance, fh.start_meter, fh.end_meter, fh.petrol_rate,
            TRIM(CONCAT(COALESCE(r.first_name, ''), ' ', COALESCE(r.last_name, ''))) AS rider
     FROM riders_fuel_history fh JOIN riders r ON r.id = fh.rider_id
     WHERE fh.entry_date IS NOT NULL ${fw}`, fp);
  for (const e of fuel) {
    const c = cents(e.fuel_cost);
    if (!c) continue;
    const d = day(e.date);
    d.fuel += c;
    d.fuel_km += Number(e.distance || 0);
    fuelEntries.push({ date: e.date, riderId: e.rider_id, rider: e.rider || `Rider ${e.rider_id}`, km: Number(e.distance || 0), start: e.start_meter || '', end: e.end_meter || '', rate: Number(e.petrol_rate || 0), amount: c });
  }

  // Expenses (not rejected) and payment vouchers to vendors, staff and others (approved or paid).
  const dw = (col) => `${from ? ` AND ${col} >= ?` : ''}${to ? ` AND ${col} <= ?` : ''}`;
  const dp = [from, to].filter(Boolean);
  const [expenses] = await db.query(
    `SELECT id, expense_number AS ref, DATE_FORMAT(expense_date, '%Y-%m-%d') AS date, category, description, vendor_name, amount, status, payment_method
     FROM admin_expenses WHERE status <> 'rejected' ${dw('expense_date')}`, dp);
  for (const e of expenses) {
    const c = cents(e.amount);
    const isRent = RENT.test(`${e.category} ${e.description || ''}`);
    day(e.date)[isRent ? 'rent' : 'expense'] += c;
    if (byBank(e.payment_method)) day(e.date).by_bank_out += c;
    entries.push({ date: e.date, type: isRent ? 'Office rent' : 'Expense', reference: e.ref, party: e.vendor_name || '', details: bankNote([e.category, e.description].filter(Boolean).join(': '), e.payment_method), status: e.status, method: e.payment_method, cash_in: 0, cash_out: c, bank: byBank(e.payment_method) });
  }
  const [vouchers] = await db.query(
    `SELECT voucher_number AS ref, DATE_FORMAT(voucher_date, '%Y-%m-%d') AS date, payee_name, payee_type, payee_id, purpose, description, amount, status, payment_method, gl_account_code, bank_account_code
     FROM cash_payment_vouchers
     WHERE status IN ('approved', 'paid') AND payee_type IN (${EXPENSE_PAYEES.map(() => '?').join(', ')}) ${dw('voucher_date')}`,
    [...EXPENSE_PAYEES, ...dp]);
  for (const v of vouchers) {
    if (v.payee_type === 'rider' && RIDER_FUEL.test(`${v.payee_name || ''} ${v.purpose || ''}`)) continue;
    const c = cents(v.amount);
    if (transfer('payment', v, c, v.payee_name, v.purpose || v.description || '')) continue;
    const isRent = RENT.test(`${v.purpose || ''} ${v.description || ''} ${v.payee_name || ''}`);
    day(v.date)[isRent ? 'rent' : 'expense'] += c;
    if (byBank(v.payment_method)) day(v.date).by_bank_out += c;
    entries.push({ date: v.date, type: isRent ? 'Office rent' : v.payee_type === 'rider' ? 'Rider pay' : 'Payment voucher', reference: v.ref, party: v.payee_name, details: bankNote(v.purpose || v.description || '', v.payment_method), status: v.status, method: v.payment_method, cash_in: 0, cash_out: c, bank: byBank(v.payment_method) });
  }

  // Other income: receipt vouchers that are not hand-ins from riders, receipts from stores or bank cash.
  // Like expenses, a new receipt counts while it waits for approval and is marked so.
  const [receipts] = await db.query(
    `SELECT voucher_number AS ref, DATE_FORMAT(voucher_date, '%Y-%m-%d') AS date, payer_name, payer_type, payer_id, description, amount, status, payment_method, gl_account_code, bank_account_code
     FROM cash_receipt_vouchers
     WHERE status <> 'cancelled' AND payer_type IN (${INCOME_PAYERS.map(() => '?').join(', ')}) ${dw('voucher_date')}`,
    [...INCOME_PAYERS, ...dp]);
  for (const r of receipts) {
    const c = cents(r.amount);
    if (transfer('receipt', r, c, r.payer_name, r.description || '')) continue;
    day(r.date).income += c;
    if (byBank(r.payment_method)) day(r.date).by_bank_in += c;
    entries.push({ date: r.date, type: 'Income', reference: r.ref, party: r.payer_name, details: bankNote(r.description || '', r.payment_method), status: r.status, method: r.payment_method, cash_in: c, cash_out: 0, bank: byBank(r.payment_method) });
  }

  return { days, entries, fuelEntries, sources };
}

const sumDays = (list) => list.reduce((t, d) => { for (const k of Object.keys(t)) if (k !== 'date') t[k] += d[k]; return t; }, emptyDay('total'));

// The period, its entries and the balance it opens with: shared by the statement and its details.
async function prepare(db, filters, today) {
  const f = { from: filters.from || null, to: filters.to || null };
  if (!f.from && !f.to) { f.from = today; f.to = today; }
  if (!f.to) f.to = today;
  const opening = await getOpening(db);

  // Collect from the opening date (so earlier days carry their balance forward), or from the period start.
  const start = opening.date && (!f.from || opening.date < f.from) ? opening.date : f.from;
  const { days, entries, fuelEntries, sources } = await collect(db, start, f.to);
  const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));

  let balance = opening.date && (!f.from || opening.date <= f.from) ? cents(opening.amount) : 0;
  for (const d of sorted) if (opening.date && d.date >= opening.date && f.from && d.date < f.from) balance += cashIn(d) - cashOut(d);
  return { f, opening, openingC: balance, sorted, entries, fuelEntries, sources };
}

const ENTRY_LINES = {
  rent: (e) => e.type === 'Office rent',
  expense: (e) => e.cash_out && e.type !== 'Office rent' && e.type !== 'To bank',
  income: (e) => e.type === 'Income',
  bank_in: (e) => e.type === 'From bank',
  bank_out: (e) => e.type === 'To bank',
};
const statusText = (status) => (status === 'pending' || status === 'draft' ? `${status} (not approved yet)` : status);

// GPS km is rounded once, per rider and day, so every total built from it agrees.
const km1 = (km) => Math.round(km * 10) / 10;
const km2 = (km) => Math.round(km * 100) / 100;
// Each fuel entry with the rider's GPS km of that day. A day has one GPS distance, so with several
// entries in a day it stands on the last one, next to its difference from the day's manual km.
async function fuelWithGps(db, entries) {
  const list = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.rider.localeCompare(b.rider));
  const gps = await gpsKmByRiderDay(db, list);
  const manual = new Map();
  const last = new Map();
  for (const e of list) {
    const key = riderDay(e.riderId, e.date);
    manual.set(key, (manual.get(key) || 0) + e.km);
    last.set(key, e);
  }
  return list.map((e) => {
    const key = riderDay(e.riderId, e.date);
    if (last.get(key) !== e) return { ...e, gps: null };
    const gpsKm = km1(gps.get(key) || 0);
    return { ...e, gps: gpsKm, diff: km2(gpsKm - manual.get(key)) };
  });
}

async function cashDayBook(db, filters = {}, { today = localYmd() } = {}) {
  const { f, opening, openingC, sorted, entries, fuelEntries } = await prepare(db, filters, today);

  const inPeriod = sorted.filter((d) => inRange(d.date, f.from, f.to));
  // Only the chosen period: earlier days were collected just to carry the balance forward.
  const fuel = await fuelWithGps(db, fuelEntries.filter((e) => inRange(e.date, f.from, f.to)));
  const t = sumDays(inPeriod);
  const totalIn = cashIn(t); const totalOut = cashOut(t);

  const entryCount = (pick) => { const n = entries.filter((e) => pick(e) && inRange(e.date, f.from, f.to)).length; return `${n} entr${n === 1 ? 'y' : 'ies'}`; };

  // The statement, in the owner's order, with a running net total.
  let net = openingC;
  const lines = [];
  // _line: the key dayBookLine() takes to list what is behind the row.
  const line = (key, detail, info, inC, outC, kind = '') => {
    net += inC - outC;
    lines.push({ detail, info, cash_in: fromCents(inC), cash_out: fromCents(outC), balance: fromCents(net), _kind: kind, _line: key });
  };
  lines.push({ detail: 'Opening Balance', info: opening.date ? (f.from && opening.date < f.from ? `Carried forward from ${dmy(opening.date)}` : `Set on ${dmy(opening.date)}`) : 'Not set yet', cash_in: openingC > 0 ? fromCents(openingC) : 0, cash_out: openingC < 0 ? fromCents(-openingC) : 0, balance: fromCents(openingC), _kind: 'opening', _line: 'opening' });
  line('cash_items', 'Total Cash Purchase (Cost Price)', 'Cash stores, paid at pickup', 0, t.cash_cost);
  line('cash_items', 'Total Cash Purchase Sold (Sale Price)', 'Customer price of cash-store items', t.cash_sale, 0);
  line('credit_items', 'Total Store Credit Sale (Sale Rate)', 'Customer price of credit-store items', t.credit_sale, 0);
  line('orders', 'Total Orders and Delivery Charges', `${t.orders} order${t.orders === 1 ? '' : 's'}`, t.delivery, 0);
  if (t.not_cash) line('not_cash', 'Less: Wallet / Card Orders', 'Paid in the app, not in cash', 0, t.not_cash);
  line('fuel', 'Fuel Charges by Riders', `Manual ${km2(t.fuel_km)} km, GPS ${km1(fuel.reduce((s, e) => s + (e.gps || 0), 0))} km`, 0, t.fuel);
  line('credit_paid', 'Paid to Credit Stores', 'Settlements and vouchers', 0, t.credit_paid);
  line('rent', 'Office Rent', entryCount(ENTRY_LINES.rent), 0, t.rent);
  line('expense', 'Other Expenses', entryCount(ENTRY_LINES.expense), 0, t.expense);
  line('income', 'Other Income', entryCount(ENTRY_LINES.income), t.income, 0);
  if (t.by_bank_out) line('by_bank_out', 'Less: Paid through the Bank', 'In the lines above, but not from office cash', t.by_bank_out, 0);
  if (t.by_bank_in) line('by_bank_in', 'Less: Received into the Bank', 'In the lines above, but not into office cash', 0, t.by_bank_in);
  line('bank_in', 'Received from Banks', entryCount(ENTRY_LINES.bank_in), t.bank_in, 0);
  line('bank_out', 'Sent to Banks', entryCount(ENTRY_LINES.bank_out), 0, t.bank_out);
  lines.push({ detail: 'Total Cash In / Cash Out', info: '', cash_in: fromCents(totalIn), cash_out: fromCents(totalOut), balance: fromCents(totalIn - totalOut), _kind: 'subtotal', _line: 'days' });
  lines.push({ detail: 'Closing Balance', info: `End of ${dmy(f.to)}`, cash_in: 0, cash_out: 0, balance: fromCents(net), _kind: 'closing', _line: 'days' });

  // Profit view: what the business earned, apart from cash timing.
  const margin = (t.cash_sale - t.cash_cost) + (t.credit_sale - t.credit_cost);
  const profit = profitOf(t);
  const profitRows = [
    { detail: 'Margin on cash-store items', amount: fromCents(t.cash_sale - t.cash_cost), _kind: '', _line: 'cash_items' },
    { detail: 'Margin on credit-store items', amount: fromCents(t.credit_sale - t.credit_cost), _kind: '', _line: 'credit_items' },
    { detail: 'Delivery charges', amount: fromCents(t.delivery), _kind: '', _line: 'orders' },
    { detail: 'Less fuel', amount: fromCents(-t.fuel), _kind: '', _line: 'fuel' },
    { detail: 'Less office rent', amount: fromCents(-t.rent), _kind: '', _line: 'rent' },
    { detail: 'Less other expenses', amount: fromCents(-t.expense), _kind: '', _line: 'expense' },
    { detail: 'Other income', amount: fromCents(t.income), _kind: '', _line: 'income' },
    { detail: 'Net Profit for the Period', amount: fromCents(profit), _kind: 'closing', _line: 'days' },
    { detail: 'Owed to credit stores for this period\'s sales (at cost)', amount: fromCents(t.credit_cost), _kind: 'memo', _line: 'credit_items' },
  ];

  // Day by day, each day opening with the previous day's closing.
  const dayRows = dayList(inPeriod, openingC);

  const entryRows = entries.filter((e) => inRange(e.date, f.from, f.to))
    .sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference))
    .map((e) => ({ ...e, status: statusText(e.status), cash_in: fromCents(e.cash_in), cash_out: fromCents(e.cash_out) }));
  const fuelByRider = new Map();
  for (const e of fuel) {
    if (!fuelByRider.has(e.riderId)) fuelByRider.set(e.riderId, { id: e.riderId, rider: e.rider, entries: 0, km: 0, gps: 0, amount: 0 });
    const r = fuelByRider.get(e.riderId);
    r.entries += 1; r.km += e.km; r.gps += e.gps || 0; r.amount += e.amount;
  }
  const riderRows = [...fuelByRider.values()]
    .map((r) => ({ rider: r.rider, entries: r.entries, km: km2(r.km), gps_km: km1(r.gps), diff: km2(r.gps - r.km), amount: fromCents(r.amount), per_km: r.km ? fromCents(r.amount / r.km) : 0, _line: 'fuel', _rider: r.id }))
    .sort((a, b) => b.amount - a.amount);

  const period = f.from === f.to ? dmy(f.from) : `${f.from ? dmy(f.from) : 'start'} to ${dmy(f.to)}`;
  const statement = {
    title: `Day Book: ${period}`,
    layout: 'statement',
    columns: [text('detail', 'Details'), text('info', 'Basis'), money('cash_in', 'Cash In'), money('cash_out', 'Cash Out'), money('balance', 'Net Total')],
    rows: lines,
    totals: {},
    notes: [],
  };
  return {
    columns: statement.columns,
    rows: statement.rows,
    totals: {},
    summary: {
      period, from: f.from, to: f.to,
      opening: fromCents(openingC), cash_in: fromCents(totalIn), cash_out: fromCents(totalOut), closing: fromCents(net),
      profit: fromCents(profit), orders: t.orders, opening_set: Boolean(opening.date), opening_date: opening.date, opening_amount: opening.amount,
    },
    actions: ['opening', 'expense', 'income', 'cpv', 'crv', 'bpv', 'brv', 'jnv'],
    sections: [
      statement,
      { title: 'Profit for the period', layout: 'statement', columns: [text('detail', 'Details'), money('amount', 'Amount')], rows: profitRows, totals: {}, notes: [] },
      {
        title: 'Day by day',
        columns: dayColumns,
        rows: dayRows,
        totals: { orders: t.orders, cash_in: fromCents(totalIn), cash_out: fromCents(totalOut), profit: fromCents(profit) },
        notes: [],
      },
      {
        title: 'Expenses, other income and bank transfers',
        columns: [date('date', 'Date'), text('type', 'Type'), text('reference', 'Reference'), text('party', 'Paid To / From'), text('details', 'Details'), text('status', 'Status'), money('cash_in', 'Cash In'), money('cash_out', 'Cash Out')],
        rows: entryRows,
        totals: { cash_in: fromCents(t.income + t.bank_in), cash_out: fromCents(t.rent + t.expense + t.bank_out) },
        notes: [],
      },
      {
        title: 'Fuel by rider',
        columns: [text('rider', 'Rider'), count('entries', 'Entries'), count('km', 'Manual km'), count('gps_km', 'GPS km'), count('diff', 'Difference'), money('amount', 'Fuel'), money('per_km', 'Per km')],
        rows: riderRows,
        totals: { entries: riderRows.reduce((s, r) => s + r.entries, 0), km: km2(t.fuel_km), gps_km: km1(riderRows.reduce((s, r) => s + r.gps_km, 0)), diff: km2(riderRows.reduce((s, r) => s + r.diff, 0)), amount: fromCents(t.fuel) },
        notes: [],
      },
    ],
  };
}

// What is behind one row of the statement: the orders, items, payments or entries that add up to it.
async function dayBookLine(db, key, filters = {}, { today = localYmd(), riderId = null } = {}) {
  const build = LINE_DETAILS[key];
  if (!build) return null;
  const p = await prepare(db, filters, today);
  const within = (list) => list.filter((x) => inRange(x.date, p.f.from, p.f.to));
  const detail = await build({ ...p, db, within, riderId });
  const totals = {};
  for (const column of detail.columns) {
    if (!['money', 'number'].includes(column.type) || (detail.noTotal || []).includes(column.key)) continue;
    const sum = detail.rows.reduce((s, r) => s + Number(r[column.key] || 0), 0);
    totals[column.key] = Math.round(sum * 100) / 100;
  }
  return { title: detail.title, columns: detail.columns, rows: detail.rows, totals, from: p.f.from, to: p.f.to };
}

const byDate = (a, b) => a.date.localeCompare(b.date) || String(a.order || a.reference || '').localeCompare(String(b.order || b.reference || ''));

const itemDetail = (title, cashStore) => ({ within, sources }) => ({
  title,
  columns: [date('date', 'Delivered'), text('order', 'Order'), text('store', 'Store'), text('item', 'Item'), count('quantity', 'Qty'), money('cost', cashStore ? 'Cost Price' : 'Owed to Store'), money('sale', 'Sale Price'), money('margin', 'Margin')],
  rows: within(sources.items).filter((x) => x.cash_store === cashStore).sort(byDate)
    .map((x) => ({ ...x, cost: fromCents(x.cost), sale: fromCents(x.sale), margin: fromCents(x.sale - x.cost) })),
});

const orderDetail = (title, pick) => async ({ db, within, sources }) => {
  const list = within(sources.orders).filter(pick);
  const names = new Map();
  for (let i = 0; i < list.length; i += 1000) {
    const ids = list.slice(i, i + 1000).map((o) => o.id);
    const [rows] = await db.query(
      `SELECT o.id, o.order_number, TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS customer,
              TRIM(CONCAT(COALESCE(r.first_name, ''), ' ', COALESCE(r.last_name, ''))) AS rider
       FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN riders r ON r.id = o.rider_id
       WHERE o.id IN (${ids.map(() => '?').join(', ')})`, ids);
    for (const r of rows) names.set(String(r.id), r);
  }
  return {
    title,
    columns: [date('date', 'Delivered'), text('order', 'Order'), text('customer', 'Customer'), text('rider', 'Rider'), text('method', 'Paid By'), money('total', 'Order Total'), money('delivery', 'Delivery Charges')],
    rows: list.map((o) => {
      const n = names.get(String(o.id)) || {};
      return { date: o.date, order: n.order_number || String(o.id), customer: n.customer || '', rider: n.rider || '', method: o.method, total: fromCents(o.total), delivery: fromCents(o.delivery) };
    }).sort(byDate),
  };
};

const entryDetail = (title, pick, side) => ({ within, entries }) => ({
  title,
  columns: [date('date', 'Date'), text('reference', 'Reference'), text('type', 'Type'), text('party', side === 'cash_in' ? 'Received From' : 'Paid To'), text('details', 'Details'), text('status', 'Status'), money('amount', 'Amount')],
  rows: within(entries).filter(pick).sort(byDate).map((e) => ({ ...e, status: statusText(e.status), amount: fromCents(e[side]) })),
});

const paidToStores = (list) => list.map((p) => ({ date: p.date, reference: p.reference, type: p.type, party: p.store, details: p.method, status: 'paid', amount: fromCents(p.amount) }));

const dayColumns = [date('date', 'Date'), count('orders', 'Orders'), money('opening', 'Opening'), money('cash_in', 'Cash In'), money('cash_out', 'Cash Out'), money('closing', 'Closing'), money('profit', 'Profit')];
function dayList(days, startC) {
  let run = startC;
  return days.map((d) => {
    const o = run;
    run += cashIn(d) - cashOut(d);
    return { date: d.date, orders: d.orders, opening: fromCents(o), cash_in: fromCents(cashIn(d)), cash_out: fromCents(cashOut(d)), closing: fromCents(run), profit: fromCents(profitOf(d)), _day: d.date, _kind: run < 0 ? 'negative' : '' };
  });
}

const LINE_DETAILS = {
  opening: ({ f, opening, sorted }) => ({
    title: 'Opening Balance',
    columns: dayColumns,
    noTotal: ['opening', 'closing'],
    // The days since the opening balance was set, up to the day before the period.
    rows: opening.date ? dayList(sorted.filter((d) => d.date >= opening.date && f.from && d.date < f.from), cents(opening.amount)) : [],
  }),
  cash_items: itemDetail('Cash-store items', true),
  credit_items: itemDetail('Credit-store items', false),
  orders: orderDetail('Delivered orders', () => true),
  not_cash: orderDetail('Wallet / card orders', (o) => o.method !== 'cash'),
  fuel: async ({ db, within, fuelEntries, riderId }) => ({
    title: 'Fuel charges',
    columns: [date('date', 'Date'), text('rider', 'Rider'), count('start', 'Start Meter'), count('end', 'End Meter'), count('km', 'Manual km'), count('gps_km', 'GPS km'), count('diff', 'Difference'), money('rate', 'Petrol Rate'), money('amount', 'Fuel')],
    noTotal: ['start', 'end', 'rate'],
    rows: (await fuelWithGps(db, within(fuelEntries).filter((e) => !riderId || Number(e.riderId) === Number(riderId))))
      .map((e) => ({ date: e.date, rider: e.rider, start: e.start, end: e.end, km: e.km, gps_km: e.gps === null ? '' : e.gps, diff: e.gps === null ? '' : e.diff, rate: e.rate, amount: fromCents(e.amount) })),
  }),
  credit_paid: ({ within, sources }) => ({
    title: 'Paid to credit stores',
    columns: [date('date', 'Date'), text('reference', 'Reference'), text('type', 'Type'), text('party', 'Store'), text('details', 'Paid By'), money('amount', 'Amount')],
    rows: paidToStores(within(sources.creditPaid)).sort(byDate),
  }),
  rent: entryDetail('Office rent', ENTRY_LINES.rent, 'cash_out'),
  expense: entryDetail('Other expenses', ENTRY_LINES.expense, 'cash_out'),
  income: entryDetail('Other income', ENTRY_LINES.income, 'cash_in'),
  bank_in: entryDetail('Received from banks', ENTRY_LINES.bank_in, 'cash_in'),
  bank_out: entryDetail('Sent to banks', ENTRY_LINES.bank_out, 'cash_out'),
  by_bank_in: entryDetail('Received into the bank', (e) => e.bank && e.cash_in, 'cash_in'),
  by_bank_out: (p) => {
    const detail = entryDetail('Paid through the bank', (e) => e.bank && e.cash_out, 'cash_out')(p);
    return { ...detail, rows: [...detail.rows, ...paidToStores(p.within(p.sources.creditPaid).filter((x) => x.bank))].sort(byDate) };
  },
  days: ({ f, openingC, sorted }) => ({
    title: 'Day by day',
    columns: dayColumns,
    noTotal: ['opening', 'closing'],
    rows: dayList(sorted.filter((d) => inRange(d.date, f.from, f.to)), openingC),
  }),
};

module.exports = { cashDayBook, dayBookLine, getOpening, setOpening, collect, RENT };
