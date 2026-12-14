import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { get, openDb, setClock, tx } from '../src/db.ts';
import * as b from '../src/billing.ts';
import { createCopilot, TOOLS } from '../src/copilot.ts';
import { createApp } from '../src/server.ts';

function world() {
  const db = openDb();
  tx(db, () => {
    setClock(db, '2026-05-01');
    const plan: any = b.createPlan(db, { code: 'seat', name: 'Seat', pricing_model: 'per_seat', interval_months: 1, unit_amount: 10000 });
    const c: any = b.createCustomer(db, { name: 'Acme Corp', email: 'ap@acme.example', card: 'decline' });
    b.createCoupon(db, { code: 'SAVE10', kind: 'percent', value: 10, duration: 'forever' });
    b.createSubscription(db, { customer_id: c.id, plan_id: plan.id, quantity: 3 });
  });
  return db;
}

/** Scripted stand-in for the Anthropic client; records every request. */
function fake(steps: ((req: any) => any)[]) {
  const requests: any[] = [];
  const client = { beta: { messages: { create: async (req: any) => {
    requests.push(structuredClone(req));
    const step = steps.shift();
    if (!step) throw new Error('unexpected extra model call');
    return step(req);
  } } } } as any;
  return { client, requests };
}
const text = (t: string) => ({ type: 'text', text: t });
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const lastToolResults = (req: any) => req.messages.at(-1).content;

test('tool definitions are well-formed', () => {
  const names = new Set(TOOLS.map((t) => t.name));
  assert.equal(names.size, TOOLS.length);
  for (const t of TOOLS) assert.equal((t.input_schema as any).type, 'object');
});

test('read tools run automatically and results go back to the model', async () => {
  const db = world();
  const { client, requests } = fake([
    () => ({ stop_reason: 'tool_use', content: [text('Let me look.'), use('t1', 'search_customers', { query: 'acme' }), use('t2', 'get_overview', {})] }),
    (req) => {
      const results = lastToolResults(req);
      assert.equal(results.length, 2, 'both tool results in one user message');
      assert.equal(JSON.parse(results[0].content)[0].name, 'Acme Corp');
      assert.equal(JSON.parse(results[1].content).today, '2026-05-01');
      return { stop_reason: 'end_turn', content: [text('Acme Corp is past due.')] };
    },
  ]);
  const cp = createCopilot(db, client);
  const r = await cp.ask({ message: 'How is Acme doing?' });
  assert.deepEqual(r.transcript.map((e: any) => e.role), ['user', 'assistant', 'assistant']);
  assert.equal(r.pending, null);
  assert.equal(requests[0].model, 'claude-opus-5-5');
  assert.deepEqual(requests[0].betas, ['server-side-fallback-2026-07-01']);
  assert.equal(requests[0].fallbacks, 'default');
  assert.equal(requests[1].messages.length, 3, 'user, assistant(tool_use), user(tool_results)');
});

test('write tools wait for approval, then execute and report back', async () => {
  const db = world();
  const { client } = fake([
    () => ({ stop_reason: 'tool_use', content: [text('I suggest a discount.'), use('w1', 'apply_coupon', { subscription_id: 1, code: 'save10' })] }),
    (req) => {
      const [r] = lastToolResults(req);
      assert.equal(JSON.parse(r.content).done, true);
      return { stop_reason: 'end_turn', content: [text('Applied.')] };
    },
  ]);
  const cp = createCopilot(db, client);
  const r1 = await cp.ask({ message: 'Give Acme a discount' });
  assert.equal(r1.pending!.length, 1);
  assert.match(r1.pending![0].summary, /Apply coupon SAVE10 to Acme Corp · Seat \(sub #1, 3 seats\)/);
  assert.equal(get(db, `SELECT COUNT(*) v FROM subscription_discounts`)!.v, 0, 'nothing happens before approval');
  await assert.rejects(cp.ask({ message: 'hello', conversation_id: r1.conversation_id }), /approve or decline/);

  const r2 = await cp.decide(r1.conversation_id, { decisions: { w1: true } });
  assert.equal(get(db, `SELECT COUNT(*) v FROM subscription_discounts WHERE active=1`)!.v, 1);
  assert.equal(get(db, `SELECT mrr FROM subscriptions`)!.mrr, 27000);
  assert.equal(r2.transcript.find((e: any) => e.role === 'action').status, 'approved');
  assert.ok(get(db, `SELECT 1 FROM events WHERE type='copilot.action_approved'`));
});

test('declined actions are not executed and the model is told', async () => {
  const db = world();
  const { client } = fake([
    () => ({ stop_reason: 'tool_use', content: [use('w1', 'cancel_subscription', { subscription_id: 1, at_period_end: false })] }),
    (req) => {
      const [r] = lastToolResults(req);
      assert.equal(r.is_error, true);
      assert.match(r.content, /declined/);
      return { stop_reason: 'end_turn', content: [text('Understood, left it active.')] };
    },
  ]);
  const cp = createCopilot(db, client);
  const r1 = await cp.ask({ message: 'cancel acme' });
  await cp.decide(r1.conversation_id, { decisions: { w1: false } });
  assert.equal(get(db, `SELECT status FROM subscriptions`)!.status, 'past_due');
});

test('tool errors are returned as is_error results, refusals end the turn', async () => {
  const db = world();
  const { client } = fake([
    () => ({ stop_reason: 'tool_use', content: [use('t1', 'get_customer', { customer_id: 999 })] }),
    (req) => {
      assert.equal(lastToolResults(req)[0].is_error, true);
      return { stop_reason: 'refusal', content: [] };
    },
  ]);
  const r = await createCopilot(db, client).ask({ message: 'customer 999?' });
  assert.equal(r.transcript.at(-1).role, 'notice');
});

test('API failures map to clear errors and keep the conversation usable', async () => {
  const db = world();
  const err = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'bad' } }, 'bad', new Headers());
  const { client } = fake([() => { throw err; }, () => ({ stop_reason: 'end_turn', content: [text('ok now')] })]);
  const cp = createCopilot(db, client);
  await assert.rejects(cp.ask({ message: 'hi' }), (e: any) => e.status === 503 && /ant auth login/.test(e.message));
});

test('HTTP: copilot endpoints run outside the transactional router', async () => {
  const db = world();
  const { client } = fake([() => ({ stop_reason: 'end_turn', content: [text('MRR is $300.')] })]);
  const server = createApp(db, createCopilot(db, client)).listen(0);
  const base = `http://localhost:${(server.address() as any).port}/api`;
  try {
    const r = await fetch(`${base}/copilot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'MRR?' }) });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.equal(body.transcript.at(-1).text, 'MRR is $300.');
    const again = await fetch(`${base}/copilot/${body.conversation_id}`);
    assert.equal((await again.json()).transcript.length, 2);
    assert.equal((await fetch(`${base}/copilot`, { method: 'POST', body: '{}' })).status, 400);
  } finally {
    server.close();
  }
});
