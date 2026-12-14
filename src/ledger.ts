import { all, get, HttpError, run, type DB } from './db.ts';

export const ACC = {
  CASH: '1000 Cash',
  AR: '1100 Accounts Receivable',
  DEFERRED: '2100 Deferred Revenue',
  TAX: '2200 Sales Tax Payable',
  CREDIT: '2300 Customer Credit',
  REVENUE: '4000 Subscription Revenue',
  BAD_DEBT: '6100 Bad Debt Expense',
} as const;

const debitNormal = (account: string) => account.startsWith('1') || account.startsWith('6');

export type Leg = { account: string; debit?: number; credit?: number };

/** Posts a balanced journal entry. Negative amounts flip sides; zero legs are dropped. */
export function post(db: DB, on: string, memo: string, ref: string, legs: Leg[]) {
  const lines = new Map<string, number>(); // account -> net debit
  for (const l of legs) lines.set(l.account, (lines.get(l.account) ?? 0) + (l.debit ?? 0) - (l.credit ?? 0));
  const nonzero = [...lines].filter(([, v]) => v !== 0);
  const sum = nonzero.reduce((s, [, v]) => s + v, 0);
  if (sum !== 0) throw new Error(`unbalanced journal entry "${memo}": off by ${sum}`);
  if (nonzero.length === 0) return;
  if (get(db, `SELECT 1 FROM periods WHERE month=?`, on.slice(0, 7)))
    throw new HttpError(409, `accounting period ${on.slice(0, 7)} is closed`);
  const id = run(db, `INSERT INTO journal_entries(posted_on,memo,ref) VALUES(?,?,?)`, on, memo, ref);
  for (const [account, v] of nonzero)
    run(db, `INSERT INTO journal_lines(entry_id,account,debit,credit) VALUES(?,?,?,?)`, id, account, Math.max(v, 0), Math.max(-v, 0));
}

export function trialBalance(db: DB) {
  const rows = all(db, `SELECT account, SUM(debit) debit, SUM(credit) credit FROM journal_lines GROUP BY account ORDER BY account`);
  const accounts = rows.map((r) => ({
    account: r.account as string,
    debit: r.debit as number,
    credit: r.credit as number,
    balance: debitNormal(r.account) ? r.debit - r.credit : r.credit - r.debit,
  }));
  const totals = accounts.reduce((t, a) => ({ debit: t.debit + a.debit, credit: t.credit + a.credit }), { debit: 0, credit: 0 });
  return { accounts, totals, balanced: totals.debit === totals.credit };
}

export function balance(db: DB, account: string): number {
  return trialBalance(db).accounts.find((a) => a.account === account)?.balance ?? 0;
}
