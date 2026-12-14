import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { all, get, openDb, setClock, tx } from '../src/db.ts';
import * as b from '../src/billing.ts';
import { reconcile } from '../src/metrics.ts';
import { closePeriod } from '../src/close.ts';
import { churnRisk, cohorts, forecast } from '../src/analytics.ts';
import * as wh from '../src/webhooks.ts';
import { seed } from '../src/seed.ts';

function setup(card = 'ok') {
  const db = openDb();
  return tx(db, () => {
    setClock(db, '2026-03-01');
    const seat: any = b.createPlan(db, { code: 'seat', name: 'Seat', pricing_model: 'per_seat', interval_months: 1, unit_amount: 10000 });
    const c: any = b.createCustomer(db, { name: 'Acme', email: 'a@acme.example', card });
    return { db, seat, c };
  });
}
const ok = (db: any) => { const r = reconcile(db); assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok))); };

test('repeating coupon discounts N invoices, lowers MRR, then expires with expansion', () => {
  const { db, seat, c } = setup();
  tx(db, () => b.createCoupon(db, { code: 'launch20', kind: 'percent', value: 20, duration: 'repeating', duration_months: 2 }));
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, quantity: 1, coupon: 'LAUNCH20' }));
  assert.equal(get(db, `SELECT mrr FROM subscriptions`)!.mrr, 8000);
  b.advanceClock(db, 31 + 30); // two renewals: Apr 1 (2nd discounted), May 1 (expired)
  const subtotals = all(db, `SELECT subtotal FROM invoices ORDER BY id`).map((r) => r.subtotal);
  assert.deepEqual(subtotals, [8000, 8000, 10000]);
  assert.deepEqual(all(db, `SELECT kind, delta FROM mrr_movements ORDER BY id`).map((r) => [r.kind, r.delta]), [['new', 8000], ['expansion', 2000]]);
  ok(db);
});

test('amount coupon never makes an invoice negative and revenue is recognized net', () => {
  const { db, seat, c } = setup();
  tx(db, () => b.createCoupon(db, { code: 'BIG', kind: 'amount', value: 999999, duration: 'once' }));
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, coupon: 'BIG' }));
  assert.equal(get(db, `SELECT total FROM invoices`)!.total, 0);
  b.advanceClock(db, 30);
  assert.equal(get(db, `SELECT COALESCE(SUM(credit-debit),0) v FROM journal_lines WHERE account='4000 Subscription Revenue'`)!.v, 0);
  ok(db);
});

test('coupon redemption limits and duplicate discounts are enforced', () => {
  const { db, seat, c } = setup();
  tx(db, () => b.createCoupon(db, { code: 'ONE', kind: 'percent', value: 10, duration: 'forever', max_redemptions: 1 }));
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id, coupon: 'ONE' }));
  assert.throws(() => b.applyCoupon(db, 1, { code: 'ONE' }), /fully redeemed/);
  assert.throws(() => b.createCoupon(db, { code: 'XX1', kind: 'percent', value: 150, duration: 'once' }), /1-100/);
});

test('closed periods reject postings; closing requires order and an ended month', () => {
  const { db, seat, c } = setup();
  tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id }));
  assert.throws(() => closePeriod(db, '2026-03'), /until it has ended/);
  b.advanceClock(db, 62); // into May
  assert.throws(() => closePeriod(db, '2026-04'), /close earlier periods first: 2026-03/);
  const r = tx(db, () => closePeriod(db, '2026-03'));
  assert.equal(r.snapshot.revenue, 10000);
  assert.throws(() => closePeriod(db, '2026-03'), /already closed/);
  const { post } = await_import_ledger;
  assert.throws(() => post(db, '2026-03-15', 'late', 'x', [{ account: '1000 Cash', debit: 1 }, { account: '4000 Subscription Revenue', credit: 1 }]), /closed/);
});
import * as await_import_ledger from '../src/ledger.ts';

test('analytics: cohorts, churn risk and forecast over simulated history', () => {
  const db = openDb();
  seed(db, { start: '2026-01-01', until: '2026-08-15', seed: 5 });
  ok(db);
  const co = cohorts(db);
  assert.equal(co.rows[0].cohort, '2026-01');
  for (const r of co.rows) assert.equal(r.revenueRetention[0], 1);
  const risk = churnRisk(db);
  assert.ok(risk.length > 0);
  assert.ok(risk.every((r, i) => i === 0 || risk[i - 1].score >= r.score));
  assert.ok(risk.every((r) => r.score >= 0 && r.score <= 100));
  const f = forecast(db);
  assert.equal(f.base.length, 12);
  assert.ok(f.low[11] <= f.base[11] && f.base[11] <= f.high[11]);
  assert.ok(all(db, `SELECT * FROM periods`).length >= 6, 'seed closes past months');
});

test('webhooks: outbox enqueues with the change, signs payloads, and backs off on failure', async () => {
  const { db, seat, c } = setup();
  const received: { sig: string; body: string }[] = [];
  let fail = true;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      received.push({ sig: String(req.headers['recurra-signature']), body });
      res.writeHead(fail ? 500 : 200).end();
    });
  }).listen(0);
  const url = `http://127.0.0.1:${(srv.address() as any).port}/hook`;
  try {
    const ep: any = tx(db, () => wh.createEndpoint(db, { url, events: ['invoice.issued'] }));
    tx(db, () => b.createSubscription(db, { customer_id: c.id, plan_id: seat.id }));
    assert.equal(get(db, `SELECT COUNT(*) v FROM webhook_deliveries`)!.v, 1, 'only the filtered event type is queued');

    await wh.dispatchDue(db);
    let d = get(db, `SELECT * FROM webhook_deliveries`)!;
    assert.equal(d.status, 'pending');
    assert.equal(d.attempts, 1);
    assert.ok(d.next_attempt_at > Date.now() + 4000, 'backoff scheduled');

    fail = false;
    await wh.dispatchDue(db, fetch, d.next_attempt_at);
    d = get(db, `SELECT * FROM webhook_deliveries`)!;
    assert.equal(d.status, 'delivered');
    const last = received.at(-1)!;
    assert.ok(wh.verify(ep.secret, last.sig, last.body));
    assert.ok(!wh.verify(ep.secret, last.sig, last.body + ' '));
    assert.ok(!wh.verify('whsec_wrong', last.sig, last.body));
    assert.equal(JSON.parse(last.body).type, 'invoice.issued');
  } finally {
    srv.close();
  }
});
