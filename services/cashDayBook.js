// Day Book (Cash In / Cash Out): the owner's daily cash statement.
//
// For a day or a period it starts from the opening balance and walks through:
//
//   cash out  Total cash purchase (cost price)     what cash stores are owed for the items sold
//   cash in   Cash purchase sold (sale price)      what customers paid for those items
//   cash in   Store credit sale (sale rate)        what customers paid for credit-store items
//   cash in   Delivery charges                     delivery fees of delivered orders
//   cash out  Wallet / card orders (not cash)      only when some orders were not paid in cash
//   cash out  Fuel charges (rider GPS distance)    riders_fuel_history
//   cash out  Paid to credit stores                settlements, vouchers, journals to credit stores
//   cash out  Office rent                          expenses and payment vouchers named rent
//   cash out  Other expenses                       other expenses and payment vouchers
//   cash in   Other income                         receipt vouchers (not from stores, riders or the bank)
//             Closing balance = opening + cash in - cash out
//
// Sales and purchases are dated on delivery, like the ledger and the purchase daybook
// (utils/storeAccount: the rider's first cash collection for the order, else its last update).
//
// Opening balance: the owner sets an amount on a date once (system_settings
// daybook_opening_amount / daybook_opening_date). Every later day opens with the previous
// day's closing, so the balance carries forward by itself.

const storeAccount = require('../utils/storeAccount');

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
const rs = (c) => `Rs ${(c / 100).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const RESET_VOUCHER = /^JV-RESET-/i;
const RENT = /\brent\b|kiraya|کرایہ/i;
// Money that only moves between the office, riders, stores and the bank is not income or expense.
const EXPENSE_PAYEES = ['vendor', 'employee', 'expense', 'other'];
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
});
const cashIn = (d) => d.cash_sale + d.credit_sale + d.delivery + d.income;
const cashOut = (d) => d.cash_cost + d.not_cash + d.fuel + d.credit_paid + d.rent + d.expense;
const profitOf = (d) => (d.cash_sale - d.cash_cost) + (d.credit_sale - d.credit_cost) + d.delivery - d.fuel - d.rent - d.expense + d.income;

// Everything that moved cash, day by day, from `from` to `to` (both may be null = all time).
async function collect(db, from, to) {
  const days = new Map();
  const day = (d) => { if (!days.has(d)) days.set(d, emptyDay(d)); return days.get(d); };
  const entries = [];
  const fuelEntries = [];

  // Store items and payments to credit stores.
  const { accounts } = await storeAccount.loadStoreAccounts(db, { storeId: null });
  for (const account of accounts.values()) {
    for (const it of account.items) {
      if (!it.date || !inRange(it.date, from, to)) continue;
      const d = day(it.date);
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
  }

  // Fuel, with the GPS distance the riders' fuel entries were worked out from.
  const fp = [];
  let fw = '';
  if (from) { fw += ' AND fh.entry_date >= ?'; fp.push(from); }
  if (to) { fw += ' AND fh.entry_date <= ?'; fp.push(to); }
  const [fuel] = await db.query(
    `SELECT fh.rider_id, DATE_FORMAT(fh.entry_date, '%Y-%m-%d') AS date, fh.fuel_cost, fh.distance,
            TRIM(CONCAT(COALESCE(r.first_name, ''), ' ', COALESCE(r.last_name, ''))) AS rider
     FROM riders_fuel_history fh JOIN riders r ON r.id = fh.rider_id
     WHERE fh.entry_date IS NOT NULL ${fw}`, fp);
  for (const e of fuel) {
    const c = cents(e.fuel_cost);
    if (!c) continue;
    const d = day(e.date);
    d.fuel += c;
    d.fuel_km += Number(e.distance || 0);
    fuelEntries.push({ date: e.date, riderId: e.rider_id, rider: e.rider || `Rider ${e.rider_id}`, km: Number(e.distance || 0), amount: c });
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
    entries.push({ date: e.date, type: isRent ? 'Office rent' : 'Expense', reference: e.ref, party: e.vendor_name || '', details: [e.category, e.description].filter(Boolean).join(': '), status: e.status, method: e.payment_method, cash_in: 0, cash_out: c });
  }
  const [vouchers] = await db.query(
    `SELECT voucher_number AS ref, DATE_FORMAT(voucher_date, '%Y-%m-%d') AS date, payee_name, payee_type, purpose, description, amount, status, payment_method
     FROM cash_payment_vouchers
     WHERE status IN ('approved', 'paid') AND payee_type IN (${EXPENSE_PAYEES.map(() => '?').join(', ')}) ${dw('voucher_date')}`,
    [...EXPENSE_PAYEES, ...dp]);
  for (const v of vouchers) {
    const c = cents(v.amount);
    const isRent = RENT.test(`${v.purpose || ''} ${v.description || ''} ${v.payee_name || ''}`);
    day(v.date)[isRent ? 'rent' : 'expense'] += c;
    entries.push({ date: v.date, type: isRent ? 'Office rent' : 'Payment voucher', reference: v.ref, party: v.payee_name, details: v.purpose || v.description || '', status: v.status, method: v.payment_method, cash_in: 0, cash_out: c });
  }

  // Other income: receipt vouchers that are not hand-ins from riders, receipts from stores or bank cash.
  // Like expenses, a new receipt counts while it waits for approval and is marked so.
  const [receipts] = await db.query(
    `SELECT voucher_number AS ref, DATE_FORMAT(voucher_date, '%Y-%m-%d') AS date, payer_name, description, amount, status, payment_method
     FROM cash_receipt_vouchers
     WHERE status <> 'cancelled' AND payer_type IN (${INCOME_PAYERS.map(() => '?').join(', ')}) ${dw('voucher_date')}`,
    [...INCOME_PAYERS, ...dp]);
  for (const r of receipts) {
    const c = cents(r.amount);
    day(r.date).income += c;
    entries.push({ date: r.date, type: 'Income', reference: r.ref, party: r.payer_name, details: r.description || '', status: r.status, method: r.payment_method, cash_in: c, cash_out: 0 });
  }

  return { days, entries, fuelEntries };
}

const sumDays = (list) => list.reduce((t, d) => { for (const k of Object.keys(t)) if (k !== 'date') t[k] += d[k]; return t; }, emptyDay('total'));

async function cashDayBook(db, filters = {}, { today = localYmd() } = {}) {
  const f = { from: filters.from || null, to: filters.to || null };
  if (!f.from && !f.to) { f.from = today; f.to = today; }
  if (!f.to) f.to = today;
  const opening = await getOpening(db);

  // Collect from the opening date (so earlier days carry their balance forward), or from the period start.
  const start = opening.date && (!f.from || opening.date < f.from) ? opening.date : f.from;
  const { days, entries, fuelEntries } = await collect(db, start, f.to);
  const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));

  let balance = opening.date && (!f.from || opening.date <= f.from) ? cents(opening.amount) : 0;
  for (const d of sorted) if (opening.date && d.date >= opening.date && f.from && d.date < f.from) balance += cashIn(d) - cashOut(d);
  const openingC = balance;

  const inPeriod = sorted.filter((d) => inRange(d.date, f.from, f.to));
  const t = sumDays(inPeriod);
  const totalIn = cashIn(t); const totalOut = cashOut(t);

  const entryCount = (pick) => { const n = entries.filter((e) => pick(e) && inRange(e.date, f.from, f.to)).length; return `${n} entr${n === 1 ? 'y' : 'ies'}`; };

  // The statement, in the owner's order, with a running net total.
  let net = openingC;
  const lines = [];
  const line = (detail, info, inC, outC, kind = '') => {
    net += inC - outC;
    lines.push({ detail, info, cash_in: fromCents(inC), cash_out: fromCents(outC), balance: fromCents(net), _kind: kind });
  };
  lines.push({ detail: 'Opening Balance', info: opening.date ? (f.from && opening.date < f.from ? `Carried forward from ${dmy(opening.date)}` : `Set on ${dmy(opening.date)}`) : 'Not set yet', cash_in: openingC > 0 ? fromCents(openingC) : 0, cash_out: openingC < 0 ? fromCents(-openingC) : 0, balance: fromCents(openingC), _kind: 'opening' });
  line('Total Cash Purchase (Cost Price)', 'Cash stores, paid at pickup', 0, t.cash_cost);
  line('Total Cash Purchase Sold (Sale Price)', 'Customer price of cash-store items', t.cash_sale, 0);
  line('Total Store Credit Sale (Sale Rate)', 'Customer price of credit-store items', t.credit_sale, 0);
  line('Total Orders and Delivery Charges', `${t.orders} order${t.orders === 1 ? '' : 's'}`, t.delivery, 0);
  if (t.not_cash) line('Less: Wallet / Card Orders', 'Paid in the app, not in cash', 0, t.not_cash);
  line('Fuel Charges by Riders', `GPS distance ${Math.round(t.fuel_km * 10) / 10} km`, 0, t.fuel);
  line('Paid to Credit Stores', 'Settlements and vouchers', 0, t.credit_paid);
  line('Office Rent', entryCount((e) => e.type === 'Office rent'), 0, t.rent);
  line('Other Expenses', entryCount((e) => e.cash_out && e.type !== 'Office rent'), 0, t.expense);
  line('Other Income', entryCount((e) => e.cash_in), t.income, 0);
  lines.push({ detail: 'Total Cash In / Cash Out', info: '', cash_in: fromCents(totalIn), cash_out: fromCents(totalOut), balance: fromCents(totalIn - totalOut), _kind: 'subtotal' });
  lines.push({ detail: 'Closing Balance', info: `End of ${dmy(f.to)}`, cash_in: 0, cash_out: 0, balance: fromCents(net), _kind: 'closing' });

  // Profit view: what the business earned, apart from cash timing.
  const margin = (t.cash_sale - t.cash_cost) + (t.credit_sale - t.credit_cost);
  const profit = profitOf(t);
  const profitRows = [
    { detail: 'Margin on cash-store items', amount: fromCents(t.cash_sale - t.cash_cost), _kind: '' },
    { detail: 'Margin on credit-store items', amount: fromCents(t.credit_sale - t.credit_cost), _kind: '' },
    { detail: 'Delivery charges', amount: fromCents(t.delivery), _kind: '' },
    { detail: 'Less fuel', amount: fromCents(-t.fuel), _kind: '' },
    { detail: 'Less office rent', amount: fromCents(-t.rent), _kind: '' },
    { detail: 'Less other expenses', amount: fromCents(-t.expense), _kind: '' },
    { detail: 'Other income', amount: fromCents(t.income), _kind: '' },
    { detail: 'Net Profit for the Period', amount: fromCents(profit), _kind: 'closing' },
    { detail: 'Owed to credit stores for this period\'s sales (at cost)', amount: fromCents(t.credit_cost), _kind: 'memo' },
  ];

  // Day by day, each day opening with the previous day's closing.
  let run = openingC;
  const dayRows = inPeriod.map((d) => {
    const o = run; run += cashIn(d) - cashOut(d);
    return { date: d.date, orders: d.orders, opening: fromCents(o), cash_in: fromCents(cashIn(d)), cash_out: fromCents(cashOut(d)), closing: fromCents(run), profit: fromCents(profitOf(d)), _kind: run < 0 ? 'negative' : '' };
  });

  const entryRows = entries.filter((e) => inRange(e.date, f.from, f.to))
    .sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference))
    .map((e) => ({ ...e, status: e.status === 'pending' || e.status === 'draft' ? `${e.status} (not approved yet)` : e.status, cash_in: fromCents(e.cash_in), cash_out: fromCents(e.cash_out) }));
  // Only the chosen period: earlier days were collected just to carry the balance forward.
  const fuelByRider = new Map();
  for (const e of fuelEntries) {
    if (!inRange(e.date, f.from, f.to)) continue;
    if (!fuelByRider.has(e.riderId)) fuelByRider.set(e.riderId, { rider: e.rider, entries: 0, km: 0, amount: 0 });
    const r = fuelByRider.get(e.riderId);
    r.entries += 1; r.km += e.km; r.amount += e.amount;
  }
  const riderRows = [...fuelByRider.values()]
    .map((r) => ({ rider: r.rider, entries: r.entries, km: Math.round(r.km * 10) / 10, amount: fromCents(r.amount), per_km: r.km ? fromCents(r.amount / r.km) : 0 }))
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
    actions: ['opening', 'expense', 'income'],
    notes: [
      `${period}: opening ${rs(openingC)} + cash in ${rs(totalIn)} - cash out ${rs(totalOut)} = closing ${rs(net)}. Net profit ${rs(profit)}.`,
      ...(opening.date ? [] : ['The opening balance is not set, so the day book starts from zero. Press "Set opening balance" and enter the cash in hand on a date; every later day then carries its closing forward.']),
      ...(opening.date && f.from && f.from < opening.date ? [`The opening balance was set on ${dmy(opening.date)}; days before it start from zero.`] : []),
      'Sales and purchases are dated on delivery. Customer payments are counted as cash unless the order was paid by wallet or card.',
      'Expenses and income waiting for approval are included and marked "not approved yet"; rejected expenses and cancelled vouchers are left out. Rider hand-ins, receipts from stores and bank cash are transfers, not income.',
    ],
    sections: [
      statement,
      { title: 'Profit for the period', layout: 'statement', columns: [text('detail', 'Details'), money('amount', 'Amount')], rows: profitRows, totals: {}, notes: [] },
      {
        title: 'Day by day',
        columns: [date('date', 'Date'), count('orders', 'Orders'), money('opening', 'Opening'), money('cash_in', 'Cash In'), money('cash_out', 'Cash Out'), money('closing', 'Closing'), money('profit', 'Profit')],
        rows: dayRows,
        totals: { orders: t.orders, cash_in: fromCents(totalIn), cash_out: fromCents(totalOut), profit: fromCents(profit) },
        notes: [],
      },
      {
        title: 'Expenses and other income',
        columns: [date('date', 'Date'), text('type', 'Type'), text('reference', 'Reference'), text('party', 'Paid To / From'), text('details', 'Details'), text('status', 'Status'), money('cash_in', 'Cash In'), money('cash_out', 'Cash Out')],
        rows: entryRows,
        totals: { cash_in: fromCents(t.income), cash_out: fromCents(t.rent + t.expense) },
        notes: [],
      },
      {
        title: 'Fuel by rider',
        columns: [text('rider', 'Rider'), count('entries', 'Entries'), count('km', 'GPS km'), money('amount', 'Fuel'), money('per_km', 'Per km')],
        rows: riderRows,
        totals: { entries: riderRows.reduce((s, r) => s + r.entries, 0), km: Math.round(t.fuel_km * 10) / 10, amount: fromCents(t.fuel) },
        notes: [],
      },
    ],
  };
}

module.exports = { cashDayBook, getOpening, setOpening, collect, RENT };
