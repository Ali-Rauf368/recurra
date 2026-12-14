import { all, get, today, type DB } from './db.ts';
import { addDays, addMonths, daysBetween } from './calc.ts';

const monthsFrom = (first: string, last: string) => {
  const out: string[] = [];
  for (let m = first; m <= last; m = addMonths(m + '-01', 1).slice(0, 7)) out.push(m);
  return out;
};

/** Monthly signup cohorts: MRR and logo retention by month since first payment. */
export function cohorts(db: DB) {
  const current = today(db).slice(0, 7);
  const mv = all(db, `SELECT customer_id c, substr(on_date,1,7) m, kind, delta FROM mrr_movements ORDER BY on_date, id`);
  if (!mv.length) return { months: [], rows: [] };
  const first = new Map<number, string>();
  for (const r of mv) if (r.kind === 'new' && !first.has(r.c)) first.set(r.c, r.m);
  const months = monthsFrom(mv[0].m, current);
  const idx = new Map(months.map((m, i) => [m, i]));

  // Running MRR per customer at each month end.
  const running = new Map<number, number[]>();
  for (const r of mv) {
    if (!running.has(r.c)) running.set(r.c, new Array(months.length).fill(0));
    running.get(r.c)![idx.get(r.m)!] += r.delta;
  }
  for (const arr of running.values()) for (let i = 1; i < arr.length; i++) arr[i] += arr[i - 1];

  const rows = [...new Set(first.values())].sort().map((cohort) => {
    const members = [...first].filter(([, m]) => m === cohort).map(([c]) => running.get(c)!);
    const start = idx.get(cohort)!;
    const mrr: number[] = [], logos: number[] = [];
    for (let i = start; i < months.length; i++) {
      mrr.push(members.reduce((s, a) => s + a[i], 0));
      logos.push(members.filter((a) => a[i] > 0).length);
    }
    const base = mrr[0] || 1;
    return { cohort, customers: members.length, startMrr: mrr[0], mrr, logos,
      revenueRetention: mrr.map((v) => v / base), logoRetention: logos.map((v) => v / (logos[0] || 1)) };
  });
  return { months, rows };
}

/** Explainable churn-risk score (0-100) for every customer with live subscriptions. */
export function churnRisk(db: DB) {
  const day = today(db);
  const d30 = addDays(day, -30), d60 = addDays(day, -60), d90 = addDays(day, -90);
  const customers = all(db, `SELECT c.id, c.name, c.created_on, c.card, SUM(s.mrr) mrr,
      MAX(s.status='past_due') past_due, MAX(s.cancel_at_period_end) cancelling
    FROM customers c JOIN subscriptions s ON s.customer_id=c.id AND s.status<>'canceled' GROUP BY c.id`);
  return customers.map((c) => {
    const factors: { label: string; points: number }[] = [];
    const add = (label: string, points: number) => points && factors.push({ label, points });
    if (c.cancelling) add('Cancellation scheduled', 50);
    if (c.past_due) add('Invoice currently past due', 30);
    const failed = get(db, `SELECT COUNT(*) v FROM payments p JOIN invoices i ON i.id=p.invoice_id
      WHERE i.customer_id=? AND p.status='failed' AND p.attempted_on>?`, c.id, d90)!.v;
    if (failed) add(`${failed} failed payment${failed > 1 ? 's' : ''} in 90 days`, Math.min(40, failed * 12));
    const mv = Object.fromEntries(all(db, `SELECT kind, COUNT(*) n FROM mrr_movements WHERE customer_id=? AND on_date>? GROUP BY kind`, c.id, d90).map((r) => [r.kind, r.n]));
    if (mv.contraction) add(`Downgraded ${mv.contraction}× in 90 days`, Math.min(30, mv.contraction * 15));
    if (mv.expansion) add(`Expanded ${mv.expansion}× in 90 days`, -Math.min(30, mv.expansion * 10));
    const usage = (from: string, to: string) => get(db, `SELECT COALESCE(SUM(u.quantity),0) v FROM usage_records u
      JOIN subscriptions s ON s.id=u.subscription_id WHERE s.customer_id=? AND u.recorded_on>? AND u.recorded_on<=?`, c.id, from, to)!.v as number;
    const recent = usage(d30, day), prior = usage(d60, d30);
    if (prior > 0 && recent < prior * 0.7) add(`Usage down ${Math.round((1 - recent / prior) * 100)}% vs prior 30 days`, 20);
    if (prior > 0 && recent > prior * 1.2) add(`Usage up ${Math.round((recent / prior - 1) * 100)}%`, -10);
    const tenure = daysBetween(c.created_on, day);
    if (tenure < 60) add('New customer (< 60 days)', 10);
    if (tenure > 270) add('Long tenure (9+ months)', -10);
    if (c.card === 'decline' || c.card === 'insufficient') add('Card on file is failing', 15);
    const score = Math.max(0, Math.min(100, 10 + factors.reduce((s, f) => s + f.points, 0)));
    const level = score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low';
    return { customer_id: c.id, name: c.name, mrr: c.mrr, score, level, factors };
  }).sort((a, b) => b.score - a.score || b.mrr - a.mrr);
}

/** 12-month MRR projection from trailing-90-day movement rates, with low/base/high scenarios. */
export function forecast(db: DB, horizon = 12) {
  const day = today(db);
  const mrr = get(db, `SELECT COALESCE(SUM(mrr),0) v FROM subscriptions WHERE status IN ('active','past_due')`)!.v as number;
  const mv = Object.fromEntries(all(db, `SELECT kind, SUM(delta) v FROM mrr_movements WHERE on_date>? GROUP BY kind`, addDays(day, -90)).map((r) => [r.kind, r.v as number]));
  const net90 = Object.values(mv).reduce((s, v) => s + v, 0);
  const avgMrr = Math.max(1, (mrr + (mrr - net90)) / 2);
  const assumptions = {
    newPerMonth: Math.round((mv.new ?? 0) / 3),
    expansionRate: (mv.expansion ?? 0) / 3 / avgMrr,
    lossRate: -((mv.contraction ?? 0) + (mv.churn ?? 0)) / 3 / avgMrr,
  };
  const project = (newF: number, lossF: number) => {
    const out: number[] = [];
    let m = mrr;
    for (let i = 0; i < horizon; i++) {
      m = m * (1 + assumptions.expansionRate - assumptions.lossRate * lossF) + assumptions.newPerMonth * newF;
      out.push(Math.round(m));
    }
    return out;
  };
  const months = Array.from({ length: horizon }, (_, i) => addMonths(day.slice(0, 7) + '-01', i + 1).slice(0, 7));
  return { today: day, mrr, months, assumptions, low: project(0.5, 1.5), base: project(1, 1), high: project(1.5, 0.5) };
}
