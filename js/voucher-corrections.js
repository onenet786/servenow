// Void, unapprove and history buttons for vouchers, expenses and journal vouchers (admin > Financial).
// Only the owner accounts see Void and Unapprove, and the server checks that again
// (routes/financial.js, services/voucherCorrections.js). Nothing here deletes a voucher.

(function () {
    'use strict';

    const OWNERS = ['admin@servenow.com', 'nazir@servenow.pk'];
    const TYPES = {
        payment_voucher: { path: 'payment-vouchers', posted: ['approved', 'paid'], open: ['draft', 'pending'], unapprove: true },
        receipt_voucher: { path: 'receipt-vouchers', posted: ['received'], open: ['draft', 'pending'], unapprove: true },
        expense: { path: 'expenses', posted: ['approved', 'paid'], open: ['pending'], unapprove: true },
        journal_voucher: { path: 'journal-vouchers', posted: ['posted'], open: ['draft'], unapprove: false }
    };
    const WORDS = {
        void: { title: 'Void', button: 'Void it', hint: 'Use this when the voucher should not exist, for example it was entered twice. This is final.' },
        unapprove: { title: 'Unapprove', button: 'Unapprove it', hint: 'Use this when the voucher is right but has a mistake. It goes back to draft so you can edit it and approve it again.' }
    };

    const esc = (value) => String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const money = (value) => `Rs ${Number(value || 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const dateText = (ymd) => String(ymd || '').slice(0, 10).split('-').reverse().join('-');
    const isOwner = () => {
        const user = typeof currentUser !== 'undefined' ? currentUser : null;
        return Boolean(user) && user.user_type === 'admin' && OWNERS.includes(String(user.email || '').trim().toLowerCase());
    };

    async function api(path, body) {
        const response = await fetch(`${API_BASE}/api/financial/${path}`, {
            method: body ? 'POST' : 'GET',
            headers: { Authorization: `Bearer ${localStorage.getItem('serveNowToken')}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.success) throw new Error(data.message || 'Could not do this. Nothing was changed.');
        return data;
    }

    function statusHtml(doc) {
        if (!doc.voided) return `<span class="status-${esc(doc.status)}">${esc(doc.status)}</span>`;
        return `<span class="status-cancelled">Void</span><small class="vc-reason">${esc(doc.void_reason)}</small>`;
    }

    function buttonsHtml(type, doc) {
        const t = TYPES[type];
        const button = (action, label, style) =>
            `<button type="button" class="btn-small ${style}" data-vc-action="${action}" data-vc-type="${type}" data-vc-id="${Number(doc.id)}" data-vc-status="${esc(doc.status)}">${label}</button>`;
        const out = [];
        if (isOwner()) {
            if (t.unapprove && t.posted.includes(doc.status)) out.push(button('unapprove', 'Unapprove', 'btn-secondary'));
            if (t.posted.includes(doc.status) || t.open.includes(doc.status)) out.push(button('void', 'Void', 'btn-danger'));
        }
        if (doc.corrections) out.push(button('history', 'History', 'btn-secondary'));
        return out.join(' ');
    }

    function popup(html) {
        let box = document.getElementById('vcModal');
        if (!box) {
            box = document.createElement('div');
            box.id = 'vcModal';
            box.className = 'rc-modal';
            document.body.appendChild(box);
        }
        box.innerHTML = html;
        box.hidden = false;
        return box;
    }
    const close = () => { const box = document.getElementById('vcModal'); if (box) box.hidden = true; };

    function refresh(type) {
        const run = (...names) => names.forEach((n) => { if (typeof window[n] === 'function') window[n](); });
        if (type === 'payment_voucher') run('loadPaymentVouchers', 'loadBankPaymentVouchers');
        if (type === 'receipt_voucher') run('loadReceiptVouchers', 'loadBankReceiptVouchers');
        if (type === 'expense') run('loadExpenses');
        if (type === 'journal_voucher') run('loadJournalVouchers');
    }

    // First ask the server what would happen, then show it with the reason box.
    async function openCorrection(type, id, action, status) {
        const path = `${TYPES[type].path}/${id}/${action}`;
        const words = WORDS[action];
        const { result: r } = await api(path, { preview: true, expected_status: status });
        const box = popup(`<form class="rc-modal-card" role="dialog" aria-modal="true" aria-labelledby="vcTitle" novalidate>
            <h3 id="vcTitle">${words.title} ${esc(r.number)}?</h3>
            <p class="rc-note">${words.hint}</p>
            <dl class="vc-facts">
                ${r.party ? `<div><dt>Name</dt><dd>${esc(r.party)}</dd></div>` : ''}
                ${r.details ? `<div><dt>For</dt><dd>${esc(String(r.details).slice(0, 160))}</dd></div>` : ''}
                <div><dt>Amount</dt><dd>${esc(money(r.amount))}</dd></div>
                <div><dt>Date</dt><dd>${esc(dateText(r.date))}</dd></div>
                <div><dt>Status now</dt><dd>${esc(r.from_status)}</dd></div>
            </dl>
            <p class="vc-label">What will happen</p>
            <ul class="vc-effects">${r.effects.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
            <div class="rc-modal-fields"><label>Reason (saved with your name)<textarea name="reason" rows="2" maxlength="500" required placeholder="For example: entered twice"></textarea></label></div>
            <p class="rc-modal-error" role="alert" hidden></p>
            <div class="rc-modal-buttons"><button type="button" class="btn btn-secondary" data-vc-close>Cancel</button><button type="submit" class="btn ${action === 'void' ? 'btn-danger' : 'btn-primary'}">${words.button}</button></div>
        </form>`);
        const form = box.querySelector('form');
        const error = box.querySelector('.rc-modal-error');
        form.reason.focus();
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            const reason = form.reason.value.trim();
            if (reason.length < 5) { error.textContent = 'Write the reason first (at least 5 letters).'; error.hidden = false; return; }
            const submit = form.querySelector('[type=submit]');
            submit.disabled = true;
            try {
                await api(path, { reason, expected_status: status });
                close();
                showSuccess('Done', `${r.number} ${action === 'void' ? 'is now void' : 'is a draft again'}`);
                refresh(type);
            } catch (e) {
                error.textContent = e.message;
                error.hidden = false;
                submit.disabled = false;
            }
        });
    }

    async function openHistory(type, id) {
        const { corrections } = await api(`${TYPES[type].path}/${id}/corrections`);
        popup(`<div class="rc-modal-card" role="dialog" aria-modal="true" aria-labelledby="vcTitle">
            <h3 id="vcTitle">History</h3>
            <ol class="vc-history">${corrections.map((c) => `<li>
                <b>${c.action === 'void' ? 'Voided' : 'Unapproved'}</b> ${esc(dateText(c.at))} ${esc(String(c.at).slice(11))}, ${esc(money(c.amount))}
                <span>${esc(c.from_status)} to ${c.action === 'void' ? 'void' : esc(c.to_status)}, by ${esc(c.actor_name || 'unknown')}</span>
                <span>Reason: ${esc(c.reason)}</span></li>`).join('') || '<li>Nothing yet.</li>'}</ol>
            <div class="rc-modal-buttons"><button type="button" class="btn btn-secondary" data-vc-close>Close</button></div>
        </div>`);
    }

    document.addEventListener('click', async (event) => {
        const target = event.target;
        if (!target.closest) return;
        if (target.closest('[data-vc-close]') || target.id === 'vcModal') { close(); return; }
        const button = target.closest('[data-vc-action]');
        if (!button) return;
        const { vcAction, vcType, vcId, vcStatus } = button.dataset;
        button.disabled = true;
        try {
            if (vcAction === 'history') await openHistory(vcType, vcId);
            else await openCorrection(vcType, vcId, vcAction, vcStatus);
        } catch (e) {
            showError('Not possible', e.message, 8000);
        } finally {
            button.disabled = false;
        }
    });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });

    window.voucherCorrections = { statusHtml, buttonsHtml, rowClass: (doc) => (doc.voided ? 'vc-void-row' : '') };
})();
