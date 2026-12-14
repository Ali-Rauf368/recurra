// Builds a realistic year of billing history by driving the real engine day by day.
import { all, run, setClock, TABLES, today, tx, type DB } from './db.ts';
import { advanceClock, cancelSubscription, changeSubscription, createCoupon, createCustomer, createPlan, createSubscription, recordUsage } from './billing.ts';
import { closePeriod } from './close.ts';
import { addMonths, mulberry32 } from './calc.ts';

const A = ['Bramble', 'Quayside', 'Halden', 'Copperleaf', 'Marlow', 'Tessellate', 'Orchard Row', 'Kestrel', 'Lumen', 'Saltmarsh',
  'Fernhill', 'Ironbark', 'Juniper', 'Larkspur', 'Mosaic', 'Northgate', 'Pebblebrook', 'Redwing', 'Silverline', 'Thistle', 'Umber', 'Wren'];
const B = ['Studio', 'Logistics', 'Bio', 'Dental', 'Legal', 'Games', 'Bakery', 'Robotics', 'Atelier', 'Analytics', 'Health', 'Labs', 'Freight', 'Media'];

export function resetDb(db: DB) {
  tx(db, () => { for (const t of TABLES) run(db, `DELETE FROM ${t}`); });
}

export function seed(db: DB, opts: { start?: string; until?: string; seed?: number } = {}) {
  const start = opts.start ?? '2026-01-01';
  const until = opts.until ?? new Date().toISOString().slice(0, 10);
  const rnd = mulberry32(opts.seed ?? 7);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  resetDb(db);

  const plans = tx(db, () => {
    setClock(db, start);
    return [
      createPlan(db, { code: 'starter', name: 'Starter', pricing_model: 'flat', interval_months: 1, unit_amount: 4900 }),
      createPlan(db, { code: 'team', name: 'Team', pricing_model: 'per_seat', interval_months: 1, unit_amount: 1500, trial_days: 14 }),
      createPlan(db, { code: 'business', name: 'Business', pricing_model: 'per_seat', interval_months: 1, unit_amount: 3200 }),
      createPlan(db, { code: 'team-annual', name: 'Team (annual)', pricing_model: 'per_seat', interval_months: 12, unit_amount: 15000 }),
      createPlan(db, { code: 'enterprise', name: 'Enterprise', pricing_model: 'flat', interval_months: 12, unit_amount: 1_800_000 }),
      createPlan(db, { code: 'api', name: 'API Metered', pricing_model: 'tiered_usage', interval_months: 1, unit_amount: 2000, usage_unit: 'k-requests',
        tiers: [{ up_to: 1000, unit_amount: 40 }, { up_to: 10000, unit_amount: 25 }, { up_to: null, unit_amount: 12 }] }),
    ] as any[];
  });
  const [starter, team, business, teamAnnual, enterprise, api] = plans;
  tx(db, () => {
    createCoupon(db, { code: 'LAUNCH20', kind: 'percent', value: 20, duration: 'repeating', duration_months: 3 });
    createCoupon(db, { code: 'NONPROFIT', kind: 'percent', value: 15, duration: 'forever', max_redemptions: 40 });
    createCoupon(db, { code: 'WELCOME50', kind: 'amount', value: 5000, duration: 'once' });
  });
  const coupons = ['LAUNCH20', 'NONPROFIT', 'WELCOME50'];
  const used = new Set<string>();

  const signUp = (card?: string, forced?: any) => tx(db, () => {
    let name = '';
    do name = `${pick(A)} ${pick(B)}`; while (used.has(name));
    used.add(name);
    const c: any = createCustomer(db, {
      name, email: `billing@${name.toLowerCase().replace(/[^a-z]+/g, '-')}.example`,
      card: card ?? (rnd() < 0.06 ? 'decline' : rnd() < 0.12 ? 'flaky' : 'ok'),
      tax_rate_bp: pick([0, 0, 725, 825, 1900, 2000]),
    });
    const r = rnd();
    const p = forced ?? (r < 0.25 ? starter : r < 0.5 ? team : r < 0.68 ? business : r < 0.8 ? api : r < 0.94 ? teamAnnual : enterprise);
    const coupon = forced ? undefined : rnd() < 0.3 ? pick(coupons) : undefined;
    createSubscription(db, { customer_id: c.id, plan_id: p.id, quantity: 2 + Math.floor(rnd() * 20), coupon });
  });

  for (let i = 0; i < 14; i++) signUp(i === 3 ? 'flaky' : i === 9 ? 'decline' : 'ok');

  while (today(db) < until) {
    tx(db, () => {
      const live = all(db, `SELECT s.*, p.pricing_model pm, p.code FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.status<>'canceled'`);
      for (const s of live) {
        if (s.pm === 'tiered_usage') recordUsage(db, s.id, { quantity: 20 + Math.floor(rnd() * 120 * (1 + s.id / 10)) });
        if (s.status !== 'active' || s.cancel_at_period_end) continue;
        const r = rnd();
        if (s.pm === 'per_seat' && r < 0.012) changeSubscription(db, s.id, { quantity: s.quantity + 1 + Math.floor(rnd() * 6) });
        else if (s.pm === 'per_seat' && r < 0.016 && s.quantity > 2) changeSubscription(db, s.id, { quantity: s.quantity - 1 });
        else if (s.code === 'team' && r < 0.019) changeSubscription(db, s.id, { plan_id: business.id });
        else if (s.code === 'starter' && r < 0.018) changeSubscription(db, s.id, { plan_id: business.id, quantity: 3 });
        else if (r > 0.9965) cancelSubscription(db, s.id, { at_period_end: true });
      }
    });
    if (rnd() < 0.16) signUp();
    // Leave a few invoices mid-dunning at the end of the history.
    const left = Math.round((Date.parse(until) - Date.parse(today(db))) / 86_400_000);
    if (left === 9) signUp('insufficient', business);
    if (left === 5) signUp('decline', starter);
    advanceClock(db, 1);
    // Month-end close a few days into the next month, as a finance team would.
    if (today(db).slice(8) === '05') tx(db, () => closePeriod(db, addMonths(today(db), -1).slice(0, 7)));
  }
  return { today: today(db), plans: plans.length };
}
