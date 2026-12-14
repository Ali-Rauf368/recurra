// Ratable revenue recognition (ASC 606 style): each invoice line's amount is earned evenly
// across its service period [start_on, end_on). Recognition is cumulative, so rounding never drifts.
import { all, run, type DB } from './db.ts';
import { ACC, post } from './ledger.ts';
import { addDays, endOfMonth, prorate, toDay } from './calc.ts';

type Sched = { total: number; start_on: string; end_on: string };

/** Amount that should be recognized by the end of `day`. */
export function earnedThrough(s: Sched, day: string): number {
  const days = toDay(s.end_on) - toDay(s.start_on);
  const elapsed = Math.min(Math.max(toDay(day) - toDay(s.start_on) + 1, 0), days);
  return prorate(s.total, elapsed, days);
}

export function recognize(db: DB, day: string) {
  const open = all(db, `SELECT * FROM revenue_schedules WHERE recognized + released <> total`);
  let sum = 0;
  for (const s of open) {
    const delta = earnedThrough(s as Sched, day) - s.recognized;
    if (delta === 0) continue;
    run(db, `UPDATE revenue_schedules SET recognized = recognized + ? WHERE id = ?`, delta, s.id);
    sum += delta;
  }
  post(db, day, 'Daily revenue recognition', `revrec:${day}`, [
    { account: ACC.DEFERRED, debit: sum },
    { account: ACC.REVENUE, credit: sum },
  ]);
}

/** Deferred revenue that will be recognized in each of the next `months` calendar months. */
export function waterfall(db: DB, fromDay: string, months = 12) {
  const open = all(db, `SELECT * FROM revenue_schedules WHERE recognized + released <> total`) as (Sched & { recognized: number })[];
  const out: { month: string; amount: number }[] = [];
  let prevEnd = fromDay;
  for (let i = 0; i < months; i++) {
    const end = endOfMonth(i === 0 ? fromDay : addDays(prevEnd, 1));
    let amount = 0;
    for (const s of open) amount += earnedThrough(s, end) - (i === 0 ? s.recognized : earnedThrough(s, prevEnd));
    out.push({ month: end.slice(0, 7), amount });
    prevEnd = end;
  }
  return out;
}
