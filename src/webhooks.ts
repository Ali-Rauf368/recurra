// Signed webhook delivery from a transactional outbox, with exponential backoff.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { all, get, HttpError, run, today, type DB } from './db.ts';

export const MAX_DELIVERY_ATTEMPTS = 8;
export const backoffMs = (attempt: number) => Math.min(5_000 * 2 ** (attempt - 1), 6 * 3600_000);

export function sign(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Receiver-side check: valid signature and timestamp within the tolerance window. */
export function verify(secret: string, header: string, body: string, toleranceSec = 300, now = Date.now()) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = Buffer.from(sign(secret, t, body), 'hex');
  const got = Buffer.from(parts.v1, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function createEndpoint(db: DB, b: any) {
  let url: URL;
  try { url = new URL(b?.url); } catch { throw new HttpError(400, 'invalid url'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'url must be http(s)');
  const events = Array.isArray(b.events) && b.events.length ? b.events.join(',') : '*';
  if (!/^[\w.*,]+$/.test(events)) throw new HttpError(400, 'invalid events filter');
  const secret = 'whsec_' + randomBytes(24).toString('base64url');
  const id = run(db, `INSERT INTO webhook_endpoints(url,secret,events,created_on) VALUES(?,?,?,?)`, url.toString(), secret, events, today(db));
  return get(db, `SELECT * FROM webhook_endpoints WHERE id=?`, id); // secret shown once here
}

export function listEndpoints(db: DB) {
  return all(db, `SELECT e.id, e.url, e.events, e.active, e.created_on, substr(e.secret,1,10)||'…' secret_hint,
      SUM(d.status='delivered') delivered, SUM(d.status='pending') pending, SUM(d.status='failed') failed
    FROM webhook_endpoints e LEFT JOIN webhook_deliveries d ON d.endpoint_id=e.id GROUP BY e.id ORDER BY e.id`);
}

export function setEndpointActive(db: DB, id: number, active: boolean) {
  run(db, `UPDATE webhook_endpoints SET active=? WHERE id=?`, active ? 1 : 0, id);
  return listEndpoints(db).find((e) => e.id === id) ?? (() => { throw new HttpError(404, 'endpoint not found'); })();
}

export function sendTest(db: DB, endpointId: number) {
  if (!get(db, `SELECT 1 FROM webhook_endpoints WHERE id=?`, endpointId)) throw new HttpError(404, 'endpoint not found');
  const ev = run(db, `INSERT INTO events(on_date,type,subject,data) VALUES(?,?,?,?)`, today(db), 'webhook.ping', `endpoint:${endpointId}`, '{}');
  run(db, `INSERT INTO webhook_deliveries(endpoint_id,event_id,next_attempt_at) VALUES(?,?,?)`, endpointId, ev, Date.now());
  return { queued: true };
}

export function redeliver(db: DB, deliveryId: number) {
  run(db, `UPDATE webhook_deliveries SET status='pending', attempts=0, next_attempt_at=? WHERE id=?`, Date.now(), deliveryId);
  return get(db, `SELECT * FROM webhook_deliveries WHERE id=?`, deliveryId);
}

export function listDeliveries(db: DB) {
  return all(db, `SELECT d.*, e.url, ev.type, ev.subject FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id
    JOIN events ev ON ev.id=d.event_id ORDER BY d.id DESC LIMIT 200`);
}

let running = false;
/** Sends due deliveries. Network calls happen outside any DB transaction. */
export async function dispatchDue(db: DB, fetchImpl: typeof fetch = fetch, now = Date.now()) {
  if (running) return 0;
  running = true;
  try {
    const due = all(db, `SELECT d.id, d.attempts, e.url, e.secret, ev.id event_id, ev.type, ev.on_date, ev.subject, ev.data
      FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id JOIN events ev ON ev.id=d.event_id
      WHERE d.status='pending' AND d.next_attempt_at<=? AND e.active=1 ORDER BY d.id LIMIT 25`, now);
    await Promise.all(due.map(async (d) => {
      const body = JSON.stringify({ id: `evt_${d.event_id}`, type: d.type, created: d.on_date, subject: d.subject, data: JSON.parse(d.data || '{}') });
      const ts = Math.floor(Date.now() / 1000);
      let status = 0, error = '';
      try {
        const res = await fetchImpl(d.url, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json', 'user-agent': 'Recurra-Webhooks/1.0', 'recurra-signature': `t=${ts},v1=${sign(d.secret, ts, body)}` },
          body,
        });
        status = res.status;
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
      } catch (e: any) {
        error = e?.name === 'TimeoutError' ? 'timeout' : String(e?.cause?.code ?? e?.message ?? e);
      }
      const attempts = d.attempts + 1;
      if (!error) run(db, `UPDATE webhook_deliveries SET status='delivered', attempts=?, last_status=?, last_error=NULL, delivered_at=? WHERE id=?`, attempts, status, Date.now(), d.id);
      else if (attempts >= MAX_DELIVERY_ATTEMPTS) run(db, `UPDATE webhook_deliveries SET status='failed', attempts=?, last_status=?, last_error=? WHERE id=?`, attempts, status || null, error, d.id);
      else run(db, `UPDATE webhook_deliveries SET attempts=?, last_status=?, last_error=?, next_attempt_at=? WHERE id=?`, attempts, status || null, error, Date.now() + backoffMs(attempts), d.id);
    }));
    return due.length;
  } finally {
    running = false;
  }
}
