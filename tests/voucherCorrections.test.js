const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const { isOwnerEmail } = require('../utils/branches');
const { correct } = require('../services/voucherCorrections');
const { checkDocumentUpdate } = require('../utils/financeControls');
const financial = require('../routes/financial');

test.beforeEach(() => clearAccountStatusCache());

const OWNER = { id: 1 };
const VOUCHER = { id: 85, voucher_number: 'CPV-20261215-BKFD6K', voucher_date: '2026-12-15', payee_name: 'M Hassan', payee_type: 'rider', payee_id: 13, amount: '7657.00', status: 'approved', branch_id: 1 };
const RECEIPT = { id: 31, voucher_number: 'CRV-20261216-3NB1FC', voucher_date: '2026-12-16', payer_name: 'Faizan Aziz', payer_type: 'rider', payer_id: 3, amount: '3187.00', status: 'received', branch_id: 1 };

function money({ doc, wallet = [], moves = [], reset = '2026-10-31', failOn = null }) {
  const writes = [];
  const { db, log } = fakeDb((q, p) => {
    if (failOn && failOn.test(q)) throw new Error('database went away');
    if (/^(INSERT|UPDATE)/.test(q)) writes.push({ q, p });
    if (/^SELECT \* FROM (cash_|admin_|journal_)/.test(q)) return [doc ? [doc] : []];
    if (/LIKE 'JV-RESET-%'/.test(q)) return [[{ day: reset }]];
    if (/FROM wallet_transactions wt JOIN wallets/.test(q)) return [wallet];
    if (/FROM rider_cash_movements/.test(q) && /^SELECT/.test(q)) return [moves];
    if (/FROM riders WHERE id/.test(q)) return [[{ name: 'Faizan Aziz' }]];
    if (/^SELECT balance FROM wallets/.test(q)) return [[{ balance: 3187 }]];
    if (/^SELECT first_name/.test(q)) return [[{ first_name: 'Admin', last_name: 'User', email: 'admin@servenow.com' }]];
    return undefined;
  });
  return { db, log, writes };
}
const handIn = [{ id: 900, wallet_id: 5, type: 'debit', amount: '3187.00', description: 'Cash submission via CRV CRV-20261216-3NB1FC', reference_type: 'rider_cash_movement', reference_id: '12405', rider_id: 3 }];
const refuses = (promise, code, words) => assert.rejects(promise, (e) => { assert.equal(e.statusCode, code, e.message); assert.match(e.message, words); return true; });

test('owners: both accounts, and nobody else', () => {
  assert.ok(isOwnerEmail('admin@servenow.com'));
  assert.ok(isOwnerEmail(' Nazir@ServeNow.pk '));
  for (const other of ['nazirahmed@servenow.pk', 'nazirmanager@servenow.pk', 'admin@google.com', '', null]) assert.equal(isOwnerEmail(other), false);
});

test('void: the voucher is kept, marked cancelled, its log entry reversed, and the history saved, all in one transaction', async () => {
  const { db, log, writes } = money({ doc: VOUCHER });
  const r = await correct(db, { type: 'payment_voucher', id: 85, action: 'void', reason: 'Entered twice', expectedStatus: 'approved', user: OWNER });
  assert.equal(r.to_status, 'cancelled');
  assert.ok(!log.some((q) => /^DELETE/.test(q)));
  assert.ok(writes.some((w) => /UPDATE financial_transactions SET status = 'reversed'/.test(w.q) && w.p[1] === VOUCHER.voucher_number));
  assert.ok(!writes.some((w) => /INSERT INTO wallet_transactions/.test(w.q)), 'paying a rider never touched a wallet, so voiding must not either');
  const saved = writes.find((w) => /INSERT INTO finance_corrections/.test(w.q));
  assert.deepEqual(saved.p.slice(0, 8), ['payment_voucher', 85, VOUCHER.voucher_number, 'void', 'Entered twice', 'approved', 'cancelled', 7657]);
  assert.match(saved.p[11], /admin@servenow\.com/);
  const begin = log.indexOf('BEGIN');
  const commit = log.indexOf('COMMIT');
  assert.ok(begin >= 0 && commit > log.findIndex((q) => /INSERT INTO finance_corrections/.test(q)));
  assert.ok(log.findIndex((q) => /CREATE TABLE/.test(q)) < begin, 'a CREATE inside the transaction would end it');
});

test('unapprove: back to draft with the approval cleared; an expense goes back to pending', async () => {
  const a = money({ doc: VOUCHER });
  const r = await correct(a.db, { type: 'payment_voucher', id: 85, action: 'unapprove', reason: 'Wrong amount', user: OWNER });
  assert.equal(r.to_status, 'draft');
  assert.ok(a.writes.some((w) => /approved_by = NULL, approved_at = NULL, paid_by = NULL, paid_at = NULL/.test(w.q)));
  const b = money({ doc: { id: 4, expense_number: 'EXP-4', expense_date: '2026-12-10', vendor_name: 'X', amount: 500, status: 'paid' } });
  assert.equal((await correct(b.db, { type: 'expense', id: 4, action: 'unapprove', reason: 'Wrong amount', user: OWNER })).to_status, 'pending');
});

test('voiding a rider receipt gives the cash back to the rider once, and cancels the hand-in', async () => {
  const { db, writes } = money({ doc: RECEIPT, wallet: handIn, moves: [{ id: 12405, movement_number: 'RCM-1' }] });
  const r = await correct(db, { type: 'receipt_voucher', id: 31, action: 'void', reason: 'Entered twice', user: OWNER });
  const entry = writes.filter((w) => /INSERT INTO wallet_transactions/.test(w.q));
  assert.equal(entry.length, 1);
  assert.deepEqual(entry[0].p.slice(0, 6), [5, 'credit', 3187, 'Reversal of Cash submission via CRV CRV-20261216-3NB1FC', 'rider_cash_movement', RECEIPT.voucher_number]);
  assert.ok(writes.some((w) => /UPDATE rider_cash_movements SET status = 'cancelled'/.test(w.q) && w.p[0] === 12405));
  assert.ok(r.effects.some((e) => /Faizan Aziz's cash to hand in goes up by Rs 3,187\.00/.test(e)));

  // Already reversed once (unapproved, then not approved again): nothing more to give back.
  const reversed = [...handIn, { ...handIn[0], id: 901, type: 'credit', description: 'Reversal of Cash submission via CRV CRV-20261216-3NB1FC', reference_id: RECEIPT.voucher_number }];
  const again = money({ doc: RECEIPT, wallet: reversed });
  await correct(again.db, { type: 'receipt_voucher', id: 31, action: 'void', reason: 'Entered twice', user: OWNER });
  assert.ok(!again.writes.some((w) => /INSERT INTO wallet_transactions/.test(w.q)));
});

test('preview says what would happen and writes nothing', async () => {
  const { db, log, writes } = money({ doc: RECEIPT, wallet: handIn, moves: [{ id: 12405, movement_number: 'RCM-1' }] });
  const r = await correct(db, { type: 'receipt_voucher', id: 31, action: 'void', preview: true, user: OWNER });
  assert.equal(writes.length, 0);
  assert.ok(log.includes('ROLLBACK') && !log.includes('COMMIT'));
  assert.equal(r.amount, 3187);
  assert.ok(r.effects.length >= 4);
});

test('refused, with nothing written', async () => {
  const run = (doc, opts = {}, db = {}) => { const m = money({ doc, ...db }); return [correct(m.db, { type: 'payment_voucher', id: 85, action: 'void', reason: 'Entered twice', user: OWNER, ...opts }), m]; };
  const cases = [
    [run(VOUCHER, { reason: 'no' }), 400, /reason/],
    [run(null), 404, /not found/],
    [run(VOUCHER, { expectedStatus: 'draft' }), 409, /Refresh/],
    [run({ ...VOUCHER, status: 'cancelled' }), 409, /already/],
    [run({ ...VOUCHER, status: 'draft' }, { action: 'unapprove' }), 409, /not approved/],
    [run({ ...VOUCHER, voucher_date: '2026-10-31' }), 409, /balance reset of 31-10-2026/],
    [run({ ...VOUCHER, voucher_number: 'JV-RESET-20261030', total_amount: 1, status: 'posted' }, { type: 'journal_voucher' }), 409, /balance reset voucher/],
    [run({ ...VOUCHER, status: 'posted' }, { type: 'journal_voucher', action: 'unapprove' }), 400, /Void it and enter it again/],
    [run(VOUCHER, {}, { wallet: [{ wallet_id: 1, type: 'credit', amount: 5, description: `Correction for ${VOUCHER.voucher_number} by hand` }] }), 409, /Another wallet entry/],
  ];
  for (const [[promise, m], code, words] of cases) {
    await refuses(promise, code, words);
    assert.equal(m.writes.length, 0, String(words));
    assert.ok(!m.log.includes('COMMIT'));
  }
});

test('a failure half way undoes everything', async () => {
  const { db, log } = money({ doc: RECEIPT, wallet: handIn, failOn: /INSERT INTO finance_corrections/ });
  await assert.rejects(correct(db, { type: 'receipt_voucher', id: 31, action: 'void', reason: 'Entered twice', user: OWNER }), /went away/);
  assert.ok(log.includes('ROLLBACK') && !log.includes('COMMIT'));
});

test('only an owner can void: other admins and staff with every approval right are told it does not exist', async () => {
  const call = async (type, email, action = 'void') => {
    clearAccountStatusCache();
    const writes = [];
    const { db } = fakeDb((q) => {
      if (/SELECT email, user_type, is_active, branch_id FROM users/.test(q)) return [[{ email, user_type: type, is_active: 1, branch_id: null }]];
      const a = activeAccount(q, type);
      if (a) return a;
      if (/^(INSERT|UPDATE)/.test(q)) writes.push(q);
      if (/FROM user_permissions/.test(q)) return [[{ 1: 1 }]];
      if (/FROM cash_payment_vouchers/.test(q)) return [[VOUCHER]];
      if (/LIKE 'JV-RESET-%'/.test(q)) return [[{ day: null }]];
      return undefined;
    });
    const r = await request(financial, '/api/financial', db, { method: 'POST', path: `/api/financial/payment-vouchers/85/${action}`, user: { id: 9, user_type: type, email: 'admin@servenow.com' }, body: { reason: 'Entered twice' } });
    return { status: r.status, wrote: writes.length };
  };
  assert.equal((await call('admin', 'admin@servenow.com')).status, 200);
  assert.equal((await call('admin', 'nazir@servenow.pk', 'unapprove')).status, 200);
  assert.deepEqual(await call('admin', 'nazirmanager@servenow.pk'), { status: 404, wrote: 0 });
  assert.deepEqual(await call('standard_user', 'admin@servenow.com'), { status: 404, wrote: 0 });
});

test('approving an approved voucher again is refused, and its purpose is locked', async () => {
  const { db } = fakeDb((q) => (/FROM cash_payment_vouchers/.test(q) ? [[{ ...VOUCHER, purpose: 'Salary' }]] : undefined));
  const admin = { id: 1, user_type: 'admin' };
  assert.match((await checkDocumentUpdate(db, admin, 'payment_voucher', 85, { status: 'approved' })).message, /already approved/);
  assert.match((await checkDocumentUpdate(db, admin, 'payment_voucher', 85, { purpose: 'Other' })).message, /purpose cannot be changed/);
  assert.equal(await checkDocumentUpdate(db, admin, 'payment_voucher', 85, { status: 'paid' }), null);
});
