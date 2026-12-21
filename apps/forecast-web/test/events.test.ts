import { describe, expect, it } from 'vitest';
import { run } from '../src/forecast';
import type { EventSpec } from '../src/events';
import type { Raw } from '../src/read';

// Synthetic shop: 3 models, 240 days. Promotions every 30 days triple sales for 3 days;
// model B was out of stock for 14 days. All values are made up.
const START = Date.UTC(2026, 0, 1);
const iso = (d: number) => new Date(START + d * 86_400_000).toISOString().slice(0, 10);
const dmy = (d: number) => { const s = iso(d); return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`; };
const N = 240;
const promoStarts = [20, 50, 80, 110, 140, 170, 200, 230];
const isPromo = (d: number) => promoStarts.some((p) => d >= p && d < p + 3);
const stockout = [215, 228]; // inclusive, model B only

function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function poisson(r: () => number, mu: number) {
  let k = 0, p = 1;
  const l = Math.exp(-mu);
  do { k++; p *= r(); } while (p > l);
  return k - 1;
}
function makeRows(): Raw[][] {
  const r = rng(7);
  const rows: Raw[][] = [['date', 'order_id', 'sku', 'name', 'quantity', 'amount']];
  let o = 0;
  const base: Record<string, number> = { A: 6, B: 4, C: 2 };
  for (let d = 0; d < N; d++) {
    for (const m of ['A', 'B', 'C']) {
      let mu = base[m] * (1 + 0.15 * Math.sin((2 * Math.PI * d) / 7));
      if (isPromo(d)) mu *= 3;
      if (m === 'B' && d >= stockout[0] && d <= stockout[1]) mu = 0;
      const q = poisson(r, mu);
      if (q > 0) rows.push([`${dmy(d)} 10:00:00`, `O${o++}`, `${m}-M`, `Mẫu ${m} - M`, q, 100000 * q]);
    }
  }
  return rows;
}
const rows = makeRows();
const pastEvents: EventSpec[] = [
  ...promoStarts.filter((p) => p + 2 < N).map((p): EventSpec => ({ type: 'promo', from: iso(p), to: iso(p + 2), name: `Sale ${p}` })),
  { type: 'stockout', from: iso(stockout[0]), to: iso(stockout[1]), keys: ['B'] },
];

describe('event calendar', () => {
  it('learns the promotion effect and lowers the backtest error', () => {
    for (const horizon of [7, 30]) {
      const r = run(rows, { horizon, events: pastEvents });
      const ev = r.events!;
      expect(ev).toBeTruthy();
      const promo = ev.types.find((t) => t.type === 'promo')!;
      expect(promo.ratio!).toBeGreaterThan(2.4);
      expect(promo.ratio!).toBeLessThan(3.6);
      expect(ev.scoreWith!.weeklyWape).toBeLessThan(ev.scoreWithout!.weeklyWape);
    }
  });

  it('applies upcoming events to the forecast window', () => {
    const plain = run(rows, { horizon: 14 });
    const s = plain.forecastDates[3], e = plain.forecastDates[5];
    const r = run(rows, { horizon: 14, events: [...pastEvents, { type: 'promo', from: s, to: e }, { type: 'stockout', from: plain.forecastDates[7], to: plain.forecastDates[13], keys: ['C'] }] });
    const A = r.series.find((x) => x.key === 'A')!, C = r.series.find((x) => x.key === 'C')!;
    // promo days are about 3x the day before
    expect(A.forecast[4] / A.forecast[2]).toBeGreaterThan(2);
    // stock-out for C: nothing forecast in the second week, A unaffected
    expect(C.forecast.slice(7).every((v) => v === 0)).toBe(true);
    expect(A.forecast[10]).toBeGreaterThan(0);
    const up = r.events!.items.find((i) => i.futureDays > 0 && i.type === 'promo')!;
    expect(up.source).toBe('learned');
    expect(up.multiplier!).toBeGreaterThan(2.4);
  });

  it('uses the expected % the user typed, and warns when nothing can be learned', () => {
    const plain = run(rows, { horizon: 7 });
    const d = plain.forecastDates[2];
    const withPct = run(rows, { horizon: 7, events: [{ type: 'holiday', from: d, to: d, effect: -0.5 }] });
    const A0 = plain.series.find((x) => x.key === 'A')!, A1 = withPct.series.find((x) => x.key === 'A')!;
    expect(A1.forecast[2] / A0.forecast[2]).toBeCloseTo(0.5, 2);
    const noInfo = run(rows, { horizon: 7, events: [{ type: 'arrival', from: d, to: d }] });
    expect(noInfo.events!.warnings.join(' ')).toMatch(/chưa có đợt hàng mới về/);
    expect(noInfo.totals.forecastTotal).toBeCloseTo(plain.totals.forecastTotal, 5);
  });

  it('works at colour/size level and keeps SKUs summing to the model', () => {
    const r = run(rows, { horizon: 7, level: 'sku', events: pastEvents });
    expect(r.events!.scoreWith).toBeTruthy();
    const sum = r.series.reduce((n, x) => n + x.forecastTotal, 0);
    expect(sum).toBeCloseTo(r.totals.forecastTotal, 0);
  });

  it('rejects bad events', () => {
    expect(() => run(rows, { events: [{ type: 'promo', from: iso(10), to: iso(5) }] })).toThrow(/ngày kết thúc/);
    expect(() => run(rows, { events: [{ type: 'promo', from: iso(10), to: iso(12), effect: 50 }] })).toThrow(/-100% đến \+1000%/);
    expect(() => run(rows, { events: [{ type: 'promo', from: iso(10), to: iso(12), keys: ['A;drop'] }] })).toThrow(/mã mẫu/);
  });
});
