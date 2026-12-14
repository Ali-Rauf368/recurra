import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;
type Row = Record<string, any>;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
  card TEXT NOT NULL DEFAULT 'ok' CHECK(card IN ('ok','decline','insufficient','flaky')),
  tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK(tax_rate_bp BETWEEN 0 AND 5000),
  credit_balance INTEGER NOT NULL DEFAULT 0, created_on TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plans(
  id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  pricing_model TEXT NOT NULL CHECK(pricing_model IN ('flat','per_seat','tiered_usage')),
  interval_months INTEGER NOT NULL CHECK(interval_months IN (1,3,12)),
  unit_amount INTEGER NOT NULL DEFAULT 0, usage_unit TEXT, tiers_json TEXT,
  trial_days INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS subscriptions(
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
  plan_id INTEGER NOT NULL REFERENCES plans(id), quantity INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK(status IN ('trialing','active','past_due','canceled')),
  anchor_day INTEGER NOT NULL, current_period_start TEXT NOT NULL, current_period_end TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0, mrr INTEGER NOT NULL DEFAULT 0,
  created_on TEXT NOT NULL, canceled_on TEXT);
CREATE TABLE IF NOT EXISTS usage_records(
  id INTEGER PRIMARY KEY, subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  quantity INTEGER NOT NULL CHECK(quantity > 0), recorded_on TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','billed','waived')), invoice_id INTEGER);
CREATE TABLE IF NOT EXISTS invoices(
  id INTEGER PRIMARY KEY, number TEXT UNIQUE, customer_id INTEGER NOT NULL REFERENCES customers(id),
  subscription_id INTEGER REFERENCES subscriptions(id),
  status TEXT NOT NULL CHECK(status IN ('open','paid','uncollectible','credit_note')),
  reason TEXT NOT NULL, issued_on TEXT NOT NULL, due_on TEXT NOT NULL,
  subtotal INTEGER NOT NULL, tax INTEGER NOT NULL, total INTEGER NOT NULL,
  credit_applied INTEGER NOT NULL DEFAULT 0, amount_due INTEGER NOT NULL, amount_paid INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_on TEXT);
CREATE TABLE IF NOT EXISTS invoice_lines(
  id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  kind TEXT NOT NULL, description TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1,
  amount INTEGER NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), amount INTEGER NOT NULL,
  status TEXT NOT NULL, failure_code TEXT, attempted_on TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS revenue_schedules(
  id INTEGER PRIMARY KEY, invoice_line_id INTEGER NOT NULL REFERENCES invoice_lines(id),
  customer_id INTEGER NOT NULL, total INTEGER NOT NULL, recognized INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0, start_on TEXT NOT NULL, end_on TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS journal_entries(id INTEGER PRIMARY KEY, posted_on TEXT NOT NULL, memo TEXT NOT NULL, ref TEXT);
CREATE TABLE IF NOT EXISTS journal_lines(
  id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES journal_entries(id), account TEXT NOT NULL,
  debit INTEGER NOT NULL DEFAULT 0 CHECK(debit >= 0), credit INTEGER NOT NULL DEFAULT 0 CHECK(credit >= 0));
CREATE TABLE IF NOT EXISTS mrr_movements(
  id INTEGER PRIMARY KEY, on_date TEXT NOT NULL, customer_id INTEGER NOT NULL, subscription_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('new','expansion','contraction','churn')), delta INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, on_date TEXT NOT NULL, type TEXT NOT NULL, subject TEXT, data TEXT);
CREATE TABLE IF NOT EXISTS idempotency(key TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_sub_due ON subscriptions(status, current_period_end);
CREATE INDEX IF NOT EXISTS ix_inv_dunning ON invoices(status, next_attempt_on);
CREATE INDEX IF NOT EXISTS ix_sched_open ON revenue_schedules(end_on);
CREATE INDEX IF NOT EXISTS ix_jl_account ON journal_lines(account);
CREATE INDEX IF NOT EXISTS ix_usage_sub ON usage_records(subscription_id, state);
`;

export const TABLES = ['idempotency', 'events', 'mrr_movements', 'journal_lines', 'journal_entries', 'revenue_schedules',
  'payments', 'invoice_lines', 'invoices', 'usage_records', 'subscriptions', 'plans', 'customers', 'settings'];

export function openDb(file = ':memory:'): DB {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys=ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA);
  return db;
}

export function get(db: DB, sql: string, ...p: any[]): Row | undefined {
  return db.prepare(sql).get(...p) as Row | undefined;
}
export function all(db: DB, sql: string, ...p: any[]): Row[] {
  return db.prepare(sql).all(...p) as Row[];
}
export function run(db: DB, sql: string, ...p: any[]): number {
  return Number(db.prepare(sql).run(...p).lastInsertRowid);
}

const depth = new WeakMap<DB, number>();
/** Runs fn in a transaction; nested calls join the outer transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  if (d > 0) return fn();
  depth.set(db, 1);
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth.set(db, 0);
  }
}

export function today(db: DB): string {
  const r = get(db, `SELECT value FROM settings WHERE key='clock'`);
  if (!r) throw new Error('clock not initialised');
  return r.value;
}
export function setClock(db: DB, day: string) {
  run(db, `INSERT INTO settings(key,value) VALUES('clock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, day);
}

export function event(db: DB, type: string, subject: string, data: unknown = {}) {
  run(db, `INSERT INTO events(on_date,type,subject,data) VALUES(?,?,?,?)`, today(db), type, subject, JSON.stringify(data));
}
