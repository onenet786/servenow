// Reports Centre (admin > Reports Centre).
// API: GET /api/financial/reports-centre and GET /api/financial/reports-centre/:key
// Every value from the API is escaped before it is put into the page.

(function () {
    'use strict';

    const state = { catalogue: [], report: null, listsLoaded: false };
    const el = (id) => document.getElementById(id);

    const esc = (value) => String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const fmt = (value) => Number(value || 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dateText = (ymd) => {
        if (!ymd) return '-';
        const [y, m, d] = String(ymd).slice(0, 10).split('-');
        return y && m && d ? `${d}-${m}-${y}` : String(ymd);
    };
    const percentText = (value) => (value === null || value === undefined ? '-' : `${Number(value).toLocaleString('en-PK', { maximumFractionDigits: 2 })}%`);
    const isNumeric = (type) => ['money', 'number', 'percent'].includes(type);
    const cellText = (column, row) => {
        const value = row[column.key];
        // A figure that does not exist (no cost, so no profit) is a dash, not 0.00.
        if (column.type === 'money') return value === null ? '-' : fmt(value);
        if (column.type === 'date') return dateText(value);
        if (column.type === 'percent') return percentText(value);
        return value === null || value === undefined ? '' : String(value);
    };

    async function api(path, method = 'GET', body) {
        const response = await fetch(`${API_BASE}/api/financial/${path}`, {
            method,
            headers: { Authorization: `Bearer ${localStorage.getItem('serveNowToken')}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.success) throw new Error((data.errors && data.errors[0] && data.errors[0].msg) || data.message || 'Could not load this report');
        return data;
    }

    function selected() {
        return state.catalogue.find((r) => r.key === el('rcReport').value) || null;
    }

    // Filters that belong to one report only (its "options" in services/reportsCentre.js).
    const optionBox = (key) => el(`rcOpt_${key}`);
    const optionsOf = (report) => report.options || [];
    function syncOptions(report) {
        const box = el('rcOptions');
        if (box.dataset.report === report.key) return;
        box.dataset.report = report.key;
        box.innerHTML = optionsOf(report).map((o) => `<div class="filter-group"><label for="rcOpt_${esc(o.key)}">${esc(o.label)}</label>${o.type === 'select'
            ? `<select id="rcOpt_${esc(o.key)}">${o.values.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('')}</select>`
            : `<input type="search" id="rcOpt_${esc(o.key)}" maxlength="100">`}</div>`).join('');
    }
    // Dates can depend on a filter: prices as they are now have none, sold items do.
    function usesDates(report) {
        if (report.noDates) return false;
        return Object.entries(report.datesWhen || {}).every(([key, value]) => optionBox(key) && optionBox(key).value === value);
    }
    // A report about one payment term lists only those stores.
    function fillStores(report) {
        const select = el('rcStore');
        const term = report.storeTerm || '';
        if (!state.stores || select.dataset.term === term) return;
        const chosen = select.value;
        select.dataset.term = term;
        select.innerHTML = '<option value="">All</option>' + state.stores
            .filter((s) => !term || String(s.payment_term || '').trim().toLowerCase() === term)
            .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
        select.value = [...select.options].some((o) => o.value === chosen) ? chosen : '';
    }

    function syncFilters() {
        const report = selected();
        if (!report) return;
        el('rcRiderGroup').style.display = report.filters.includes('rider') ? '' : 'none';
        el('rcStoreGroup').style.display = report.filters.includes('store') ? '' : 'none';
        syncOptions(report);
        fillStores(report);
        el('rcDates').style.display = usesDates(report) ? 'contents' : 'none';
        // Today, except the monthly report, which needs the month so far.
        const today = localDateYmd();
        setDefaultDate('rcFrom', report.key === 'monthly-profit-loss' ? `${today.slice(0, 8)}01` : today);
        setDefaultDate('rcTo', today);
    }

    async function loadLists() {
        if (state.listsLoaded) return;
        const fill = (select, rows, label) => {
            select.innerHTML = '<option value="">All</option>' + rows
                .map((r) => `<option value="${esc(r.id)}">${esc(label(r))}</option>`).join('');
        };
        const [riders, stores] = await Promise.all([api('entities?type=rider'), api('entities?type=store')]);
        const list = (data) => data.entities || data.data || [];
        fill(el('rcRider'), list(riders), (r) => r.name);
        state.stores = list(stores);
        state.listsLoaded = true;
        if (selected()) fillStores(selected());
    }

    async function init() {
        if (state.catalogue.length) { syncFilters(); return; }
        try {
            const data = await api('reports-centre');
            state.catalogue = data.reports;
            const groups = [...new Set(data.reports.map((r) => r.group))];
            el('rcReport').innerHTML = groups.map((g) => `<optgroup label="${esc(g)}">${data.reports
                .filter((r) => r.group === g)
                .map((r) => `<option value="${esc(r.key)}">${esc(r.title)}</option>`).join('')}</optgroup>`).join('');
            syncFilters();
            await loadLists();
        } catch (error) {
            el('rcResult').innerHTML = `<p class="rc-note">${esc(error.message)}</p>`;
        }
    }

    // A report is one table, or several sections (the Daybook) each with its own table.
    const sectionsOf = (data) => (Array.isArray(data.sections) && data.sections.length ? data.sections : [{ ...data, title: '', notes: [] }]);
    const totalText = (c, value) => (c.type === 'money' ? fmt(value) : c.type === 'percent' ? percentText(value) : String(value));
    const hasTotals = (section) => Object.keys(section.totals || {}).length > 0 && section.rows.length > 0;

    // Who may change products may open one from a report; the server checks the right again on save.
    const mayEditProducts = () => typeof editProduct === 'function' && window.staffMay('action_manage_products');
    // Rows may carry _kind (opening, subtotal, closing, memo, negative) for statement styling.
    // _line or _day: the row opens what is behind it.
    const rowAttributes = (row) => {
        const product = row._product && mayEditProducts() ? row._product : '';
        const opens = row._line || row._day || row._store || product;
        const classes = [row._kind ? `rc-row-${esc(row._kind)}` : '', opens ? 'rc-row-link' : ''].filter(Boolean).join(' ');
        const target = product ? ` data-rc-product="${esc(product)}" title="Edit price"` : row._store ? ` data-rc-store="${esc(row._store)}"` : row._day ? ` data-rc-day="${esc(row._day)}"` : row._line ? ` data-rc-line="${esc(row._line)}"${row._rider ? ` data-rc-rider="${esc(row._rider)}"` : ''}` : '';
        return `${classes ? ` class="${classes}"` : ''}${target}${opens ? ' tabindex="0"' : ''}`;
    };
    const cellClass = (c, row) => {
        const base = `${isNumeric(c.type) ? 'num' : c.type === 'date' ? 'date' : ''} col-${c.key}`;
        return c.type === 'money' && Number(row[c.key]) < -0.004 ? `${base} neg` : base;
    };
    // In a statement an empty Cash In or Cash Out cell reads better blank than 0.00.
    const blankZero = (data, c, row) => data.layout === 'statement' && c.type === 'money' && c.key !== 'balance' && c.key !== 'amount' && Math.abs(Number(row[c.key] || 0)) < 0.005;

    const cellHtml = (c, row) => {
        const value = esc(cellText(c, row));
        if (c.type === 'status') return `<span class="rc-badge rc-badge-${esc(row._tone || 'plain')}">${value}</span>`;
        if (c.type === 'tag') return `<span class="rc-tag rc-tag-${esc(row.set_as || 'none')}">${value}</span>`;
        return value;
    };

    function tableHtml(data) {
        const head = data.columns.map((c) => `<th class="${isNumeric(c.type) ? 'num' : ''}">${esc(c.label)}</th>`).join('');
        const body = data.rows.map((row) => `<tr${rowAttributes(row)}>${data.columns.map((c) =>
            `<td class="${cellClass(c, row)}">${blankZero(data, c, row) ? '' : cellHtml(c, row)}</td>`).join('')}</tr>`).join('');
        const foot = hasTotals(data) ? `<tfoot><tr>${data.columns.map((c, i) => {
            if (data.totals[c.key] !== undefined) return `<td class="num">${esc(totalText(c, data.totals[c.key]))}</td>`;
            return `<td>${i === 0 ? 'Total' : ''}</td>`;
        }).join('')}</tr></tfoot>` : '';
        return data.rows.length ? `<div class="table-responsive"><table class="data-table rc-table${data.layout === 'statement' ? ' rc-statement' : ''}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table></div>
                ${data.layout === 'statement' ? '' : `<p class="rc-note">${data.rows.length} row(s)</p>`}` : '<p class="rc-note">Nothing to show for these filters.</p>';
    }

    // Day Book: the headline figures as cards, and buttons to set the opening balance and add entries.
    function summaryHtml(summary) {
        if (!summary) return '';
        const card = (label, value, extra = '') => `<div class="rc-kpi${extra}"><span>${esc(label)}</span><b class="${Number(value) < -0.004 ? 'neg' : ''}">Rs ${esc(fmt(value))}</b></div>`;
        return `<div class="rc-kpis">
            ${card('Opening balance', summary.opening)}
            ${card('Cash in', summary.cash_in, ' rc-kpi-in')}
            ${card('Cash out', summary.cash_out, ' rc-kpi-out')}
            ${card('Closing balance', summary.closing, ' rc-kpi-main')}
            ${card('Net profit', summary.profit)}
            <div class="rc-kpi"><span>Delivered orders</span><b>${esc(summary.orders)}</b></div>
        </div>`;
    }
    // Headline figures of any other report: [{ label, value, type, tone }].
    const cardText = (card) => (card.type === 'money' ? `Rs ${fmt(card.value)}` : card.type === 'percent' ? percentText(card.value) : Number(card.value || 0).toLocaleString('en-PK'));
    const cardsHtml = (cards) => (Array.isArray(cards) && cards.length ? `<div class="rc-kpis">${cards.map((c, i) => {
        const classes = `rc-kpi${c.tone ? ` rc-kpi-${esc(c.tone)}` : ''}`;
        const body = `<span>${esc(c.label)}</span><b class="${Number(c.value) < -0.004 ? 'neg' : ''}">${esc(cardText(c))}</b>`;
        return c.filter ? `<button type="button" class="${classes} rc-kpi-pick" data-rc-card="${i}" aria-pressed="${c.active ? 'true' : 'false'}">${body}</button>` : `<div class="${classes}">${body}</div>`;
    }).join('')}</div>` : '');
    // The voucher forms of the Financial menu, opened from here.
    const VOUCHERS = {
        cpv: { title: 'Cash Payment Voucher', open: () => createPaymentVoucher() },
        crv: { title: 'Cash Receive Voucher', open: () => createReceiptVoucher() },
        bpv: { title: 'Bank Payment Voucher', open: () => createBankPaymentVoucher() },
        brv: { title: 'Bank Receive Voucher', open: () => createBankReceiptVoucher() },
        jnv: { title: 'Journal Voucher', open: () => createJournalVoucher() }
    };
    function actionsHtml(data) {
        if (!Array.isArray(data.actions) || !data.actions.length) return '';
        const b = (kind, icon, label) => (data.actions.includes(kind) ? `<button type="button" class="btn btn-secondary" data-rc-action="${kind}"><i class="fas ${icon}"></i> ${label}</button>` : '');
        return `<div class="rc-actions">${b('opening', 'fa-flag', 'Set opening balance')}${b('expense', 'fa-minus-circle', 'Add expense')}${b('income', 'fa-plus-circle', 'Add income')}${['cpv', 'crv', 'bpv', 'brv', 'jnv'].map((kind) =>
            (data.actions.includes(kind) ? `<button type="button" class="btn btn-primary" data-rc-voucher="${kind}" title="${VOUCHERS[kind].title}"><i class="fas fa-plus"></i> ${kind.toUpperCase()}</button>` : '')).join('')}</div>`;
    }

    function render() {
        const { report, data, used } = state.report;
        const s = data.summary;
        el('rcResult').innerHTML = `
            <div class="rc-report-head">
                <div><h3 class="rc-title">${esc(report.title)}</h3>
                ${s ? `<p class="rc-period">${s.from === s.to ? esc(dateText(s.to)) : `${esc(dateText(s.from))} to ${esc(dateText(s.to))}`}</p>` : used ? `<p class="rc-period">${esc(used)}</p>` : ''}</div>
                ${actionsHtml(data)}
            </div>
            ${summaryHtml(s)}${cardsHtml(data.cards)}
            ${sectionsOf(data).map((section) => `
                ${section.title ? `<h4 class="rc-section-title">${esc(section.title)}</h4>` : ''}
                ${tableHtml(section)}`).join('')}`;
    }

    const periodText = (from, to) => (!from && !to ? 'All dates' : from === to ? dateText(to) : `${from ? dateText(from) : 'Start'} to ${to ? dateText(to) : 'today'}`);
    let loadTurn = 0;
    // keep: refresh in place, so the list stays where the reader was.
    async function load({ keep = false } = {}) {
        const report = selected();
        if (!report) return;
        const params = new URLSearchParams();
        const dates = usesDates(report);
        if (dates && el('rcFrom').value) params.set('from', el('rcFrom').value);
        if (dates && el('rcTo').value) params.set('to', el('rcTo').value);
        if (report.filters.includes('rider') && el('rcRider').value) params.set('rider_id', el('rcRider').value);
        if (report.filters.includes('store') && el('rcStore').value) params.set('store_id', el('rcStore').value);
        optionsOf(report).forEach((o) => { if (optionBox(o.key).value.trim()) params.set(o.key, optionBox(o.key).value.trim()); });
        // The filters the figures were made with, for the heading and the PDF.
        const used = [dates ? periodText(el('rcFrom').value, el('rcTo').value) : '',
            report.options && el('rcStore').value ? el('rcStore').selectedOptions[0].textContent : '',
            ...optionsOf(report).filter((o) => optionBox(o.key).value.trim()).map((o) => (o.type === 'select' ? optionBox(o.key).selectedOptions[0].textContent : `"${optionBox(o.key).value.trim()}"`))].filter(Boolean).join(' · ');
        const mine = ++loadTurn;
        if (!keep) el('rcResult').innerHTML = '<p class="rc-note">Loading...</p>';
        try {
            const data = await api(`reports-centre/${encodeURIComponent(report.key)}?${params.toString()}`);
            if (mine !== loadTurn) return;
            state.report = { report, data, dates, used: report.options ? used : '' };
            render();
        } catch (error) {
            if (mine !== loadTurn) return;
            state.report = null;
            el('rcResult').innerHTML = `<p class="rc-note">${esc(error.message)}</p>`;
        }
    }

    // ------------------------------------------------------------ Day Book: what is behind a row
    function modalBox() {
        let box = el('rcModal');
        if (!box) {
            box = document.createElement('div');
            box.id = 'rcModal';
            box.className = 'rc-modal';
            document.body.appendChild(box);
        }
        return box;
    }

    let detailTurn = 0;
    async function openDetails(line, riderId) {
        const summary = state.report && state.report.data.summary;
        if (!summary) return;
        const mine = ++detailTurn;
        const box = modalBox();
        const period = summary.from === summary.to ? dateText(summary.to) : `${dateText(summary.from)} to ${dateText(summary.to)}`;
        const show = (title, body) => {
            box.innerHTML = `<div class="rc-modal-card rc-modal-wide" role="dialog" aria-modal="true" aria-label="${esc(title)}">
                <div class="rc-modal-head"><div><h3>${esc(title)}</h3><p class="rc-period">${esc(period)}</p></div>
                <button type="button" class="btn btn-secondary" data-rc-close>Close</button></div>${body}</div>`;
        };
        show('Loading...', '');
        box.hidden = false;
        try {
            const params = new URLSearchParams({ from: summary.from, to: summary.to, ...(riderId ? { rider_id: riderId } : {}) });
            const data = await api(`reports-centre/day-book/lines/${encodeURIComponent(line)}?${params}`);
            if (mine !== detailTurn) return;
            show(data.title, tableHtml(data));
        } catch (error) {
            if (mine === detailTurn) show('Details', `<p class="rc-note">${esc(error.message)}</p>`);
        }
        const close = box.querySelector('[data-rc-close]');
        if (close) close.focus();
    }

    // A day in the list opens that day's own Day Book.
    async function openDay(ymd) {
        el('rcFrom').value = ymd;
        el('rcTo').value = ymd;
        if (el('rcModal')) el('rcModal').hidden = true;
        await load();
        el('rcResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // A store in the list opens the same report for that store alone.
    async function openStore(id) {
        el('rcStore').value = id;
        await load();
        el('rcResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // A card lists the items it counts.
    async function openCard(index) {
        const card = state.report && state.report.data.cards[index];
        if (!card || !card.filter) return;
        Object.entries(card.filter).forEach(([key, value]) => { if (optionBox(key)) { optionBox(key).value = value; optionBox(key).dispatchEvent(new Event('change', { bubbles: true })); } });
        await load({ keep: true });
        const titles = el('rcResult').querySelectorAll('.rc-section-title');
        const all = Object.values(card.filter).every((v) => !v);
        if (all && titles.length) titles[titles.length - 1].scrollIntoView({ behavior: 'smooth', block: 'start' });
        else { const again = el('rcResult').querySelector(`[data-rc-card="${index}"]`); if (again) again.focus(); }
    }

    let opening = false;
    async function openProduct(id) {
        if (opening) return;
        opening = true;
        try { await editProduct(id); } finally { opening = false; }
    }

    function openRow(row) {
        if (row.dataset.rcProduct) { openProduct(row.dataset.rcProduct); return; }
        if (row.dataset.rcStore) { openStore(row.dataset.rcStore); return; }
        if (row.dataset.rcDay) openDay(row.dataset.rcDay);
        else openDetails(row.dataset.rcLine, row.dataset.rcRider);
    }

    // ------------------------------------------------------------ Day Book entry forms
    const todayYmd = () => localDateYmd();
    // The last day of the report, but never later than today.
    const entryDate = (s) => (s && s.to && s.to < todayYmd() ? s.to : todayYmd());
    const can = (action) => Boolean(state.report && (state.report.data.actions || []).includes(action));
    const LISTED = ['store', 'rider', 'employee', 'customer', 'bank'];
    const PARTIES = [['rider', 'Rider'], ['store', 'Store'], ['employee', 'Employee'], ['customer', 'Customer'], ['bank', 'Bank'], ['vendor', 'Vendor'], ['other', 'Other']];
    const CATEGORIES = [['rent', 'Office rent'], ['utilities', 'Utilities'], ['maintenance', 'Maintenance'], ['office', 'Office'], ['travel', 'Travel'], ['marketing', 'Marketing'], ['other', 'Other']];
    const options = (list) => list.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('');
    const partyFields = (label, types) => `
        <label>${label}<select name="party_type" id="rcPartyType">${options(types)}</select></label>
        <label id="rcPartyPickBox">Name<select name="party_pick" id="rcPartyPick"></select></label>
        <label id="rcPartyNameBox">Name<input type="text" name="party_name" id="rcPartyName" maxlength="100"></label>`;
    const moneyFields = (label, methods) => `
        <label>${label}<select name="method" id="rcMethod">${options(methods)}</select></label>
        <div id="rcBankBox"><label id="rcBankGroup">Bank account<select name="bank" id="rcBank"></select></label></div>`;

    // The name list follows the type: riders, stores, staff, customers and banks are picked, others are typed.
    async function fillParty() {
        const type = el('rcPartyType').value;
        const listed = LISTED.includes(type);
        const pick = el('rcPartyPick');
        el('rcPartyPickBox').hidden = !listed;
        el('rcPartyNameBox').hidden = listed || type === 'expense';
        pick.required = listed;
        el('rcPartyName').required = !listed && type !== 'expense';
        pick.innerHTML = '<option value="">Select...</option>';
        if (!listed) return;
        const rows = await fetchFinancialEntities(type);
        if (!pick.isConnected || el('rcPartyType').value !== type) return;
        rows.forEach((r) => pick.add(new Option(r.name, r.id)));
    }
    function partyOf(v) {
        if (!LISTED.includes(v.party_type)) return { name: String(v.party_name || '').trim(), id: null };
        const option = el('rcPartyPick').selectedOptions[0];
        return { name: option ? option.textContent : '', id: /^\d+$/.test(v.party_pick) ? v.party_pick : null };
    }
    const saved = (text) => { if (typeof showSuccess === 'function') showSuccess('Saved', text, 5000); };

    const FORMS = {
        opening: {
            title: 'Set opening balance',
            fields: (s) => `
                <label>Date<input type="date" name="date" required max="${todayYmd()}" value="${esc((s && s.opening_date) || entryDate(s))}"></label>
                <label>Cash in hand (Rs)<input type="number" name="amount" step="0.01" required value="${esc(s && s.opening_set ? s.opening_amount : '')}"></label>`,
            send: (v) => api('daybook-opening', 'PUT', { date: v.date, amount: Number(v.amount) })
        },
        // An office expense is saved as an Expense; money paid to someone as a payment voucher in their name.
        expense: {
            title: 'Add expense',
            fields: (s) => `
                <label>Date<input type="date" name="date" required max="${todayYmd()}" value="${esc(entryDate(s))}"></label>
                ${partyFields('Paid to', [['expense', 'Expense'], ...(can('cpv') ? PARTIES : [])])}
                <div id="rcExpenseBox">
                    <label>Expense type<select name="category" id="rcCategory">${options(CATEGORIES)}</select></label>
                    <label>Paid to (name)<input type="text" name="vendor" id="rcVendor" maxlength="100"></label>
                </div>
                <label>Amount (Rs)<input type="number" name="amount" step="0.01" min="0.01" required></label>
                <label>Details<input type="text" name="description" id="rcDescription" maxlength="250"></label>
                <label id="rcGlExpenseBox">Ledger account<select id="rcGlExpense"></select></label>
                <label id="rcGlPaymentBox">Ledger account<select id="rcGlPayment"></select></label>
                ${moneyFields('Paid by', [['cash', 'Cash'], ['bank_transfer', 'Bank transfer']])}`,
            async ready() {
                const used = await fetchFinancialEntities('expense');
                const category = el('rcCategory');
                if (!category) return null;
                const known = new Set(CATEGORIES.flat().map((x) => x.toLowerCase()));
                used.filter((e) => !known.has(String(e.name).toLowerCase())).forEach((e) => category.add(new Option(e.name, e.name)));
                const bank = createBankAccountField({ selectId: 'rcBank', groupId: 'rcBankGroup', methodId: 'rcMethod' });
                const expenseAccount = createLedgerAccountField({ selectId: 'rcGlExpense', kind: 'expense', watch: ['rcCategory', 'rcDescription'],
                    read: () => (category.isConnected ? { category: category.value, description: el('rcDescription').value } : null) });
                const paymentAccount = createLedgerAccountField({ selectId: 'rcGlPayment', kind: 'payment', watch: ['rcPartyType', 'rcPartyPick', 'rcPartyName', 'rcDescription'],
                    read: () => {
                        const type = el('rcPartyType').value;
                        if (type === 'expense') return null;
                        const party = partyOf({ party_type: type, party_pick: el('rcPartyPick').value, party_name: el('rcPartyName').value });
                        return { payee_type: type, payee_name: party.name, payee_id: party.id || '', purpose: el('rcDescription').value };
                    } });
                const sync = () => {
                    const office = el('rcPartyType').value === 'expense';
                    el('rcExpenseBox').hidden = !office;
                    el('rcGlExpenseBox').hidden = !office;
                    el('rcGlPaymentBox').hidden = office;
                    el('rcBankBox').hidden = office;
                    el('rcMethod').querySelector('[value="bank_transfer"]').disabled = !office && !can('bpv');
                    if (!office && !can('bpv')) el('rcMethod').value = 'cash';
                    bank.show().then(() => { if (office) el('rcBank').required = false; });
                };
                el('rcPartyType').addEventListener('change', () => { fillParty(); sync(); });
                el('rcMethod').addEventListener('change', sync);
                sync();
                await Promise.all([fillParty(), expenseAccount.reset(), paymentAccount.reset()]);
                return { bank, expenseAccount, paymentAccount };
            },
            async send(v, tools) {
                if (v.party_type === 'expense') {
                    const { expense } = await api('expenses', 'POST', { expense_date: v.date, category: v.category, amount: Number(v.amount), vendor_name: v.vendor, description: v.description, payment_method: v.method, gl_account_code: tools.expenseAccount.value() });
                    saved(`${expense.expense_number} is waiting for approval.`);
                    return;
                }
                const party = partyOf(v);
                const { voucher } = await api('payment-vouchers', 'POST', { voucher_date: v.date, payee_type: v.party_type, payee_name: party.name, payee_id: party.id, amount: Number(v.amount), purpose: v.description, payment_method: v.method, bank_account_code: tools.bank.value(), gl_account_code: tools.paymentAccount.value() });
                saved(`${voucher.voucher_number} is waiting for approval. It shows in the Day Book once approved.`);
            }
        },
        income: {
            title: 'Add income',
            fields: (s) => `
                <label>Date<input type="date" name="date" required max="${todayYmd()}" value="${esc(entryDate(s))}"></label>
                ${partyFields('Received from', [['other', 'Other'], ...PARTIES.filter(([type]) => type !== 'other')])}
                <label>Amount (Rs)<input type="number" name="amount" step="0.01" min="0.01" required></label>
                <label>Details<input type="text" name="description" id="rcDescription" maxlength="250"></label>
                <label>Ledger account<select id="rcGlReceipt"></select></label>
                ${moneyFields('Received by', [['cash', 'Cash'], ...(can('brv') ? [['bank_transfer', 'Bank transfer']] : [])])}`,
            async ready() {
                const bank = createBankAccountField({ selectId: 'rcBank', groupId: 'rcBankGroup', methodId: 'rcMethod' });
                const account = createLedgerAccountField({ selectId: 'rcGlReceipt', kind: 'receipt', watch: ['rcPartyType', 'rcPartyPick', 'rcPartyName'],
                    read: () => {
                        const type = el('rcPartyType').value;
                        const party = partyOf({ party_type: type, party_pick: el('rcPartyPick').value, party_name: el('rcPartyName').value });
                        return { payer_type: type, payer_name: party.name, payer_id: party.id || '' };
                    } });
                el('rcPartyType').addEventListener('change', fillParty);
                await Promise.all([fillParty(), bank.show(), account.reset()]);
                return { bank, account };
            },
            async send(v, tools) {
                const party = partyOf(v);
                const { voucher } = await api('receipt-vouchers', 'POST', { voucher_date: v.date, payer_type: v.party_type, payer_name: party.name, payer_id: party.id, amount: Number(v.amount), description: v.description, payment_method: v.method, bank_account_code: tools.bank.value(), gl_account_code: tools.account.value() });
                // The cash a rider hands in was already counted with the orders, and a store's money is not income.
                const note = v.party_type === 'rider' ? ' It lowers the rider\'s cash balance; the Day Book already counts this cash with the orders.'
                    : v.party_type === 'store' ? ' It changes the store\'s balance, not the income.' : '';
                saved(`${voucher.voucher_number} is waiting for approval.${note}`);
            }
        }
    };

    async function openForm(kind) {
        const form = FORMS[kind];
        if (!form) return;
        detailTurn += 1;
        const box = modalBox();
        const summary = state.report && state.report.data.summary;
        box.innerHTML = `<form class="rc-modal-card" role="dialog" aria-modal="true" aria-label="${esc(form.title)}" novalidate>
            <h3>${esc(form.title)}</h3>
            <div class="rc-modal-fields">${form.fields(summary)}</div>
            <p class="rc-modal-error" role="alert" hidden></p>
            <div class="rc-modal-buttons"><button type="button" class="btn btn-secondary" data-rc-close>Cancel</button><button type="submit" class="btn btn-primary">Save</button></div>
        </form>`;
        box.hidden = false;
        const f = box.querySelector('form');
        const first = f.querySelector('input, select');
        if (first) first.focus();
        const tools = form.ready ? form.ready() : Promise.resolve(null);
        f.addEventListener('submit', async (event) => {
            event.preventDefault();
            const error = f.querySelector('.rc-modal-error');
            if (!f.checkValidity()) { error.textContent = 'Please fill in the required fields.'; error.hidden = false; return; }
            const values = Object.fromEntries(new FormData(f).entries());
            f.querySelector('[type=submit]').disabled = true;
            try {
                await form.send(values, await tools);
                box.hidden = true;
                await load();
            } catch (e) {
                error.textContent = e.message;
                error.hidden = false;
                f.querySelector('[type=submit]').disabled = false;
            }
        });
    }

    document.addEventListener('click', (event) => {
        const target = event.target;
        if (!target.closest) return;
        const action = target.closest('[data-rc-action]');
        if (action) openForm(action.dataset.rcAction);
        const voucher = target.closest('[data-rc-voucher]');
        if (voucher) VOUCHERS[voucher.dataset.rcVoucher].open();
        const card = target.closest('[data-rc-card]');
        if (card) openCard(Number(card.dataset.rcCard));
        const row = target.closest('[data-rc-line], [data-rc-day], [data-rc-store], [data-rc-product]');
        if (row) openRow(row);
        if (target.closest('[data-rc-close]') || target.id === 'rcModal') { detailTurn += 1; el('rcModal').hidden = true; }
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && el('rcModal') && !el('rcModal').hidden) { detailTurn += 1; el('rcModal').hidden = true; }
        if (event.key === 'Enter' && event.target.matches && event.target.matches('[data-rc-line], [data-rc-day], [data-rc-store], [data-rc-product]')) openRow(event.target);
    });
    document.addEventListener('change', (event) => {
        if (event.target.closest && event.target.closest('#rcOptions')) syncFilters();
    });
    // A product changed from the list: show its new price and check.
    document.addEventListener('product-saved', () => {
        if (state.report && (state.report.data.rows || []).some((r) => r._product) && el('rcResult').offsetParent) load({ keep: true });
    });
    // A voucher saved from the buttons above the Day Book.
    document.addEventListener('financial-document-saved', () => {
        if (state.report && state.report.report.key === 'day-book' && el('rcResult').offsetParent) load();
    });

    function exportExcel() {
        if (!state.report) return;
        const { report, data } = state.report;
        const csv = (value) => `"${String(value === null || value === undefined ? '' : value).replace(/"/g, '""')}"`;
        const lines = (data.cards || []).map((c) => `${csv(c.label)},${csv(c.type === 'money' ? Number(c.value || 0).toFixed(2) : cardText(c))}`);
        if (lines.length) lines.unshift(csv(`${report.title}: ${state.report.used}`));
        if (lines.length) lines.push('');
        const sections = sectionsOf(data);
        sections.forEach((section, index) => {
            if (sections.length > 1) {
                if (index) lines.push('');
                lines.push(csv(section.title));
            }
            lines.push(section.columns.map((c) => csv(c.label)).join(','));
            section.rows.forEach((row) => lines.push(section.columns.map((c) =>
                csv(c.type === 'money' ? (row[c.key] === null ? '' : Number(row[c.key] || 0).toFixed(2)) : cellText(c, row))).join(',')));
            if (sections.length > 1 && hasTotals(section)) {
                lines.push(section.columns.map((c, i) => csv(section.totals[c.key] !== undefined
                    ? (c.type === 'money' ? Number(section.totals[c.key]).toFixed(2) : section.totals[c.key]) : (i === 0 ? 'Total' : ''))).join(','));
            }
        });
        const blob = new Blob([`﻿${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${report.key}-${new Date().toISOString().slice(0, 10)}.csv`;
        link.click();
        URL.revokeObjectURL(link.href);
    }

    function exportPdf() {
        if (!state.report) return;
        const { report, data } = state.report;
        const sections = sectionsOf(data);
        const doc = new window.jspdf.jsPDF({ orientation: sections.some((x) => x.columns.length > 6) ? 'landscape' : 'portrait' });
        const pageW = doc.internal.pageSize.getWidth();
        const s = data.summary;
        const from = s ? s.from : state.report.dates ? el('rcFrom').value : '';
        const to = s ? s.to : state.report.dates ? el('rcTo').value : '';
        // Header band
        doc.setFillColor(22, 128, 72);
        doc.rect(0, 0, pageW, 22, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFontSize(15);
        doc.text('ServeNow', 14, 10);
        doc.setFontSize(11);
        doc.text(report.title, 14, 17);
        doc.setFontSize(8);
        const period = from || to ? (from === to ? dateText(to) : `${dateText(from)} to ${dateText(to)}`) : '';
        if (state.report.used) doc.text(state.report.used.replace(/·/g, '-'), pageW - 14, 10, { align: 'right' });
        else if (period) doc.text(`Period: ${period}`, pageW - 14, 10, { align: 'right' });
        doc.text(`Printed ${new Date().toLocaleString('en-GB')}`, pageW - 14, 17, { align: 'right' });
        doc.setTextColor(15, 23, 42);
        let y = 28;
        const boxes = s ? [['Opening', s.opening], ['Cash in', s.cash_in], ['Cash out', s.cash_out], ['Closing', s.closing], ['Net profit', s.profit]]
            : (data.cards || []).map((c) => [c.label, c.value, cardText(c), c.tone]);
        if (boxes.length) {
            const w = (pageW - 28 - (boxes.length - 1) * 3) / boxes.length;
            boxes.forEach(([label, value, shown, tone], i) => {
                const x = 14 + i * (w + 3);
                const neg = Number(value) < -0.004;
                doc.setDrawColor(203, 213, 225);
                if (s ? i === 3 : tone === 'main') doc.setFillColor(236, 253, 245); else doc.setFillColor(248, 250, 252);
                doc.roundedRect(x, y, w, 14, 1.5, 1.5, 'FD');
                doc.setFontSize(boxes.length > 8 ? 6 : 7); doc.setTextColor(100, 116, 139); doc.text(label.toUpperCase(), x + 3, y + 5);
                doc.setFontSize(boxes.length > 8 ? 8 : 10);
                if (neg) doc.setTextColor(185, 28, 28); else doc.setTextColor(15, 23, 42);
                doc.text(shown || `Rs ${fmt(value)}`, x + 3, y + 11);
            });
            doc.setTextColor(15, 23, 42);
            y += 19;
        }
        doc.setFontSize(8);
        sections.forEach((section) => {
            if (section.title) {
                if (y > doc.internal.pageSize.getHeight() - 30) { doc.addPage(); y = 16; }
                doc.setFontSize(10);
                doc.text(section.title, 14, y + 2);
                doc.setFontSize(8);
                y += 5;
            }
            doc.autoTable({
                startY: y,
                head: [section.columns.map((c) => c.label)],
                body: section.rows.length ? section.rows.map((row) => section.columns.map((c) => (blankZero(section, c, row) ? '' : cellText(c, row)))) : [[{ content: 'Nothing to show for these filters.', colSpan: section.columns.length }]],
                didParseCell: (cell) => {
                    const colType = section.columns[cell.column.index] && section.columns[cell.column.index].type;
                    if (isNumeric(colType)) cell.cell.styles.halign = 'right';
                    if (cell.section !== 'body') return;
                    const row = section.rows[cell.row.index];
                    if (!row) return;
                    const col = section.columns[cell.column.index];
                    if (row._kind === 'opening' || row._kind === 'subtotal') { cell.cell.styles.fontStyle = 'bold'; cell.cell.styles.fillColor = [241, 245, 249]; }
                    if (row._kind === 'closing') { cell.cell.styles.fontStyle = 'bold'; cell.cell.styles.fillColor = [220, 252, 231]; }
                    if (row._kind === 'memo') { cell.cell.styles.fontStyle = 'italic'; cell.cell.styles.textColor = [100, 116, 139]; }
                    if (col && col.type === 'money' && Number(row[col.key]) < -0.004) cell.cell.styles.textColor = [185, 28, 28];
                    if (col && col.type === 'status') Object.assign(cell.cell.styles, { fontStyle: 'bold', textColor: { good: [22, 101, 52], warn: [146, 64, 14], bad: [185, 28, 28] }[row._tone] || [71, 85, 105] });
                },
                foot: hasTotals(section) ? [section.columns.map((c, i) => {
                    if (section.totals[c.key] !== undefined) return totalText(c, section.totals[c.key]);
                    return i === 0 ? 'Total' : '';
                })] : undefined,
                showFoot: 'lastPage',
                styles: { fontSize: section.layout === 'statement' ? 8 : section.columns.length > 13 ? 5.8 : 7, cellPadding: section.layout === 'statement' ? 2 : 1.4 },
                headStyles: { fillColor: [22, 128, 72] },
                footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold' },
                columnStyles: Object.fromEntries(section.columns.map((c, i) => [i, { halign: isNumeric(c.type) ? 'right' : 'left' }]))
            });
            y = doc.lastAutoTable.finalY + 9;
        });
        const pages = doc.internal.getNumberOfPages();
        for (let i = 1; i <= pages; i++) {
            doc.setPage(i);
            doc.setFontSize(7);
            doc.setTextColor(100, 116, 139);
            doc.text(`ServeNow - ${report.title} - Page ${i} of ${pages}`, pageW / 2, doc.internal.pageSize.getHeight() - 6, { align: 'center' });
        }
        doc.save(`${report.key}-${new Date().toISOString().slice(0, 10)}.pdf`);
    }

    window.loadReportsCentre = init;
    window.runReportsCentre = load;
    window.syncReportsCentreFilters = syncFilters;
    window.exportReportsCentreExcel = exportExcel;
    window.exportReportsCentrePdf = exportPdf;
})();
