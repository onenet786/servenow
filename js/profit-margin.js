// Profit Margin (admin > Stores): the minimum margin of Cash Only stores, raising the prices that
// are below it, and the history with Undo. API: /api/margin (head office admins see it; only the
// super admin can change it: data.can_change).
// Every value from the API is escaped before it is put into the page.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const money = (n) => Number(n || 0).toLocaleString('en-PK', { maximumFractionDigits: 2 });
  const percent = (n) => `${Number(n)}%`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const fewNames = (names) => {
    const all = String(names || '-').split(', ');
    return all.length > 4 ? `${all.slice(0, 3).join(', ')} and ${all.length - 3} more` : all.join(', ');
  };
  const when = (v) => (v ? new Date(v).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  const empty = (columns, icon, text) => `<tr><td colspan="${columns}" class="hr-empty"><i class="fas ${icon}"></i>${esc(text)}</td></tr>`;

  let data = null;
  let review = [];
  let filter = 'all';

  async function api(path, method = 'GET', body) {
    const response = await fetch(`${API_BASE}/api/margin${path}`, {
      method,
      headers: { Authorization: `Bearer ${localStorage.getItem('serveNowToken')}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let out = {};
    try { out = await response.json(); } catch (_) { /* not JSON */ }
    if (!response.ok || !out.success) throw new Error(out.message || 'Request failed');
    return out;
  }
  const failed = (error) => (typeof showMessageBox === 'function' ? showMessageBox('Not saved', error.message) : showError('Error', error.message, 5000));

  // One request at a time per button, so a double click cannot apply or undo twice.
  async function busy(button, work) {
    if (button.disabled) return;
    button.disabled = true;
    try { await work(); } catch (error) { failed(error); } finally { button.disabled = false; }
  }

  // ---------------------------------------------------------------- stores
  function kpi(label, value, note, tone, icon) {
    return `<div class="hr-kpi ${tone}"><div class="hr-kpi-top"><span class="hr-kpi-label">${esc(label)}</span>
      <span class="hr-kpi-icon"><i class="fas ${icon}"></i></span></div><div class="hr-kpi-value">${esc(value)}</div>
      ${note ? `<div class="hr-kpi-note">${esc(note)}</div>` : ''}</div>`;
  }

  function showSummary() {
    const sum = (key) => data.stores.reduce((n, s) => n + s[key], 0);
    const below = sum('below');
    const affected = data.stores.filter((s) => s.below).length;
    const offers = data.stores.reduce((n, s) => n + s.offers.length, 0);
    const own = data.stores.filter((s) => s.own_percent !== null).length;
    $('pmKpis').innerHTML = [
      kpi('Common minimum', data.common_percent ? percent(data.common_percent) : 'Off', plural(data.stores.length, 'Cash Only store'), 'lead', 'fa-percent'),
      kpi('Own minimum', own, own === 1 ? 'store' : 'stores', 'info', 'fa-store'),
      kpi('Prices below minimum', below, `${plural(affected, 'store')}, ${sum('prices')} prices checked`, below ? 'warn' : 'good', 'fa-arrow-trend-down fa-arrow-down'),
      kpi('No price or cost', sum('to_fix'), '', sum('to_fix') ? 'warn' : 'good', 'fa-circle-exclamation fa-exclamation-circle'),
      kpi('Offers below minimum', offers, 'Running now', offers ? 'warn' : 'good', 'fa-tags'),
    ].join('');
    $('pmCommon').value = data.common_percent === null ? '' : data.common_percent;
    $('pmReviewAll').disabled = !below;
  }

  function storeRow(s) {
    const common = data.common_percent ? `Common ${data.common_percent}` : 'Off';
    const offers = s.offers.map((o) => `${o.name}: ${plural(o.prices, 'price')}`).join(', ');
    return `<tr>
      <td><div class="hr-stack"><b>${esc(s.name)}</b><small>${esc([s.branch_name, s.is_active ? '' : 'Inactive'].filter(Boolean).join(', '))}</small></div></td>
      <td><form class="pm-own" data-pm-own="${s.id}"><input type="number" class="form-control" min="0" max="${data.max_percent}" step="0.01" value="${s.own_percent === null ? '' : esc(s.own_percent)}" placeholder="${esc(common)}" aria-label="Minimum margin of ${esc(s.name)} in percent" /><span>%</span><button type="submit" class="btn-small btn-info" data-rt-skip>Save</button></form></td>
      <td class="hr-num">${s.prices}</td>
      <td class="hr-num">${s.below ? `<span class="hr-pill warn">${s.below}</span>` : '0'}</td>
      <td class="hr-num">${s.to_fix || '0'}</td>
      <td>${offers ? `<span class="pm-offer">${esc(offers)}</span>` : '<span class="hr-none">None</span>'}</td>
      <td><div class="hr-row-actions">${s.below || s.to_fix ? `<button type="button" class="btn-small btn-success" data-pm-review="${s.id}">Review</button>` : ''}</div></td>
    </tr>`;
  }

  function showStores() {
    const words = $('pmSearch').value.trim().toLowerCase();
    const rows = data.stores.filter((s) => (filter === 'below' ? s.below : filter === 'own' ? s.own_percent !== null : true)
      && (!words || s.name.toLowerCase().includes(words)));
    $('pmStoreCount').textContent = `${rows.length} of ${data.stores.length} shown`;
    $('pmStoresBody').innerHTML = rows.map(storeRow).join('') || empty(7, 'fa-store', data.stores.length ? 'No store matches.' : 'No Cash Only stores.');
    lock();
  }

  function showHistory() {
    $('pmRunsBody').innerHTML = data.runs.map((r) => `<tr>
      <td class="hr-nowrap">${esc(when(r.created_at))}</td><td title="${esc(r.store_names || '')}">${esc(fewNames(r.store_names))}</td><td class="hr-num">${r.prices}</td><td>${esc(r.created_by || '-')}</td>
      <td>${r.undone_at
        ? `<div class="hr-stack"><b>Undone, ${r.restored} of ${r.prices}</b><small>${esc([r.undone_by, when(r.undone_at)].filter(Boolean).join(', '))}</small></div>`
        : `<button type="button" class="btn-small btn-danger" data-pm-undo="${r.id}" data-pm-prices="${r.prices}">Undo</button>`}</td>
    </tr>`).join('') || empty(5, 'fa-history', 'No prices raised yet.');
    const value = (v) => (v === null ? 'Not set' : percent(v));
    $('pmChangesBody').innerHTML = data.changes.map((c) => `<tr>
      <td class="hr-nowrap">${esc(when(c.changed_at))}</td><td>${c.store_id ? esc(c.store_name || 'Deleted store') : 'Common minimum'}</td>
      <td>${esc(value(c.old_percent))}</td><td><b>${esc(value(c.new_percent))}</b></td><td>${esc(c.changed_by || '-')}</td>
    </tr>`).join('') || empty(5, 'fa-history', 'No changes yet.');
    lock();
  }

  // Only the super admin can change anything here; everyone else sees the page read-only.
  function lock() {
    const page = $('profit-margin');
    const readOnly = !data.can_change;
    page.classList.toggle('pm-readonly', readOnly);
    if (!readOnly) return;
    page.querySelectorAll('#pmCommon, #pmCommonSave, .pm-own input, .pm-own button, #pmReviewAll, [data-pm-review], [data-pm-undo]')
      .forEach((el) => { el.disabled = true; });
  }

  function view(name) {
    $('pmStoresView').hidden = name !== 'stores';
    $('pmReviewView').hidden = name !== 'review';
  }

  async function loadProfitMargin() {
    if (!$('profit-margin')) return;
    view('stores');
    if (!data) $('pmStoresBody').innerHTML = '<tr><td colspan="7" class="hr-empty">Loading...</td></tr>';
    try {
      data = await api('');
      showSummary();
      showStores();
      showHistory();
    } catch (error) {
      $('pmStoresBody').innerHTML = empty(7, 'fa-exclamation-circle', 'Could not load this page.');
      failed(error);
    }
  }

  // The product form keeps each store's minimum from when the page opened; it is refreshed here.
  function rememberMinimums() {
    if (typeof window.setProductStoreMinimums !== 'function') return;
    window.setProductStoreMinimums(data.stores);
  }

  async function saved(message) {
    showSuccess('Saved', message);
    await loadProfitMargin();
    rememberMinimums();
  }

  // ---------------------------------------------------------------- review
  const lines = () => review.flatMap((s) => s.below);
  const ticked = () => [...document.querySelectorAll('#pmReviewBody input[data-pm-line]:checked')].map((box) => lines()[Number(box.dataset.pmLine)]);

  function showTicked() {
    const chosen = ticked();
    const all = lines().length;
    $('pmApply').disabled = !chosen.length;
    $('pmApply').innerHTML = `<i class="fas fa-check"></i> Raise ${plural(chosen.length, 'price')}`;
    $('pmReviewCount').textContent = `${chosen.length} of ${all} ticked`;
    $('pmTickAll').checked = all > 0 && chosen.length === all;
    $('pmTickAll').indeterminate = chosen.length > 0 && chosen.length < all;
  }

  function showReview() {
    let n = 0;
    const many = review.length > 1;
    $('pmReviewBody').innerHTML = review.filter((s) => s.below.length).map((s) => `${many ? `<tr class="pm-store"><td colspan="8">${esc(s.name)} (${percent(s.percent)})</td></tr>` : ''}${s.below.map((l) => `<tr>
        <td><input type="checkbox" data-pm-line="${n++}" checked aria-label="Raise ${esc(l.name)}" /></td>
        <td><div class="hr-stack pm-name"><b>${esc(l.name)}</b>${l.is_available ? '' : '<small>Not on sale</small>'}</div></td>
        <td>${esc(l.label || '-')}</td><td class="hr-num">${money(l.cost)}</td><td class="hr-num">${money(l.price)}</td>
        <td class="hr-num">${l.margin_percent === null ? '-' : percent(l.margin_percent)}</td>
        <td class="hr-num"><b>${money(l.new_price)}</b></td><td class="hr-num pm-up">+${money(l.new_price - l.price)}</td></tr>`).join('')}`).join('')
      || empty(8, 'fa-check-circle', 'No price is below the minimum.');
    const fix = review.flatMap((s) => s.to_fix.map((l) => ({ ...l, store: s.name })));
    $('pmFixCard').hidden = !fix.length;
    $('pmFixBody').innerHTML = fix.map((l) => `<tr><td>${esc(l.store)}</td><td>${esc(l.name)}</td><td>${esc(l.label || '-')}</td><td>${l.reason === 'no_price' ? 'No price' : 'No cost'}</td></tr>`).join('');
    showTicked();
  }

  async function openReview(storeId) {
    const out = await api(`/review${storeId ? `?store_id=${storeId}` : ''}`);
    review = out.stores;
    const store = storeId && data.stores.find((s) => s.id === storeId);
    $('pmReviewTitle').textContent = store ? `${store.name}, minimum ${percent(store.percent)}` : 'All Cash Only stores';
    view('review');
    showReview();
    $('pmReviewView').scrollIntoView({ block: 'start' });
  }

  async function apply() {
    const chosen = ticked();
    if (!chosen.length || !confirm(`Raise ${plural(chosen.length, 'price')}? Customers will see the new prices at once. Cost prices stay the same.`)) return;
    const out = await api('/apply', 'POST', {
      items: chosen.map((l) => ({ product_id: l.product_id, size_id: l.size_id, unit_id: l.unit_id, price: l.price, cost: l.cost })),
    });
    if (out.skipped) showWarning(`${plural(out.changed, 'price')} raised`, `${plural(out.skipped, 'price')} left alone because the product changed meanwhile.`, 6000);
    else showSuccess('Prices raised', plural(out.changed, 'price'));
    await loadProfitMargin();
  }

  async function undo(button) {
    if (!confirm(`Put back ${plural(Number(button.dataset.pmPrices), 'old price')}?`)) return;
    const out = await api(`/runs/${button.dataset.pmUndo}/undo`, 'POST', {});
    if (out.kept) showWarning(`${plural(out.restored, 'price')} put back`, `${plural(out.kept, 'price')} left alone because they were changed later.`, 6000);
    else showSuccess('Old prices are back', plural(out.restored, 'price'));
    await loadProfitMargin();
  }

  // ---------------------------------------------------------------- events
  document.addEventListener('DOMContentLoaded', () => {
    const page = $('profit-margin');
    if (!page) return;
    $('pmCommonForm').addEventListener('submit', (e) => {
      e.preventDefault();
      busy(e.submitter || $('pmCommonSave'), async () => {
        const out = await api('/common', 'PUT', { percent: $('pmCommon').value });
        await saved(out.percent ? `Common minimum is ${percent(out.percent)}` : 'Common minimum is off');
      });
    });
    page.addEventListener('submit', (e) => {
      const form = e.target.closest('[data-pm-own]');
      if (!form) return;
      e.preventDefault();
      const store = data.stores.find((s) => s.id === Number(form.dataset.pmOwn));
      busy(form.querySelector('button'), async () => {
        const out = await api(`/stores/${store.id}`, 'PUT', { percent: form.querySelector('input').value });
        await saved(out.percent === null ? `${store.name} uses the common minimum` : `${store.name}: ${percent(out.percent)}`);
      });
    });
    page.addEventListener('click', (e) => {
      const button = e.target.closest('button');
      if (!button) return;
      if (button.dataset.pmReview) busy(button, () => openReview(Number(button.dataset.pmReview)));
      else if (button.dataset.pmUndo) busy(button, () => undo(button));
      else if (button.dataset.pmFilter) {
        filter = button.dataset.pmFilter;
        page.querySelectorAll('[data-pm-filter]').forEach((b) => b.classList.toggle('is-on', b === button));
        if (data) showStores();
      }
    });
    page.addEventListener('change', (e) => {
      if (e.target.id === 'pmTickAll') page.querySelectorAll('#pmReviewBody input[data-pm-line]').forEach((box) => { box.checked = e.target.checked; });
      if (e.target.id === 'pmTickAll' || e.target.dataset.pmLine !== undefined) showTicked();
    });
    $('pmSearch').addEventListener('input', () => { if (data) showStores(); });
    $('pmReviewAll').addEventListener('click', (e) => busy(e.currentTarget, () => openReview(null)));
    $('pmBack').addEventListener('click', () => view('stores'));
    $('pmApply').addEventListener('click', (e) => busy(e.currentTarget, apply));

    // Branch accounts cannot set margins: the server refuses them, so the menu does not offer it.
    if (window.BranchScope && window.BranchScope.ready) {
      window.BranchScope.ready.then(() => {
        if (!window.BranchScope.isBranchAccount()) return;
        document.querySelectorAll('.tab-link[data-tab="profit-margin"]').forEach((link) => { link.closest('li').style.display = 'none'; });
      });
    }
  });

  window.loadProfitMargin = loadProfitMargin;
})();
