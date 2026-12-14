// Month-end close: reconcile, snapshot the books, and lock the period against further postings.
import { all, event, get, HttpError, run, today, type DB } from './db.ts';
import { ACC } from './ledger.ts';
import { reconcile } from './metrics.ts';
import { addMonths, endOfMonth } from './calc.ts';

export function listPeriods(db: DB) {
  const first = get(db, `SELECT MIN(substr(posted_on,1,7)) m FROM journal_entries`)?.m as string | null;
  const current = today(db).slice(0, 7);
  const closed = new Map(all(db, `SELECT * FROM periods`).map((p) => [p.month, p]));
  const out = [];
  for (let m = first ?? current; m <= current; m = addMonths(m + '-01', 1).slice(0, 7)) {
    const p = closed.get(m);
    out.push({ month: m, status: p ? 'closed' : m === current ? 'current' : 'open', closed_on: p?.closed_on ?? null,
      snapshot: p ? JSON.parse(p.snapshot) : null });
  }
  return out.reverse();
}

export function closePeriod(db: DB, month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'month must be YYYY-MM');
  const end = endOfMonth(month + '-01');
  if (end >= today(db)) throw new HttpError(409, `cannot close ${month} until it has ended`);
  if (get(db, `SELECT 1 FROM periods WHERE month=?`, month)) throw new HttpError(409, `${month} is already closed`);
  const earlierOpen = listPeriods(db).filter((p) => p.month < month && p.status !== 'closed');
  if (earlierOpen.length) throw new HttpError(409, `close earlier periods first: ${earlierOpen.map((p) => p.month).reverse().join(', ')}`);
  const rec = reconcile(db);
  if (!rec.ok) throw new HttpError(409, `reconciliation failing: ${rec.checks.filter((c) => !c.ok).map((c) => c.name).join('; ')}`);

  const balances = all(db, `SELECT account, SUM(debit)-SUM(credit) net FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
    WHERE e.posted_on<=? GROUP BY account ORDER BY account`, end)
    .map((r) => ({ account: r.account, balance: /^[16]/.test(r.account) ? r.net : -r.net }));
  const activity = (account: string) => get(db, `SELECT COALESCE(SUM(credit-debit),0) v FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
    WHERE l.account=? AND substr(e.posted_on,1,7)=?`, account, month)!.v as number;
  const snapshot = {
    balances,
    revenue: activity(ACC.REVENUE),
    badDebt: -activity(ACC.BAD_DEBT),
    billings: get(db, `SELECT COALESCE(SUM(subtotal),0) v FROM invoices WHERE substr(issued_on,1,7)=?`, month)!.v,
    collections: get(db, `SELECT COALESCE(SUM(amount),0) v FROM payments WHERE status='succeeded' AND substr(attempted_on,1,7)=?`, month)!.v,
    endingMrr: get(db, `SELECT COALESCE(SUM(delta),0) v FROM mrr_movements WHERE on_date<=?`, end)!.v,
    entries: get(db, `SELECT COUNT(*) v FROM journal_entries WHERE substr(posted_on,1,7)=?`, month)!.v,
  };
  run(db, `INSERT INTO periods(month,closed_on,snapshot) VALUES(?,?,?)`, month, today(db), JSON.stringify(snapshot));
  event(db, 'period.closed', `period:${month}`, { revenue: snapshot.revenue });
  return { month, status: 'closed', snapshot };
}
