import { describe, expect, it } from 'vitest';
import { crc16, khqrPayload } from './khqr.js';
import { allocate, bestDiscounts, computeBill, computePay, tender, toKhr, type Promo } from './money.js';

describe('billing', () => {
  it('applies service charge after discount and VAT on top', () => {
    expect(computeBill({ subtotal: 100, discount: 10, roomCharge: 0, deliveryFee: 0, serviceRate: 10, vatRate: 10 })).toEqual({ discount: 10, service: 9, vat: 9.9, total: 108.9 });
  });
  it('splits amounts without losing a cent', () => {
    expect(allocate(10, [1, 1, 1])).toEqual([3.34, 3.33, 3.33]);
    const parts = allocate(33.37, [7.5, 12.25, 3.1]);
    expect(Math.round(parts.reduce((a, b) => a + b, 0) * 100)).toBe(3337);
  });
  it('rounds riel to the nearest 100', () => expect(toKhr(1.23, 4100)).toBe(5000));
});

describe('change', () => {
  const base = { tip: 0, rate: 4100, isCash: true, change: 'Mixed' as const };
  it('gives whole dollars plus riel', () => expect(tender({ ...base, due: 7.35, currency: 'USD', tendered: 20 })).toEqual({ applied: 7.35, changeUsd: 12, changeKhr: 2700 }));
  it('gives riel only when asked', () => expect(tender({ ...base, due: 8, currency: 'USD', tendered: 10, change: 'KHR' })).toEqual({ applied: 8, changeUsd: 0, changeKhr: 8200 }));
  it('accepts riel and returns riel', () => expect(tender({ ...base, due: 7.35, currency: 'KHR', tendered: 40000 })).toEqual({ applied: 7.35, changeUsd: 0, changeKhr: 9900 }));
  it('takes a partial payment', () => expect(tender({ ...base, due: 20, currency: 'USD', tendered: 5 }).applied).toBe(5));
  it('keeps the tip apart from the bill', () => expect(tender({ ...base, due: 8, tip: 1, currency: 'USD', tendered: 10 })).toEqual({ applied: 8, changeUsd: 1, changeKhr: 0 }));
  it('refuses overpaying by card', () => expect(() => tender({ ...base, isCash: false, due: 8, currency: 'USD', tendered: 9 })).toThrow());
});

describe('promotions', () => {
  const promo = (p: Partial<Promo>): Promo => ({ id: 1, name: 'P', type: 'Percentage', value: 10, coupon: null, minSpend: 0, categoryId: null, menuItemId: null, method: null, stackable: false, ...p });
  const line = { menuItemId: 1, categoryId: 1, qty: 2, unitPrice: 10, alreadyDiscounted: false };
  const ctx = { coupon: null, method: null, tier: null };
  it('never stacks: the best single offer wins', () => {
    const d = bestDiscounts([line], [promo({}), promo({ id: 2, type: 'Amount', value: 5 })], { ...ctx, tier: { name: 'Gold', pct: 5 } });
    expect(d.map((x) => x.amount)).toEqual([5]);
  });
  it('adds stackable offers', () => expect(bestDiscounts([line], [promo({}), promo({ id: 2, stackable: true })], ctx)).toHaveLength(2));
  it('does not discount Happy Hour lines twice', () => expect(bestDiscounts([{ ...line, alreadyDiscounted: true }], [promo({})], ctx)).toEqual([]));
  it('buy 1 get 1 makes the cheapest half free', () => {
    const d = bestDiscounts([{ ...line, qty: 1 }, { ...line, qty: 2, unitPrice: 8 }], [promo({ type: 'Buy 1 Get 1' })], ctx);
    expect(d[0]!.amount).toBe(8);
  });
  it('checks coupon, payment method and minimum spend', () => {
    expect(bestDiscounts([line], [promo({ coupon: 'X' })], ctx)).toEqual([]);
    expect(bestDiscounts([line], [promo({ method: 'ABA Pay' })], { ...ctx, method: 'Cash' })).toEqual([]);
    expect(bestDiscounts([line], [promo({ minSpend: 21 })], ctx)).toEqual([]);
  });
});

it('calculates payroll with the NSSF wage ceiling', () => {
  const p = computePay({ base: 416, overtimeMinutes: 120, lateMinutes: 30, absentDays: 1, nssf: true, rate: 4000, overtimeMultiplier: 1.5, nssfEmployeePct: 2, nssfEmployerPct: 5.4, nssfMinKhr: 400000, nssfMaxKhr: 1200000 });
  expect(p).toEqual({ overtimeHours: 2, overtimePay: 6, late: 1, absence: 16, nssfEmployee: 6, nssfEmployer: 16.2 });
});

it('builds a KHQR payload with a valid checksum', () => {
  expect(crc16('123456789')).toBe('29B1');
  const q = khqrPayload({ accountId: 'demo@bank', merchantName: 'Restaurant MGM', city: 'Phnom Penh', currency: 'KHR', amount: 41000, billNo: 'INV000001', now: 1 });
  expect(q).toContain('5303116540541000');
  expect(crc16(q.slice(0, -4))).toBe(q.slice(-4));
});
