import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get, HttpError, openDb, run, today, tx, type DB } from './db.ts';
import * as billing from './billing.ts';
import { trialBalance } from './ledger.ts';
import { overview, reconcile } from './metrics.ts';
import { seed } from './seed.ts';
import { rateTiered } from './calc.ts';
import { churnRisk, cohorts, forecast } from './analytics.ts';
import * as wh from './webhooks.ts';
import { closePeriod, listPeriods } from './close.ts';
import { createCopilot, MODEL } from './copilot.ts';

type Ctx = { db: DB; params: string[]; body: any; query: URLSearchParams };
type Handler = (c: Ctx) => unknown;

const SUBS_SQL = `SELECT s.*, c.name customer, p.name plan, p.code plan_code, p.pricing_model, p.interval_months,
    (SELECT cp.code FROM subscription_discounts d JOIN coupons cp ON cp.id=d.coupon_id WHERE d.subscription_id=s.id AND d.active=1) coupon
  FROM subscriptions s JOIN customers c ON c.id=s.customer_id JOIN plans p ON p.id=s.plan_id`;

const routes: [string, RegExp, Handler][] = [
  ['GET', /^\/api\/state$/, ({ db }) => ({ today: today(db) })],
  ['POST', /^\/api\/clock\/advance$/, ({ db, body }) => billing.advanceClock(db, body?.days ?? 1)],
  ['POST', /^\/api\/reset$/, ({ db, body }) => seed(db, { until: body?.until })],

  ['GET', /^\/api\/plans$/, ({ db }) => all(db, `SELECT * FROM plans ORDER BY id`)],
  ['POST', /^\/api\/plans$/, ({ db, body }) => billing.createPlan(db, body)],
  ['GET', /^\/api\/plans\/(\d+)\/quote$/, ({ db, params, query }) => {
    const p = get(db, `SELECT * FROM plans WHERE id=?`, +params[0]);
    if (!p?.tiers_json) throw new HttpError(400, 'not a usage plan');
    return rateTiered(Number(query.get('quantity') ?? 0), JSON.parse(p.tiers_json));
  }],

  ['GET', /^\/api\/customers$/, ({ db }) => all(db, `SELECT c.*, COALESCE(SUM(s.mrr),0) mrr,
      (SELECT COALESCE(SUM(amount_due-amount_paid),0) FROM invoices i WHERE i.customer_id=c.id AND i.status='open') outstanding
    FROM customers c LEFT JOIN subscriptions s ON s.customer_id=c.id AND s.status<>'canceled' GROUP BY c.id ORDER BY mrr DESC, c.id`)],
  ['POST', /^\/api\/customers$/, ({ db, body }) => billing.createCustomer(db, body)],
  ['GET', /^\/api\/customers\/(\d+)$/, ({ db, params }) => {
    const c = get(db, `SELECT * FROM customers WHERE id=?`, +params[0]);
    if (!c) throw new HttpError(404, 'customer not found');
    return {
      ...c,
      subscriptions: all(db, `${SUBS_SQL} WHERE s.customer_id=? ORDER BY s.id DESC`, c.id),
      invoices: all(db, `SELECT * FROM invoices WHERE customer_id=? ORDER BY id DESC`, c.id),
      movements: all(db, `SELECT * FROM mrr_movements WHERE customer_id=? ORDER BY id DESC`, c.id),
      lifetimeValue: get(db, `SELECT COALESCE(SUM(p.amount),0) v FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.customer_id=? AND p.status='succeeded'`, c.id)!.v,
    };
  }],
  ['POST', /^\/api\/customers\/(\d+)\/card$/, ({ db, params, body }) => {
    if (!['ok', 'decline', 'insufficient', 'flaky'].includes(body?.card)) throw new HttpError(400, 'invalid card');
    run(db, `UPDATE customers SET card=? WHERE id=?`, body.card, +params[0]);
    return get(db, `SELECT * FROM customers WHERE id=?`, +params[0]);
  }],

  ['GET', /^\/api\/subscriptions$/, ({ db, query }) => {
    const st = query.get('status');
    return st ? all(db, `${SUBS_SQL} WHERE s.status=? ORDER BY s.id DESC`, st) : all(db, `${SUBS_SQL} ORDER BY s.id DESC`);
  }],
  ['POST', /^\/api\/subscriptions$/, ({ db, body }) => billing.createSubscription(db, body)],
  ['POST', /^\/api\/subscriptions\/(\d+)\/change$/, ({ db, params, body }) => billing.changeSubscription(db, +params[0], body)],
  ['POST', /^\/api\/subscriptions\/(\d+)\/cancel$/, ({ db, params, body }) => billing.cancelSubscription(db, +params[0], body)],
  ['POST', /^\/api\/subscriptions\/(\d+)\/resume$/, ({ db, params }) => billing.resumeSubscription(db, +params[0])],
  ['POST', /^\/api\/subscriptions\/(\d+)\/usage$/, ({ db, params, body }) => billing.recordUsage(db, +params[0], body)],

  ['GET', /^\/api\/invoices$/, ({ db, query }) => {
    const st = query.get('status');
    const sql = `SELECT i.*, c.name customer FROM invoices i JOIN customers c ON c.id=i.customer_id ${st ? 'WHERE i.status=?' : ''} ORDER BY i.id DESC LIMIT 500`;
    return st ? all(db, sql, st) : all(db, sql);
  }],
  ['GET', /^\/api\/invoices\/(\d+)$/, ({ db, params }) => {
    const inv = get(db, `SELECT i.*, c.name customer, c.email FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.id=?`, +params[0]);
    if (!inv) throw new HttpError(404, 'invoice not found');
    return {
      ...inv,
      lines: all(db, `SELECT il.*, rs.recognized, rs.released FROM invoice_lines il LEFT JOIN revenue_schedules rs ON rs.invoice_line_id=il.id WHERE il.invoice_id=?`, inv.id),
      payments: all(db, `SELECT * FROM payments WHERE invoice_id=? ORDER BY id`, inv.id),
    };
  }],
  ['POST', /^\/api\/invoices\/(\d+)\/pay$/, ({ db, params }) => billing.attemptPayment(db, +params[0])],

  ['GET', /^\/api\/ledger\/trial-balance$/, ({ db }) => trialBalance(db)],
  ['GET', /^\/api\/ledger\/journal$/, ({ db, query }) => {
    const entries = all(db, `SELECT * FROM journal_entries ORDER BY id DESC LIMIT ?`, Math.min(Number(query.get('limit') ?? 100), 500));
    const lines = entries.length ? all(db, `SELECT * FROM journal_lines WHERE entry_id IN (${entries.map(() => '?').join(',')})`, ...entries.map((e) => e.id)) : [];
    return entries.map((e) => ({ ...e, lines: lines.filter((l) => l.entry_id === e.id) }));
  }],
  ['GET', /^\/api\/ledger\/reconcile$/, ({ db }) => reconcile(db)],
  ['GET', /^\/api\/metrics\/overview$/, ({ db }) => overview(db)],
  ['GET', /^\/api\/coupons$/, ({ db }) => all(db, `SELECT c.*, (SELECT COUNT(*) FROM subscription_discounts d WHERE d.coupon_id=c.id AND d.active=1) active_discounts FROM coupons c ORDER BY id DESC`)],
  ['POST', /^\/api\/coupons$/, ({ db, body }) => billing.createCoupon(db, body)],
  ['POST', /^\/api\/coupons\/(\d+)\/deactivate$/, ({ db, params }) => billing.deactivateCoupon(db, +params[0])],
  ['POST', /^\/api\/subscriptions\/(\d+)\/discount$/, ({ db, params, body }) => billing.applyCoupon(db, +params[0], body)],

  ['GET', /^\/api\/analytics\/cohorts$/, ({ db }) => cohorts(db)],
  ['GET', /^\/api\/analytics\/churn-risk$/, ({ db }) => churnRisk(db)],
  ['GET', /^\/api\/analytics\/forecast$/, ({ db }) => forecast(db)],

  ['GET', /^\/api\/periods$/, ({ db }) => listPeriods(db)],
  ['POST', /^\/api\/periods\/(\d{4}-\d{2})\/close$/, ({ db, params }) => closePeriod(db, params[0])],

  ['GET', /^\/api\/webhooks$/, ({ db }) => ({ endpoints: wh.listEndpoints(db), deliveries: wh.listDeliveries(db) })],
  ['POST', /^\/api\/webhooks$/, ({ db, body }) => wh.createEndpoint(db, body)],
  ['POST', /^\/api\/webhooks\/(\d+)\/(enable|disable)$/, ({ db, params }) => wh.setEndpointActive(db, +params[0], params[1] === 'enable')],
  ['POST', /^\/api\/webhooks\/(\d+)\/test$/, ({ db, params }) => wh.sendTest(db, +params[0])],
  ['POST', /^\/api\/webhook-deliveries\/(\d+)\/retry$/, ({ db, params }) => wh.redeliver(db, +params[0])],

  ['GET', /^\/api\/events$/, ({ db }) => all(db, `SELECT * FROM events ORDER BY id DESC LIMIT 300`)],
];

async function readBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
}

const send = (res: ServerResponse, status: number, body: string, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff' });
  res.end(body);
};

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

export function createApp(db: DB, copilot = createCopilot(db)) {
  // Long-running AI calls: no DB transaction around them (approved actions open their own).
  const asyncRoutes: [string, RegExp, (body: any, params: string[]) => Promise<unknown>][] = [
    ['POST', /^\/api\/copilot$/, (body) => copilot.ask(body)],
    ['POST', /^\/api\/copilot\/([\w-]+)\/decide$/, (body, p) => copilot.decide(p[0], body)],
    ['GET', /^\/api\/copilot\/([\w-]+)$/, async (_, p) => copilot.get(p[0])],
    ['GET', /^\/api\/copilot-info$/, async () => ({ model: MODEL })],
  ];
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      const ar = asyncRoutes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (ar) {
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        return send(res, 200, JSON.stringify(await ar[2](body, url.pathname.match(ar[1])!.slice(1))));
      }
      if (url.pathname.startsWith('/api/')) {
        const match = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
        if (!match) throw new HttpError(404, 'route not found');
        const params = url.pathname.match(match[1])!.slice(1);
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        const ctx = { db, params, body, query: url.searchParams };
        if (req.method === 'GET') return send(res, 200, JSON.stringify(match[2](ctx)));

        // Mutations are atomic and optionally idempotent (Idempotency-Key header).
        const key = req.headers['idempotency-key'];
        const out = tx(db, () => {
          if (typeof key === 'string') {
            const prior = get(db, `SELECT status, body FROM idempotency WHERE key=?`, key);
            if (prior) return { status: prior.status as number, body: prior.body as string, replay: true };
          }
          const result = JSON.stringify(match[2](ctx));
          if (typeof key === 'string') run(db, `INSERT INTO idempotency(key,status,body) VALUES(?,?,?)`, key, 200, result);
          return { status: 200, body: result, replay: false };
        });
        if (out.replay) res.setHeader('idempotent-replayed', 'true');
        return send(res, out.status, out.body);
      }
      const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
      const file = join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC)) throw new HttpError(403, 'forbidden');
      send(res, 200, (await readFile(file)) as any, TYPES[extname(file)] ?? 'application/octet-stream');
    } catch (e: any) {
      if (e instanceof HttpError) return send(res, e.status, JSON.stringify({ error: e.message }));
      if (e?.code === 'ENOENT') return send(res, 404, JSON.stringify({ error: 'not found' }));
      console.error(e);
      send(res, 500, JSON.stringify({ error: 'internal error' }));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.env.DB_FILE ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'recurra.db');
  const db = openDb(file);
  if (!get(db, `SELECT 1 FROM settings WHERE key='clock'`)) {
    console.log('Seeding a year of billing history…');
    const t = Date.now();
    seed(db);
    console.log(`Seeded in ${Date.now() - t} ms`);
  }
  const port = Number(process.env.PORT ?? 4600);
  setInterval(() => wh.dispatchDue(db).catch((e) => console.error('webhook dispatch', e)), 2000).unref();
  createApp(db).listen(port, () => console.log(`Recurra running on http://localhost:${port}`));
}
