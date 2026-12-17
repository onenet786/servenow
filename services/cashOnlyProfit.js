// Cash Only Profit Check (Reports Centre > Stores): how the profit of every Cash Only price was
// set (a percent of the sale price, rupees, or a typed cost) and whether sale - cost agrees with it.
//
// Two views. "products" reads the prices as they are now. "sold" reads delivered order lines, with
// the setting saved on the line when it was ordered; its dates and costs come from
// utils/storeAccount, the same as the Day Book, so both show the same sale and purchase.

const margin = require('../utils/margin');
const storeAccount = require('../utils/storeAccount');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const sum = (rows, key) => round2(rows.reduce((total, r) => total + Number(r[key] || 0), 0));
const marginOf = (sale, profit) => (sale > 0 ? round2((profit / sale) * 100) : null);

const MANUAL_ORDER = 'created from admin manual order';

// A cost worked out from a profit is rounded to the nearest Rs 5, so it moves by up to 2.50. With a
// minimum margin it can be rounded down instead, which adds up to 5 to the profit.
const ROUNDING = 2.5;
const ROUNDING_DOWN = 5;

const SET_AS = { percent: 'Percent (%)', amount: 'Amount (Rs)', typed: 'Cost typed', none: 'Not set' };

// attention: something to look at. Order here is the order of the Check filter.
const CHECKS = {
  no_price: { label: 'No sale price', attention: true },
  no_cost: { label: 'No cost price', attention: true },
  loss: { label: 'Loss', attention: true },
  mismatch: { label: 'Does not match', attention: true },
  no_profit: { label: 'No profit', attention: true },
  below_min: { label: 'Below minimum', attention: true },
  correct: { label: 'Correct', tone: 'good' },
  rounded: { label: 'Correct (rounded)', tone: 'good' },
  typed: { label: 'Cost typed', tone: 'plain' },
  unset: { label: 'Profit not set', tone: 'plain' },
  free: { label: 'Free with offer', tone: 'plain' },
  zero: { label: 'Rs 0 item', tone: 'plain' },
};
const toneOf = (check) => CHECKS[check].tone || (check === 'below_min' || check === 'no_profit' ? 'warn' : 'bad');

const VIEWS = [['products', 'Products (prices now)'], ['sold', 'Sold items']];
const OPTIONS = [
  { key: 'view', label: 'Show', type: 'select', always: true, values: VIEWS },
  { key: 'set_as', label: 'Profit set as', type: 'select', values: [['', 'All'], ...Object.entries(SET_AS)] },
  { key: 'check', label: 'Check', type: 'select', values: [['', 'All'], ['attention', 'Needs attention'], ...Object.entries(CHECKS).map(([k, c]) => [k, c.label])] },
  { key: 'search', label: 'Product', type: 'search' },
];

// One price against its setting. price and cost are for one piece.
function checkPrice({ price, cost, type, value, typed = false, minPercent = 0, free = false, sold = false }) {
  const hasCost = cost !== null && cost !== undefined && Number(cost) > 0;
  const setValue = Number(value || 0);
  const setAs = typed ? 'typed' : (type === 'percent' || type === 'amount') && setValue > 0 ? type : 'none';
  const expected = setAs === 'percent' ? round2((price * setValue) / 100) : setAs === 'amount' ? round2(setValue) : null;
  const profit = hasCost ? round2(price - cost) : null;
  const out = {
    set_as: setAs,
    profit_set: setAs === 'percent' ? `${setValue}%` : setAs === 'amount' ? `Rs ${setValue}` : SET_AS[setAs],
    expected,
    profit,
    margin: profit === null ? null : marginOf(price, profit),
    difference: expected === null || profit === null ? null : round2(profit - expected),
  };
  const gap = out.difference;
  const onStep = hasCost && Math.abs(cost / 5 - Math.round(cost / 5)) < 0.001; // only a whole Rs 5 can come from rounding
  const rounded = gap !== null && (Math.abs(gap) < 0.01 || (onStep && (Math.abs(gap) <= ROUNDING + 0.005 || (minPercent > 0 && gap > 0 && gap < ROUNDING_DOWN))));
  if (free) {
    Object.assign(out, { expected: null, difference: null, margin: null });
    out.check = 'free';
  } else if (!(price > 0)) out.check = !sold ? 'no_price' : hasCost ? 'loss' : 'zero'; // parcels and such go out at Rs 0
  else if (!hasCost) out.check = 'no_cost';
  else if (profit < -0.004) out.check = 'loss';
  else if (gap !== null && !rounded) out.check = 'mismatch';
  else if (profit < 0.005) out.check = 'no_profit';
  else if (minPercent > 0 && !margin.meets(price, cost, minPercent)) out.check = 'below_min';
  else if (gap !== null) out.check = Math.abs(gap) < 0.01 ? 'correct' : 'rounded';
  else out.check = setAs === 'typed' ? 'typed' : 'unset';
  return out;
}

const marks = (list) => list.map(() => '?').join(',');

async function cashOnlyStores(db, storeId) {
  const [rows] = await db.query('SELECT id, name, payment_term FROM stores ORDER BY name');
  return rows.filter((s) => margin.isCashOnly(s.payment_term) && (!storeId || Number(s.id) === Number(storeId)));
}

async function productRows(db, stores, minimums) {
  const ids = stores.map((s) => Number(s.id));
  const lines = await margin.storeLines(db, ids);
  if (!lines.length) return [];
  const [details] = await db.query(
    `SELECT p.id, p.profit_value, p.manual_variant_cost_override, c.name AS category,
            (LOWER(TRIM(COALESCE(p.description, ''))) = '${MANUAL_ORDER}') AS manual_product
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.store_id IN (${marks(ids)})`, ids);
  const byId = new Map(details.map((d) => [Number(d.id), d]));
  const names = new Map(stores.map((s) => [Number(s.id), s.name]));
  return lines
    .map((l) => ({ ...l, detail: byId.get(Number(l.product_id)) || {} }))
    .filter((l) => !Number(l.detail.manual_product)) // one-off items typed on an order, not for sale
    .map((l) => ({
      store_id: Number(l.store_id),
      store: names.get(Number(l.store_id)),
      category: l.detail.category || '',
      product: l.name,
      size: l.label || '',
      _product: Number(l.product_id),
      price: l.price,
      cost: l.cost,
      ...checkPrice({
        price: Number(l.price || 0), cost: l.cost, type: l.profit_type, value: l.detail.profit_value,
        typed: Boolean(Number(l.detail.manual_variant_cost_override)) && Boolean(l.size_id || l.unit_id),
        minPercent: minimums.get(Number(l.store_id)) || 0,
      }),
    }))
    .sort((a, b) => a.store.localeCompare(b.store) || a.product.localeCompare(b.product));
}

async function soldRows(db, f, stores) {
  const names = new Map(stores.map((s) => [Number(s.id), s.name]));
  const { accounts } = await storeAccount.loadStoreAccounts(db, { storeId: f.storeId || null });
  const sold = [];
  for (const [id, account] of accounts) {
    if (!names.has(Number(id))) continue;
    for (const item of account.items) {
      if ((!f.from || item.date >= f.from) && (!f.to || item.date <= f.to)) sold.push({ ...item, store_id: Number(id) });
    }
  }
  const saved = new Map();
  for (let i = 0; i < sold.length; i += 1000) {
    const ids = sold.slice(i, i + 1000).map((s) => s.id);
    const [rows] = await db.query(
      `SELECT oi.id, oi.product_id, oi.price, oi.cost_price, oi.discount_type, oi.discount_value, oi.variant_label,
              (COALESCE(p.manual_variant_cost_override, 0) = 1 AND (oi.size_id IS NOT NULL OR oi.unit_id IS NOT NULL)) AS typed
         FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.id IN (${marks(ids)})`, ids);
    rows.forEach((r) => saved.set(Number(r.id), r));
  }
  return sold.map((item) => {
    const line = saved.get(item.id) || {};
    const quantity = item.quantity || 0;
    const price = Number(line.price || 0);
    // The books' purchase for the line, per piece. A line saved without a cost is shown as such.
    const unitCost = quantity ? round2(item.payable_c / 100 / quantity) : 0;
    const noCost = line.cost_price === null || line.cost_price === undefined || Number(line.cost_price) <= 0;
    const hasSetting = Number(line.discount_value || 0) > 0;
    return {
      store_id: item.store_id,
      store: names.get(item.store_id),
      date: item.date,
      order: item.order_number,
      product: item.product,
      size: line.variant_label || '',
      ...(line.product_id && !item.manual_product ? { _product: Number(line.product_id) } : {}), // opens the product as it is now
      quantity,
      price,
      cost: unitCost,
      ...checkPrice({ price, cost: noCost ? null : unitCost, type: line.discount_type, value: line.discount_value, typed: Boolean(Number(line.typed)) || (item.manual_product && !hasSetting), sold: true, free: price === 0 && unitCost > 0 && /free/i.test(line.variant_label || '') }),
      total_sale: item.value_c / 100,
      total_cost: item.payable_c / 100,
      total_profit: round2((item.value_c - item.payable_c) / 100),
    };
  }).sort((a, b) => b.date.localeCompare(a.date) || String(b.order).localeCompare(String(a.order)));
}

const text = (key, label) => ({ key, label });
const money = (key, label) => ({ key, label, type: 'money' });
const number = (key, label) => ({ key, label, type: 'number' });
const percent = (key, label) => ({ key, label, type: 'percent' });

const PRICE_COLUMNS = [
  money('price', 'Sale Price'), money('cost', 'Cost Price'), { ...text('profit_set', 'Profit Set'), type: 'tag' },
  money('expected', 'Profit by Setting'), money('profit', 'Actual Profit'), percent('margin', 'Actual %'), money('difference', 'Difference'),
];
const CHECK_COLUMN = { key: 'check_label', label: 'Check', type: 'status' };

// Average margin: total profit over total sale of the prices that have both.
function averageMargin(rows, sale, profit) {
  const priced = rows.filter((r) => r.profit !== null && r.price > 0);
  return marginOf(sum(priced, sale), sum(priced, profit));
}

function storeSummary(rows, sold, minimums) {
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.store_id)) groups.set(r.store_id, []);
    groups.get(r.store_id).push(r);
  }
  const count = (list, test) => list.filter(test).length;
  const out = [...groups.entries()].map(([id, list]) => ({
    store: list[0].store,
    lines: list.length,
    by_percent: count(list, (r) => r.set_as === 'percent'),
    by_amount: count(list, (r) => r.set_as === 'amount'),
    by_typed: count(list, (r) => r.set_as === 'typed'),
    by_none: count(list, (r) => r.set_as === 'none'),
    ...(sold ? { total_sale: sum(list, 'total_sale'), total_cost: sum(list, 'total_cost'), total_profit: sum(list, 'total_profit') } : {}),
    margin: sold ? marginOf(sum(list, 'total_sale'), sum(list, 'total_profit')) : averageMargin(list, 'price', 'profit'),
    minimum: minimums.get(id) || null,
    attention: count(list, (r) => CHECKS[r.check].attention),
    _store: id,
  })).sort((a, b) => b.attention - a.attention || a.store.localeCompare(b.store));
  const counts = ['lines', 'by_percent', 'by_amount', 'by_typed', 'by_none', 'attention'];
  const totals = Object.fromEntries([...counts, ...(sold ? ['total_sale', 'total_cost', 'total_profit'] : [])].map((k) => [k, sum(out, k)]));
  return {
    title: 'By store',
    columns: [
      text('store', 'Store'), number('lines', sold ? 'Lines Sold' : 'Prices'), number('by_percent', 'Set in %'), number('by_amount', 'Set in Rs'),
      number('by_typed', 'Cost Typed'), number('by_none', 'Not Set'),
      ...(sold ? [money('total_sale', 'Sale'), money('total_cost', 'Purchase'), money('total_profit', 'Profit')] : []),
      percent('margin', sold ? 'Margin %' : 'Average %'),
      ...(out.some((s) => s.minimum) ? [percent('minimum', 'Minimum %')] : []),
      number('attention', 'Needs Attention'),
    ],
    rows: out,
    totals,
  };
}

async function cashOnlyProfit(db, f) {
  const sold = f.options.view === 'sold';
  const stores = await cashOnlyStores(db, f.storeId);
  const minimums = stores.length
    ? new Map([...(await margin.marginsForStores(db, stores.map((s) => s.id)))].map(([id, m]) => [id, m.percent]))
    : new Map();
  const all = !stores.length ? [] : sold ? await soldRows(db, f, stores) : await productRows(db, stores, minimums);

  const search = String(f.options.search || '').trim().toLowerCase();
  const { set_as: setAs, check } = f.options;
  // The counts on the cards are for the store, dates and product chosen; a card then picks its rows.
  const base = all.filter((r) => !search || `${r.product} ${r.size} ${r.order || ''}`.toLowerCase().includes(search));
  const rows = base.filter((r) => (!setAs || r.set_as === setAs)
    && (!check || (check === 'attention' ? CHECKS[r.check].attention : r.check === check)))
    .map((r) => ({ ...r, check_label: CHECKS[r.check].label, _tone: toneOf(r.check) }));

  const one = Boolean(f.storeId);
  const picked = Boolean(setAs || check);
  const attention = base.filter((r) => CHECKS[r.check].attention).length;
  const pick = (label, value, filter, tone) => ({
    label, value, type: 'number', tone, filter: { set_as: '', check: '', ...filter },
    active: picked && setAs === (filter.set_as || '') && check === (filter.check || ''),
  });
  const setCard = (label, k) => pick(label, base.filter((r) => r.set_as === k).length, { set_as: k });
  const totals = sold ? { quantity: sum(rows, 'quantity'), total_sale: sum(rows, 'total_sale'), total_cost: sum(rows, 'total_cost'), total_profit: sum(rows, 'total_profit') } : {};
  const cards = [
    ...(sold ? [
      { label: 'Sale', value: totals.total_sale, type: 'money' },
      { label: 'Purchase', value: totals.total_cost, type: 'money' },
      { label: 'Profit', value: totals.total_profit, type: 'money', tone: 'main' },
      { label: 'Margin', value: marginOf(totals.total_sale, totals.total_profit), type: 'percent' },
    ] : [
      pick('Prices', base.length, {}),
      { label: 'Average margin', value: averageMargin(rows, 'price', 'profit'), type: 'percent', tone: 'main' },
    ]),
    ...(sold ? [pick('Lines sold', base.length, {})] : []),
    setCard('Set in %', 'percent'),
    setCard('Set in Rs', 'amount'),
    setCard('Cost typed', 'typed'),
    setCard('Not set', 'none'),
    pick('Needs attention', attention, { check: 'attention' }, attention ? 'bad' : 'good'),
  ];
  const storeColumn = one ? [] : [text('store', 'Store')];
  const detail = sold ? {
    title: 'Sold items',
    columns: [{ key: 'date', label: 'Date', type: 'date' }, text('order', 'Order'), ...storeColumn, text('product', 'Product'), text('size', 'Size'), number('quantity', 'Qty'),
      ...PRICE_COLUMNS, money('total_sale', 'Total Sale'), money('total_cost', 'Total Purchase'), money('total_profit', 'Total Profit'), CHECK_COLUMN],
    rows, totals,
  } : {
    title: 'Products',
    columns: [...storeColumn, text('category', 'Category'), text('product', 'Product'), text('size', 'Size'), ...PRICE_COLUMNS, CHECK_COLUMN],
    rows, totals: {},
  };
  // Once a card or filter picks some items, the items come first and the stores after them.
  const summary = storeSummary(rows, sold, minimums);
  const sections = one ? [detail] : picked ? [detail, summary] : [summary, detail];
  return { columns: detail.columns, rows, totals, notes: [], cards, sections: rows.length ? sections : [detail] };
}

module.exports = { cashOnlyProfit, checkPrice, OPTIONS, CHECKS };
