import { all, get, today, type DB } from './db.ts';
import { ACC, trialBalance } from './ledger.ts';
import { waterfall } from './revrec.ts';
import { addDays, addMonths, daysBetween } from './calc.ts';

export function overview(db: DB) {
  const day = today(db);
  const live = `status IN ('active','past_due')`;
  const mrr = get(db, `SELECT COALESCE(SUM(mrr),0) v FROM subscriptions WHERE ${live}`)!.v as number;
  const payingCustomers = get(db, `SELECT COUNT(DISTINCT customer_id) v FROM subscriptions WHERE ${live} AND mrr>0`)!.v as number;
  const trialing = get(db, `SELECT COUNT(*) v FROM subscriptions WHERE status='trialing'`)!.v as number;
  const pastDue = get(db, `SELECT COUNT(*) v FROM subscriptions WHERE status='past_due'`)!.v as number;

  const tb = trialBalance(db);
  const bal = (a: string) => tb.accounts.find((x) => x.account === a)?.balance ?? 0;

  // Trailing 30 days: gross MRR churn and net revenue retention (excluding new business).
  const since = addDays(day, -30);
  const mv = Object.fromEntries(all(db, `SELECT kind, SUM(delta) v FROM mrr_movements WHERE on_date>? GROUP BY kind`, since).map((r) => [r.kind, r.v]));
  const startMrr = mrr - ((mv.new ?? 0) + (mv.expansion ?? 0) + (mv.contraction ?? 0) + (mv.churn ?? 0));
  const grossChurn30 = startMrr > 0 ? -((mv.churn ?? 0) + (mv.contraction ?? 0)) / startMrr : 0;
  const nrr30 = startMrr > 0 ? (startMrr + (mv.expansion ?? 0) + (mv.contraction ?? 0) + (mv.churn ?? 0)) / startMrr : 1;

  const aging = { current: 0, d1_30: 0, d31_60: 0, d60_plus: 0 };
  for (const inv of all(db, `SELECT due_on, amount_due-amount_paid o FROM invoices WHERE status='open'`)) {
    const dpd = daysBetween(inv.due_on, day);
    const k = dpd <= 0 ? 'current' : dpd <= 30 ? 'd1_30' : dpd <= 60 ? 'd31_60' : 'd60_plus';
    aging[k] += inv.o;
  }

  const months: string[] = [];
  for (let i = 11; i >= 0; i--) months.push(addMonths(day.slice(0, 7) + '-01', -i).slice(0, 7));
  const byMonth = (sql: string) => {
    const m = new Map(all(db, sql).map((r) => [r.m, r.v as number]));
    return months.map((k) => m.get(k) ?? 0);
  };
  const movementRows = all(db, `SELECT substr(on_date,1,7) m, kind, SUM(delta) v FROM mrr_movements GROUP BY m, kind`);
  const movements = months.map((m) => {
    const o: Record<string, any> = { month: m, new: 0, expansion: 0, contraction: 0, churn: 0 };
    for (const r of movementRows) if (r.m === m) o[r.kind] = r.v;
    return o;
  });
  // MRR at each month end = sum of all movements up to and including that month.
  const mrrSeries = months.map((m) => get(db, `SELECT COALESCE(SUM(delta),0) v FROM mrr_movements WHERE substr(on_date,1,7)<=?`, m)!.v as number);

  return {
    today: day,
    mrr, arr: mrr * 12, payingCustomers, trialing, pastDue,
    arpa: payingCustomers ? Math.round(mrr / payingCustomers) : 0,
    grossChurn30, nrr30,
    cash: bal(ACC.CASH), receivables: bal(ACC.AR), deferred: bal(ACC.DEFERRED), customerCredit: bal(ACC.CREDIT),
    aging,
    months, movements, mrrSeries,
    revenue: byMonth(`SELECT substr(e.posted_on,1,7) m, SUM(l.credit-l.debit) v FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE l.account='${ACC.REVENUE}' GROUP BY m`),
    billings: byMonth(`SELECT substr(issued_on,1,7) m, SUM(subtotal) v FROM invoices GROUP BY m`),
    collections: byMonth(`SELECT substr(attempted_on,1,7) m, SUM(amount) v FROM payments WHERE status='succeeded' GROUP BY m`),
    waterfall: waterfall(db, day, 12),
    planMix: all(db, `SELECT p.name, COUNT(*) subs, SUM(s.mrr) mrr FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.${live} GROUP BY p.id ORDER BY mrr DESC`),
  };
}

/** Accounting invariants: the subledgers must agree with the general ledger. */
export function reconcile(db: DB) {
  const tb = trialBalance(db);
  const bal = (a: string) => tb.accounts.find((x) => x.account === a)?.balance ?? 0;
  const checks = [
    { name: 'Trial balance debits = credits', ledger: tb.totals.debit, subledger: tb.totals.credit },
    { name: 'Deferred revenue = unearned schedules', ledger: bal(ACC.DEFERRED),
      subledger: get(db, `SELECT COALESCE(SUM(total-recognized-released),0) v FROM revenue_schedules`)!.v },
    { name: 'Receivables = open invoices', ledger: bal(ACC.AR),
      subledger: get(db, `SELECT COALESCE(SUM(amount_due-amount_paid),0) v FROM invoices WHERE status='open'`)!.v },
    { name: 'Customer credit = credit balances', ledger: bal(ACC.CREDIT),
      subledger: get(db, `SELECT COALESCE(SUM(credit_balance),0) v FROM customers`)!.v },
    { name: 'Cash = successful payments', ledger: bal(ACC.CASH),
      subledger: get(db, `SELECT COALESCE(SUM(amount),0) v FROM payments WHERE status='succeeded'`)!.v },
    { name: 'MRR = sum of movements', ledger: get(db, `SELECT COALESCE(SUM(mrr),0) v FROM subscriptions WHERE status<>'canceled'`)!.v,
      subledger: get(db, `SELECT COALESCE(SUM(delta),0) v FROM mrr_movements`)!.v },
  ].map((c) => ({ ...c, ok: c.ledger === c.subledger }));
  return { ok: checks.every((c) => c.ok), checks };
}
