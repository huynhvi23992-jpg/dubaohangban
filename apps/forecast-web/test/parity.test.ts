import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { nnls, poissonPpf, quantile, run, type Result } from '../src/forecast';
import { readCsv, readXlsx } from '../src/read';

const here = path.dirname(new URL(import.meta.url).pathname);
const expected = JSON.parse(readFileSync(path.join(here, 'expected.json'), 'utf8')) as Record<string, Result>;
const xlsx = readFileSync(path.join(here, '../../web/e2e/fixtures/sapo-orders.xlsx'));
const csv = readFileSync(path.join(here, 'long.csv'), 'utf8');

function compare(got: Result, want: Result) {
  expect(got.method).toBe(want.method);
  expect([got.dataStart, got.dataEnd, got.dataDays]).toEqual([want.dataStart, want.dataEnd, want.dataDays]);
  expect(got.forecastDates).toEqual(want.forecastDates);
  expect(got.backtest.windows).toBe(want.backtest.windows);
  expect(Object.keys(got.backtest.scores).sort()).toEqual(Object.keys(want.backtest.scores).sort());
  for (const [k, s] of Object.entries(want.backtest.scores)) {
    expect(got.backtest.scores[k].weeklyWape).toBeCloseTo(s.weeklyWape, 3);
    expect(got.backtest.scores[k].totalError).toBeCloseTo(s.totalError, 3);
  }
  expect(got.backtest.stockCoverage).toBeCloseTo(want.backtest.stockCoverage ?? 0, 3);
  expect(got.backtest.interval.map((r) => ({ ...r, max: Number.isFinite(r.max) ? r.max : null }))).toEqual(want.backtest.interval);
  expect(got.totals.forecastTotal).toBeCloseTo(want.totals.forecastTotal, 1);
  expect(got.totals.low).toBeCloseTo(want.totals.low, 1);
  expect(got.totals.high).toBeCloseTo(want.totals.high, 1);
  expect(got.totals.history).toEqual(want.totals.history);
  expect(got.series.map((s) => s.key)).toEqual(want.series.map((s) => s.key));
  got.series.forEach((s, i) => {
    const w = want.series[i];
    expect(s.name).toBe(w.name);
    expect(s.forecastTotal).toBeCloseTo(w.forecastTotal, 1);
    s.forecast.forEach((v, j) => expect(v).toBeCloseTo(w.forecast[j], 2));
    expect([s.low, s.high, s.stock80]).toEqual([w.low, w.high, w.stock80]);
    expect([s.last7Total, s.prev7Total, s.totalUnits, s.activeDays, s.lowData]).toEqual([w.last7Total, w.prev7Total, w.totalUnits, w.activeDays, w.lowData]);
    expect(s.history).toEqual(w.history);
  });
  const { excludedTopItems: _a, ...prep } = got.prep;
  const { excludedTopItems: _b, ...wantPrep } = want.prep;
  expect(prep).toEqual(wantPrep);
}

describe('parity with the Python forecaster', () => {
  it.each([
    ['model', 7],
    ['model', 14],
    ['sku', 7],
    ['sku', 14],
  ] as const)('Sapo-like xlsx, %s level, %i days', async (level, horizon) => {
    const rows = await readXlsx(xlsx);
    compare(run(rows, { level, horizon }), expected[`${level}-${horizon}`]);
  });

  it.each(['model', 'sku'] as const)('200-day CSV with learned weights and a bulk order, %s level', (level) => {
    compare(run(readCsv(csv), { level, horizon: 7 }), expected[`long-${level}`]);
  });
});

describe('reading and privacy', () => {
  it('reads the export without customer columns', async () => {
    const r = run(await readXlsx(xlsx));
    const dump = JSON.stringify(r);
    expect(dump).not.toContain('0900000');
    expect(dump).not.toContain('Khách');
    expect(dump).not.toContain('Đường Giả');
    expect(r.prep.bulkOrders).toHaveLength(1);
  });
  it('rejects files without the needed columns or with too few days', () => {
    expect(() => run(readCsv('a,b\n1,2\n'))).toThrow('tiêu đề');
    expect(() => run(readCsv('date,sku,quantity\n2026-01-01,A,1\n2026-01-02,A,2\n'))).toThrow('ít nhất');
  });
  it('parses quoted CSV and semicolons', () => {
    expect(readCsv('a;b\n"x;1";"he said ""hi"""\n')).toEqual([
      ['a', 'b'],
      ['x;1', 'he said "hi"'],
    ]);
  });
});

describe('numerics', () => {
  it('nnls matches a known solution', () => {
    // min ||Ax - b|| with A = I, b = [1, -2, 3] -> x = [1, 0, 3]
    const x = nnls([[1, 0, 0], [0, 1, 0], [0, 0, 1]], [1, -2, 3]);
    expect(x.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([1, 0, 3]);
  });
  it('poisson ppf and quantiles match scipy/numpy', () => {
    expect([poissonPpf(0.1, 3), poissonPpf(0.8, 3), poissonPpf(0.9, 3)]).toEqual([1, 4, 5]);
    expect(poissonPpf(0.9, 0)).toBe(0);
    expect(quantile([1, 2, 3, 4], 0.1)).toBeCloseTo(1.3);
  });
});

describe('longer horizons and custom windows', () => {
  const rows = readCsv(csv);
  const base = run(rows, { horizon: 7 });
  const day = (iso: string, plus: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + plus * 86_400_000).toISOString().slice(0, 10);

  it('forecasts 15, 30 and 60 days with a backtest of the same length', () => {
    for (const horizon of [15, 30, 60]) {
      const r = run(rows, { horizon, level: 'sku' });
      expect(r.forecastDates).toHaveLength(horizon);
      expect(r.forecastDates[0]).toBe(day(r.dataEnd, 1));
      expect(r.backtest.days).toBe(horizon);
      expect(r.backtest.windows).toBeGreaterThan(5);
      const sum = r.totals.forecast.reduce((n, v) => n + v, 0);
      expect(r.totals.forecastTotal).toBeCloseTo(sum, 0);
      expect(r.totals.low).toBeLessThanOrEqual(r.totals.forecastTotal);
      expect(r.totals.high).toBeGreaterThanOrEqual(r.totals.forecastTotal);
      // roughly proportional to the 7-day forecast (flat weekly level)
      expect(r.totals.forecastTotal / base.totals.forecastTotal).toBeGreaterThan((horizon / 7) * 0.8);
      expect(r.totals.forecastTotal / base.totals.forecastTotal).toBeLessThan((horizon / 7) * 1.2);
    }
  });

  it('forecasts a custom window that starts later', () => {
    const startDate = day(base.dataEnd, 10), endDate = day(base.dataEnd, 23);
    const r = run(rows, { startDate, endDate });
    expect(r.horizon).toBe(14);
    expect(r.forecastDates[0]).toBe(startDate);
    expect(r.forecastDates.at(-1)).toBe(endDate);
    expect(r.backtest.days).toBe(14);
    // the backtest window ends no later than the data
    expect(r.backtest.to <= r.dataEnd).toBe(true);
  });

  it('rejects windows that start inside the data or reach too far', () => {
    expect(() => run(rows, { startDate: base.dataEnd, endDate: day(base.dataEnd, 5) })).toThrow(/sau ngày cuối có dữ liệu/);
    expect(() => run(rows, { startDate: day(base.dataEnd, 5), endDate: day(base.dataEnd, 2) })).toThrow(/Ngày kết thúc/);
    expect(() => run(rows, { startDate: day(base.dataEnd, 100), endDate: day(base.dataEnd, 130) })).toThrow(/tối đa 120 ngày/);
    expect(() => run(rows, { horizon: 93 })).toThrow(/1 đến 92/);
  });
});
