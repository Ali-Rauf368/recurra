import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all, get, openDb, setClock, tx } from '../src/db.ts';
import * as b from '../src/billing.ts';
import { addMonths, rateTiered } from '../src/calc.ts';
import { reconcile } from '../src/metrics.ts';
import { waterfall } from '../src/revrec.ts';
import { seed } from '../src/seed.ts';
import { createApp } from '../src/server.ts';

function setup(card = 'ok', tax = 0) {
  const db = openDb();
  return tx(db, () => {
    setClock(db, '2026-01-31');
    const seat: any = b.createPlan(db, { code: 'seat', name: 'Seat', pricing_model: 'per_seat', interval_months: 1, unit_amount: 3000 });
    const pro: any = b.createPlan(db, { code: 'pro', name: 'Pro', pricing_model: 'per_seat', interval_months: 1, unit_amount: 6000 });
    const api: any = b.createPlan(db, { code: 'api', name: 'API', pricing_model: 'tiered_usage', interval_months: 1, unit_amount: 1000,
      tiers: [{ up_to: 100, unit_amount: 10 }, { up_to: null, unit_amount: 5, flat_amount: 200 }] });
    const c: any = b.createCustomer(db, { name: 'Acme', email: 'a@acme.example', card, tax_rate_bp: tax });
    return { db, seat, pro, api, c };
  });
}
const invoices = (db: any) => all(db, `SELECT * FROM invoices ORDER BY id`);
const assertReconciled = (db: any) => {
  const r = reconcile(db);
  assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

test('month arithmetic keeps the anchor day and clamps short months', () => {
  assert.equal(addMonths('2026-01-31', 1, 31), '2026-02-28');
  assert.equal(addMonths('2026-02-28', 1, 31), '2026-03-31');
  assert.equal(addMonths('2028-01-31', 1, 31), '2028-02-29');
  assert.equal(addMonths('2026-11-15', 3), '2027-02-15');
});

test('graduated tiers price each unit in its own tier', () => {
  const tiers = [{ up_to: 100, unit_amount: 10 }, { up_to: null, unit_amount: 5, flat_amount: 200 }];
  assert.equal(rateTiered(0, tiers).amount, 0);
  assert.equal(rateTiered(100, tiers).amount, 1000);
  assert.equal(rateTiered(150, tiers).amount, 1000 + 250 + 200);
});

test('new subscription invoices in advance, charges, and recognizes ratably', () => {
  const { db, seat, c } = setup('ok', 1000);
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, quantity: 2 }));
  const [inv] = invoices(db);
  assert.equal(inv.subtotal, 6000);
  assert.equal(inv.tax, 600);
  assert.equal(inv.status, 'paid');
  b.advanceClock(db, 28); // through Feb 28 = renewal day (anchor 31 clamped)
  const s = get(db, `SELECT * FROM subscriptions`)!;
  assert.equal(s.current_period_start, '2026-02-28');
  assert.equal(s.current_period_end, '2026-03-31');
  const first = get(db, `SELECT * FROM revenue_schedules WHERE id=1`)!;
  assert.equal(first.recognized, 6000, 'first period fully earned');
  assertReconciled(db);
});

test('mid-cycle upgrade prorates by days and records expansion MRR', () => {
  const { db, seat, pro, c } = setup();
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, quantity: 1 })); // Jan31 → Feb28 (28 days)
  b.advanceClock(db, 14); // Feb 14: 14 days remain
  tx(db, () => b.changeSubscription(db, 1, { plan_id: pro.id, quantity: 1 }));
  const inv = invoices(db)[1];
  assert.equal(inv.subtotal, -1500 + 3000);
  assert.deepEqual(all(db, `SELECT kind, delta FROM mrr_movements ORDER BY id`).map((r) => [r.kind, r.delta]), [['new', 3000], ['expansion', 3000]]);
  b.advanceClock(db, 30);
  assertReconciled(db);
});

test('downgrade issues a credit note that pays down the next invoice', () => {
  const { db, pro, c } = setup();
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: pro.id, quantity: 4 }));
  b.advanceClock(db, 14);
  tx(db, () => b.changeSubscription(db, 1, { quantity: 1 }));
  const cn = invoices(db)[1];
  assert.equal(cn.status, 'credit_note');
  assert.equal(cn.total, -9000);
  assert.equal(get(db, `SELECT credit_balance v FROM customers`)!.v, 9000);
  b.advanceClock(db, 14); // renewal: 6000 fully covered by credit
  const renewal = invoices(db)[2];
  assert.equal(renewal.credit_applied, 6000);
  assert.equal(renewal.amount_due, 0);
  assert.equal(get(db, `SELECT credit_balance v FROM customers`)!.v, 3000);
  assertReconciled(db);
});

test('dunning retries on day 3, 7, 14 then writes off and churns', () => {
  const { db, seat, c } = setup('decline');
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, quantity: 1 }));
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'past_due');
  b.advanceClock(db, 14);
  const dates = all(db, `SELECT attempted_on FROM payments ORDER BY id`).map((r) => r.attempted_on);
  assert.deepEqual(dates, ['2026-01-31', '2026-02-03', '2026-02-07', '2026-02-14']);
  assert.equal(invoices(db)[0].status, 'uncollectible');
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'canceled');
  assert.equal(get(db, `SELECT SUM(delta) v FROM mrr_movements`)!.v, 0);
  assertReconciled(db);
});

test('a flaky card recovers on the first retry and the subscription returns to active', () => {
  const { db, seat, c } = setup('flaky');
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, quantity: 1 }));
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'past_due');
  b.advanceClock(db, 3);
  assert.equal(invoices(db)[0].status, 'paid');
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'active');
});

test('usage is billed in arrears with the next base fee, and cancel-at-period-end bills final usage', () => {
  const { db, api, c } = setup();
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: api.id }));
  tx(db, () => { b.recordUsage(db, 1, { quantity: 120 }); b.recordUsage(db, 1, { quantity: 30 }); });
  b.advanceClock(db, 28);
  const cycle = invoices(db)[1];
  assert.equal(cycle.subtotal, 1000 + (1000 + 250 + 200));
  tx(db, () => { b.recordUsage(db, 1, { quantity: 10 }); b.cancelSubscription(db, 1, { at_period_end: true }); });
  b.advanceClock(db, 31);
  const final = invoices(db).at(-1);
  assert.equal(final.reason, 'subscription_final');
  assert.equal(final.subtotal, 100);
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'canceled');
  assertReconciled(db);
});

test('validation rejects bad input', () => {
  const { db, seat, api, c } = setup();
  assert.throws(() => b.createCustomer(db, { name: 'x', email: 'nope' }), /valid email/);
  assert.throws(() => b.createPlan(db, { code: 'z', name: 'z', pricing_model: 'tiered_usage', interval_months: 1, tiers: [{ up_to: 5, unit_amount: 1 }] }), /up_to = null/);
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id }));
  assert.throws(() => b.changeSubscription(db, 1, { plan_id: api.id }), /usage-based/);
  assert.throws(() => b.recordUsage(db, 1, { quantity: 5 }), /not usage-based/);
});

test('a year of simulated history keeps every ledger invariant', () => {
  const db = openDb();
  seed(db, { start: '2026-01-01', until: '2026-07-01', seed: 3 });
  assertReconciled(db);
  const wf = waterfall(db, '2026-07-01', 12);
  const deferred = get(db, `SELECT SUM(total-recognized-released) v FROM revenue_schedules`)!.v;
  assert.equal(wf.reduce((s, m) => s + m.amount, 0), deferred, 'waterfall covers all deferred revenue within 12 months');
});

test('HTTP: idempotent POSTs replay instead of double-creating', async () => {
  const { db } = setup();
  const server = createApp(db).listen(0);
  const port = (server.address() as any).port;
  const call = (body: any) => fetch(`http://localhost:${port}/api/customers`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k1' }, body: JSON.stringify(body) });
  try {
    const r1 = await call({ name: 'Beta', email: 'b@beta.example' });
    const r2 = await call({ name: 'Beta', email: 'b@beta.example' });
    assert.equal(r1.status, 200);
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(await r1.json(), await r2.json());
    const bad = await fetch(`http://localhost:${port}/api/subscriptions/999/cancel`, { method: 'POST' });
    assert.equal(bad.status, 404);
    const trav = await fetch(`http://localhost:${port}/..%2f..%2fpackage.json`);
    assert.equal(trav.status, 404);
  } finally {
    server.close();
  }
});
