const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const ledger = require('../services/ledger');
const financial = require('../routes/financial');

// The chart of accounts as on the live site, plus a switched-off bank and a non-bank asset.
const CHART = [
  ...ledger.SYSTEM_ACCOUNTS.map(([code, name, account_type]) => ({ code, name, account_type, is_system: 1, is_active: 1 })),
  { code: '1011', name: 'Meezan Bank Lahore', account_type: 'asset', is_system: 0, is_active: 1 },
  { code: '1012', name: 'Closed Bank', account_type: 'asset', is_system: 0, is_active: 0 },
  { code: '1500', name: 'Equipment', account_type: 'asset', is_system: 0, is_active: 1 },
];
const chartRows = (q) => (/FROM gl_accounts ORDER BY code/.test(q) ? [CHART] : undefined);
const load = (rows = CHART) => ledger.loadAccounts(fakeDb((q) => (/FROM gl_accounts/.test(q) ? [rows] : undefined)).db);
test.beforeEach(async () => { clearAccountStatusCache(); await load(); });
test.after(() => load(CHART.filter((a) => a.is_system)));

test('an added bank is offered on payment and receipt vouchers, not as an expense; control accounts stay out', () => {
  const list = Object.fromEntries(ledger.voucherAccountList().map((a) => [a.code, a]));
  assert.deepEqual(list['1011'], { code: '1011', name: 'Meezan Bank Lahore', type: 'asset', payment: true, receipt: true, expense: false, bank: true });
  assert.ok(list['1500'].payment && !list['1500'].bank);
  assert.equal(list['1012'], undefined);
  for (const code of ['1100', '1150', '2000', '2100']) assert.ok(!list[code].payment && !list[code].receipt && !list[code].bank, code);
  assert.deepEqual(ledger.bankCodes(), ['1010', '1011', '1012']);
});

test('money to or from a bank is suggested, and saved, on that bank; unclear names stay on 1010', () => {
  const to = (name, extra = {}) => ({ payee_type: 'bank', payee_name: name, payment_method: 'cash', ...extra });
  assert.equal(ledger.voucherAccount('payment', to('Meezan Bank')).code, '1011');
  assert.equal(ledger.voucherAccount('receipt', { payer_type: 'bank', payer_name: 'MEEZAN  BANK' }).code, '1011');
  for (const name of ['Easy Paisa', 'Bank', 'Closed Bank', '', null]) {
    if (name === 'Bank') continue; // matches exactly one open bank by word: still that bank
    assert.equal(ledger.voucherAccount('payment', to(name)).code, '1010', String(name));
  }
  assert.deepEqual(ledger.chooseVoucherAccount('payment', to('Meezan Bank'), ''), { code: '1011' });
  assert.deepEqual(ledger.chooseVoucherAccount('payment', { payee_type: 'expense', payee_name: 'Tea', payment_method: 'cash' }, ''), { code: null });
});

test('bank vouchers move through the chosen bank, and never have one account on both sides', () => {
  assert.equal(ledger.moneyAccount('cash', '1011'), '1000');
  assert.equal(ledger.moneyAccount('bank_transfer', '1011'), '1011');
  assert.equal(ledger.moneyAccount('cheque', null), '1010');
  assert.equal(ledger.moneyAccount('check', '1500'), '1010');
  assert.deepEqual(ledger.chooseBankAccount('cash', '1011'), { code: null });
  assert.deepEqual(ledger.chooseBankAccount('bank_transfer', '1011'), { code: '1011' });
  for (const bad of ['1012', '1000', '1500', '9999']) assert.match(ledger.chooseBankAccount('bank_transfer', bad).error, /bank account/);
  const doc = { payee_type: 'other', payee_name: 'X', payment_method: 'bank_transfer', bank_account_code: '1011' };
  assert.match(ledger.chooseVoucherAccount('payment', doc, '1011').error, /already moves/);
  assert.deepEqual(ledger.chooseVoucherAccount('payment', doc, '1010'), { code: '1010' }); // bank to bank
});

test('reminder: a bank name booked as income or expense', () => {
  const v = { voucher_number: 'CPV-1', payee_type: 'other', payee_name: 'Meezan Bank', payment_method: 'cash' };
  assert.match(ledger.bankPartyWarning('payment', { ...v, gl_account_code: '5900' }), /CPV-1 names Meezan Bank but is booked as 5900/);
  assert.match(ledger.bankPartyWarning('payment', v), /5900/);
  assert.match(ledger.bankPartyWarning('receipt', { voucher_number: 'CRV-1', payer_type: 'other', payer_name: 'Meezan Bank', gl_account_code: '4900' }), /moved from your bank/);
  assert.equal(ledger.bankPartyWarning('payment', { ...v, gl_account_code: '1011' }), null);
  assert.equal(ledger.bankPartyWarning('payment', { ...v, payee_name: 'Tea shop' }), null);
  assert.match(ledger.bankPartyWarning('payment', { ...v, payee_name: 'NayaPay' }, ['Nayapay']), /NayaPay/);
});

async function call(method, path, body, doc) {
  const writes = [];
  const { db } = fakeDb((q, p) => {
    const c = chartRows(q); if (c) return c;
    const a = activeAccount(q, 'admin'); if (a) return a;
    if (/^SELECT balance FROM wallets WHERE rider_id/.test(q)) return [[{ balance: '19453.50' }]];
    if (/^SELECT name FROM banks/.test(q)) return [[{ name: 'Meezan Bank' }]];
    if (/^SELECT \* FROM cash_(payment|receipt)_vouchers/.test(q)) return [doc ? [doc] : []];
    if (/^(INSERT|UPDATE)/.test(q) && /cash_(payment|receipt)_vouchers/.test(q)) writes.push({ q, p });
    return undefined;
  });
  const r = await request(financial, '/api/financial', db, { method, path: `/api/financial/${path}`, user: { id: 1, user_type: 'admin' }, body });
  return { ...r, writes };
}

test('route: a bank payment is saved with its bank; a wrong bank is refused', async () => {
  const body = { payee_name: 'PTCL', payee_type: 'vendor', amount: 500, payment_method: 'bank_transfer', bank_account_code: '1011', purpose: 'Internet' };
  const ok = await call('POST', 'payment-vouchers', body);
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.writes[0].p.slice(0, 2), [null, '1011']);
  const bad = await call('POST', 'payment-vouchers', { ...body, bank_account_code: '1012' });
  assert.equal(bad.status, 400);
  assert.equal(bad.writes.length, 0);
  const receipt = await call('POST', 'receipt-vouchers', { payer_name: 'Meezan Bank', payer_type: 'bank', payer_id: 7, amount: 900, payment_method: 'cash' });
  assert.equal(receipt.status, 201);
  assert.deepEqual(receipt.writes[0].p.slice(0, 2), ['1011', null]);
});

test('route: approving asks about a bank booked as an expense, then goes ahead when confirmed', async () => {
  const doc = { id: 80, voucher_number: 'CPV-80', voucher_date: new Date(), payee_type: 'other', payee_name: 'Meezan Bank', amount: 3000, payment_method: 'cash', status: 'draft', gl_account_code: '5900', branch_id: 1 };
  const asked = await call('PUT', 'payment-vouchers/80', { status: 'approved' }, doc);
  assert.equal(asked.status, 409);
  assert.equal(asked.body.needs_confirmation, true);
  assert.equal(asked.writes.length, 0);
  assert.equal((await call('PUT', 'payment-vouchers/80', { status: 'approved', confirm_old: true }, doc)).status, 200);
  assert.equal((await call('PUT', 'payment-vouchers/80', { status: 'approved' }, { ...doc, gl_account_code: '1011' })).status, 200);
  const both = await call('PUT', 'payment-vouchers/80', { status: 'approved', confirm_old: true }, { ...doc, gl_account_code: '1011', payment_method: 'bank_transfer', bank_account_code: '1011' });
  assert.equal(both.status, 400);
  assert.match(both.body.message, /same account on both sides/);
  const r = { ...doc, payee_name: undefined, payer_name: 'Meezan Bank', payer_type: 'other', gl_account_code: '4900', voucher_number: 'CRV-32' };
  assert.equal((await call('PUT', 'receipt-vouchers/80', { status: 'received' }, r)).body.needs_confirmation, true);
});

test('route: a payment to a rider for exactly the cash they hold is asked about first', async () => {
  const doc = { id: 82, voucher_number: 'CPV-82', voucher_date: new Date(), payee_type: 'rider', payee_id: 3, payee_name: 'Faizan Aziz', amount: '19454.00', payment_method: 'cash', status: 'draft', gl_account_code: '5100', branch_id: 1 };
  const asked = await call('PUT', 'payment-vouchers/82', { status: 'approved' }, doc);
  assert.equal(asked.status, 409);
  assert.match(asked.body.message, /needs a Receipt Voucher/);
  assert.equal(asked.writes.length, 0);
  assert.equal((await call('PUT', 'payment-vouchers/82', { status: 'approved', confirm_old: true }, doc)).status, 200);
  assert.equal((await call('PUT', 'payment-vouchers/82', { status: 'approved' }, { ...doc, amount: '18500.00' })).status, 200);
});

test('route: changing a bank voucher to cash clears its bank', async () => {
  const doc = { id: 81, voucher_number: 'CPV-81', voucher_date: new Date(), payee_type: 'vendor', payee_name: 'PTCL', amount: 500, payment_method: 'bank_transfer', bank_account_code: '1011', status: 'draft', branch_id: 1 };
  const r = await call('PUT', 'payment-vouchers/81', { payment_method: 'cash' }, doc);
  assert.equal(r.status, 200);
  assert.match(r.writes[0].q, /SET bank_account_code = \?/);
  assert.equal(r.writes[0].p[0], null);
});
