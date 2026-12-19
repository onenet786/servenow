// Minimum profit margin for Cash Only stores, set by an admin (Stores > Profit Margin).
//
// Margin is a percent of the SALE price, the same as the product form: cost 1000 at 5% needs a
// price of 1000 / 0.95 = 1052.6, rounded up to the next Rs 5 = 1055.
//
// One common minimum (system_settings) and, for any store, its own value (stores.min_margin_percent)
// that replaces it; 0 on a store means that store has no minimum. Nothing is enforced until a
// value is set. Stores on other payment terms are never affected.

const { runOncePerProcess } = require('./runOnce');
const { computePromotionalPrice, isBxgyCampaign, campaignsForProduct } = require('./offerCampaigns');

const COMMON_KEY = 'cash_only_min_margin_percent';
const MAX_PERCENT = 90;
const STEP = 5;

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const roundStep = (n) => Math.round(Number(n) / STEP) * STEP;
const rupees = (n) => `Rs ${Number(n).toLocaleString('en-PK', { maximumFractionDigits: 2 })}`;
const isCashOnly = (term) => String(term || '').toLowerCase().trim() === 'cash only';

// '' or null = not set; otherwise 0 to 90 with two decimals. undefined = not a valid percent.
function parsePercent(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PERCENT) return undefined;
    return round2(n);
}

// Lowest sale price for a cost: up to the next Rs 5. The tiny allowance keeps an exact answer
// (950 at 5% = 1000) from being pushed up a step by binary fractions.
function minPrice(cost, percent) {
    const exact = (Number(cost) * 100) / (100 - Number(percent));
    return Math.ceil((exact - 1e-6) / STEP) * STEP;
}

// Highest cost for a sale price, down to a whole Rs 5.
function maxCost(price, percent) {
    return Math.floor(((Number(price) * (100 - Number(percent))) / 100 + 1e-6) / STEP) * STEP;
}

function meets(price, cost, percent) {
    return Number(price) - Number(cost) >= (Number(price) * Number(percent)) / 100 - 0.005;
}

const marginPercent = (price, cost) => (Number(price) > 0 ? round2(((price - cost) / price) * 100) : null);

// A cost worked out from a profit is rounded to the nearest Rs 5, which can round the profit under
// the minimum (130 at 5%: 123.5 becomes 125). When the profit asked for was enough, round down.
function roundAutoCost(price, rawCost, percent, rawPrice = price) {
    const rounded = roundStep(rawCost);
    if (percent > 0 && !meets(price, rounded, percent) && meets(rawPrice, rawCost, percent)) return maxCost(price, percent);
    return rounded;
}

const sameMoney = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < 0.005;

const variantKey = (v) => (v.size_id ? `s:${Number(v.size_id)}` : v.unit_id ? `u:${Number(v.unit_id)}` : 'base');

// What to tell the person whose price was refused. With no profit at all the cost is simply a copy
// of the price, so a "lowest price" would move each time it is followed; say the highest cost.
function refusal(lines, percent) {
    const parts = lines.map((l) => {
        const name = l.label ? `${l.label}: ` : '';
        return sameMoney(l.price, l.cost)
            ? `${name}at a price of ${rupees(l.price)} the cost can be at most ${rupees(maxCost(l.price, percent))}`
            : `${name}lowest price allowed ${rupees(minPrice(l.cost, percent))}`;
    });
    return {
        success: false,
        code: 'MARGIN_TOO_LOW',
        min_margin_percent: percent,
        lines: parts,
        message: `Minimum margin is ${percent}%. ${parts.join('. ').replace(/^./, (c) => c.toUpperCase())}.`,
    };
}

// Lines below the minimum. A line whose price and cost are exactly what is already saved passes,
// so the name, stock or picture of an older product can still be changed.
function tooLow(lines, percent, stored = []) {
    if (!(percent > 0)) return [];
    const before = new Map(stored.map((s) => [variantKey(s), s]));
    return lines.filter((l) => {
        if (meets(l.price, l.cost, percent)) return false;
        const was = before.get(variantKey(l));
        return !(was && sameMoney(was.price, l.price) && sameMoney(was.cost_price, l.cost));
    });
}

// Sale price when the shop changes its own price. The margin the product already earned is kept
// (same percent, or same rupees), and never goes below the minimum.
function priceForShopPrice(cost, percent, was = {}) {
    const c = Number(cost);
    const floor = minPrice(c, percent);
    const oldPrice = Number(was.price);
    const oldCost = Number(was.cost_price);
    if (was.cost_price === null || was.cost_price === undefined || !(oldPrice > oldCost)) return floor;
    const oldPercent = ((oldPrice - oldCost) / oldPrice) * 100;
    const kept = was.profit_type === 'percent' && oldPercent < 100 ? minPrice(c, oldPercent) : Math.ceil((c + oldPrice - oldCost - 1e-6) / STEP) * STEP;
    return Math.max(floor, kept);
}

// ------------------------------------------------------------------ settings

const ensureMarginSchema = runOncePerProcess(async (db) => {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS system_settings (
            setting_key VARCHAR(120) PRIMARY KEY,
            setting_value VARCHAR(255) NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`);
    const [[col]] = await db.execute(
        `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stores' AND COLUMN_NAME = 'min_margin_percent'`
    );
    if (Number(col && col.n) === 0) await db.execute('ALTER TABLE stores ADD COLUMN min_margin_percent DECIMAL(5,2) NULL');
    await db.execute(`
        CREATE TABLE IF NOT EXISTS margin_changes (
            id INT AUTO_INCREMENT PRIMARY KEY,
            store_id INT NULL,
            old_percent DECIMAL(5,2) NULL,
            new_percent DECIMAL(5,2) NULL,
            changed_by INT NOT NULL,
            changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            KEY idx_margin_changes_store (store_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.execute(`
        CREATE TABLE IF NOT EXISTS margin_runs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            created_by INT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            undone_by INT NULL,
            undone_at DATETIME NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.execute(`
        CREATE TABLE IF NOT EXISTS margin_run_items (
            id INT AUTO_INCREMENT PRIMARY KEY,
            run_id INT NOT NULL,
            product_id INT NOT NULL,
            size_id INT NULL,
            unit_id INT NULL,
            old_price DECIMAL(10,2) NOT NULL,
            new_price DECIMAL(10,2) NOT NULL,
            cost_price DECIMAL(10,2) NOT NULL,
            restored TINYINT(1) NOT NULL DEFAULT 0,
            KEY idx_margin_items_run (run_id),
            KEY idx_margin_items_product (product_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
});

async function commonPercent(db) {
    const [rows] = await db.execute('SELECT setting_value FROM system_settings WHERE setting_key = ? LIMIT 1', [COMMON_KEY]);
    const value = parsePercent(rows && rows[0] ? rows[0].setting_value : null);
    return value === undefined ? null : value;
}

// The minimum that applies to a store, or 0 for none.
function effectivePercent(store, common) {
    if (!store || !isCashOnly(store.payment_term)) return 0;
    const own = parsePercent(store.min_margin_percent);
    return Number(own === null || own === undefined ? common || 0 : own);
}

// Map of store id -> { percent, owner_id }.
async function marginsForStores(db, storeIds) {
    const ids = [...new Set((storeIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return new Map();
    await ensureMarginSchema(db);
    const [rows] = await db.execute(
        `SELECT id, owner_id, payment_term, min_margin_percent FROM stores WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids
    );
    const common = (rows || []).some((r) => isCashOnly(r.payment_term)) ? await commonPercent(db) : null;
    return new Map((rows || []).map((r) => [Number(r.id), { percent: effectivePercent(r, common), owner_id: r.owner_id }]));
}

async function marginForStore(db, storeId) {
    const found = (await marginsForStores(db, [storeId])).get(Number(storeId));
    return found ? found.percent : 0;
}

// ------------------------------------------------------------------ prices of a store

// Every price a store sells at: one line per size or unit, or the product itself when it has none.
// A size with no cost of its own is paid at the product's cost, as orders do.
async function storeLines(db, storeIds, { lock = false, productIds = null } = {}) {
    const stores = (storeIds || []).map(Number);
    if (!stores.length || (productIds && !productIds.length)) return [];
    const marks = (list) => list.map(() => '?').join(',');
    const only = productIds ? ` AND p.id IN (${marks(productIds)})` : '';
    const end = lock ? ' FOR UPDATE' : '';
    const [products] = await db.execute(
        `SELECT p.id, p.store_id, p.name, p.price, p.cost_price, p.is_available, p.profit_type
           FROM products p WHERE p.store_id IN (${marks(stores)})${only} ORDER BY p.name, p.id${end}`,
        [...stores, ...(productIds || [])]
    );
    if (!products.length) return [];
    const ids = products.map((p) => p.id);
    const [sizes] = await db.execute(
        `SELECT psp.product_id, psp.size_id, psp.unit_id, psp.price, psp.cost_price,
                COALESCE(sz.label, u.name) AS label
           FROM product_size_prices psp
           LEFT JOIN sizes sz ON sz.id = psp.size_id
           LEFT JOIN units u ON u.id = psp.unit_id
          WHERE psp.product_id IN (${marks(ids)}) ORDER BY psp.sort_order, psp.id${end}`,
        ids
    );
    const byProduct = new Map();
    for (const s of sizes) {
        if (!byProduct.has(s.product_id)) byProduct.set(s.product_id, []);
        byProduct.get(s.product_id).push(s);
    }
    const money = (v) => (v === null || v === undefined ? null : Number(v));
    const out = [];
    for (const p of products) {
        const base = { product_id: p.id, store_id: p.store_id, name: p.name, is_available: !!p.is_available, profit_type: p.profit_type };
        const own = byProduct.get(p.id) || [];
        if (!own.length) out.push({ ...base, size_id: null, unit_id: null, label: null, price: money(p.price), cost: money(p.cost_price) });
        for (const s of own) {
            out.push({ ...base, size_id: s.size_id || null, unit_id: s.unit_id || null, label: s.label || null, price: money(s.price), cost: money(s.cost_price) ?? money(p.cost_price) });
        }
    }
    return out;
}

// 'no_price' | 'no_cost' | 'below' | 'ok'. With no price or no cost there is nothing to raise from.
function lineState(line, percent) {
    if (!(line.price > 0)) return 'no_price';
    if (line.cost === null || !(line.cost > 0)) return 'no_cost';
    return percent > 0 && !meets(line.price, line.cost, percent) ? 'below' : 'ok';
}

// ------------------------------------------------------------------ offers

// An offer may go under the minimum (it is a choice the admin makes); this counts the prices it
// takes there, leaving out those that were already below without the offer.
function offerPrice(price, campaign) {
    if (!isBxgyCampaign(campaign)) return computePromotionalPrice(price, campaign);
    const buy = Number(campaign.buy_qty);
    const get = Number(campaign.get_qty);
    return buy > 0 && get > 0 ? round2((price * buy) / (buy + get)) : null;
}

function pricesOfferTakesBelow(lines, campaign, percent) {
    if (!(percent > 0)) return 0;
    return lines.filter((l) => {
        if (lineState(l, percent) !== 'ok' || !campaignsForProduct([campaign], l.product_id).length) return false;
        const after = offerPrice(l.price, campaign);
        return after !== null && !meets(after, l.cost, percent);
    }).length;
}

async function offerWarning(db, storeId, campaign) {
    const percent = await marginForStore(db, storeId);
    if (!percent) return null;
    const n = pricesOfferTakesBelow(await storeLines(db, [storeId]), campaign, percent);
    return n ? `This offer takes ${n} price${n === 1 ? '' : 's'} below the ${percent}% minimum margin.` : null;
}

module.exports = {
    COMMON_KEY, MAX_PERCENT,
    isCashOnly, parsePercent, minPrice, maxCost, meets, marginPercent, roundAutoCost, sameMoney, variantKey,
    refusal, tooLow, priceForShopPrice,
    ensureMarginSchema, commonPercent, effectivePercent, marginsForStores, marginForStore,
    storeLines, lineState, pricesOfferTakesBelow, offerWarning,
};
