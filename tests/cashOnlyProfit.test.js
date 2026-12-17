const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const { checkPrice, cashOnlyProfit, OPTIONS, CHECKS } = require('../services/cashOnlyProfit');
const financial = require('../routes/financial');
const ledger = require('../services/ledger');

const check = (over) => checkPrice({ price: 400, cost: 360, type: 'percent', value: 10, ...over });

test('a price is checked against the percent or the rupees that were set', () => {
  assert.deepEqual(check(), { set_as: 'percent', profit_set: '10%', expected: 40, profit: 40, margin: 10, difference: 0, check: 'correct' });
  const rupees = check({ type: 'amount', value: 40 });
  assert.equal(rupees.profit_set, 'Rs 40');
  assert.equal(rupees.check, 'correct');
  assert.equal(check({ price: 130, cost: 125, value: 5 }).check, 'rounded', '6.50 asked, 5 earned: cost rounded to Rs 5');
  assert.equal(check({ price: 220, cost: 198, type: 'amount', value: 20 }).check, 'mismatch', '198 is not a rounded cost');
  assert.equal(check({ cost: 350 }).check, 'mismatch');
  assert.equal(check({ cost: 350 }).difference, 10);
  assert.equal(check({ cost: 363 }).check, 'mismatch', 'more than rounding can explain');
});

test('a cost rounded down for a minimum margin counts as rounding, only with a minimum', () => {
  const line = { price: 138, cost: 130, type: 'percent', value: 3 }; // 4.14 asked, 8 earned
  assert.equal(checkPrice({ ...line, minPercent: 3 }).check, 'rounded');
  assert.equal(checkPrice(line).check, 'mismatch');
});

test('missing cost, loss, no profit and below the minimum are told apart', () => {
  assert.equal(check({ cost: null }).check, 'no_cost');
  assert.equal(check({ cost: null }).profit, null, 'no cost is not a 100% profit');
  assert.equal(check({ cost: 0 }).check, 'no_cost');
  assert.equal(check({ price: 0 }).check, 'no_price');
  assert.equal(check({ cost: 410 }).check, 'loss');
  assert.equal(check({ cost: 400, type: 'amount', value: 0 }).check, 'no_profit');
  assert.equal(check({ minPercent: 12 }).check, 'below_min');
  assert.equal(check({ minPercent: 10 }).check, 'correct');
  assert.equal(check({ type: null, value: null }).check, 'unset');
  assert.equal(check({ typed: true }).check, 'typed', 'a typed cost is not compared with the product setting');
  assert.equal(check({ price: 0, free: true, sold: true }).check, 'free');
  assert.equal(check({ price: 0, cost: 0, sold: true }).check, 'zero');
  assert.equal(check({ price: 0, sold: true }).check, 'loss', 'a Rs 0 sale that was paid for');
});

const filters = (options = {}, more = {}) => ({ from: null, to: null, storeId: null, options: { view: '', set_as: '', check: '', search: '', ...options }, ...more });
const productsDb = () => fakeDb((q) => {
  if (/^SELECT id, name, payment_term FROM stores/.test(q)) return [[{ id: 1, name: 'Bakery', payment_term: 'Cash Only' }, { id: 2, name: 'Credit Shop', payment_term: 'Credit' }]];
  if (/min_margin_percent FROM stores WHERE id IN/.test(q)) return [[{ id: 1, owner_id: 9, payment_term: 'Cash Only', min_margin_percent: null }]];
  if (/information_schema/.test(q)) return [[{ n: 1 }]];
  if (/manual_variant_cost_override, c.name AS category/.test(q)) return [[
    { id: 10, profit_value: 10, manual_variant_cost_override: 0, category: 'Cakes', manual_product: 0 },
    { id: 11, profit_value: 30, manual_variant_cost_override: 1, category: 'Cakes', manual_product: 0 },
    { id: 12, profit_value: 0, manual_variant_cost_override: 0, category: null, manual_product: 1 },
  ]];
  if (/FROM products p WHERE p.store_id IN/.test(q)) return [[
    { id: 10, store_id: 1, name: 'Plain Cake', price: '400.00', cost_price: '360.00', is_available: 1, profit_type: 'percent' },
    { id: 11, store_id: 1, name: 'Fruit Cake', price: '500.00', cost_price: '470.00', is_available: 1, profit_type: 'amount' },
    { id: 12, store_id: 1, name: 'One-off', price: '100.00', cost_price: '100.00', is_available: 1, profit_type: null },
  ]];
  if (/FROM product_size_prices psp/.test(q)) return [[
    { product_id: 11, size_id: 1, unit_id: null, price: '500.00', cost_price: '470.00', label: '1 lb' },
    { product_id: 11, size_id: 2, unit_id: null, price: '900.00', cost_price: '950.00', label: '2 lb' },
  ]];
  return undefined;
});

test('the products view lists every size of Cash Only stores and leaves one-off order items out', async () => {
  const data = await cashOnlyProfit(productsDb().db, filters());
  assert.deepEqual(data.rows.map((r) => [r.product, r.size, r.profit_set, r.check]), [
    ['Fruit Cake', '1 lb', 'Cost typed', 'typed'], ['Fruit Cake', '2 lb', 'Cost typed', 'loss'], ['Plain Cake', '', '10%', 'correct'],
  ]);
  const [stores] = data.sections;
  assert.deepEqual(stores.rows.map((s) => [s.store, s.lines, s.by_percent, s.by_typed, s.attention]), [['Bakery', 3, 1, 2, 1]]);
});

test('the filters narrow the rows, the cards and the store list together', async () => {
  const only = async (options) => cashOnlyProfit(productsDb().db, filters(options));
  assert.equal((await only({ set_as: 'percent' })).rows.length, 1);
  assert.equal((await only({ check: 'attention' })).rows[0].size, '2 lb');
  const found = await only({ search: 'plain' });
  assert.equal(found.cards.find((c) => c.label === 'Prices').value, 1);
  assert.equal(found.sections[0].rows[0].lines, 1);
  assert.deepEqual((await only({ search: 'nothing like it' })).rows, []);
});

test('a card keeps its count when another is picked, and says which rows it stands for', async () => {
  const data = await cashOnlyProfit(productsDb().db, filters({ check: 'attention' }));
  const card = (label) => data.cards.find((c) => c.label === label);
  assert.equal(data.rows.length, 1);
  assert.deepEqual([card('Prices').value, card('Set in %').value, card('Cost typed').value, card('Needs attention').value], [3, 1, 2, 1]);
  assert.deepEqual(card('Needs attention').filter, { set_as: '', check: 'attention' });
  assert.deepEqual(data.cards.filter((c) => c.active).map((c) => c.label), ['Needs attention']);
  assert.deepEqual(data.sections.map((s) => s.title), ['Products', 'By store']);
  for (const c of data.cards.filter((x) => x.filter)) {
    assert.equal((await cashOnlyProfit(productsDb().db, filters(c.filter))).rows.length, c.value, c.label);
  }
  assert.equal(data.rows[0]._product, 11, 'the row opens its product');
});

test('every check can be chosen in the filter', () => {
  const listed = OPTIONS.find((o) => o.key === 'check').values.map(([v]) => v);
  assert.deepEqual(listed, ['', 'attention', ...Object.keys(CHECKS)]);
});

test('the route needs its own right and ignores a filter value that is not listed', async (t) => {
  clearAccountStatusCache();
  t.mock.method(ledger, 'syncLedgerIfStale', async () => {});
  const staff = { id: 7, user_type: 'standard_user', email: 's@x.pk' };
  const open = (held, url) => {
    const base = productsDb();
    return request(financial, '/api/financial', fakeDb(async (q, p) => {
      const account = activeAccount(q, 'standard_user');
      if (account) return account;
      if (/FROM user_permissions/.test(q) && /LIKE 'report/.test(q)) return [[{ 1: 1 }]];
      if (/FROM user_permissions WHERE user_id = \? AND permission_key/.test(q)) return [p.slice(1).some((k) => held.includes(k)) ? [{ 1: 1 }] : []];
      return base.db.execute(q, p);
    }).db, { path: `/api/financial/reports-centre${url}`, user: staff });
  };
  assert.equal((await open(['report_centre_cash_store_check'], '/cash-only-profit')).status, 403);
  const ok = await open(['report_centre_cash_only_profit'], '/cash-only-profit?check=made-up&set_as=percent');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.rows.map((r) => r.product), ['Plain Cake']);
  const listed = await open(['report_centre_cash_only_profit'], '');
  assert.equal(listed.body.reports[0].storeTerm, 'cash only');
  assert.equal(listed.body.reports[0].options.length, 4);
});
