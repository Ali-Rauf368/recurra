const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (c, dec = true) => (c < 0 ? '−' : '') + '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: dec ? 2 : 0, maximumFractionDigits: dec ? 2 : 0 });
const kmoney = (c) => { const d = Math.abs(c) / 100; const s = d >= 1e6 ? (d / 1e6).toFixed(2) + 'M' : d >= 1e3 ? (d / 1e3).toFixed(1) + 'k' : d.toFixed(0); return (c < 0 ? '−$' : '$') + s; };
const pct = (x) => (x * 100).toFixed(1) + '%';
const tag = (s) => `<span class="tag ${esc(s)}">${esc(String(s).replace('_', ' '))}</span>`;

async function api(path, body) {
  const res = await fetch('/api' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function toast(msg, err) {
  const d = document.createElement('div');
  d.textContent = msg;
  if (err) d.className = 'err';
  $('#toast').append(d);
  setTimeout(() => d.remove(), 3500);
}
async function act(fn, ok) {
  try { await fn(); if (ok) toast(ok); await refresh(); } catch (e) { toast(e.message, true); }
}

// ---------- modal forms ----------
function form(title, fields, onSubmit) {
  const m = $('#modal');
  $('#modal-body').innerHTML = `<h1>${esc(title)}</h1>` + fields.map((f) => `<label>${esc(f.label)}${
    f.options ? `<select name="${f.name}">${f.options.map(([v, l]) => `<option value="${esc(v)}" ${v == f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`
    : `<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.required ? 'required' : ''} ${f.step ? `step="${f.step}"` : ''}>`}</label>`).join('')
    + `<div class="row"><span class="spacer"></span><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Save</button></div>`;
  m.showModal();
  m.onclose = () => {
    if (m.returnValue !== 'ok') return;
    const data = Object.fromEntries(new FormData($('#modal-body')));
    act(() => onSubmit(data), 'Saved');
  };
}

// ---------- charts ----------
function barChart({ labels, series, height = 190, line }) {
  const W = 620, H = height, pad = { l: 46, r: 8, t: 10, b: 22 };
  const pos = labels.map((_, i) => series.reduce((s, x) => s + Math.max(x.values[i], 0), 0));
  const neg = labels.map((_, i) => series.reduce((s, x) => s + Math.min(x.values[i], 0), 0));
  const lineVals = line ? line.values : [];
  const max = Math.max(1, ...pos, ...lineVals), min = Math.min(0, ...neg);
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - (v - min) / (max - min));
  const bw = (W - pad.l - pad.r) / labels.length;
  let out = '';
  for (let k = 0; k <= 4; k++) {
    const v = min + ((max - min) * k) / 4;
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" opacity=".08"/><text x="${pad.l - 6}" y="${y(v) + 3}" text-anchor="end">${kmoney(v)}</text>`;
  }
  labels.forEach((lab, i) => {
    let up = 0, down = 0;
    const x = pad.l + i * bw + bw * 0.18, w = bw * 0.64;
    for (const s of series) {
      const v = s.values[i];
      if (!v) continue;
      const [a, b] = v > 0 ? [up, up += v] : [down, down += v];
      out += `<rect x="${x}" width="${w}" y="${Math.min(y(a), y(b))}" height="${Math.abs(y(a) - y(b))}" fill="${s.color}" rx="1.5"><title>${esc(lab)} · ${esc(s.name)}: ${money(v)}</title></rect>`;
    }
    out += `<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${esc(lab.slice(2))}</text>`;
  });
  if (line) {
    const pts = lineVals.map((v, i) => `${pad.l + i * bw + bw / 2},${y(v)}`).join(' ');
    out += `<polyline points="${pts}" fill="none" stroke="${line.color}" stroke-width="2"/>` +
      lineVals.map((v, i) => `<circle cx="${pad.l + i * bw + bw / 2}" cy="${y(v)}" r="2.5" fill="${line.color}"><title>${esc(labels[i])} · ${line.name}: ${money(v)}</title></circle>`).join('');
  }
  const legend = [...series, ...(line ? [line] : [])].map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%">${out}</svg><div class="legend">${legend}</div>`;
}

// ---------- views ----------
const views = {
  async '/'() {
    const o = await api('/metrics/overview');
    const k = (l, v, sub = '') => `<div class="card kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="l">${sub}</div></div>`;
    const agingTotal = Object.values(o.aging).reduce((a, b) => a + b, 0) || 1;
    view.innerHTML = `
      <h1>Overview <span class="muted" style="font-weight:400;font-size:13px">as of ${esc(o.today)}</span><span class="spacer"></span>
        <button data-ask="Give me today's business briefing: key metrics, what changed recently, risks, and the 3 most important things to do this week.">🤖 AI briefing</button></h1>
      <div class="grid kpis">
        ${k('MRR', money(o.mrr, false), `ARR ${kmoney(o.arr)}`)}
        ${k('Paying customers', o.payingCustomers, `ARPA ${money(o.arpa, false)}`)}
        ${k('Net revenue retention (30d)', pct(o.nrr30), `gross MRR churn ${pct(o.grossChurn30)}`)}
        ${k('Deferred revenue', kmoney(o.deferred), 'unearned, on balance sheet')}
        ${k('Receivables', kmoney(o.receivables), `${o.pastDue} past-due subs · ${o.trialing} trials`)}
        ${k('Cash collected', kmoney(o.cash), `customer credit ${kmoney(o.customerCredit)}`)}
      </div>
      <div class="grid cols2">
        <div class="card"><h2>MRR movements</h2>${barChart({ labels: o.months, series: [
          { name: 'New', color: 'var(--new)', values: o.movements.map((m) => m.new) },
          { name: 'Expansion', color: 'var(--exp)', values: o.movements.map((m) => m.expansion) },
          { name: 'Contraction', color: 'var(--con)', values: o.movements.map((m) => m.contraction) },
          { name: 'Churn', color: 'var(--churn)', values: o.movements.map((m) => m.churn) }] })}</div>
        <div class="card"><h2>MRR at month end</h2>${barChart({ labels: o.months, series: [{ name: 'MRR', color: 'var(--new)', values: o.mrrSeries }] })}</div>
        <div class="card"><h2>Recognized revenue vs billings</h2>${barChart({ labels: o.months, series: [
          { name: 'Recognized revenue', color: 'var(--good)', values: o.revenue }],
          line: { name: 'Billings', color: 'var(--warn)', values: o.billings } })}</div>
        <div class="card"><h2>Deferred revenue waterfall · next 12 months</h2>${barChart({ labels: o.waterfall.map((w) => w.month),
          series: [{ name: 'Revenue to be recognized', color: 'var(--accent)', values: o.waterfall.map((w) => w.amount) }] })}</div>
        <div class="card"><h2>Plan mix</h2><table><tr><th>Plan</th><th class="n">Subs</th><th class="n">MRR</th><th style="width:40%"></th></tr>
          ${o.planMix.map((p) => `<tr><td>${esc(p.name)}</td><td class="n">${p.subs}</td><td class="n">${money(p.mrr, false)}</td>
          <td><div class="bar"><span style="width:${(100 * p.mrr) / (o.mrr || 1)}%"></span></div></td></tr>`).join('')}</table></div>
        <div class="card"><h2>Receivables aging</h2><table>
          ${[['Current', o.aging.current], ['1–30 days', o.aging.d1_30], ['31–60 days', o.aging.d31_60], ['60+ days', o.aging.d60_plus]].map(([l, v]) =>
            `<tr><td>${l}</td><td class="n">${money(v)}</td><td style="width:45%"><div class="bar"><span style="width:${(100 * v) / agingTotal}%;background:var(--bad)"></span></div></td></tr>`).join('')}
        </table><p class="muted">Failed card payments are retried on day 3, 7 and 14, then written off and the subscription is canceled.</p></div>
      </div>`;
  },

  async '/customers'() {
    const rows = await api('/customers');
    view.innerHTML = `<h1>Customers <span class="spacer"></span><button class="primary" id="new">New customer</button></h1>
      <div class="card scroll"><table><tr><th>Name</th><th>Email</th><th>Card</th><th class="n">Tax</th><th class="n">MRR</th><th class="n">Outstanding</th><th class="n">Credit</th></tr>
      ${rows.map((c) => `<tr class="link" data-go="#/customers/${c.id}"><td>${esc(c.name)}</td><td class="muted">${esc(c.email)}</td><td>${tag(c.card)}</td>
        <td class="n">${(c.tax_rate_bp / 100).toFixed(2)}%</td><td class="n">${money(c.mrr, false)}</td><td class="n">${c.outstanding ? money(c.outstanding) : '—'}</td>
        <td class="n">${c.credit_balance ? money(c.credit_balance) : '—'}</td></tr>`).join('')}</table></div>`;
    $('#new').onclick = () => form('New customer', [
      { name: 'name', label: 'Company name', required: true }, { name: 'email', label: 'Billing email', type: 'email', required: true },
      { name: 'card', label: 'Test card', options: [['ok', 'Succeeds'], ['flaky', 'Fails once, then succeeds'], ['insufficient', 'Insufficient funds'], ['decline', 'Always declined']] },
      { name: 'tax', label: 'Sales tax %', type: 'number', step: '0.01', value: '0' },
    ], (d) => api('/customers', { name: d.name, email: d.email, card: d.card, tax_rate_bp: Math.round(Number(d.tax) * 100) }));
  },

  async '/customers/:id'(id) {
    const [c, plans] = await Promise.all([api('/customers/' + id), api('/plans')]);
    view.innerHTML = `<h1>${esc(c.name)} ${tag(c.card)}<span class="spacer"></span>
        <button data-ask="Brief me on customer #${c.id} (${esc(c.name)}): account health, billing and payment history, churn risk, and the best next step. If something should be done, propose it.">🤖 Ask Copilot</button>
        <button id="card">Change card</button><button class="primary" id="sub">Add subscription</button></h1>
      <div class="grid kpis">
        <div class="card kpi"><div class="l">MRR</div><div class="v">${money(c.subscriptions.filter((s) => s.status !== 'canceled').reduce((a, s) => a + s.mrr, 0), false)}</div></div>
        <div class="card kpi"><div class="l">Lifetime paid</div><div class="v">${money(c.lifetimeValue, false)}</div></div>
        <div class="card kpi"><div class="l">Credit balance</div><div class="v">${money(c.credit_balance)}</div></div>
        <div class="card kpi"><div class="l">Customer since</div><div class="v">${esc(c.created_on)}</div></div>
      </div>
      <div class="card scroll" style="margin-bottom:14px"><h2>Subscriptions</h2>${subTable(c.subscriptions)}</div>
      <div class="grid cols2">
        <div class="card scroll"><h2>Invoices</h2>${invTable(c.invoices, false)}</div>
        <div class="card scroll"><h2>MRR history</h2><table><tr><th>Date</th><th>Movement</th><th class="n">Δ MRR</th></tr>
          ${c.movements.map((m) => `<tr><td>${m.on_date}</td><td>${tag(m.kind)}</td><td class="n">${money(m.delta, false)}</td></tr>`).join('')}</table></div>
      </div>`;
    $('#card').onclick = () => form('Change payment method', [{ name: 'card', label: 'Test card', value: c.card,
      options: [['ok', 'Succeeds'], ['flaky', 'Fails once, then succeeds'], ['insufficient', 'Insufficient funds'], ['decline', 'Always declined']] }],
      (d) => api(`/customers/${id}/card`, d));
    $('#sub').onclick = () => form('Add subscription', [
      { name: 'plan_id', label: 'Plan', options: plans.map((p) => [p.id, `${p.name} — ${planPrice(p)}`]) },
      { name: 'quantity', label: 'Seats (per-seat plans)', type: 'number', value: 1 },
      { name: 'coupon', label: 'Coupon code (optional)' },
      { name: 'skip_trial', label: 'Trial', options: [['no', 'Use plan trial, if any'], ['yes', 'Skip trial']] },
    ], (d) => api('/subscriptions', { customer_id: Number(id), plan_id: Number(d.plan_id), quantity: Number(d.quantity), skip_trial: d.skip_trial === 'yes', coupon: d.coupon || undefined }));
    bindSubActions(plans);
  },

  async '/subscriptions'() {
    const [rows, plans] = await Promise.all([api('/subscriptions'), api('/plans')]);
    view.innerHTML = `<h1>Subscriptions</h1><div class="card scroll">${subTable(rows, true)}</div>`;
    bindSubActions(plans);
  },

  async '/invoices'(_, q) {
    const st = new URLSearchParams(q).get('status') || '';
    const rows = await api('/invoices' + (st ? '?status=' + st : ''));
    view.innerHTML = `<h1>Invoices <span class="spacer"></span>${['', 'open', 'paid', 'credit_note', 'uncollectible'].map((s) =>
      `<a class="btn" style="${s === st ? 'border-color:var(--accent)' : ''}" href="#/invoices${s ? '?status=' + s : ''}">${s ? s.replace('_', ' ') : 'all'}</a>`).join('')}</h1>
      <div class="card scroll">${invTable(rows, true)}</div>`;
  },

  async '/invoices/:id'(id) {
    const inv = await api('/invoices/' + id);
    view.innerHTML = `<h1>${esc(inv.number)} ${tag(inv.status)}<span class="spacer"></span>
      <button data-ask="Explain invoice #${inv.id} (${esc(inv.number)}) in plain language: what each line is for, how proration, discounts, tax and credits were computed, and the payment status. If the customer should be contacted, draft a short, friendly email.">🤖 Explain</button>
      ${inv.status === 'open' ? '<button class="primary" id="pay">Retry payment now</button>' : ''}</h1>
      <div class="card" style="margin-bottom:14px"><div class="row"><div><strong>${esc(inv.customer)}</strong><div class="muted">${esc(inv.email)}</div></div>
        <span class="spacer"></span><div class="muted">Issued ${inv.issued_on} · ${esc(inv.reason.replace(/_/g, ' '))}${inv.next_attempt_on ? ` · next retry ${inv.next_attempt_on}` : ''}</div></div></div>
      <div class="card scroll" style="margin-bottom:14px"><table><tr><th>Line</th><th>Kind</th><th>Service period</th><th class="n">Amount</th><th class="n">Recognized</th><th style="width:120px"></th></tr>
        ${inv.lines.map((l) => { const share = l.amount ? (l.recognized + l.released) / l.amount : 1; return `<tr><td>${esc(l.description)}</td><td>${tag(l.kind)}</td>
          <td class="muted">${l.period_start} → ${l.period_end}</td><td class="n">${money(l.amount)}</td><td class="n">${money(l.recognized)}${l.released ? ` <span class="muted">(+${money(l.released)} released)</span>` : ''}</td>
          <td><div class="bar"><span style="width:${Math.min(100, 100 * share)}%;background:var(--good)"></span></div></td></tr>`; }).join('')}
        <tr><td colspan="3" class="n muted">Subtotal</td><td class="n">${money(inv.subtotal)}</td><td colspan="2"></td></tr>
        <tr><td colspan="3" class="n muted">Tax</td><td class="n">${money(inv.tax)}</td><td colspan="2"></td></tr>
        ${inv.credit_applied ? `<tr><td colspan="3" class="n muted">Customer credit applied</td><td class="n">${money(-inv.credit_applied)}</td><td colspan="2"></td></tr>` : ''}
        <tr><td colspan="3" class="n"><strong>Amount due</strong></td><td class="n"><strong>${money(inv.status === 'credit_note' ? inv.total : inv.amount_due)}</strong></td><td colspan="2"></td></tr>
      </table></div>
      <div class="card"><h2>Payment attempts</h2><table><tr><th>Date</th><th>Status</th><th>Code</th><th class="n">Amount</th></tr>
        ${inv.payments.map((p) => `<tr><td>${p.attempted_on}</td><td>${tag(p.status)}</td><td class="muted">${esc(p.failure_code || '')}</td><td class="n">${money(p.amount)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">None</td></tr>'}
      </table></div>`;
    $('#pay')?.addEventListener('click', () => act(() => api(`/invoices/${id}/pay`, {}), 'Payment attempted'));
  },

  async '/plans'() {
    const plans = await api('/plans');
    view.innerHTML = `<h1>Plans <span class="spacer"></span><button class="primary" id="new">New plan</button></h1>
      <div class="card scroll"><table><tr><th>Code</th><th>Name</th><th>Model</th><th>Interval</th><th>Price</th><th>Trial</th></tr>
      ${plans.map((p) => `<tr><td><code>${esc(p.code)}</code></td><td>${esc(p.name)}</td><td>${tag(p.pricing_model)}</td><td>${p.interval_months} mo</td>
        <td>${esc(planPrice(p))}${p.tiers_json ? `<div class="muted">${JSON.parse(p.tiers_json).map((t) => `${t.up_to ? '≤' + t.up_to.toLocaleString() : 'beyond'}: ${money(t.unit_amount)}`).join(' · ')} per ${esc(p.usage_unit || 'unit')}</div>` : ''}</td>
        <td>${p.trial_days ? p.trial_days + ' days' : '—'}</td></tr>`).join('')}</table></div>`;
    $('#new').onclick = () => form('New plan', [
      { name: 'code', label: 'Code', required: true }, { name: 'name', label: 'Name', required: true },
      { name: 'pricing_model', label: 'Pricing model', options: [['flat', 'Flat'], ['per_seat', 'Per seat']] },
      { name: 'interval_months', label: 'Interval', options: [[1, 'Monthly'], [3, 'Quarterly'], [12, 'Annual']] },
      { name: 'price', label: 'Price per interval ($)', type: 'number', step: '0.01', required: true },
      { name: 'trial_days', label: 'Trial days', type: 'number', value: 0 },
    ], (d) => api('/plans', { code: d.code, name: d.name, pricing_model: d.pricing_model, interval_months: Number(d.interval_months),
      unit_amount: Math.round(Number(d.price) * 100), trial_days: Number(d.trial_days) }));
  },

  async '/ledger'() {
    const [tb, rec, journal] = await Promise.all([api('/ledger/trial-balance'), api('/ledger/reconcile'), api('/ledger/journal?limit=60')]);
    view.innerHTML = `<h1>General ledger</h1><div class="grid cols2">
      <div class="card"><h2>Trial balance</h2><table><tr><th>Account</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr>
        ${tb.accounts.map((a) => `<tr><td>${esc(a.account)}</td><td class="n">${money(a.debit)}</td><td class="n">${money(a.credit)}</td><td class="n"><strong>${money(a.balance)}</strong></td></tr>`).join('')}
        <tr><td><strong>Total</strong></td><td class="n"><strong>${money(tb.totals.debit)}</strong></td><td class="n"><strong>${money(tb.totals.credit)}</strong></td><td>${tb.balanced ? tag('ok') : tag('failed')}</td></tr></table></div>
      <div class="card"><h2>Subledger reconciliation</h2><table><tr><th>Check</th><th class="n">Ledger</th><th class="n">Subledger</th><th></th></tr>
        ${rec.checks.map((c) => `<tr><td>${esc(c.name)}</td><td class="n">${money(c.ledger)}</td><td class="n">${money(c.subledger)}</td><td>${tag(c.ok ? 'ok' : 'failed')}</td></tr>`).join('')}</table></div>
      </div>
      <div class="card scroll" style="margin-top:14px"><h2>Recent journal entries</h2><table><tr><th>Date</th><th>Memo</th><th>Account</th><th class="n">Debit</th><th class="n">Credit</th></tr>
        ${journal.map((e) => e.lines.map((l, i) => `<tr><td>${i ? '' : e.posted_on}</td><td>${i ? '' : esc(e.memo)}</td><td>${esc(l.account)}</td>
          <td class="n">${l.debit ? money(l.debit) : ''}</td><td class="n">${l.credit ? money(l.credit) : ''}</td></tr>`).join('')).join('')}</table></div>`;
  },

  async '/coupons'() {
    const rows = await api('/coupons');
    view.innerHTML = `<h1>Coupons <span class="spacer"></span><button class="primary" id="new">New coupon</button></h1>
      <div class="card scroll"><table><tr><th>Code</th><th>Discount</th><th>Duration</th><th class="n">Redeemed</th><th class="n">Active on subs</th><th>Status</th><th></th></tr>
      ${rows.map((c) => `<tr><td><code>${esc(c.code)}</code></td><td>${c.kind === 'percent' ? c.value + '%' : money(c.value)} off</td>
        <td>${c.duration === 'repeating' ? `${c.duration_months} months` : esc(c.duration)}</td>
        <td class="n">${c.redeemed}${c.max_redemptions ? ' / ' + c.max_redemptions : ''}</td><td class="n">${c.active_discounts}</td>
        <td>${tag(c.active ? 'active' : 'canceled')}</td><td>${c.active ? `<button data-deact="${c.id}">Deactivate</button>` : ''}</td></tr>`).join('')}</table>
      <p class="muted">Discounts apply to the recurring fee, are recognized as reduced revenue over the same service period, and lower MRR while active.</p></div>`;
    view.querySelectorAll('[data-deact]').forEach((b) => (b.onclick = () => act(() => api(`/coupons/${b.dataset.deact}/deactivate`, {}), 'Coupon deactivated')));
    $('#new').onclick = () => form('New coupon', [
      { name: 'code', label: 'Code', required: true },
      { name: 'kind', label: 'Type', options: [['percent', 'Percent off'], ['amount', 'Fixed amount off ($)']] },
      { name: 'value', label: 'Value (percent, or dollars)', type: 'number', step: '0.01', required: true },
      { name: 'duration', label: 'Duration', options: [['once', 'First invoice only'], ['repeating', 'Several months'], ['forever', 'Forever']] },
      { name: 'duration_months', label: 'Months (if repeating)', type: 'number', value: 3 },
      { name: 'max_redemptions', label: 'Max redemptions (blank = unlimited)', type: 'number' },
    ], (d) => api('/coupons', { code: d.code, kind: d.kind, duration: d.duration,
      value: d.kind === 'amount' ? Math.round(Number(d.value) * 100) : Number(d.value),
      duration_months: d.duration === 'repeating' ? Number(d.duration_months) : undefined,
      max_redemptions: d.max_redemptions ? Number(d.max_redemptions) : undefined }));
  },

  async '/analytics'() {
    const [co, risk, f] = await Promise.all([api('/analytics/cohorts'), api('/analytics/churn-risk'), api('/analytics/forecast')]);
    const maxLen = Math.max(0, ...co.rows.map((r) => r.mrr.length));
    const heat = (v) => { const g = Math.max(0, Math.min(1, (v - 0.5) / 0.7)); return `background:rgba(47,158,68,${0.12 + g * 0.55})`; };
    const atRisk = risk.filter((r) => r.level === 'high').reduce((s, r) => s + r.mrr, 0);
    const pctf = (x) => (x * 100).toFixed(1) + '%';
    view.innerHTML = `<h1>Analytics</h1>
      <div class="card" style="margin-bottom:14px"><h2>MRR forecast · 12 months</h2>
        ${barChart({ labels: f.months, series: [{ name: 'Base case', color: 'var(--accent)', values: f.base }],
          line: { name: 'High case', color: 'var(--good)', values: f.high } })}
        <p class="muted">Based on the trailing 90 days: ${money(f.assumptions.newPerMonth, false)} new MRR/month, ${pctf(f.assumptions.expansionRate)} monthly expansion,
        ${pctf(f.assumptions.lossRate)} monthly contraction + churn. In 12 months: low ${money(f.low.at(-1), false)} · base <strong>${money(f.base.at(-1), false)}</strong> · high ${money(f.high.at(-1), false)}.</p></div>
      <div class="card scroll" style="margin-bottom:14px"><h2>Cohort net revenue retention (MRR vs first month)</h2>
        <table><tr><th>Cohort</th><th class="n">Customers</th><th class="n">Start MRR</th>${Array.from({ length: maxLen }, (_, i) => `<th class="n">M${i}</th>`).join('')}</tr>
        ${co.rows.map((r) => `<tr><td>${r.cohort}</td><td class="n">${r.customers}</td><td class="n">${money(r.startMrr, false)}</td>
          ${r.revenueRetention.map((v, i) => `<td class="n" style="${heat(v)}" title="${r.logos[i]} of ${r.customers} customers active">${Math.round(v * 100)}%</td>`).join('')}</tr>`).join('')}</table>
        <p class="muted">Over 100% means expansion within the cohort outweighs its churn. Hover a cell to see how many customers are still active.</p></div>
      <div class="card scroll"><h2>Churn risk · ${risk.filter((r) => r.level === 'high').length} high-risk accounts, ${money(atRisk, false)} MRR at risk</h2>
        <table><tr><th>Customer</th><th class="n">MRR</th><th class="n">Score</th><th>Level</th><th>Why</th></tr>
        ${risk.slice(0, 40).map((r) => `<tr class="link" data-go="#/customers/${r.customer_id}"><td>${esc(r.name)}</td><td class="n">${money(r.mrr, false)}</td>
          <td class="n"><strong>${r.score}</strong></td><td>${tag(r.level === 'high' ? 'past_due' : r.level === 'medium' ? 'open' : 'active').replace(/>[^<]+</, `>${r.level}<`)}</td>
          <td class="muted" style="white-space:normal">${r.factors.map((f) => `${esc(f.label)} (${f.points > 0 ? '+' : ''}${f.points})`).join(' · ') || 'No risk signals'}</td></tr>`).join('')}</table></div>`;
  },

  async '/close'() {
    const periods = await api('/periods');
    view.innerHTML = `<h1>Month-end close</h1>
      <div class="card scroll"><table><tr><th>Period</th><th>Status</th><th class="n">Revenue</th><th class="n">Billings</th><th class="n">Collections</th><th class="n">Bad debt</th><th class="n">Ending MRR</th><th class="n">Deferred at close</th><th></th></tr>
      ${periods.map((p) => { const s = p.snapshot; const def = s?.balances.find((b) => b.account.startsWith('2100'))?.balance;
        return `<tr><td><strong>${p.month}</strong></td><td>${tag(p.status === 'closed' ? 'paid' : p.status === 'open' ? 'open' : 'trialing').replace(/>[^<]+</, `>${p.status}<`)}${p.closed_on ? ` <span class="muted">on ${p.closed_on}</span>` : ''}</td>
        <td class="n">${s ? money(s.revenue, false) : ''}</td><td class="n">${s ? money(s.billings, false) : ''}</td><td class="n">${s ? money(s.collections, false) : ''}</td>
        <td class="n">${s ? money(s.badDebt, false) : ''}</td><td class="n">${s ? money(s.endingMrr, false) : ''}</td><td class="n">${def != null ? money(def, false) : ''}</td>
        <td>${p.status === 'open' ? `<button class="primary" data-close="${p.month}">Close period</button>` : ''}</td></tr>`; }).join('')}</table>
      <p class="muted">Closing requires every reconciliation check to pass and earlier periods to be closed. It snapshots the books, and any later posting dated in that month is rejected.</p></div>`;
    view.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => act(() => api(`/periods/${b.dataset.close}/close`, {}), `${b.dataset.close} closed`)));
  },

  async '/webhooks'() {
    const { endpoints, deliveries } = await api('/webhooks');
    view.innerHTML = `<h1>Webhooks <span class="spacer"></span><button class="primary" id="new">Add endpoint</button></h1>
      <div class="card scroll" style="margin-bottom:14px"><table><tr><th>URL</th><th>Events</th><th>Secret</th><th class="n">Delivered</th><th class="n">Pending</th><th class="n">Failed</th><th></th></tr>
      ${endpoints.map((e) => `<tr><td>${esc(e.url)} ${e.active ? '' : tag('canceled')}</td><td><code>${esc(e.events)}</code></td><td class="muted"><code>${esc(e.secret_hint)}</code></td>
        <td class="n">${e.delivered || 0}</td><td class="n">${e.pending || 0}</td><td class="n">${e.failed || 0}</td>
        <td><div class="row"><button data-test="${e.id}">Send test</button><button data-toggle="${e.id}" data-on="${e.active ? 'disable' : 'enable'}">${e.active ? 'Disable' : 'Enable'}</button></div></td></tr>`).join('')
        || '<tr><td colspan="7" class="muted">No endpoints yet.</td></tr>'}</table>
      <p class="muted">Payloads are signed: <code>Recurra-Signature: t=&lt;unix&gt;,v1=HMAC-SHA256(secret, "t.body")</code>. Failed deliveries are retried with exponential backoff, up to 8 attempts.</p></div>
      <div class="card scroll"><h2>Recent deliveries</h2><table><tr><th>#</th><th>Event</th><th>Endpoint</th><th>Status</th><th class="n">Attempts</th><th>Last result</th><th></th></tr>
      ${deliveries.map((d) => `<tr><td class="muted">${d.id}</td><td>${esc(d.type)} <span class="muted">${esc(d.subject)}</span></td><td class="muted">${esc(d.url)}</td>
        <td>${tag(d.status === 'delivered' ? 'paid' : d.status === 'failed' ? 'failed' : 'open').replace(/>[^<]+</, `>${d.status}<`)}</td><td class="n">${d.attempts}</td>
        <td class="muted">${esc(d.last_error || (d.last_status ? 'HTTP ' + d.last_status : ''))}</td><td>${d.status !== 'delivered' ? `<button data-retry="${d.id}">Retry</button>` : ''}</td></tr>`).join('')}</table></div>`;
    $('#new').onclick = () => form('Add webhook endpoint', [
      { name: 'url', label: 'Endpoint URL', type: 'url', required: true },
      { name: 'events', label: 'Event types (comma-separated, blank = all)', value: '' },
    ], async (d) => {
      const ep = await api('/webhooks', { url: d.url, events: d.events ? d.events.split(',').map((x) => x.trim()).filter(Boolean) : [] });
      setTimeout(() => prompt('Signing secret: copy it now, it will not be shown again', ep.secret), 50);
    });
    view.querySelectorAll('[data-test]').forEach((b) => (b.onclick = () => act(() => api(`/webhooks/${b.dataset.test}/test`, {}), 'Test event queued')));
    view.querySelectorAll('[data-toggle]').forEach((b) => (b.onclick = () => act(() => api(`/webhooks/${b.dataset.toggle}/${b.dataset.on}`, {}))));
    view.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = () => act(() => api(`/webhook-deliveries/${b.dataset.retry}/retry`, {}), 'Redelivery queued')));
  },

  async '/events'() {
    const ev = await api('/events');
    view.innerHTML = `<h1>Activity</h1><div class="card scroll"><table><tr><th>Date</th><th>Event</th><th>Subject</th><th>Details</th></tr>
      ${ev.map((e) => `<tr><td>${e.on_date}</td><td>${tag(e.type.split('.')[1])} ${esc(e.type.split('.')[0])}</td><td class="muted">${esc(e.subject)}</td>
        <td class="muted" style="white-space:normal">${esc(e.data === '{}' ? '' : e.data)}</td></tr>`).join('')}</table></div>`;
  },
};

const planPrice = (p) => p.pricing_model === 'per_seat' ? `${money(p.unit_amount)}/seat/${p.interval_months === 12 ? 'yr' : p.interval_months === 3 ? 'qtr' : 'mo'}`
  : p.pricing_model === 'tiered_usage' ? `${money(p.unit_amount)}/mo + usage` : `${money(p.unit_amount)}/${p.interval_months === 12 ? 'yr' : p.interval_months === 3 ? 'qtr' : 'mo'}`;

function subTable(rows, withCustomer) {
  return `<table><tr>${withCustomer ? '<th>Customer</th>' : ''}<th>#</th><th>Plan</th><th class="n">Qty</th><th>Status</th><th>Current period</th><th class="n">MRR</th><th></th></tr>
    ${rows.map((s) => `<tr>${withCustomer ? `<td><a href="#/customers/${s.customer_id}">${esc(s.customer)}</a></td>` : ''}<td class="muted">${s.id}</td>
      <td>${esc(s.plan)}${s.coupon ? ` <span class="tag">${esc(s.coupon)}</span>` : ''}</td><td class="n">${s.pricing_model === 'per_seat' ? s.quantity : '—'}</td>
      <td>${tag(s.status)}${s.cancel_at_period_end ? ' <span class="muted">cancels at period end</span>' : ''}</td>
      <td class="muted">${s.current_period_start} → ${s.current_period_end}</td><td class="n">${money(s.mrr, false)}</td>
      <td>${s.status === 'canceled' ? '' : `<div class="row">
        <button data-change="${s.id}" data-plan="${s.plan_id}" data-qty="${s.quantity}" data-model="${s.pricing_model}" data-interval="${s.interval_months}">Change</button>
        ${s.coupon ? '' : `<button data-coupon="${s.id}">Coupon</button>`}
        ${s.pricing_model === 'tiered_usage' ? `<button data-usage="${s.id}">Usage</button>` : ''}
        ${s.cancel_at_period_end ? `<button data-resume="${s.id}">Resume</button>` : `<button class="danger" data-cancel="${s.id}">Cancel</button>`}</div>`}</td></tr>`).join('')}</table>`;
}

function invTable(rows, withCustomer) {
  return `<table><tr><th>Number</th>${withCustomer ? '<th>Customer</th>' : ''}<th>Issued</th><th>Status</th><th class="n">Total</th><th class="n">Due</th><th class="n">Attempts</th></tr>
    ${rows.map((i) => `<tr class="link" data-go="#/invoices/${i.id}"><td>${esc(i.number)}</td>${withCustomer ? `<td>${esc(i.customer)}</td>` : ''}<td>${i.issued_on}</td>
      <td>${tag(i.status)}</td><td class="n">${money(i.total)}</td><td class="n">${i.status === 'open' ? money(i.amount_due - i.amount_paid) : '—'}</td><td class="n">${i.attempt_count || ''}</td></tr>`).join('')}</table>`;
}

function bindSubActions(plans) {
  view.querySelectorAll('[data-change]').forEach((b) => (b.onclick = () => {
    const usage = b.dataset.model === 'tiered_usage';
    const options = plans.filter((p) => p.interval_months == b.dataset.interval && (p.pricing_model === 'tiered_usage') === usage).map((p) => [p.id, `${p.name} — ${planPrice(p)}`]);
    form('Change subscription (prorated)', [
      { name: 'plan_id', label: 'Plan', options, value: b.dataset.plan },
      { name: 'quantity', label: 'Seats', type: 'number', value: b.dataset.qty },
    ], (d) => api(`/subscriptions/${b.dataset.change}/change`, { plan_id: Number(d.plan_id), quantity: Number(d.quantity) }));
  }));
  view.querySelectorAll('[data-usage]').forEach((b) => (b.onclick = () => form('Record usage', [{ name: 'quantity', label: 'Quantity', type: 'number', value: 100, required: true }],
    (d) => api(`/subscriptions/${b.dataset.usage}/usage`, { quantity: Number(d.quantity) }))));
  view.querySelectorAll('[data-cancel]').forEach((b) => (b.onclick = () => form('Cancel subscription', [{ name: 'when', label: 'When', options: [['end', 'At period end (recommended)'], ['now', 'Immediately, no refund']] }],
    (d) => api(`/subscriptions/${b.dataset.cancel}/cancel`, { at_period_end: d.when === 'end' }))));
  view.querySelectorAll('[data-coupon]').forEach((b) => (b.onclick = () => form('Apply coupon', [{ name: 'code', label: 'Coupon code', required: true }],
    (d) => api(`/subscriptions/${b.dataset.coupon}/discount`, { code: d.code }))));
  view.querySelectorAll('[data-resume]').forEach((b) => (b.onclick = () => act(() => api(`/subscriptions/${b.dataset.resume}/resume`, {}), 'Resumed')));
}

// ---------- router ----------
async function refresh() {
  const [path, query = ''] = (location.hash.slice(1) || '/').split('?');
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === '#' + '/' + (path.split('/')[1] || '')));
  const [{ today }, rec] = await Promise.all([api('/state'), api('/ledger/reconcile')]);
  $('#today').textContent = today;
  $('#recon').innerHTML = rec.ok ? '<span class="tag ok">Ledger reconciled</span>' : '<a href="#/ledger" class="tag failed">Reconciliation failing</a>';
  const m = path.match(/^\/(customers|invoices)\/(\d+)$/);
  try {
    if (m) await views[`/${m[1]}/:id`](m[2]);
    else await (views[path] || views['/'])(null, query);
  } catch (e) {
    view.innerHTML = `<div class="card">${esc(e.message)}</div>`;
  }
}
view.addEventListener('click', (e) => {
  const tr = e.target.closest('[data-go]');
  if (tr && !e.target.closest('a,button')) location.hash = tr.dataset.go;
});
document.querySelectorAll('[data-adv]').forEach((b) => (b.onclick = () => act(async () => {
  b.disabled = true;
  try { await api('/clock/advance', { days: Number(b.dataset.adv) }); } finally { b.disabled = false; }
}, `Advanced ${b.dataset.adv} day(s): renewals, retries and revenue recognition ran`)));
addEventListener('hashchange', refresh);
refresh();

// ---------- Copilot ----------
const bot = { id: null, busy: false };
const SUGGESTIONS = [
  "Give me today's business briefing",
  'Which customers are most at risk of churning, and what should we do?',
  'Why did MRR change last month? Break it down.',
  'Which invoices are past due? Draft a reminder email for each.',
  'Are the books reconciled and ready for month-end close?',
];
function md(t) {
  const inline = (x) => esc(x).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = [];
  let list = null, table = null;
  const flush = () => {
    if (list) { out.push(`<ul>${list.map((li) => `<li>${inline(li)}</li>`).join('')}</ul>`); list = null; }
    if (table) { out.push(`<table>${table.map((r, i) => `<tr>${r.map((c) => i === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`); table = null; }
  };
  for (const line of t.split('\n')) {
    const l = line.trim();
    if (/^\|.*\|$/.test(l)) { if (/^\|[\s:|-]+\|$/.test(l)) continue; (table ??= []).push(l.slice(1, -1).split('|').map((c) => c.trim())); continue; }
    if (/^[-*•] /.test(l)) { if (table) flush(); (list ??= []).push(l.slice(2)); continue; }
    flush();
    if (/^#{1,4} /.test(l)) out.push(`<p><strong>${inline(l.replace(/^#+ /, ''))}</strong></p>`);
    else if (l) out.push(`<p>${inline(l)}</p>`);
  }
  flush();
  return out.join('');
}
function renderBot(state, thinking) {
  const log = $('#bot-log');
  const entries = state?.transcript ?? [];
  const pending = state?.pending ?? [];
  let html = entries.length ? '' : `<div class="msg assistant"><p>Hi! I'm your billing copilot. I can analyze revenue, customers, invoices and risk, draft emails, and propose actions. I'll always ask before changing anything.</p></div>
    <div class="chips">${SUGGESTIONS.map((q) => `<button data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>`;
  for (const e of entries) {
    if (e.role === 'user') html += `<div class="msg user">${esc(e.text)}</div>`;
    else if (e.role === 'assistant') html += `<div class="msg assistant">${md(e.text)}</div>`;
    else if (e.role === 'notice') html += `<div class="msg notice">${esc(e.text)}</div>`;
    else if (e.role === 'action') {
      const p = e.status === 'pending' ? pending.find((x) => x.summary === e.text) : null;
      html += `<div class="msg action">⚡ <strong>Proposed action</strong><div>${esc(e.text)}</div>${p
        ? `<div class="row"><button class="primary" data-approve="${esc(p.tool_use_id)}">Approve</button><button data-decline="${esc(p.tool_use_id)}">Decline</button></div>`
        : `<div class="muted">${esc(e.status)}</div>`}</div>`;
    }
  }
  if (thinking) html += `<div class="msg thinking">Copilot is ${esc(thinking)}…</div>`;
  log.innerHTML = html;
  log.scrollTop = log.scrollHeight;
}
let botState = null;
async function botCall(path, body, thinking) {
  if (bot.busy) return;
  bot.busy = true;
  renderBot(botState, thinking);
  try {
    botState = await api(path, body);
    bot.id = botState.conversation_id;
    if (botState.transcript.some((e) => e.role === 'action' && e.status === 'approved')) refresh();
  } catch (e) {
    botState = { ...(botState ?? { transcript: [] }), transcript: [...(botState?.transcript ?? []), { role: 'notice', text: e.message }] };
  } finally {
    bot.busy = false;
    renderBot(botState);
  }
}
function botAsk(q) {
  $('#bot').hidden = false;
  $('#bot-fab').hidden = true;
  if (bot.id && botState?.pending) return toast('Approve or decline the proposed action first', true);
  if (botState) botState.transcript = [...botState.transcript, { role: 'user', text: q }];
  else botState = { transcript: [{ role: 'user', text: q }] };
  botCall('/copilot', { message: q, conversation_id: bot.id ?? undefined }, 'thinking');
}
$('#bot-fab').onclick = () => { $('#bot').hidden = false; $('#bot-fab').hidden = true; renderBot(botState); $('#bot-input').focus(); };
$('#bot-close').onclick = () => { $('#bot').hidden = true; $('#bot-fab').hidden = false; };
$('#bot-new').onclick = () => { bot.id = null; botState = null; renderBot(null); };
$('#bot-form').onsubmit = (e) => { e.preventDefault(); const q = $('#bot-input').value.trim(); if (!q) return; $('#bot-input').value = ''; botAsk(q); };
$('#bot-input').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#bot-form').requestSubmit(); } };
$('#bot-log').onclick = (e) => {
  const q = e.target.closest('[data-q]'); if (q) return botAsk(q.dataset.q);
  const a = e.target.closest('[data-approve],[data-decline]');
  if (a) botCall(`/copilot/${bot.id}/decide`, { decisions: { [a.dataset.approve ?? a.dataset.decline]: !!a.dataset.approve } }, a.dataset.approve ? 'running the approved action' : 'continuing');
};
view.addEventListener('click', (e) => { const b = e.target.closest('[data-ask]'); if (b) botAsk(b.dataset.ask); });
api('/copilot-info').then((i) => ($('#bot-model').textContent = i.model)).catch(() => {});
