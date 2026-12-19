// Minimum profit margin for Cash Only stores (admin > Stores > Profit Margin). Head office admins
// can see it (branch accounts are refused by branchGuard and again here); only the super admins
// (the owner accounts) can change the minimum, raise prices or undo.
// The rule itself, and where it is enforced, is in utils/margin.js.

const express = require('express');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { isHeadOffice, isOwnerEmail } = require('../utils/branches');
const { ensureStoreOfferCampaignTables, getActiveStoreCampaignsMap } = require('../utils/offerCampaigns');
const {
    COMMON_KEY, MAX_PERCENT, isCashOnly, parsePercent, minPrice, marginPercent, sameMoney, variantKey,
    ensureMarginSchema, commonPercent, effectivePercent, storeLines, lineState, pricesOfferTakesBelow
} = require('../utils/margin');

const router = express.Router();

router.use(authenticateToken, requireAdmin, (req, res, next) => {
    if (!isHeadOffice(req.user)) return res.status(403).json({ success: false, message: 'Head office only' });
    next();
});

// Every answer has the same shape on failure, and an unexpected error never leaks its text.
const handle = (label, fn) => async (req, res) => {
    try {
        await ensureMarginSchema(req.db);
        await fn(req, res);
    } catch (error) {
        console.error(`[margin] ${label}:`, error);
        res.status(500).json({ success: false, message: 'Could not complete this. Please try again.' });
    }
};
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

// The email is read from the database, never from the token.
async function isSuperAdmin(db, userId) {
    const [rows] = await db.execute('SELECT email FROM users WHERE id = ? LIMIT 1', [userId]);
    return Boolean(rows && rows[0] && isOwnerEmail(rows[0].email));
}
const superAdminOnly = async (req, res, next) => {
    try {
        if (await isSuperAdmin(req.db, req.user.id)) return next();
        res.status(403).json({ success: false, code: 'SUPER_ADMIN_ONLY', message: 'Only the super admin can change the minimum profit margin.' });
    } catch (error) {
        console.error('[margin] super admin check:', error);
        res.status(500).json({ success: false, message: 'Could not complete this. Please try again.' });
    }
};

async function inTransaction(db, work) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

async function cashOnlyStores(db, storeId = null) {
    const [rows] = await db.execute(
        `SELECT s.id, s.name, s.is_active, s.payment_term, s.min_margin_percent, b.name AS branch_name
           FROM stores s LEFT JOIN branches b ON b.id = s.branch_id
          WHERE LOWER(TRIM(s.payment_term)) = 'cash only'${storeId ? ' AND s.id = ?' : ''}
          ORDER BY s.name, s.id`,
        storeId ? [storeId] : []
    );
    return rows;
}

const reviewLine = (line, percent) => ({
    product_id: line.product_id,
    size_id: line.size_id,
    unit_id: line.unit_id,
    name: line.name,
    label: line.label,
    is_available: line.is_available,
    cost: line.cost,
    price: line.price,
    margin_percent: marginPercent(line.price, line.cost),
    new_price: minPrice(line.cost, percent),
});

// The page: the common minimum, each Cash Only store with how many prices are below, and the history.
router.get('/', handle('summary', async (req, res) => {
    await ensureStoreOfferCampaignTables(req.db);
    const [common, stores] = [await commonPercent(req.db), await cashOnlyStores(req.db)];
    const ids = stores.map((s) => s.id);
    const lines = await storeLines(req.db, ids);
    const offers = await getActiveStoreCampaignsMap(req.db, ids);
    const byStore = new Map(ids.map((id) => [Number(id), []]));
    for (const l of lines) byStore.get(Number(l.store_id)).push(l);

    const [changes] = await req.db.execute(
        `SELECT c.id, c.store_id, s.name AS store_name, c.old_percent, c.new_percent, c.changed_at,
                TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS changed_by
           FROM margin_changes c LEFT JOIN stores s ON s.id = c.store_id LEFT JOIN users u ON u.id = c.changed_by
          ORDER BY c.id DESC LIMIT 50`
    );
    const [runs] = await req.db.execute(
        `SELECT r.id, r.created_at, r.undone_at,
                TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS created_by,
                TRIM(CONCAT(COALESCE(x.first_name, ''), ' ', COALESCE(x.last_name, ''))) AS undone_by,
                (SELECT COUNT(*) FROM margin_run_items i WHERE i.run_id = r.id) AS prices,
                (SELECT COUNT(*) FROM margin_run_items i WHERE i.run_id = r.id AND i.restored = 1) AS restored,
                (SELECT GROUP_CONCAT(DISTINCT s.name ORDER BY s.name SEPARATOR ', ')
                   FROM margin_run_items i JOIN products p ON p.id = i.product_id JOIN stores s ON s.id = p.store_id
                  WHERE i.run_id = r.id) AS store_names
           FROM margin_runs r LEFT JOIN users u ON u.id = r.created_by LEFT JOIN users x ON x.id = r.undone_by
          ORDER BY r.id DESC LIMIT 50`
    );

    res.json({
        success: true,
        common_percent: common,
        max_percent: MAX_PERCENT,
        can_change: await isSuperAdmin(req.db, req.user.id),
        stores: stores.map((s) => {
            const percent = effectivePercent(s, common);
            const own = byStore.get(Number(s.id)) || [];
            const count = (state) => own.filter((l) => lineState(l, percent) === state).length;
            return {
                id: s.id, name: s.name, branch_name: s.branch_name, is_active: !!s.is_active,
                own_percent: parsePercent(s.min_margin_percent) ?? null,
                percent,
                prices: own.length,
                below: count('below'),
                to_fix: count('no_price') + count('no_cost'),
                offers: (offers[Number(s.id)] || [])
                    .map((c) => ({ id: c.id, name: c.name, prices: pricesOfferTakesBelow(own, c, percent) }))
                    .filter((c) => c.prices > 0),
            };
        }),
        changes: changes.map((c) => ({
            ...c,
            old_percent: c.old_percent === null ? null : Number(c.old_percent),
            new_percent: c.new_percent === null ? null : Number(c.new_percent),
        })),
        runs: runs.map((r) => ({ ...r, prices: Number(r.prices), restored: Number(r.restored) })),
    });
}));

const recordChange = (conn, storeId, from, to, userId) => conn.execute(
    'INSERT INTO margin_changes (store_id, old_percent, new_percent, changed_by) VALUES (?, ?, ?, ?)',
    [storeId, from, to, userId]
);
const percentMessage = `Enter a margin from 0 to ${MAX_PERCENT}%, or leave it empty`;

router.put('/common', superAdminOnly, handle('set common', async (req, res) => {
    const percent = parsePercent(req.body.percent);
    if (percent === undefined) return bad(res, percentMessage);
    await inTransaction(req.db, async (conn) => {
        const before = await commonPercent(conn);
        if (before === percent) return;
        await conn.execute(
            `INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [COMMON_KEY, percent === null ? null : String(percent)]
        );
        await recordChange(conn, null, before, percent, req.user.id);
    });
    res.json({ success: true, percent });
}));

router.put('/stores/:id', superAdminOnly, handle('set store', async (req, res) => {
    const id = Number(req.params.id);
    const percent = parsePercent(req.body.percent);
    if (!Number.isInteger(id) || id <= 0) return bad(res, 'Invalid store');
    if (percent === undefined) return bad(res, percentMessage);
    const found = await inTransaction(req.db, async (conn) => {
        const [[store]] = await conn.execute('SELECT id, payment_term, min_margin_percent FROM stores WHERE id = ? FOR UPDATE', [id]);
        if (!store) return 'missing';
        if (!isCashOnly(store.payment_term)) return 'term';
        const before = parsePercent(store.min_margin_percent) ?? null;
        if (before === percent) return 'ok';
        await conn.execute('UPDATE stores SET min_margin_percent = ? WHERE id = ?', [percent, id]);
        await recordChange(conn, id, before, percent, req.user.id);
        return 'ok';
    });
    if (found === 'missing') return bad(res, 'Store not found', 404);
    if (found === 'term') return bad(res, 'Only Cash Only stores have a minimum margin');
    res.json({ success: true, percent });
}));

// Prices below the minimum, with what they would become, and the ones that cannot be worked out.
router.get('/review', handle('review', async (req, res) => {
    const wanted = Number(req.query.store_id) || null;
    const common = await commonPercent(req.db);
    const stores = await cashOnlyStores(req.db, wanted);
    if (wanted && !stores.length) return bad(res, 'Store not found', 404);
    const lines = await storeLines(req.db, stores.map((s) => s.id));
    const out = stores.map((s) => {
        const percent = effectivePercent(s, common);
        const own = lines.filter((l) => Number(l.store_id) === Number(s.id));
        return {
            id: s.id, name: s.name, percent,
            below: own.filter((l) => lineState(l, percent) === 'below').map((l) => reviewLine(l, percent)),
            to_fix: percent > 0
                ? own.filter((l) => ['no_price', 'no_cost'].includes(lineState(l, percent)))
                    .map((l) => ({ product_id: l.product_id, name: l.name, label: l.label, price: l.price, cost: l.cost, reason: lineState(l, percent) }))
                : [],
        };
    });
    res.json({ success: true, stores: out.filter((s) => s.below.length || s.to_fix.length) });
}));

// A line's saved price, whichever table it lives in.
async function savePrice(conn, item, price) {
    if (item.size_id || item.unit_id) {
        const column = item.size_id ? 'size_id' : 'unit_id';
        await conn.execute(`UPDATE product_size_prices SET price = ? WHERE product_id = ? AND ${column} = ?`, [price, item.product_id, item.size_id || item.unit_id]);
    } else {
        await conn.execute('UPDATE products SET price = ? WHERE id = ?', [price, item.product_id]);
    }
}

// A product with sizes shows its lowest size price, and the stored profit follows price and cost.
async function refreshProducts(conn, productIds) {
    for (const id of new Set(productIds)) {
        await conn.execute(
            `UPDATE products p
                JOIN (SELECT product_id, MIN(price) AS low FROM product_size_prices WHERE product_id = ? GROUP BY product_id) v ON v.product_id = p.id
                SET p.price = v.low WHERE p.id = ?`,
            [id, id]
        );
        await conn.execute(
            `UPDATE products
                SET profit_value = GREATEST(0, CASE WHEN profit_type = 'percent' AND price > 0
                                                    THEN ROUND((price - cost_price) / price * 100, 2)
                                                    ELSE price - cost_price END)
              WHERE id = ? AND cost_price IS NOT NULL`,
            [id]
        );
    }
}

const keyOf = (l) => `${Number(l.product_id)}|${variantKey(l)}`;

// Raises the ticked prices. The new price is worked out here from the cost saved now; a price or
// cost that changed since the list was opened is left alone and counted as skipped.
router.post('/apply', superAdminOnly, handle('apply', async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return bad(res, 'Choose at least one price');
    if (items.length > 5000) return bad(res, 'Too many prices at once. Apply one store at a time.');
    if (!items.every((i) => i && Number.isInteger(Number(i.product_id)) && Number(i.product_id) > 0)) return bad(res, 'Invalid product');

    const result = await inTransaction(req.db, async (conn) => {
        const common = await commonPercent(conn);
        const stores = await cashOnlyStores(conn);
        const percentOf = new Map(stores.map((s) => [Number(s.id), effectivePercent(s, common)]));
        const productIds = [...new Set(items.map((i) => Number(i.product_id)))];
        const now = new Map((await storeLines(conn, stores.map((s) => s.id), { lock: true, productIds })).map((l) => [keyOf(l), l]));
        const raise = [];
        for (const [key, item] of new Map(items.map((i) => [keyOf(i), i]))) {
            const line = now.get(key);
            const percent = line ? percentOf.get(Number(line.store_id)) : 0;
            if (!line || lineState(line, percent) !== 'below' || !sameMoney(line.price, item.price) || !sameMoney(line.cost, item.cost)) continue;
            raise.push({ ...line, new_price: minPrice(line.cost, percent) });
        }
        if (!raise.length) return { changed: 0, skipped: items.length };
        const [run] = await conn.execute('INSERT INTO margin_runs (created_by) VALUES (?)', [req.user.id]);
        for (const line of raise) {
            await savePrice(conn, line, line.new_price);
            await conn.execute(
                `INSERT INTO margin_run_items (run_id, product_id, size_id, unit_id, old_price, new_price, cost_price)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [run.insertId, line.product_id, line.size_id, line.unit_id, line.price, line.new_price, line.cost]
            );
        }
        await refreshProducts(conn, raise.map((l) => l.product_id));
        return { run_id: run.insertId, changed: raise.length, skipped: items.length - raise.length };
    });
    res.json({ success: true, ...result });
}));

// Puts the old prices back. A price someone changed after the raise stays as they set it.
router.post('/runs/:id/undo', superAdminOnly, handle('undo', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return bad(res, 'Invalid entry');
    const result = await inTransaction(req.db, async (conn) => {
        const [[run]] = await conn.execute('SELECT id, undone_at FROM margin_runs WHERE id = ? FOR UPDATE', [id]);
        if (!run) return { error: 'Not found', status: 404 };
        if (run.undone_at) return { error: 'This was already undone', status: 409 };
        const [items] = await conn.execute(
            'SELECT id, product_id, size_id, unit_id, old_price, new_price FROM margin_run_items WHERE run_id = ?', [id]
        );
        const restored = [];
        for (const item of items) {
            const sized = item.size_id || item.unit_id;
            const [[line]] = sized
                ? await conn.execute(
                    `SELECT price FROM product_size_prices WHERE product_id = ? AND ${item.size_id ? 'size_id' : 'unit_id'} = ? FOR UPDATE`,
                    [item.product_id, sized]
                )
                : await conn.execute(
                    `SELECT price FROM products p WHERE id = ?
                        AND NOT EXISTS (SELECT 1 FROM product_size_prices v WHERE v.product_id = p.id) FOR UPDATE`,
                    [item.product_id]
                );
            if (!line || !sameMoney(line.price, item.new_price)) continue;
            await savePrice(conn, item, item.old_price);
            await conn.execute('UPDATE margin_run_items SET restored = 1 WHERE id = ?', [item.id]);
            restored.push(item.product_id);
        }
        await refreshProducts(conn, restored);
        await conn.execute('UPDATE margin_runs SET undone_by = ?, undone_at = NOW() WHERE id = ?', [req.user.id, id]);
        return { restored: restored.length, kept: items.length - restored.length };
    });
    if (result.error) return bad(res, result.error, result.status);
    res.json({ success: true, ...result });
}));

module.exports = router;
