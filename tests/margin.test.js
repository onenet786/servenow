// Minimum profit margin of Cash Only stores: the arithmetic, where it is enforced, and the admin page's routes.
const test = require('node:test');
const assert = require('node:assert');
const { fakeDb, activeAccount, request } = require('./helpers');
const { clearAccountStatusCache } = require('../middleware/auth');
const m = require('../utils/margin');
const products = require('../routes/products');
const margin = require('../routes/margin');

test.beforeEach(() => clearAccountStatusCache());

const ADMIN = { id: 1, user_type: 'admin', email: 'admin@servenow.com' };
const OWNER = { id: 50, user_type: 'store_owner', email: 'o@servenow.pk' };

// ------------------------------------------------------------------ the rule

test('the lowest price is a percent of the sale price, up to the next Rs 5', () => {
  assert.equal(m.minPrice(1000, 5), 1055);
  assert.equal(m.minPrice(950, 5), 1000, 'an exact answer is not pushed up a step');
  assert.equal(m.minPrice(500, 5), 530);
  for (let cost = 1; cost < 3000; cost += 7) {
    for (const p of [1, 5, 7.5, 12, 33.33, 90]) {
      const price = m.minPrice(cost, p);
      assert.ok(m.meets(price, cost, p), `${cost} at ${p}%`);
      assert.ok(!m.meets(price - 5, cost, p), `${cost} at ${p}% is not the lowest`);
      assert.ok(m.meets(price, m.maxCost(price, p), p));
    }
  }
});

test('a percent is 0 to 90, empty means not set, anything else is refused', () => {
  assert.equal(m.parsePercent(''), null);
  assert.equal(m.parsePercent(null), null);
  assert.equal(m.parsePercent('0'), 0);
  assert.equal(m.parsePercent('7.456'), 7.46);
  for (const wrong of ['abc', -1, 90.5, 100, Infinity]) assert.equal(m.parsePercent(wrong), undefined, String(wrong));
});

test('only Cash Only stores have a minimum; a store value replaces the common one', () => {
  const store = (payment_term, own = null) => ({ payment_term, min_margin_percent: own });
  assert.equal(m.effectivePercent(store('Cash Only'), 5), 5);
  assert.equal(m.effectivePercent(store('Cash Only', '8.00'), 5), 8);
  assert.equal(m.effectivePercent(store('Cash Only', '0.00'), 5), 0, '0 on a store means none');
  assert.equal(m.effectivePercent(store('Cash Only'), null), 0, 'off until set');
  for (const term of ['Credit', 'Credit with Discount', 'Cash with Discount', null]) assert.equal(m.effectivePercent(store(term, 8), 5), 0);
});

test('a cost rounded to Rs 5 never eats a margin that was enough', () => {
  assert.equal(m.roundAutoCost(130, 123.5, 5), 120);
  assert.equal(m.roundAutoCost(130, 123.5, 0), 125, 'no minimum: as before');
  assert.equal(m.roundAutoCost(130, 128, 5), 130, 'a profit that was too low stays too low');
});

test('a saved line below the minimum passes only while nothing about its price changes', () => {
  const saved = [{ size_id: 4, price: '100.00', cost_price: '100.00' }];
  assert.equal(m.tooLow([{ size_id: 4, price: 100, cost: 100 }], 5, saved).length, 0);
  assert.equal(m.tooLow([{ size_id: 4, price: 102, cost: 100 }], 5, saved).length, 1);
  assert.equal(m.tooLow([{ size_id: 5, price: 100, cost: 100 }], 5, saved).length, 1, 'another size');
  assert.equal(m.tooLow([{ size_id: 4, price: 1, cost: 100 }], 0).length, 0);
});

test("a shop's new price keeps the margin the product earned, never less than the minimum", () => {
  assert.equal(m.priceForShopPrice(500, 5), 530);
  assert.equal(m.priceForShopPrice(600, 5, { price: 530, cost_price: 500, profit_type: 'amount' }), 635);
  assert.equal(m.priceForShopPrice(600, 5, { price: 600, cost_price: 500, profit_type: 'amount' }), 700);
  assert.equal(m.priceForShopPrice(600, 5, { price: 625, cost_price: 500, profit_type: 'percent' }), 750);
});

// ------------------------------------------------------------------ saving products

const bare = (v) => String(v).replace(/[`"]/g, '');

// One store and one saved product. Remembers what is written to products and to the size prices.
function shop({ term = 'Cash Only', own = null, common = '5', product = {}, variants = [], userType = 'admin' } = {}) {
  const saved = { insert: null, update: null, sizes: [] };
  const store = { id: 3, name: 'Shop', owner_id: OWNER.id, payment_term: term, min_margin_percent: own, branch_id: 1, is_active: 1 };
  const row = { id: 9, store_id: 3, name: 'Old item', price: '500.00', cost_price: '500.00', profit_type: 'amount', profit_value: '0.00', stock_quantity: 4, ...store, ...product, store_id: 3, id: 9 };
  const { db } = fakeDb((q, p) => {
    const a = activeAccount(q, userType);
    if (a) return a;
    if (/system_settings WHERE setting_key/.test(q)) return [common === null ? [] : [{ setting_value: common }]];
    if (/information_schema/.test(q)) return [[{ n: 1 }]];
    if (/FROM products p JOIN stores s/.test(q)) return [[row]];
    if (/FROM product_size_prices/.test(q)) return [variants.map((v) => ({ product_id: 9, ...v }))];
    if (/FROM stores/.test(q)) return [[store]];
    if (/^INSERT INTO products /.test(q)) {
      saved.insert = Object.fromEntries(q.match(/\(([^)]+)\)/)[1].split(',').map((f, i) => [bare(f).trim(), p[i]]));
      return [{ insertId: 77 }];
    }
    if (/^UPDATE products SET/.test(q)) {
      saved.update = { ...(saved.update || {}), ...Object.fromEntries(q.match(/SET (.+) WHERE/)[1].split(',').map((f, i) => [f.split('=')[0].trim(), p[i]])) };
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO product_size_prices/.test(q)) saved.sizes.push(...p);
    return undefined;
  });
  return { db, saved };
}
const create = (db, body, user = ADMIN) => request(products, '/p', db, { method: 'POST', path: '/p', user, body: { name: 'New item', store_id: 3, stock_quantity: 5, ...body } });
const edit = (db, body, user = ADMIN) => request(products, '/p', db, { method: 'PUT', path: '/p/9', user, body });

test('a new product under the minimum is refused, also for an admin, and nothing is written', async () => {
  const { db, saved } = shop();
  const r = await create(db, { price: 1050, cost_price: 1000 });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'MARGIN_TOO_LOW');
  assert.equal(r.body.message, 'Minimum margin is 5%. Lowest price allowed Rs 1,055.');
  assert.deepEqual(r.body.lines, ['lowest price allowed Rs 1,055'], 'the message box lists each price');
  assert.equal(saved.insert, null);
});

test('the minimum itself and anything above it is saved', async () => {
  for (const price of [1055, 1400]) {
    const { db, saved } = shop();
    const r = await create(db, { price, cost_price: 1000 });
    assert.equal(r.status, 201, r.body.message);
    assert.equal(saved.insert.price, price);
    assert.equal(saved.insert.cost_price, 1000);
  }
});

test('off until set, and other payment terms are never touched', async () => {
  for (const options of [{ common: null }, { own: '0.00' }, { term: 'Credit' }]) {
    const r = await create(shop(options).db, { price: 500, cost_price: 500 });
    assert.equal(r.status, 201, JSON.stringify(options));
  }
});

test('every size must meet the minimum', async () => {
  const { db, saved } = shop();
  const r = await create(db, { size_variants: [{ size_id: 1, price: 600, cost_price: 500 }, { size_id: 2, price: 910, cost_price: 900 }], manual_variant_cost_override: true, price: 600, cost_price: 500 });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /Rs 950/);
  assert.equal(saved.insert, null);
});

test('an old product under the minimum: stock can change, its price only to the minimum or more', async () => {
  const stock = shop();
  assert.equal((await edit(stock.db, { stock_quantity: 20 })).status, 200);
  assert.equal(stock.saved.update.stock_quantity, 20);
  assert.ok(!('cost_price' in stock.saved.update), 'the cost is left alone');

  const low = shop();
  assert.equal((await edit(low.db, { price: 510, cost_price: 500 })).status, 400);
  assert.equal(low.saved.update, null);

  const high = shop();
  assert.equal((await edit(high.db, { price: 530, cost_price: 500 })).status, 200);
  assert.equal(high.saved.update.price, 530);
});

test("a store owner's price is the shop's price and the margin goes on top", async () => {
  const { db, saved } = shop({ userType: 'store_owner' });
  const r = await create(db, { price: 500 }, OWNER);
  assert.equal(r.status, 201, r.body.message);
  assert.equal(saved.insert.cost_price, 500);
  assert.equal(saved.insert.price, 530);
});

test('an owner changes the price: new app, older app, and saving it untouched', async () => {
  const product = { price: '530.00', cost_price: '500.00', profit_value: '30.00' };
  const run = async (body) => {
    const { db, saved } = shop({ userType: 'store_owner', product });
    const r = await edit(db, body, OWNER);
    assert.equal(r.status, 200, r.body.message);
    return { ...saved.update, answer: r.body.customer_price };
  };
  const changed = await run({ shop_price: 600 });
  assert.deepEqual([changed.price, changed.cost_price, changed.answer], [635, 600, 635]);
  const older = await run({ price: 600 });
  assert.deepEqual([older.price, older.cost_price], [635, 600]);
  const untouched = await run({ price: 530 });
  assert.equal(Number(untouched.price), 530, 'the margin is not added twice');
  assert.equal(Number(untouched.cost_price), 500);
});

// ------------------------------------------------------------------ the admin page

test('only a head office admin reaches the routes', async () => {
  const get = (type, branch = null) => {
    clearAccountStatusCache();
    const { db } = fakeDb((q) => activeAccount(q, type, branch));
    return request(margin, '/m', db, { path: '/m', user: { id: 5, user_type: type, branch_id: branch } });
  };
  for (const type of ['standard_user', 'store_owner', 'customer', 'rider']) assert.equal((await get(type)).status, 403, type);
  assert.equal((await get('admin', 2)).status, 403, 'a branch admin');
});

// Two Cash Only products: one at cost, one fine.
function adminDb({ price = '500.00', cost = '500.00', undone = null, current = price, email = 'admin@servenow.com' } = {}) {
  const writes = [];
  const { db, log } = fakeDb((q, p) => {
    const a = activeAccount(q, 'admin');
    if (a) return a;
    if (/^(UPDATE|INSERT)/.test(q)) { writes.push([q, p]); return [{ insertId: 12, affectedRows: 1 }]; }
    if (/^SELECT email FROM users WHERE id/.test(q)) return [[{ email }]];
    if (/information_schema/.test(q)) return [[{ n: 1 }]];
    if (/system_settings WHERE/.test(q)) return [[{ setting_value: '5' }]];
    if (/FROM margin_runs WHERE id/.test(q)) return [[{ id: 12, undone_at: undone }]];
    if (/FROM margin_run_items WHERE/.test(q)) return [[{ id: 1, product_id: 9, size_id: null, unit_id: null, old_price: '500.00', new_price: '530.00' }]];
    if (/^SELECT price FROM products/.test(q)) return [[{ price: current }]];
    if (/FROM products p WHERE p.store_id/.test(q)) return [[
      { id: 9, store_id: 3, name: 'At cost', price, cost_price: cost, is_available: 1, profit_type: 'amount' },
      { id: 10, store_id: 3, name: 'Fine', price: '700.00', cost_price: '500.00', is_available: 1, profit_type: 'amount' },
      { id: 11, store_id: 3, name: 'No cost', price: '80.00', cost_price: null, is_available: 1, profit_type: null },
    ]];
    if (/FROM stores/.test(q)) return [[{ id: 3, name: 'Shop', payment_term: 'Cash Only', min_margin_percent: null, is_active: 1 }]];
    return undefined;
  });
  return { db, log, writes };
}
const call = (db, method, path, body) => request(margin, '/m', db, { method, path: '/m' + path, user: ADMIN, body });

test('the review lists what is below with its new price, and what has no cost', async () => {
  const r = await call(adminDb().db, 'GET', '/review');
  assert.equal(r.status, 200, r.body.message);
  const [store] = r.body.stores;
  assert.deepEqual(store.below.map((l) => [l.name, l.price, l.cost, l.new_price]), [['At cost', 500, 500, 530]]);
  assert.deepEqual(store.to_fix.map((l) => [l.name, l.reason]), [['No cost', 'no_cost']]);
});

test('apply raises the price from the saved cost and records it; a changed product is skipped', async () => {
  const item = { product_id: 9, size_id: null, unit_id: null, price: 500, cost: 500 };
  const good = adminDb();
  const r = await call(good.db, 'POST', '/apply', { items: [{ ...item, new_price: 1 }, { ...item, product_id: 10, price: 700 }] });
  assert.deepEqual([r.body.changed, r.body.skipped], [1, 1]);
  assert.deepEqual(good.writes.find(([q]) => /UPDATE products SET price/.test(q))[1], [530, 9], 'the price sent by the page is not used');
  assert.ok(good.writes.some(([q, p]) => /INSERT INTO margin_run_items/.test(q) && p.includes(530)));
  assert.ok(!good.writes.some(([q]) => /SET (?:\w+ = \?, )*cost_price/.test(q)), 'cost is never written');
  assert.ok(good.log.includes('COMMIT'));

  const moved = adminDb({ cost: '480.00' });
  const s = await call(moved.db, 'POST', '/apply', { items: [item] });
  assert.deepEqual([s.body.changed, s.body.skipped, moved.writes.length], [0, 1, 0]);
});

test('undo puts the old price back, leaves a price changed later, and works once', async () => {
  const back = adminDb({ current: '530.00' });
  assert.deepEqual((await call(back.db, 'POST', '/runs/12/undo', {})).body, { success: true, restored: 1, kept: 0 });
  assert.ok(back.writes.some(([q, p]) => /UPDATE products SET price/.test(q) && Number(p[0]) === 500));

  const later = adminDb({ current: '600.00' });
  assert.deepEqual((await call(later.db, 'POST', '/runs/12/undo', {})).body, { success: true, restored: 0, kept: 1 });
  assert.ok(!later.writes.some(([q]) => /UPDATE products SET price/.test(q)));

  assert.equal((await call(adminDb({ undone: '2026-12-18' }).db, 'POST', '/runs/12/undo', {})).status, 409);
});

test('each change of the minimum is recorded with who made it; a wrong one is refused', async () => {
  const { db, writes } = adminDb();
  assert.equal((await call(db, 'PUT', '/common', { percent: 8 })).body.percent, 8);
  assert.deepEqual(writes.find(([q]) => /INSERT INTO margin_changes/.test(q))[1], [null, 5, 8, 1]);
  const wrong = adminDb();
  assert.equal((await call(wrong.db, 'PUT', '/common', { percent: 'ten' })).status, 400);
  assert.equal((await call(wrong.db, 'PUT', '/stores/3', { percent: 95 })).status, 400);
  assert.equal(wrong.writes.length, 0);
});

test('only the super admin can change the minimum, raise prices or undo; other admins only see it', async () => {
  const owner = await call(adminDb().db, 'GET', '');
  assert.equal(owner.body.can_change, true, owner.body.message);
  const other = adminDb({ email: 'manager@servenow.pk' });
  assert.equal((await call(other.db, 'GET', '')).body.can_change, false);
  for (const [method, path, body] of [['PUT', '/common', { percent: 1 }], ['PUT', '/stores/3', { percent: 1 }],
    ['POST', '/apply', { items: [{ product_id: 9, size_id: null, unit_id: null, price: 500, cost: 500 }] }], ['POST', '/runs/12/undo', {}]]) {
    const r = await call(other.db, method, path, body);
    assert.equal(r.status, 403, path);
    assert.equal(r.body.code, 'SUPER_ADMIN_ONLY');
  }
  assert.equal(other.writes.length, 0);
});

// ------------------------------------------------------------------ offers and privacy

test('an offer is counted only where it takes a good price under the minimum', () => {
  const lines = [
    { product_id: 1, price: 1000, cost: 900 }, { product_id: 2, price: 1000, cost: 500 }, { product_id: 3, price: 500, cost: 500 },
  ];
  const offer = { campaign_type: 'discount', discount_type: 'percent', discount_value: 8, apply_scope: 'all_products' };
  assert.equal(m.pricesOfferTakesBelow(lines, offer, 5), 1);
  assert.equal(m.pricesOfferTakesBelow(lines, offer, 0), 0);
});

test('customers never receive the minimum or the shop price', () => {
  const { stripStore, stripProduct } = require('../middleware/publicData');
  const store = { id: 1, min_margin_percent: 5 };
  const product = { id: 2, price: 530, shop_price: 500, size_variants: [{ price: 530, shop_price: 500 }] };
  const out = JSON.stringify([stripStore(store) || store, stripProduct(product) || product]);
  assert.match(out, /530/);
  assert.doesNotMatch(out, /min_margin|shop_price/);
});
