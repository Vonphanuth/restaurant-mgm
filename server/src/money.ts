/** Pure money and pricing rules. All arithmetic is done in integer cents. */
export const cents = (usd: number) => Math.round(usd * 100 + (usd >= 0 ? 1e-7 : -1e-7));
export const usd = (c: number) => Math.round(c) / 100;
export const round2 = (n: number) => usd(cents(n));

/** Riel are rounded to the nearest 100: smaller notes are not practical at the till. */
export const toKhr = (amountUsd: number, rate: number) => Math.round((cents(amountUsd) * rate) / 10000) * 100;

/** Share an amount by weight so that the parts always add up exactly. */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const t = cents(total);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? usd(t) : 0));
  const raw = weights.map((w) => (t * w) / sum);
  const out = raw.map(Math.floor);
  let left = t - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - out[i]!, i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i]!++;
    left--;
  }
  return out.map(usd);
}

export interface BillInput {
  subtotal: number;
  discount: number;
  roomCharge: number;
  deliveryFee: number;
  serviceRate: number;
  vatRate: number;
}
/** Service charge applies to food after discount; VAT applies to everything the guest is charged. */
export function computeBill(b: BillInput) {
  const discount = Math.min(cents(b.discount), cents(b.subtotal));
  const net = cents(b.subtotal) - discount;
  const service = Math.round((net * b.serviceRate) / 100);
  const taxable = net + service + cents(b.roomCharge) + cents(b.deliveryFee);
  const vat = Math.round((taxable * b.vatRate) / 100);
  return { discount: usd(discount), service: usd(service), vat: usd(vat), total: usd(taxable + vat) };
}

export interface TenderInput {
  due: number;
  tip: number;
  currency: 'USD' | 'KHR';
  tendered: number;
  rate: number;
  isCash: boolean;
  change: 'Mixed' | 'KHR';
}
export interface TenderResult {
  applied: number;
  changeUsd: number;
  changeKhr: number;
}
/** Work out how much of a payment settles the invoice and what change to hand back. */
export function tender(p: TenderInput): TenderResult {
  const need = cents(p.due) + cents(p.tip);
  if (p.currency === 'KHR') {
    const needKhr = toKhr(usd(need), p.rate);
    if (p.tendered >= needKhr) {
      const over = Math.round(p.tendered - needKhr);
      if (over > 0 && !p.isCash) throw new Error('Card and mobile payments cannot exceed the amount due');
      return { applied: p.due, changeUsd: 0, changeKhr: over };
    }
    const got = Math.floor((p.tendered * 100) / p.rate);
    if (got <= cents(p.tip)) throw new Error('The payment must be larger than the tip');
    return { applied: usd(Math.min(got - cents(p.tip), cents(p.due))), changeUsd: 0, changeKhr: 0 };
  }
  const got = cents(p.tendered);
  if (got <= cents(p.tip)) throw new Error('The payment must be larger than the tip');
  if (got <= need) return { applied: usd(got - cents(p.tip)), changeUsd: 0, changeKhr: 0 };
  if (!p.isCash) throw new Error('Card and mobile payments cannot exceed the amount due');
  const over = got - need;
  // US coins do not circulate in Cambodia: whole dollars in USD, the rest in riel.
  const dollars = p.change === 'KHR' ? 0 : Math.floor(over / 100);
  return { applied: p.due, changeUsd: dollars, changeKhr: toKhr(usd(over - dollars * 100), p.rate) };
}

export interface PromoLine {
  menuItemId: number;
  categoryId: number;
  qty: number;
  unitPrice: number;
  alreadyDiscounted: boolean;
}
export interface Promo {
  id: number;
  name: string;
  type: string;
  value: number;
  coupon: string | null;
  minSpend: number;
  categoryId: number | null;
  menuItemId: number | null;
  method: string | null;
  stackable: boolean;
}
export interface Discount {
  promotionId: number | null;
  description: string;
  amount: number;
  method: string | null;
}

function promoAmount(p: Promo, lines: PromoLine[]): number {
  const eligible = lines.filter(
    (l) =>
      (p.stackable || !l.alreadyDiscounted) &&
      (p.categoryId === null || p.categoryId === l.categoryId) &&
      (p.menuItemId === null || p.menuItemId === l.menuItemId),
  );
  const base = eligible.reduce((s, l) => s + l.qty * cents(l.unitPrice), 0);
  if (p.type === 'Percentage') return Math.round((base * p.value) / 100);
  if (p.type === 'Amount') return Math.min(cents(p.value), base);
  if (p.type === 'Buy 1 Get 1') {
    const units = new Map<number, number[]>();
    for (const l of eligible) {
      const list = units.get(l.menuItemId) ?? [];
      for (let i = 0; i < l.qty; i++) list.push(cents(l.unitPrice));
      units.set(l.menuItemId, list);
    }
    let free = 0;
    for (const list of units.values()) {
      list.sort((a, b) => a - b); // the cheapest half is free
      free += list.slice(0, Math.floor(list.length / 2)).reduce((a, b) => a + b, 0);
    }
    return free;
  }
  return 0;
}

/** Promotions never stack unless configured: the guest gets the best single one plus any stackable ones. */
export function bestDiscounts(
  lines: PromoLine[],
  promos: Promo[],
  ctx: { coupon: string | null; method: string | null; tier: { name: string; pct: number } | null },
): Discount[] {
  const subtotal = lines.reduce((s, l) => s + l.qty * cents(l.unitPrice), 0);
  const single: Discount[] = [];
  const stack: Discount[] = [];
  for (const p of promos) {
    if (p.coupon !== null && p.coupon !== ctx.coupon) continue;
    if (p.method !== null && p.method !== ctx.method) continue;
    if (subtotal < cents(p.minSpend)) continue;
    const amount = promoAmount(p, lines);
    if (amount <= 0) continue;
    (p.stackable ? stack : single).push({
      promotionId: p.id,
      description: p.name,
      amount: usd(amount),
      method: p.method,
    });
  }
  if (ctx.tier && ctx.tier.pct > 0) {
    const base = lines.filter((l) => !l.alreadyDiscounted).reduce((s, l) => s + l.qty * cents(l.unitPrice), 0);
    const amount = Math.round((base * ctx.tier.pct) / 100);
    if (amount > 0)
      single.push({ promotionId: null, description: `${ctx.tier.name} member ${ctx.tier.pct}%`, amount: usd(amount), method: null });
  }
  single.sort((a, b) => b.amount - a.amount);
  const chosen = [...single.slice(0, 1), ...stack];
  let left = subtotal;
  return chosen
    .map((d) => {
      const amount = Math.min(cents(d.amount), left);
      left -= amount;
      return { ...d, amount: usd(amount) };
    })
    .filter((d) => d.amount > 0);
}

export interface PayInput {
  base: number;
  overtimeMinutes: number;
  lateMinutes: number;
  absentDays: number;
  nssf: boolean;
  rate: number;
  overtimeMultiplier: number;
  nssfEmployeePct: number;
  nssfEmployerPct: number;
  nssfMinKhr: number;
  nssfMaxKhr: number;
}
/** Based on a 26-day month and 8-hour day. */
export function computePay(p: PayInput) {
  const daily = p.base / 26;
  const hourly = daily / 8;
  const wageUsd = Math.min(Math.max(p.base * p.rate, p.nssfMinKhr), p.nssfMaxKhr) / p.rate;
  return {
    overtimeHours: round2(p.overtimeMinutes / 60),
    overtimePay: round2((p.overtimeMinutes / 60) * hourly * p.overtimeMultiplier),
    late: round2((p.lateMinutes / 60) * hourly),
    absence: round2(Math.min(p.absentDays * daily, p.base)),
    nssfEmployee: p.nssf ? round2((wageUsd * p.nssfEmployeePct) / 100) : 0,
    nssfEmployer: p.nssf ? round2((wageUsd * p.nssfEmployerPct) / 100) : 0,
  };
}
