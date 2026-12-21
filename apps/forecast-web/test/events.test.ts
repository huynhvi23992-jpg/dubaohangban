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

  it('accepts season and market-trend events with an expected %', () => {
    const plain = run(rows, { horizon: 7 });
    const [d0, , , d3] = plain.forecastDates;
    const r = run(rows, { horizon: 7, events: [
      { type: 'season', name: 'Mùa lạnh', from: d0, to: plain.forecastDates[6], keys: ['A'], effect: 0.3 },
      { type: 'trend', name: 'Mẫu B đang giảm', from: d3, to: plain.forecastDates[6], keys: ['B'], effect: -0.2 },
    ] });
    const A0 = plain.series.find((x) => x.key === 'A')!, A1 = r.series.find((x) => x.key === 'A')!;
    const B0 = plain.series.find((x) => x.key === 'B')!, B1 = r.series.find((x) => x.key === 'B')!;
    expect(A1.forecast[0] / A0.forecast[0]).toBeCloseTo(1.3, 2);
    expect(B1.forecast[3] / B0.forecast[3]).toBeCloseTo(0.8, 2);
    expect(B1.forecast[0]).toBeCloseTo(B0.forecast[0], 5);
    expect(r.events!.items.map((i) => i.label)).toEqual(['Theo mùa', 'Xu thế thị trường']);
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

// Model D sells two colours equally; colour X has been out of stock since day 200 (until the end of the data).
function makeColourRows(): Raw[][] {
  const r = rng(11);
  const rows: Raw[][] = [['date', 'order_id', 'sku', 'name', 'quantity', 'amount']];
  let o = 0;
  for (let d = 0; d < N; d++)
    for (const c of ['X', 'Y']) {
      const mu = c === 'X' && d >= 200 ? 0 : 4 * (1 + 0.15 * Math.sin((2 * Math.PI * d) / 7));
      const q = poisson(r, mu);
      if (q > 0) rows.push([`${dmy(d)} 10:00:00`, `O${o++}`, `D-${c}-M`, `Mẫu D - ${c} - M`, q, 100000 * q]);
    }
  return rows;
}

describe('colour/size events', () => {
  const rows = makeColourRows();
  const plain = run(rows, { horizon: 7, level: 'sku' });
  const end = plain.dataEnd;
  const later = plain.forecastDates[6];
  const sum = (r: ReturnType<typeof run>, k: string) => r.series.filter((x) => x.key.startsWith(k)).reduce((n, x) => n + x.forecastTotal, 0);

  it('restocked colour: the model forecast gets the lost sales back, the colour forecasts again', () => {
    const r = run(rows, { horizon: 7, level: 'sku', events: [{ type: 'stockout', from: iso(200), to: end, keys: ['D-X'] }] });
    expect(sum(r, 'D-X')).toBeGreaterThan(20); // ~4/day restored
    expect(sum(plain, 'D-X')).toBeLessThan(6); // only the small prior share
    const m = run(rows, { horizon: 7, level: 'model', events: [{ type: 'stockout', from: iso(200), to: end, keys: ['D-X'] }] });
    expect(m.totals.forecastTotal).toBeGreaterThan(plain.totals.forecastTotal * 1.6);
    expect(m.events!.items[0].matched).toBe(1);
  });

  it('colour still out: only that colour goes to zero and the backtest improves', () => {
    const ev = [{ type: 'stockout' as const, from: iso(200), to: later, keys: ['D-X'] }];
    for (const level of ['sku', 'model'] as const) {
      const r = run(rows, { horizon: 7, level, events: ev });
      if (level === 'sku') {
        expect(sum(r, 'D-X')).toBe(0);
        expect(sum(r, 'D-Y')).toBeGreaterThan(20);
      }
      // about half of the restored model level
      const full = run(rows, { horizon: 7, level, events: [{ type: 'stockout', from: iso(200), to: end, keys: ['D-X'] }] });
      expect(r.totals.forecastTotal / full.totals.forecastTotal).toBeGreaterThan(0.35);
      expect(r.totals.forecastTotal / full.totals.forecastTotal).toBeLessThan(0.65);
      expect(r.events!.scoreWith!.weeklyWape).toBeLessThanOrEqual(r.events!.scoreWithout!.weeklyWape + 1e-9);
    }
  });

  it('warns about unknown colour codes and splits mixed lists', () => {
    const r = run(rows, { horizon: 7, events: [{ type: 'stockout', from: iso(200), to: end, keys: ['D', 'D-Z'] }] });
    expect(r.events!.items).toHaveLength(2);
    expect(r.events!.warnings.join(' ')).toMatch(/D-Z/);
  });
});

describe('seasons learned per product and season name', () => {
  // Made-up shop over 420 days: kaki (K) sells less in the hot season and more in the cold one;
  // polo (P) does the opposite. The forecast window is next year's hot season.
  const D = 420;
  const hot = [100, 190], cold = [280, 370];
  const effect: Record<string, { hot: number; cold: number }> = { K: { hot: 0.6, cold: 1.2 }, P: { hot: 1.3, cold: 0.8 } };
  const r = rng(11);
  const rows: Raw[][] = [['date', 'order_id', 'sku', 'name', 'quantity', 'amount']];
  let o = 0;
  for (let d = 0; d < D; d++)
    for (const m of ['K', 'P']) {
      let mu = 8;
      if (d >= hot[0] && d <= hot[1]) mu *= effect[m].hot;
      if (d >= cold[0] && d <= cold[1]) mu *= effect[m].cold;
      const q = poisson(r, mu);
      if (q > 0) rows.push([`${dmy(d)} 10:00:00`, `O${o++}`, `${m}-M`, `Mẫu ${m} - M`, q, 100000 * q]);
    }
  const past: EventSpec[] = [
    { type: 'season', name: 'Mùa nóng', from: iso(hot[0]), to: iso(hot[1]) },
    { type: 'season', name: 'Mùa lạnh', from: iso(cold[0]), to: iso(cold[1]) },
  ];

  it('gives each product its own multiplier and does not mix hot with cold', () => {
    const plain = run(rows, { horizon: 30 });
    const f = plain.forecastDates;
    const res = run(rows, { horizon: 30, events: [...past, { type: 'season', name: ' mùa  NÓNG ', from: f[0], to: f[29] }] });
    const item = res.events!.items[2];
    const by = Object.fromEntries(item.byProduct!.map((b) => [b.key, b]));
    expect(by.K.multiplier).toBeGreaterThan(0.5);
    expect(by.K.multiplier).toBeLessThan(0.7);
    expect(by.P.multiplier).toBeGreaterThan(1.2);
    expect(by.P.multiplier).toBeLessThan(1.4);
    expect(by.K.source).toBe('own');
    for (const [k, m] of [['K', by.K.multiplier], ['P', by.P.multiplier]] as const) {
      const a = plain.series.find((x) => x.key === k)!, b = res.series.find((x) => x.key === k)!;
      expect(b.forecastTotal / a.forecastTotal).toBeGreaterThan(m - 0.15);
      expect(b.forecastTotal / a.forecastTotal).toBeLessThan(m + 0.15);
    }
    expect(res.events!.types.some((t) => t.type === 'season')).toBe(false);
  });

  it('warns when that season was never recorded', () => {
    const f = run(rows, { horizon: 7 }).forecastDates;
    const res = run(rows, { horizon: 7, events: [...past, { type: 'season', name: 'Mùa mưa', from: f[0], to: f[6] }] });
    expect(res.events!.warnings.join(' ')).toMatch(/chưa có mùa “Mùa mưa”/);
  });
});
