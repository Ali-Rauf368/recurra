import { all, event, get, HttpError, run, setClock, today, tx, type DB } from './db.ts';
import { ACC, post } from './ledger.ts';
import { recognize } from './revrec.ts';
import { addDays, addMonths, daysBetween, prorate, rateTiered, roundHalfAway, taxOf, validateTiers, type Tier } from './calc.ts';

export const RETRY_OFFSETS = [3, 7, 14]; // days after issue for dunning retries
export const MAX_ATTEMPTS = RETRY_OFFSETS.length + 1;

type Plan = { id: number; code: string; name: string; pricing_model: string; interval_months: number; unit_amount: number; usage_unit: string | null; tiers_json: string | null; trial_days: number };
type Sub = { id: number; customer_id: number; plan_id: number; quantity: number; status: string; anchor_day: number; current_period_start: string; current_period_end: string; cancel_at_period_end: number; mrr: number };
type Line = { kind: string; description: string; quantity?: number; amount: number; period_start: string; period_end: string };

const must = <T>(row: T | undefined, what: string): T => {
  if (!row) throw new HttpError(404, `${what} not found`);
  return row;
};
const plan = (db: DB, id: number) => must(get(db, `SELECT * FROM plans WHERE id=?`, id) as Plan | undefined, 'plan');
const sub = (db: DB, id: number) => must(get(db, `SELECT * FROM subscriptions WHERE id=?`, id) as Sub | undefined, 'subscription');
const int = (v: unknown, name: string, min = 0) => {
  if (!Number.isInteger(v) || (v as number) < min) throw new HttpError(400, `${name} must be an integer >= ${min}`);
  return v as number;
};

// ---------- catalog ----------

export function createCustomer(db: DB, b: any) {
  if (!b?.name || !/^\S+@\S+\.\S+$/.test(b?.email ?? '')) throw new HttpError(400, 'name and a valid email are required');
  const card = b.card ?? 'ok';
  if (!['ok', 'decline', 'insufficient', 'flaky'].includes(card)) throw new HttpError(400, 'invalid card');
  if (get(db, `SELECT 1 FROM customers WHERE email=?`, b.email)) throw new HttpError(409, 'email already exists');
  const id = run(db, `INSERT INTO customers(name,email,card,tax_rate_bp,created_on) VALUES(?,?,?,?,?)`,
    String(b.name), b.email, card, int(b.tax_rate_bp ?? 0, 'tax_rate_bp'), today(db));
  event(db, 'customer.created', `customer:${id}`, { name: b.name });
  return get(db, `SELECT * FROM customers WHERE id=?`, id);
}

export function createPlan(db: DB, b: any) {
  if (!b?.code || !b?.name) throw new HttpError(400, 'code and name are required');
  if (!['flat', 'per_seat', 'tiered_usage'].includes(b.pricing_model)) throw new HttpError(400, 'invalid pricing_model');
  if (![1, 3, 12].includes(b.interval_months)) throw new HttpError(400, 'interval_months must be 1, 3 or 12');
  let tiers: string | null = null;
  if (b.pricing_model === 'tiered_usage') {
    try { validateTiers(b.tiers); } catch (e: any) { throw new HttpError(400, e.message); }
    tiers = JSON.stringify(b.tiers);
  }
  if (get(db, `SELECT 1 FROM plans WHERE code=?`, b.code)) throw new HttpError(409, 'plan code already exists');
  const id = run(db, `INSERT INTO plans(code,name,pricing_model,interval_months,unit_amount,usage_unit,tiers_json,trial_days) VALUES(?,?,?,?,?,?,?,?)`,
    b.code, b.name, b.pricing_model, b.interval_months, int(b.unit_amount ?? 0, 'unit_amount'), b.usage_unit ?? null, tiers, int(b.trial_days ?? 0, 'trial_days'));
  return get(db, `SELECT * FROM plans WHERE id=?`, id);
}

/** Amount billed in advance each period (base fee for usage plans). */
export const recurringAmount = (p: Plan, qty: number) => (p.pricing_model === 'per_seat' ? p.unit_amount * qty : p.unit_amount);
export const mrrOf = (p: Plan, qty: number) => Math.round(recurringAmount(p, qty) / p.interval_months);

// ---------- coupons ----------

export function createCoupon(db: DB, b: any) {
  const code = String(b?.code ?? '').toUpperCase();
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw new HttpError(400, 'code must be 3-32 letters, digits, - or _');
  if (!['percent', 'amount'].includes(b.kind)) throw new HttpError(400, 'kind must be percent or amount');
  const value = int(b.value, 'value', 1);
  if (b.kind === 'percent' && value > 100) throw new HttpError(400, 'percent must be 1-100');
  if (!['once', 'repeating', 'forever'].includes(b.duration)) throw new HttpError(400, 'duration must be once, repeating or forever');
  const months = b.duration === 'repeating' ? int(b.duration_months, 'duration_months', 1) : null;
  const max = b.max_redemptions == null ? null : int(b.max_redemptions, 'max_redemptions', 1);
  if (get(db, `SELECT 1 FROM coupons WHERE code=?`, code)) throw new HttpError(409, 'coupon code already exists');
  const id = run(db, `INSERT INTO coupons(code,kind,value,duration,duration_months,max_redemptions,created_on) VALUES(?,?,?,?,?,?,?)`,
    code, b.kind, value, b.duration, months, max, today(db));
  event(db, 'coupon.created', `coupon:${id}`, { code });
  return get(db, `SELECT * FROM coupons WHERE id=?`, id);
}

const activeDiscount = (db: DB, subId: number) => get(db, `SELECT sd.*, c.code, c.kind, c.value, c.duration FROM subscription_discounts sd
  JOIN coupons c ON c.id=sd.coupon_id WHERE sd.subscription_id=? AND sd.active=1`, subId);

export const discountOn = (d: any, base: number) =>
  !d || base <= 0 ? 0 : Math.min(base, d.kind === 'percent' ? roundHalfAway((base * d.value) / 100) : d.value);

/** MRR net of any active discount: what the customer is actually committed to pay per month. */
function targetMrr(db: DB, p: Plan, qty: number, subId: number) {
  const base = recurringAmount(p, qty);
  return Math.round((base - discountOn(activeDiscount(db, subId), base)) / p.interval_months);
}

/** Recurring line plus its discount line (same service period, so revenue is recognized net). Consumes the coupon. */
function billRecurring(db: DB, p: Plan, s: Sub, start: string, end: string): Line[] {
  const line = recurringLine(p, s.quantity, start, end);
  let d = activeDiscount(db, s.id);
  if (d && d.months_remaining !== null && d.months_remaining <= 0) {
    run(db, `UPDATE subscription_discounts SET active=0 WHERE id=?`, d.id);
    event(db, 'discount.ended', `subscription:${s.id}`, { code: d.code });
    moveMrr(db, sub(db, s.id), targetMrr(db, p, s.quantity, s.id));
    d = undefined;
  }
  const off = discountOn(d, line.amount);
  if (!d || !off) return [line];
  if (d.months_remaining !== null) run(db, `UPDATE subscription_discounts SET months_remaining=months_remaining-? WHERE id=?`, p.interval_months, d.id);
  const label = d.kind === 'percent' ? `${d.value}% off` : `$${(d.value / 100).toFixed(2)} off`;
  return [line, { kind: 'discount', description: `Coupon ${d.code} (${label})`, amount: -off, period_start: start, period_end: end }];
}

export function applyCoupon(db: DB, subId: number, b: any, atCreate = false) {
  const s = sub(db, subId);
  if (s.status === 'canceled') throw new HttpError(409, 'subscription is canceled');
  const c = get(db, `SELECT * FROM coupons WHERE code=?`, String(b?.code ?? '').toUpperCase());
  if (!c || !c.active) throw new HttpError(404, 'coupon not found or inactive');
  if (c.max_redemptions !== null && c.redeemed >= c.max_redemptions) throw new HttpError(409, 'coupon fully redeemed');
  if (activeDiscount(db, subId)) throw new HttpError(409, 'subscription already has a discount');
  const months = c.duration === 'forever' ? null : c.duration === 'once' ? 1 : c.duration_months;
  run(db, `INSERT INTO subscription_discounts(subscription_id,coupon_id,applied_on,months_remaining) VALUES(?,?,?,?)`, subId, c.id, today(db), months);
  run(db, `UPDATE coupons SET redeemed=redeemed+1 WHERE id=?`, c.id);
  event(db, 'discount.applied', `subscription:${subId}`, { code: c.code });
  // At signup the 'new' movement already reflects the discount.
  if (!atCreate && s.status !== 'trialing') moveMrr(db, s, targetMrr(db, plan(db, s.plan_id), s.quantity, subId));
  return { ...sub(db, subId), discount: activeDiscount(db, subId) };
}

export function deactivateCoupon(db: DB, id: number) {
  run(db, `UPDATE coupons SET active=0 WHERE id=?`, id);
  return get(db, `SELECT * FROM coupons WHERE id=?`, id);
}

function moveMrr(db: DB, s: Sub, newMrr: number, kind?: 'new' | 'churn') {
  const delta = newMrr - s.mrr;
  run(db, `UPDATE subscriptions SET mrr=? WHERE id=?`, newMrr, s.id);
  if (delta === 0) return;
  const k = kind ?? (delta > 0 ? 'expansion' : 'contraction');
  run(db, `INSERT INTO mrr_movements(on_date,customer_id,subscription_id,kind,delta) VALUES(?,?,?,?,?)`, today(db), s.customer_id, s.id, k, delta);
}

// ---------- invoicing ----------

function issueInvoice(db: DB, customerId: number, subId: number | null, reason: string, lines: Line[]) {
  const day = today(db);
  lines = lines.filter((l) => l.amount !== 0);
  if (lines.length === 0) return null;
  const cust = get(db, `SELECT * FROM customers WHERE id=?`, customerId)!;
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const tax = taxOf(subtotal, cust.tax_rate_bp);
  const total = subtotal + tax;
  const creditNote = total < 0;
  const creditApplied = creditNote ? 0 : Math.min(cust.credit_balance, total);
  const amountDue = creditNote ? 0 : total - creditApplied;
  const status = creditNote ? 'credit_note' : amountDue === 0 ? 'paid' : 'open';

  const id = run(db, `INSERT INTO invoices(customer_id,subscription_id,status,reason,issued_on,due_on,subtotal,tax,total,credit_applied,amount_due)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`, customerId, subId, status, reason, day, day, subtotal, tax, total, creditApplied, amountDue);
  const number = `${creditNote ? 'CN' : 'INV'}-${String(id).padStart(5, '0')}`;
  run(db, `UPDATE invoices SET number=? WHERE id=?`, number, id);

  for (const l of lines) {
    const lineId = run(db, `INSERT INTO invoice_lines(invoice_id,kind,description,quantity,amount,period_start,period_end) VALUES(?,?,?,?,?,?,?)`,
      id, l.kind, l.description, l.quantity ?? 1, l.amount, l.period_start, l.period_end);
    run(db, `INSERT INTO revenue_schedules(invoice_line_id,customer_id,total,start_on,end_on) VALUES(?,?,?,?,?)`,
      lineId, customerId, l.amount, l.period_start, l.period_end);
  }

  if (creditNote) {
    run(db, `UPDATE customers SET credit_balance = credit_balance + ? WHERE id=?`, -total, customerId);
    post(db, day, `Credit note ${number}`, number, [
      { account: ACC.DEFERRED, credit: subtotal }, // negative → debit
      { account: ACC.TAX, credit: tax },
      { account: ACC.CREDIT, credit: -total },
    ]);
  } else {
    if (creditApplied) run(db, `UPDATE customers SET credit_balance = credit_balance - ? WHERE id=?`, creditApplied, customerId);
    post(db, day, `Invoice ${number}`, number, [
      { account: ACC.AR, debit: amountDue },
      { account: ACC.CREDIT, debit: creditApplied },
      { account: ACC.DEFERRED, credit: subtotal },
      { account: ACC.TAX, credit: tax },
    ]);
  }
  event(db, creditNote ? 'credit_note.issued' : 'invoice.issued', `invoice:${id}`, { number, total, customerId });
  if (status === 'open') attemptPayment(db, id);
  return id;
}

/** Simulated card gateway. 'flaky' cards fail the first attempt and then succeed. */
function gateway(card: string, attempt: number): { ok: true } | { ok: false; code: string } {
  if (card === 'decline') return { ok: false, code: 'card_declined' };
  if (card === 'insufficient') return { ok: false, code: 'insufficient_funds' };
  if (card === 'flaky' && attempt === 0) return { ok: false, code: 'processing_error' };
  return { ok: true };
}

export function attemptPayment(db: DB, invoiceId: number) {
  const day = today(db);
  const inv = must(get(db, `SELECT * FROM invoices WHERE id=?`, invoiceId), 'invoice');
  if (inv.status !== 'open') throw new HttpError(409, `invoice is ${inv.status}`);
  const cust = get(db, `SELECT * FROM customers WHERE id=?`, inv.customer_id)!;
  const outstanding = inv.amount_due - inv.amount_paid;
  const res = gateway(cust.card, inv.attempt_count);
  const attempts = inv.attempt_count + 1;
  run(db, `INSERT INTO payments(invoice_id,amount,status,failure_code,attempted_on) VALUES(?,?,?,?,?)`,
    invoiceId, outstanding, res.ok ? 'succeeded' : 'failed', res.ok ? null : res.code, day);

  if (res.ok) {
    run(db, `UPDATE invoices SET status='paid', amount_paid=amount_due, attempt_count=?, next_attempt_on=NULL WHERE id=?`, attempts, invoiceId);
    post(db, day, `Payment for ${inv.number}`, inv.number, [{ account: ACC.CASH, debit: outstanding }, { account: ACC.AR, credit: outstanding }]);
    event(db, 'payment.succeeded', `invoice:${invoiceId}`, { amount: outstanding, attempt: attempts });
    if (inv.subscription_id) {
      const stillOpen = get(db, `SELECT 1 FROM invoices WHERE subscription_id=? AND status='open'`, inv.subscription_id);
      if (!stillOpen) run(db, `UPDATE subscriptions SET status='active' WHERE id=? AND status='past_due'`, inv.subscription_id);
    }
    return { ok: true };
  }

  event(db, 'payment.failed', `invoice:${invoiceId}`, { code: res.code, attempt: attempts });
  if (attempts >= MAX_ATTEMPTS) {
    writeOff(db, inv, outstanding, attempts);
  } else {
    run(db, `UPDATE invoices SET attempt_count=?, next_attempt_on=? WHERE id=?`, attempts, addDays(inv.issued_on, RETRY_OFFSETS[attempts - 1]), invoiceId);
    if (inv.subscription_id) run(db, `UPDATE subscriptions SET status='past_due' WHERE id=? AND status='active'`, inv.subscription_id);
  }
  return { ok: false, code: res.code };
}

/** Dunning exhausted: write off the receivable, release unearned revenue, cancel the subscription. */
function writeOff(db: DB, inv: any, outstanding: number, attempts: number) {
  const day = today(db);
  run(db, `UPDATE invoices SET status='uncollectible', attempt_count=?, next_attempt_on=NULL WHERE id=?`, attempts, inv.id);
  const scheds = all(db, `SELECT rs.* FROM revenue_schedules rs JOIN invoice_lines il ON il.id=rs.invoice_line_id WHERE il.invoice_id=?`, inv.id);
  let unearned = 0;
  for (const s of scheds) {
    const rest = s.total - s.recognized - s.released;
    if (rest) run(db, `UPDATE revenue_schedules SET released=released+? WHERE id=?`, rest, s.id);
    unearned += rest;
  }
  post(db, day, `Write-off ${inv.number}`, inv.number, [
    { account: ACC.BAD_DEBT, debit: outstanding - unearned },
    { account: ACC.DEFERRED, debit: unearned },
    { account: ACC.AR, credit: outstanding },
  ]);
  event(db, 'invoice.uncollectible', `invoice:${inv.id}`, { outstanding });
  if (inv.subscription_id) {
    const s = sub(db, inv.subscription_id);
    if (s.status !== 'canceled') endSubscription(db, s, 'dunning_exhausted');
  }
}

function endSubscription(db: DB, s: Sub, why: string) {
  run(db, `UPDATE subscriptions SET status='canceled', canceled_on=?, cancel_at_period_end=0 WHERE id=?`, today(db), s.id);
  moveMrr(db, s, 0, 'churn');
  run(db, `UPDATE usage_records SET state='waived' WHERE subscription_id=? AND state='pending'`, s.id);
  event(db, 'subscription.canceled', `subscription:${s.id}`, { why });
}

// ---------- subscription lifecycle ----------

function recurringLine(p: Plan, qty: number, start: string, end: string): Line {
  const desc = p.pricing_model === 'per_seat' ? `${p.name} × ${qty} seats` : p.pricing_model === 'tiered_usage' ? `${p.name} platform fee` : p.name;
  return { kind: 'recurring', description: `${desc} (${start} → ${end})`, quantity: qty, amount: recurringAmount(p, qty), period_start: start, period_end: end };
}

function usageLine(db: DB, p: Plan, s: Sub): Line | null {
  if (p.pricing_model !== 'tiered_usage') return null;
  const u = get(db, `SELECT COALESCE(SUM(quantity),0) q FROM usage_records WHERE subscription_id=? AND state='pending'`, s.id)!;
  if (!u.q) return null;
  const { amount } = rateTiered(u.q, JSON.parse(p.tiers_json!) as Tier[]);
  return { kind: 'usage', description: `${u.q.toLocaleString('en-US')} ${p.usage_unit ?? 'units'} (${s.current_period_start} → ${s.current_period_end})`,
    quantity: u.q, amount, period_start: s.current_period_start, period_end: s.current_period_end };
}

function markUsageBilled(db: DB, subId: number, invoiceId: number | null) {
  run(db, `UPDATE usage_records SET state='billed', invoice_id=? WHERE subscription_id=? AND state='pending'`, invoiceId, subId);
}

export function createSubscription(db: DB, b: any) {
  const day = today(db);
  must(get(db, `SELECT 1 FROM customers WHERE id=?`, b?.customer_id), 'customer');
  const p = plan(db, b.plan_id);
  const qty = p.pricing_model === 'per_seat' ? int(b.quantity ?? 1, 'quantity', 1) : 1;
  const anchor = Number(day.slice(8));
  const trial = p.trial_days > 0 && b.skip_trial !== true;
  const end = trial ? addDays(day, p.trial_days) : addMonths(day, p.interval_months, anchor);
  const id = run(db, `INSERT INTO subscriptions(customer_id,plan_id,quantity,status,anchor_day,current_period_start,current_period_end,created_on)
    VALUES(?,?,?,?,?,?,?,?)`, b.customer_id, p.id, qty, trial ? 'trialing' : 'active', anchor, day, end, day);
  const s = sub(db, id);
  event(db, 'subscription.created', `subscription:${id}`, { plan: p.code, qty, trial });
  if (b.coupon) applyCoupon(db, id, { code: b.coupon }, true);
  if (!trial) {
    moveMrr(db, sub(db, id), targetMrr(db, p, qty, id), 'new');
    issueInvoice(db, s.customer_id, id, 'subscription_create', billRecurring(db, p, s, day, end));
  }
  return sub(db, id);
}

/** Mid-cycle plan/seat change with day-based proration, invoiced (or credited) immediately. */
export function changeSubscription(db: DB, id: number, b: any) {
  const day = today(db);
  const s = sub(db, id);
  if (s.status === 'canceled') throw new HttpError(409, 'subscription is canceled');
  const oldP = plan(db, s.plan_id);
  const newP = b?.plan_id ? plan(db, b.plan_id) : oldP;
  const qty = newP.pricing_model === 'per_seat' ? int(b?.quantity ?? s.quantity, 'quantity', 1) : 1;
  if (newP.id === oldP.id && qty === s.quantity) throw new HttpError(400, 'nothing to change');
  if (newP.interval_months !== oldP.interval_months) throw new HttpError(400, 'changing billing interval is not supported; cancel and resubscribe');
  if ((oldP.pricing_model === 'tiered_usage') !== (newP.pricing_model === 'tiered_usage'))
    throw new HttpError(400, 'cannot switch between usage-based and licensed plans mid-cycle');

  run(db, `UPDATE subscriptions SET plan_id=?, quantity=? WHERE id=?`, newP.id, qty, id);
  event(db, 'subscription.updated', `subscription:${id}`, { from: { plan: oldP.code, qty: s.quantity }, to: { plan: newP.code, qty } });
  if (s.status === 'trialing') return sub(db, id); // no billing yet

  moveMrr(db, s, targetMrr(db, newP, qty, id));
  const remaining = daysBetween(day, s.current_period_end);
  const total = daysBetween(s.current_period_start, s.current_period_end);
  const end = s.current_period_end;
  const d = activeDiscount(db, id);
  const net = (p: Plan, q: number) => recurringAmount(p, q) - discountOn(d, recurringAmount(p, q));
  issueInvoice(db, s.customer_id, id, 'subscription_update', [
    { kind: 'proration', description: `Unused time on ${recurringLine(oldP, s.quantity, day, end).description}`, quantity: s.quantity,
      amount: -prorate(net(oldP, s.quantity), remaining, total), period_start: day, period_end: end },
    { kind: 'proration', description: `Remaining time on ${recurringLine(newP, qty, day, end).description}`, quantity: qty,
      amount: prorate(net(newP, qty), remaining, total), period_start: day, period_end: end },
  ]);
  return sub(db, id);
}

export function cancelSubscription(db: DB, id: number, b: any) {
  const s = sub(db, id);
  if (s.status === 'canceled') throw new HttpError(409, 'already canceled');
  if (b?.at_period_end === false || s.status === 'trialing') {
    // Immediate cancel: bill usage accrued so far, no refund for prepaid time.
    const p = plan(db, s.plan_id);
    const u = usageLine(db, p, { ...s, current_period_end: today(db) });
    if (u) markUsageBilled(db, s.id, issueInvoice(db, s.customer_id, s.id, 'subscription_final', [u]));
    endSubscription(db, sub(db, id), 'customer_request');
  } else {
    run(db, `UPDATE subscriptions SET cancel_at_period_end=1 WHERE id=?`, id);
    event(db, 'subscription.cancel_scheduled', `subscription:${id}`, { on: s.current_period_end });
  }
  return sub(db, id);
}

export function resumeSubscription(db: DB, id: number) {
  const s = sub(db, id);
  if (s.status === 'canceled' || !s.cancel_at_period_end) throw new HttpError(409, 'subscription is not scheduled to cancel');
  run(db, `UPDATE subscriptions SET cancel_at_period_end=0 WHERE id=?`, id);
  event(db, 'subscription.resumed', `subscription:${id}`);
  return sub(db, id);
}

export function recordUsage(db: DB, id: number, b: any) {
  const s = sub(db, id);
  if (plan(db, s.plan_id).pricing_model !== 'tiered_usage') throw new HttpError(400, 'plan is not usage-based');
  if (s.status === 'canceled') throw new HttpError(409, 'subscription is canceled');
  const qty = int(b?.quantity, 'quantity', 1);
  const state = s.status === 'trialing' ? 'waived' : 'pending'; // usage during trial is free
  run(db, `INSERT INTO usage_records(subscription_id,quantity,recorded_on,state) VALUES(?,?,?,?)`, id, qty, today(db), state);
  return { subscription_id: id, quantity: qty, state };
}

/** Period boundary: bill usage in arrears, next period in advance, or end the subscription. */
function renew(db: DB, s: Sub) {
  const p = plan(db, s.plan_id);
  const day = s.current_period_end;
  if (s.status === 'trialing') {
    if (s.cancel_at_period_end) return endSubscription(db, s, 'trial_canceled');
    const end = addMonths(day, p.interval_months, s.anchor_day);
    run(db, `UPDATE subscriptions SET status='active', current_period_start=?, current_period_end=? WHERE id=?`, day, end, s.id);
    moveMrr(db, s, targetMrr(db, p, s.quantity, s.id), 'new');
    event(db, 'subscription.trial_converted', `subscription:${s.id}`);
    issueInvoice(db, s.customer_id, s.id, 'subscription_create', billRecurring(db, p, sub(db, s.id), day, end));
    return;
  }
  const usage = usageLine(db, p, s);
  if (s.cancel_at_period_end) {
    if (usage) markUsageBilled(db, s.id, issueInvoice(db, s.customer_id, s.id, 'subscription_final', [usage]));
    return endSubscription(db, s, 'period_end');
  }
  const end = addMonths(day, p.interval_months, s.anchor_day);
  run(db, `UPDATE subscriptions SET current_period_start=?, current_period_end=? WHERE id=?`, day, end, s.id);
  const lines = billRecurring(db, p, s, day, end);
  if (usage) lines.push(usage);
  const invId = issueInvoice(db, s.customer_id, s.id, 'subscription_cycle', lines);
  if (usage) markUsageBilled(db, s.id, invId);
}

/** Runs everything due on `day`: renewals, dunning retries, revenue recognition. */
export function runDay(db: DB, day: string) {
  setClock(db, day);
  for (;;) {
    const due = all(db, `SELECT * FROM subscriptions WHERE status<>'canceled' AND current_period_end<=? ORDER BY id`, day) as Sub[];
    if (due.length === 0) break;
    for (const s of due) renew(db, s);
  }
  for (const inv of all(db, `SELECT id FROM invoices WHERE status='open' AND next_attempt_on<=? ORDER BY id`, day)) attemptPayment(db, inv.id);
  recognize(db, day);
}

export function advanceClock(db: DB, days: number) {
  int(days, 'days', 1);
  if (days > 1100) throw new HttpError(400, 'advance at most 1100 days at a time');
  for (let i = 0; i < days; i++) tx(db, () => runDay(db, addDays(today(db), 1)));
  return { today: today(db) };
}
