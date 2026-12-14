// Pure date and money helpers. Money is always integer cents; dates are 'YYYY-MM-DD' (UTC).

const DAY_MS = 86_400_000;

export const toDay = (s: string) => Math.round(Date.parse(s + 'T00:00:00Z') / DAY_MS);
export const fromDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const addDays = (s: string, n: number) => fromDay(toDay(s) + n);
export const daysBetween = (a: string, b: string) => toDay(b) - toDay(a);
export const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/** Adds months, pinning to anchorDay and clamping to month length (Jan 31 + 1 → Feb 28). */
export function addMonths(s: string, n: number, anchorDay?: number): string {
  const [y, m, d] = s.split('-').map(Number);
  const t = m - 1 + n;
  const ny = y + Math.floor(t / 12);
  const nm = ((t % 12) + 12) % 12;
  const day = Math.min(anchorDay ?? d, daysInMonth(ny, nm));
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
export const endOfMonth = (s: string) => {
  const [y, m] = s.split('-').map(Number);
  return `${s.slice(0, 7)}-${String(daysInMonth(y, m - 1)).padStart(2, '0')}`;
};

/** Round half away from zero, so credits and charges round symmetrically. */
export const roundHalfAway = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
export const prorate = (amount: number, num: number, den: number) => (den <= 0 ? amount : roundHalfAway((amount * num) / den));
export const taxOf = (subtotal: number, bp: number) => roundHalfAway((subtotal * bp) / 10_000);

export type Tier = { up_to: number | null; unit_amount: number; flat_amount?: number };

/** Graduated tier pricing: each unit is priced by the tier it falls into. */
export function rateTiered(qty: number, tiers: Tier[]) {
  let prev = 0;
  let amount = 0;
  const breakdown: { from: number; to: number; units: number; amount: number }[] = [];
  for (const t of tiers) {
    if (qty <= prev) break;
    const cap = t.up_to ?? Infinity;
    const units = Math.min(qty, cap) - prev;
    const a = units * t.unit_amount + (t.flat_amount ?? 0);
    breakdown.push({ from: prev + 1, to: prev + units, units, amount: a });
    amount += a;
    prev = cap;
  }
  return { amount, breakdown };
}

export function validateTiers(tiers: Tier[]) {
  if (!Array.isArray(tiers) || tiers.length === 0) throw new Error('tiers required');
  let prev = 0;
  tiers.forEach((t, i) => {
    const last = i === tiers.length - 1;
    if (last ? t.up_to !== null : !(Number.isInteger(t.up_to) && (t.up_to as number) > prev))
      throw new Error('tiers must ascend and the last tier must have up_to = null');
    if (!Number.isInteger(t.unit_amount) || t.unit_amount < 0) throw new Error('tier unit_amount must be a non-negative integer');
    prev = t.up_to ?? prev;
  });
}

export function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
