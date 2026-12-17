// Void and unapprove for vouchers and expenses (owner accounts only; the routes check that).
//
//   Unapprove: the voucher is right but has a mistake. It goes back to draft, to be edited and
//              approved again.
//   Void:      the voucher should not exist. It stays in the list, marked VOID, for good.
//
// Nothing is deleted. Whatever the approval posted is answered with an opposite entry:
//   - wallets:   an opposite wallet entry, worked out from the entries that are really there
//   - rider hand-in made by a receipt voucher: cancelled, so the rider holds that cash again
//   - financial_transactions: kept, marked 'reversed'
//   - general ledger: the next sync sees the voucher is no longer approved and posts the reversal
//     (services/ledger.js), so it is not touched here
// Everything, with the history row, is one database transaction: all of it happens or none of it.
//
// When something does not look as expected (an old posting, a second wallet entry naming the same
// voucher), the correction is refused rather than guessed.

const { applyWalletDelta } = require('../utils/walletBalance');

const cents = (v) => Math.round(Number(v || 0) * 100);
const fromCents = (c) => Math.round(c) / 100;
const rs = (c) => `Rs ${(Math.abs(c) / 100).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const localYmd = (value) => {
  if (!(value instanceof Date)) return String(value || '').slice(0, 10);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
};
const dmy = (ymd) => `${ymd.slice(8, 10)}-${ymd.slice(5, 7)}-${ymd.slice(0, 4)}`;

const MIN_REASON = 5;
const MAX_REASON = 500;

const DOCS = {
  payment_voucher: {
    label: 'Payment voucher', table: 'cash_payment_vouchers', number: 'voucher_number', date: 'voucher_date', party: 'payee_name',
    posted: ['approved', 'paid'], open: ['draft', 'pending'], voidStatus: 'cancelled', reopenStatus: 'draft',
    clear: ['approved_by', 'approved_at', 'paid_by', 'paid_at'], ledgerRef: 'payment_voucher',
  },
  receipt_voucher: {
    label: 'Receipt voucher', table: 'cash_receipt_vouchers', number: 'voucher_number', date: 'voucher_date', party: 'payer_name',
    posted: ['received'], open: ['draft', 'pending'], voidStatus: 'cancelled', reopenStatus: 'draft',
    clear: ['approved_by', 'approved_at', 'received_by', 'received_at'], ledgerRef: 'receipt_voucher',
  },
  expense: {
    label: 'Expense', table: 'admin_expenses', number: 'expense_number', date: 'expense_date', party: 'vendor_name',
    posted: ['approved', 'paid'], open: ['pending'], voidStatus: 'rejected', reopenStatus: 'pending',
    clear: ['approved_by', 'approved_at'], ledgerRef: 'admin_expense',
  },
  // A journal voucher has no edit screen, so sending one back to draft would lead nowhere: void it and enter it again.
  journal_voucher: {
    label: 'Journal voucher', table: 'journal_vouchers', number: 'voucher_number', date: 'voucher_date', party: null, amount: 'total_amount',
    posted: ['posted'], open: ['draft'], voidStatus: 'cancelled', reopenStatus: null,
    clear: [], ledgerRef: 'journal_voucher_entry',
  },
};

class CorrectionError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}

let tableReady = null;
function ensureTable(db) {
  if (!tableReady) {
    tableReady = db.execute(`
      CREATE TABLE IF NOT EXISTS finance_corrections (
        id INT PRIMARY KEY AUTO_INCREMENT,
        doc_type VARCHAR(30) NOT NULL,
        doc_id INT NOT NULL,
        doc_number VARCHAR(50) NOT NULL,
        action VARCHAR(20) NOT NULL,
        reason VARCHAR(500) NOT NULL,
        from_status VARCHAR(20) NOT NULL,
        to_status VARCHAR(20) NOT NULL,
        amount DECIMAL(12,2) NOT NULL,
        effects TEXT NULL,
        snapshot MEDIUMTEXT NULL,
        actor_id INT NOT NULL,
        actor_name VARCHAR(150) NULL,
        branch_id INT NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_fc_doc (doc_type, doc_id),
        KEY idx_fc_created (created_at)
      )`).catch((err) => { tableReady = null; throw err; });
  }
  return tableReady;
}

// The day the agreed balances were posted. Days up to then are closed: a document dated in them is
// refused even if it was entered later.
async function resetDay(conn) {
  const [rows] = await conn.execute(
    "SELECT DATE_FORMAT(MAX(COALESCE(posted_at, voucher_date)), '%Y-%m-%d') AS day FROM journal_vouchers WHERE voucher_number LIKE 'JV-RESET-%' AND status = 'posted'");
  return rows[0]?.day || null;
}

// Wallet entries this voucher posted, net of any earlier reversal, one line per wallet.
const WALLET_WORDS = /^(reversal of )?(payment via cpv|receipt via crv|cash submission via crv) /i;
async function walletNets(conn, type, number) {
  const [rows] = await conn.execute(
    `SELECT wt.id, wt.wallet_id, wt.type, wt.amount, wt.description, wt.reference_type, wt.reference_id,
            w.rider_id, w.user_id, w.store_id
     FROM wallet_transactions wt JOIN wallets w ON w.id = wt.wallet_id
     WHERE wt.description LIKE ? ORDER BY wt.id FOR UPDATE`,
    [`%${number}%`]);
  const wallets = new Map();
  for (const r of rows) {
    const desc = String(r.description || '');
    const base = desc.replace(/^reversal of /i, '');
    const ours = type === 'journal_voucher' ? base.startsWith(`JNV: ${number} - `) : WALLET_WORDS.test(desc) && desc.trim().endsWith(number);
    if (!ours) throw new CorrectionError(409, `Another wallet entry also names ${number} ("${desc.slice(0, 80)}"). Check it first; nothing was changed.`);
    if (!wallets.has(r.wallet_id)) wallets.set(r.wallet_id, { ...r, description: base, net: 0 });
    wallets.get(r.wallet_id).net += r.type === 'debit' ? -cents(r.amount) : cents(r.amount);
  }
  return [...wallets.values()].filter((w) => w.net !== 0);
}

async function holderName(conn, w) {
  const [table, id, name] = w.rider_id ? ['riders', w.rider_id, "TRIM(CONCAT(COALESCE(first_name,''),' ',COALESCE(last_name,'')))"]
    : w.store_id ? ['stores', w.store_id, 'name']
      : ['users', w.user_id, "TRIM(CONCAT(COALESCE(first_name,''),' ',COALESCE(last_name,'')))"];
  const [rows] = await conn.execute(`SELECT ${name} AS name FROM ${table} WHERE id = ?`, [id]);
  return rows[0]?.name || `#${id}`;
}

async function correct(db, { type, id, action, reason, expectedStatus, user, preview = false }) {
  const cfg = DOCS[type];
  if (!cfg || !['void', 'unapprove'].includes(action)) throw new CorrectionError(400, 'Unknown action');
  const why = String(reason || '').trim();
  if (!preview && (why.length < MIN_REASON || why.length > MAX_REASON)) {
    throw new CorrectionError(400, `Write the reason (${MIN_REASON} to ${MAX_REASON} characters)`);
  }
  if (action === 'unapprove' && !cfg.reopenStatus) throw new CorrectionError(400, `${cfg.label}s cannot be unapproved. Void it and enter it again.`);
  await ensureTable(db); // before the transaction: creating a table would end it

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [docs] = await conn.execute(`SELECT * FROM ${cfg.table} WHERE id = ? FOR UPDATE`, [id]);
    const doc = docs[0];
    if (!doc) throw new CorrectionError(404, `${cfg.label} not found`);
    const status = String(doc.status || '').toLowerCase();
    const number = doc[cfg.number];
    const amount = cents(doc[cfg.amount || 'amount']);
    const isPosted = cfg.posted.includes(status);

    if (expectedStatus && String(expectedStatus).toLowerCase() !== status) {
      throw new CorrectionError(409, `${number} is now "${status}". Refresh the page and try again.`);
    }
    if (status === cfg.voidStatus) throw new CorrectionError(409, `${number} is already ${status === 'cancelled' ? 'cancelled or void' : status}`);
    if (action === 'unapprove' && !isPosted) throw new CorrectionError(409, `${number} is not approved, so there is nothing to unapprove`);
    if (!isPosted && !cfg.open.includes(status)) throw new CorrectionError(409, `${number} is "${status}" and cannot be changed`);

    if (isPosted) {
      if (/^JV-RESET-/i.test(number)) throw new CorrectionError(409, 'The balance reset voucher cannot be voided');
      const reset = await resetDay(conn);
      if (reset && localYmd(doc[cfg.date]) <= reset) {
        throw new CorrectionError(409, `${number} is dated on or before the balance reset of ${dmy(reset)}. Those days are closed, so it cannot be changed here. Correct it with a journal voucher.`);
      }
    }

    const toStatus = action === 'void' ? cfg.voidStatus : cfg.reopenStatus;
    const effects = [];
    if (isPosted) {
      const wallets = await walletNets(conn, type, number);
      for (const w of wallets) {
        const back = w.net < 0 ? 'credit' : 'debit';
        const who = await holderName(conn, w);
        effects.push(w.rider_id
          ? `${who}'s cash to hand in goes ${back === 'credit' ? 'up' : 'down'} by ${rs(w.net)}`
          : `${who}'s wallet goes ${back === 'credit' ? 'up' : 'down'} by ${rs(w.net)}`);
        if (preview) continue;
        const after = await applyWalletDelta(conn, w.wallet_id, back, fromCents(Math.abs(w.net)));
        // Rider entries keep the type the ledger skips, with the voucher number as reference (no
        // movement has that id); the others mirror the original, so the ledger mirrors them too.
        await conn.execute(
          `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_type, reference_id, balance_after)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [w.wallet_id, back, fromCents(Math.abs(w.net)), `Reversal of ${w.description}`.slice(0, 255), w.reference_type,
            w.rider_id ? number : w.reference_id, after]);
      }

      if (type === 'receipt_voucher') {
        const [moves] = await conn.execute(
          `SELECT id, movement_number FROM rider_cash_movements
           WHERE reference_type = 'receipt_voucher' AND reference_id = ? AND movement_type = 'cash_submission' AND status <> 'cancelled' FOR UPDATE`, [id]);
        for (const m of moves) {
          effects.push(`Rider hand-in ${m.movement_number} is cancelled`);
          if (preview) continue;
          await conn.execute("UPDATE rider_cash_movements SET status = 'cancelled' WHERE id = ?", [m.id]);
          // A cancelled hand-in gives back the fuel it had taken off.
          await conn.execute(
            `UPDATE rider_cash_movements SET reference_type = NULL, reference_id = NULL
             WHERE movement_type = 'fuel_payment' AND reference_type = 'cash_submission' AND reference_id = ?`, [m.id]);
        }
      }

      let refs = [number];
      if (type === 'journal_voucher') {
        const [entries] = await conn.execute('SELECT id FROM journal_voucher_entries WHERE jnv_id = ?', [id]);
        refs = entries.map((e) => String(e.id));
      }
      if (!preview) {
        for (const ref of refs) {
          await conn.execute(
            "UPDATE financial_transactions SET status = 'reversed' WHERE reference_type = ? AND reference_id = ? AND status = 'completed'",
            [cfg.ledgerRef, ref]);
        }
      }
      if (type !== 'expense' || status === 'paid') effects.push(`The ledger gets an opposite entry of ${rs(amount)}, dated today`);
    }
    effects.push(action === 'void'
      ? `${number} stays in the list marked VOID and can never be used again`
      : `${number} goes back to ${toStatus}, to edit and approve again`);

    const result = { doc_type: type, id: Number(id), number, party: cfg.party ? doc[cfg.party] : null, details: doc.purpose || doc.description || null, date: localYmd(doc[cfg.date]), amount: fromCents(amount), from_status: status, to_status: toStatus, action, effects };
    if (preview) { await conn.rollback(); return result; }

    const clear = action === 'unapprove' ? cfg.clear.map((c) => `, ${c} = NULL`).join('') : '';
    const [updated] = await conn.execute(`UPDATE ${cfg.table} SET status = ?${clear} WHERE id = ? AND status = ?`, [toStatus, id, doc.status]);
    if (!updated.affectedRows) throw new CorrectionError(409, 'Someone else just changed this document. Refresh the page and try again.');

    const [people] = await conn.execute('SELECT first_name, last_name, email FROM users WHERE id = ?', [user.id]);
    const p = people[0] || {};
    const actor = [`${p.first_name || ''} ${p.last_name || ''}`.trim(), p.email ? `(${p.email})` : ''].filter(Boolean).join(' ').slice(0, 150);
    await conn.execute(
      `INSERT INTO finance_corrections (doc_type, doc_id, doc_number, action, reason, from_status, to_status, amount, effects, snapshot, actor_id, actor_name, branch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [type, id, number, action, why, status, toStatus, fromCents(amount), JSON.stringify(effects), JSON.stringify(doc), user.id, actor || null, doc.branch_id || 1]);
    await conn.commit();
    console.log(`[finance] ${action} ${number} (${status} -> ${toStatus}) by user ${user.id}`);
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function history(db, type, id) {
  await ensureTable(db);
  const [rows] = await db.execute(
    `SELECT action, reason, from_status, to_status, amount, effects, actor_name, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at
     FROM finance_corrections WHERE doc_type = ? AND doc_id = ? ORDER BY id DESC`, [type, id]);
  return rows.map((r) => ({ ...r, amount: Number(r.amount), effects: JSON.parse(r.effects || '[]') }));
}

// Adds corrections (how many) and, for a voided document, void_reason / void_by / void_at to list rows.
// The list still opens if this cannot be read.
async function attach(db, type, rows) {
  if (!rows.length) return rows;
  try {
    await ensureTable(db);
    const [found] = await db.query(
      `SELECT doc_id, action, reason, actor_name, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at
       FROM finance_corrections WHERE doc_type = ? AND doc_id IN (?) ORDER BY id`, [type, rows.map((r) => r.id)]);
    const byId = new Map();
    for (const f of found) byId.set(Number(f.doc_id), [...(byId.get(Number(f.doc_id)) || []), f]);
    for (const r of rows) {
      const list = byId.get(Number(r.id)) || [];
      r.corrections = list.length;
      const last = list[list.length - 1];
      if (last && last.action === 'void') Object.assign(r, { voided: true, void_reason: last.reason, void_by: last.actor_name, void_at: last.at });
    }
  } catch (err) {
    console.error('Could not read voucher corrections:', err.message);
  }
  return rows;
}

module.exports = { correct, history, attach, CorrectionError, DOCS };
