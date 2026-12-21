/**
 * In-browser port of services/ml/app/sales_forecast.py (weekly methods).
 * The direct Gradient Boosting candidate of the server version is not included;
 * every other step (cleaning, backtest, selection, ranges, SKU split) matches it,
 * and test/parity.test.ts checks the two against each other.
 */
import type { Raw } from './read';
import { buildEventContext, isSkuKey, splitMixed, validateEvents, type EventSpec, type EventsInfo } from './events';

// ── Column detection ────────────────────────────────────────────────────────

const ORDER_COLUMNS: Record<string, string[]> = {
  order_id: ['Mã ĐH', 'Mã đơn hàng', 'order_id', 'order id'],
  date: ['Ngày chứng từ', 'Ngày tạo', 'Ngày đặt hàng', 'order_date', 'date', 'ngay'],
  source: ['Nguồn', 'Kênh bán hàng', 'source', 'channel'],
  status: ['Trạng thái đơn hàng', 'status', 'order_status'],
  return_status: ['Trạng thái trả hàng'],
  sku: ['Mã hàng', 'Mã SKU', 'SKU', 'Mã sản phẩm', 'product_code', 'sku'],
  name: ['Tên hàng', 'Tên sản phẩm', 'product_name', 'product'],
  quantity: ['Số lượng', 'quantity', 'qty', 'so_luong'],
  amount: ['Tổng tiền hàng', 'Thành tiền', 'amount', 'revenue'],
  return_sku: ['Mã hàng trả'],
};
const REQUIRED = ['date', 'sku', 'quantity'];
const CANCELLED = ['huy', 'cancel'];
export const MAX_SERIES = 2000;
export const MIN_HISTORY_DAYS = 21;

export function fold(text: unknown): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\s_]+/g, ' ')
    .trim()
    .toLowerCase();
}

const ALIASES = Object.fromEntries(Object.entries(ORDER_COLUMNS).map(([k, v]) => [k, new Set(v.map(fold))]));

function mapHeaders(headers: Raw[]): Record<string, number> {
  const folded = headers.map((h) => (h == null ? 'nan' : fold(h)));
  const out: Record<string, number> = {};
  folded.forEach((h, idx) => {
    for (const [canon, aliases] of Object.entries(ALIASES)) {
      if (!(canon in out) && aliases.has(h)) {
        out[canon] = idx;
        break;
      }
    }
  });
  if ('return_sku' in out) {
    for (let idx = out.return_sku + 1; idx < folded.length; idx++) {
      if (ALIASES.quantity.has(folded[idx])) {
        out.return_quantity = idx;
        break;
      }
    }
  }
  return out;
}

export function findHeaderRow(rows: Raw[][], scan = 80): number | null {
  for (let i = 0; i < Math.min(scan, rows.length); i++) {
    const m = mapHeaders(rows[i] ?? []);
    if (REQUIRED.every((c) => c in m)) return i;
  }
  return null;
}

export type Line = Record<string, Raw>;

/** Order lines with canonical columns only: customer data is never read. */
export function normalizeExport(rows: Raw[][]): Line[] {
  const h = findHeaderRow(rows);
  if (h == null) throw new Error('Không tìm thấy dòng tiêu đề có cột ngày, mã hàng và số lượng');
  const mapping = mapHeaders(rows[h]);
  const out: Line[] = [];
  for (const r of rows.slice(h + 1)) {
    const line: Line = {};
    let any = false;
    for (const [canon, idx] of Object.entries(mapping)) {
      const v = r?.[idx] ?? null;
      line[canon] = v;
      if (v != null) any = true;
    }
    if (any) out.push(line);
  }
  return out;
}

// ── Cleaning ────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
/** Days since 1970-01-01 (UTC) or NaN. */
export function parseDay(v: Raw): number {
  if (v == null) return NaN;
  if (typeof v === 'number') {
    // Excel serial date (1900 system).
    return v > 20000 && v < 80000 ? Math.floor(v) - 25569 : NaN;
  }
  const s = v.trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?.*)?$/);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  return NaN;
}
function ymd(y: number, mo: number, d: number): number {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  return back.getUTCDate() === d ? t / DAY_MS : NaN;
}
export const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const dmyIso = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
/** YYYY-MM-DD → days since epoch, or null. */
export function parseIso(s: string | undefined): number | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / DAY_MS) : null;
}
/** Monday = 0 … Sunday = 6, as pandas dayofweek. */
export const dow = (day: number) => (((day + 3) % 7) + 7) % 7;

function num(v: Raw): number {
  if (v == null) return NaN;
  if (typeof v === 'number') return v;
  const s = v.replace(/[^\d.-]/g, '');
  return s === '' ? NaN : Number(s);
}

export function seriesKey(sku: string, level: Level): string {
  const s = String(sku).trim();
  if (level === 'model') return s.split('-')[0].trim() || s;
  return s;
}
export function seriesName(name: Raw, level: Level): string {
  const s = name == null ? '' : String(name).trim();
  return level === 'model' ? s.split(' - ')[0].trim() : s;
}

export type Level = 'model' | 'sku';
export interface Options {
  level: Level;
  horizon: number;
  excludeZeroPrice: boolean;
  subtractReturns: boolean;
  maxUnitsPerOrder: number | null;
  /** Holidays, promotions, new arrivals, stock-outs (past and upcoming). */
  events?: EventSpec[];
  /** Optional custom window (YYYY-MM-DD, inclusive). Overrides horizon. */
  startDate?: string;
  endDate?: string;
}
export const MAX_HORIZON = 92;
export const MAX_LEAD_DAYS = 120;
export const DEFAULT_OPTIONS: Options = { level: 'model', horizon: 7, excludeZeroPrice: true, subtractReturns: false, maxUnitsPerOrder: 50 };

export interface PrepStats {
  lines: number;
  orders: number;
  cancelledOrders: number;
  cancelledLines: number;
  zeroPriceLines: number;
  invalidLines: number;
  returnedUnits: number;
  usedLines: number;
  usedUnits: number;
  excludedTopItems: { name: string; units: number }[];
  bulkOrders: { orderId: string; date: string; units: number }[];
  bulkUnits: number;
}
export interface Prepared {
  day: number;
  key: string;
  name: string;
  units: number;
}

export function prepareLines(lines: Line[], level: Level, o: Omit<Options, 'level' | 'horizon'>): { rows: Prepared[]; stats: PrepStats } {
  const st: PrepStats = { lines: lines.length, orders: 0, cancelledOrders: 0, cancelledLines: 0, zeroPriceLines: 0, invalidLines: 0, returnedUnits: 0, usedLines: 0, usedUnits: 0, excludedTopItems: [], bulkOrders: [], bulkUnits: 0 };
  const hasOrder = lines.some((l) => 'order_id' in l);
  const hasStatus = lines.some((l) => 'status' in l);
  const hasAmount = lines.some((l) => 'amount' in l);
  const hasName = lines.some((l) => 'name' in l);
  type Row = { i: number; order: string | null; day: number; status: Raw; sku: Raw; name: Raw; qty: number; amount: Raw; rsku: Raw; rqty: Raw };
  let lastOrder: string | null = null;
  let rows: Row[] = lines.map((l, i) => {
    if (l.order_id != null) lastOrder = String(l.order_id);
    return { i, order: hasOrder ? lastOrder : null, day: parseDay(l.date ?? null), status: l.status ?? null, sku: l.sku ?? null, name: l.name ?? null, qty: num(l.quantity ?? null), amount: l.amount ?? null, rsku: l.return_sku ?? null, rqty: l.return_quantity ?? null };
  });
  if (hasOrder) {
    // Each order's date/status applies to all its lines (ffill then bfill within the order).
    const groups = new Map<string, Row[]>();
    for (const r of rows) if (r.order != null) (groups.get(r.order) ?? groups.set(r.order, []).get(r.order)!).push(r);
    for (const g of groups.values()) {
      const fill = (get: (r: Row) => unknown, isMissing: (v: unknown) => boolean, set: (r: Row, v: never) => void) => {
        let prev: unknown;
        for (const r of g) {
          const v = get(r);
          if (isMissing(v)) {
            if (prev !== undefined) set(r, prev as never);
          } else prev = v;
        }
        let nxt: unknown;
        for (let k = g.length - 1; k >= 0; k--) {
          const v = get(g[k]);
          if (isMissing(v)) {
            if (nxt !== undefined) set(g[k], nxt as never);
          } else nxt = v;
        }
      };
      fill((r) => r.day, (v) => Number.isNaN(v as number), (r, v) => (r.day = v));
      if (hasStatus) fill((r) => r.status, (v) => v == null, (r, v) => (r.status = v));
    }
    st.orders = groups.size;
  }

  let returned: { i: number; day: number; sku: string; qty: number }[] = [];
  if (o.subtractReturns) {
    returned = rows.filter((r) => r.rsku != null).map((r) => ({ i: r.i, day: r.day, sku: String(r.rsku), qty: Number.isNaN(num(r.rqty)) ? 0 : num(r.rqty) })).filter((r) => r.qty > 0);
  }

  rows = rows.filter((r) => r.sku != null && String(r.sku).trim() !== '');
  if (hasStatus) {
    const isCancelled = (r: Row) => typeof r.status === 'string' && CANCELLED.some((k) => fold(r.status).includes(k));
    const cancelled = rows.filter(isCancelled);
    st.cancelledLines = cancelled.length;
    if (hasOrder) {
      st.cancelledOrders = new Set(cancelled.map((r) => r.order)).size;
      const ci = new Set(cancelled.map((r) => r.i));
      returned = returned.filter((r) => !ci.has(r.i));
    }
    rows = rows.filter((r) => !isCancelled(r));
  }
  if (o.excludeZeroPrice && hasAmount) {
    const zero = rows.filter((r) => !(num(r.amount) > 0));
    st.zeroPriceLines = zero.length;
    const by = new Map<string, number>();
    for (const r of zero) {
      const k = String(hasName ? r.name : r.sku);
      by.set(k, (by.get(k) ?? 0) + (Number.isNaN(r.qty) ? 1 : r.qty));
    }
    st.excludedTopItems = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, units]) => ({ name, units }));
    rows = rows.filter((r) => num(r.amount) > 0);
  }
  const bad = (r: Row) => Number.isNaN(r.day) || Number.isNaN(r.qty) || r.qty <= 0;
  st.invalidLines = rows.filter(bad).length;
  rows = rows.filter((r) => !bad(r));
  if (o.maxUnitsPerOrder) {
    const key = (r: Row) => (hasOrder ? String(r.order) : String(r.i));
    const totals = new Map<string, { units: number; day: number }>();
    for (const r of rows) {
      const t = totals.get(key(r));
      if (t) t.units += r.qty;
      else totals.set(key(r), { units: r.qty, day: r.day });
    }
    const bulk = [...totals.entries()].filter(([, t]) => t.units > o.maxUnitsPerOrder!);
    if (bulk.length) {
      bulk.sort((a, b) => b[1].units - a[1].units);
      st.bulkUnits = bulk.reduce((n, [, t]) => n + t.units, 0);
      st.bulkOrders = bulk.slice(0, 20).map(([id, t]) => ({ orderId: id, date: isoDay(t.day), units: t.units }));
      const ids = new Set(bulk.map(([id]) => id));
      rows = rows.filter((r) => !ids.has(key(r)));
    }
  }
  const out: Prepared[] = rows.map((r) => ({ day: r.day, key: seriesKey(String(r.sku), level), name: seriesName(hasName ? r.name : r.sku, level), units: r.qty }));
  if (returned.length) {
    const keys = new Set(out.map((r) => r.key));
    const neg = returned.filter((r) => !Number.isNaN(r.day)).map((r) => ({ day: r.day, key: seriesKey(r.sku, level), name: '', units: -r.qty })).filter((r) => keys.has(r.key));
    st.returnedUnits = -neg.reduce((n, r) => n + r.units, 0);
    out.push(...neg);
  }
  st.usedLines = out.filter((r) => r.units > 0).length;
  st.usedUnits = out.reduce((n, r) => n + r.units, 0);
  return { rows: out, stats: st };
}

// ── Matrix helpers ──────────────────────────────────────────────────────────

type Mat = Float64Array[]; // series x days, NaN before first sale

interface Daily {
  mat: Mat;
  h: Mat; // NaN -> 0
  firstDay: number;
  nDays: number;
  keys: string[];
  names: Map<string, string>;
}

const pyCmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function dailyMatrix(prepared: Prepared[]): Daily {
  if (!prepared.length) throw new Error('Không còn dòng bán hàng hợp lệ sau khi lọc');
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of prepared) {
    lo = Math.min(lo, r.day);
    hi = Math.max(hi, r.day);
  }
  const nDays = hi - lo + 1;
  const keys = [...new Set(prepared.map((r) => r.key))].sort(pyCmp);
  if (keys.length > MAX_SERIES) throw new Error(`Quá nhiều sản phẩm (${keys.length}); tối đa ${MAX_SERIES}. Hãy dự báo theo mẫu thay vì từng mã`);
  const idx = new Map(keys.map((k, i) => [k, i]));
  const mat: Mat = keys.map(() => new Float64Array(nDays));
  const nameCount = new Map<string, Map<string, number>>();
  for (const r of prepared) {
    mat[idx.get(r.key)!][r.day - lo] += r.units;
    if (r.name !== '') {
      const m = nameCount.get(r.key) ?? nameCount.set(r.key, new Map()).get(r.key)!;
      m.set(r.name, (m.get(r.name) ?? 0) + 1);
    }
  }
  const h: Mat = [];
  for (const row of mat) {
    let first = row.findIndex((v) => v > 0);
    if (first < 0) first = nDays;
    const hr = new Float64Array(nDays);
    for (let t = 0; t < nDays; t++) {
      const v = Math.max(0, row[t]);
      hr[t] = v;
      row[t] = t < first ? NaN : v;
    }
    h.push(hr);
  }
  const names = new Map<string, string>();
  for (const k of keys) {
    const m = nameCount.get(k);
    let best = k;
    let bc = -1;
    if (m) for (const [n, c] of m) if (c > bc) [best, bc] = [n, c];
    names.set(k, best);
  }
  return { mat, h, firstDay: lo, nDays, keys, names };
}

const sumRange = (row: Float64Array, a: number, b: number) => {
  let s = 0;
  for (let t = Math.max(0, a); t < Math.min(b, row.length); t++) s += row[t];
  return s;
};

/** k x series: units in the week ending at `end` (lag 1), the week before, … */
function weeklyLags(h: Mat, end: number, k = 12): number[][] {
  const out: number[][] = [];
  for (let i = 1; i <= k; i++) out.push(h.map((r) => sumRange(r, Math.max(0, end - 7 * i), Math.max(0, end - 7 * (i - 1)))));
  return out;
}

/** Lawson–Hanson non-negative least squares on the normal equations. */
export function nnls(AtA: number[][], Atb: number[], maxIter = 500): number[] {
  const n = Atb.length;
  const x = new Array(n).fill(0);
  const P = new Set<number>();
  const grad = () => Atb.map((b, i) => b - AtA[i].reduce((s, a, j) => s + a * x[j], 0));
  const solveP = (): number[] => {
    const idx = [...P].sort((a, b) => a - b);
    const m = idx.length;
    const M = idx.map((i) => [...idx.map((j) => AtA[i][j]), Atb[i]]);
    for (let c = 0; c < m; c++) {
      let piv = c;
      for (let r = c + 1; r < m; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      [M[c], M[piv]] = [M[piv], M[c]];
      const d = M[c][c] || 1e-12;
      for (let r = 0; r < m; r++) {
        if (r === c) continue;
        const f = M[r][c] / d;
        for (let k = c; k <= m; k++) M[r][k] -= f * M[c][k];
      }
    }
    const z = new Array(n).fill(0);
    idx.forEach((i, r) => (z[i] = M[r][m] / (M[r][r] || 1e-12)));
    return z;
  };
  const scale = Math.max(1e-12, ...Atb.map(Math.abs));
  for (let it = 0; it < maxIter; it++) {
    const w = grad();
    let j = -1;
    let best = 1e-10 * scale;
    for (let i = 0; i < n; i++) if (!P.has(i) && w[i] > best) [j, best] = [i, w[i]];
    if (j < 0) break;
    P.add(j);
    for (let inner = 0; inner < maxIter; inner++) {
      const z = solveP();
      if ([...P].every((i) => z[i] > 0)) {
        for (let i = 0; i < n; i++) x[i] = z[i];
        break;
      }
      let alpha = Infinity;
      for (const i of P) if (z[i] <= 0) alpha = Math.min(alpha, x[i] / (x[i] - z[i]));
      for (let i = 0; i < n; i++) x[i] += alpha * (z[i] - x[i]);
      for (const i of [...P]) if (x[i] <= 1e-12) {
        P.delete(i);
        x[i] = 0;
      }
    }
  }
  return x;
}

function learnedWeights(h: Mat, upto: number, horizon: number): number[] | null {
  const origins: number[] = [];
  for (let e = 28; e < upto - horizon + 1; e += 7) origins.push(e);
  if (origins.length < 8) return null;
  const k = 12;
  const AtA = Array.from({ length: k }, () => new Array(k).fill(0));
  const Atb = new Array(k).fill(0);
  for (const e of origins) {
    const lags = weeklyLags(h, e, k);
    for (let s = 0; s < h.length; s++) {
      const b = (sumRange(h[s], e, e + horizon) * 7) / horizon;
      for (let i = 0; i < k; i++) {
        Atb[i] += lags[i][s] * b;
        for (let j = 0; j < k; j++) AtA[i][j] += lags[i][s] * lags[j][s];
      }
    }
  }
  return nnls(AtA, Atb);
}

export const METHOD_LABELS: Record<string, string> = {
  last_week: 'Bằng tuần gần nhất',
  avg_2w: 'Trung bình 2 tuần gần nhất',
  weighted_4w: 'Trung bình có trọng số 4 tuần (60% / 30% / 10%)',
  learned_12w: 'Trọng số 12 tuần học từ lịch sử bán',
  blend: 'Kết hợp trọng số 4 tuần và trọng số học từ lịch sử',
};
const SIMPLICITY = Object.fromEntries(Object.keys(METHOD_LABELS).map((k, i) => [k, i]));

function weeklyLevels(h: Mat, upto: number, horizon: number): Record<string, number[]> {
  const lags = weeklyLags(h, upto);
  const S = h.length;
  const out: Record<string, number[]> = {
    last_week: lags[0],
    avg_2w: lags[0].map((v, s) => (v + lags[1][s]) / 2),
    weighted_4w: lags[0].map((v, s) => 0.6 * v + 0.3 * lags[1][s] + (0.1 * (v + lags[1][s] + lags[2][s] + lags[3][s])) / 4),
  };
  const w = learnedWeights(h, upto, horizon);
  if (w) {
    out.learned_12w = Array.from({ length: S }, (_, s) => w.reduce((n, wi, i) => n + wi * lags[i][s], 0));
    out.blend = out.weighted_4w.map((v, s) => (v + out.learned_12w[s]) / 2);
  }
  for (const k of Object.keys(out)) out[k] = out[k].map((v) => Math.max(0, v));
  return out;
}

type Part = [number[], number[]]; // actual, predicted

export interface Score {
  weeklyWape: number;
  totalError: number;
  bias: number;
  partial?: boolean;
}
const round = (v: number, d: number) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

function summarize(parts: Part[]): Score {
  let tot = 0;
  let err = 0;
  let shop = 0;
  let ps = 0;
  for (const [a, p] of parts) {
    const sa = a.reduce((n, v) => n + v, 0);
    const sp = p.reduce((n, v) => n + v, 0);
    tot += sa;
    ps += sp;
    shop += Math.abs(sa - sp);
    for (let i = 0; i < a.length; i++) err += Math.abs(a[i] - p[i]);
  }
  if (!tot) return { weeklyWape: 0, totalError: 0, bias: 0 };
  return { weeklyWape: round(err / tot, 4), totalError: round(shop / tot, 4), bias: round((ps - tot) / tot, 4) };
}

/** numpy.quantile (linear). */
export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export interface IntervalRow {
  min: number;
  max: number;
  q10: number;
  q80: number;
  q90: number;
  n: number;
  coverage: number;
}
const BUCKETS = [2, 5, 15, Infinity];

function intervalTable(parts: Part[]): IntervalRow[] {
  const a = parts.flatMap((p) => p[0]);
  const p = parts.flatMap((x) => x[1]);
  const table: IntervalRow[] = [];
  for (let b = 0; b < BUCKETS.length - 1; b++) {
    const lo = BUCKETS[b];
    const hi = BUCKETS[b + 1];
    const idx = p.map((v, i) => (v >= lo && v < hi ? i : -1)).filter((i) => i >= 0);
    if (idx.length < 20) continue;
    const r = idx.map((i) => a[i] / Math.max(p[i], 0.5));
    const q10 = quantile(r, 0.1);
    const q80 = quantile(r, 0.8);
    const q90 = quantile(r, 0.9);
    const cover = idx.filter((i) => a[i] >= q10 * p[i] && a[i] <= q90 * p[i]).length / idx.length;
    table.push({ min: lo, max: hi, q10: round(q10, 3), q80: round(q80, 3), q90: round(q90, 3), n: idx.length, coverage: round(cover, 3) });
  }
  return table;
}

/** scipy.stats.poisson.ppf: smallest k with CDF(k) >= q. */
export function poissonPpf(q: number, mu: number): number {
  if (!(mu > 0)) return 0;
  let k = 0;
  let pmf = Math.exp(-mu);
  let cdf = pmf;
  if (pmf === 0) {
    // Large mu: normal approximation is plenty for display.
    const z = q === 0.1 ? -1.2815515655 : q === 0.8 ? 0.8416212336 : q === 0.9 ? 1.2815515655 : 0;
    return Math.max(0, Math.ceil(mu + z * Math.sqrt(mu) - 0.5));
  }
  while (cdf < q - 1e-12 && k < 100000) {
    k++;
    pmf *= mu / k;
    cdf += pmf;
  }
  return k;
}

function applyInterval(pred: number[], table: IntervalRow[]): { lo: number[]; p80: number[]; hi: number[] } {
  const lo: number[] = [];
  const p80: number[] = [];
  const hi: number[] = [];
  pred.forEach((v) => {
    let l = poissonPpf(0.1, v);
    let m = poissonPpf(0.8, v);
    let h = poissonPpf(0.9, v);
    let row = table.find((t) => t.min <= v && v < t.max);
    if (!row && table.length && v >= BUCKETS[0]) row = v >= table[table.length - 1].min ? table[table.length - 1] : table[0];
    if (row) [l, m, h] = [row.q10 * v, row.q80 * v, row.q90 * v];
    lo.push(l);
    p80.push(Math.max(m, v));
    hi.push(h);
  });
  return { lo, p80, hi };
}

function stockCoverage(parts: Part[], table: IntervalRow[]): number | null {
  if (!parts.length) return null;
  const a = parts.flatMap((p) => p[0]);
  const p = parts.flatMap((x) => x[1]);
  const idx = p.map((v, i) => (v > 0 ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return null;
  const { p80 } = applyInterval(idx.map((i) => p[i]), table);
  return round(idx.filter((i, j) => a[i] <= Math.ceil(p80[j] - 1e-9)).length / idx.length, 3);
}

function weekdayShape(h: Mat, firstDay: number, upto: number, horizon: number, offset = 0): number[] {
  const lo = Math.max(0, upto - 56);
  const sum = new Array(7).fill(0);
  const cnt = new Array(7).fill(0);
  for (let t = lo; t < upto; t++) {
    const d = dow(firstDay + t);
    sum[d] += h.reduce((n, r) => n + r[t], 0);
    cnt[d]++;
  }
  if (cnt.some((c) => c === 0)) return new Array(horizon).fill(1);
  const prof = sum.map((s, d) => s / cnt[d]);
  const mean = prof.reduce((n, v) => n + v, 0) / 7;
  if (mean <= 0) return new Array(horizon).fill(1);
  const shape = Array.from({ length: horizon }, (_, i) => prof[dow(firstDay + upto + offset + i)] / mean);
  const tot = shape.reduce((n, v) => n + v, 0);
  return tot > 0 ? shape.map((v) => (v * horizon) / tot) : new Array(horizon).fill(1);
}

// ── Public API ──────────────────────────────────────────────────────────────

export interface Series {
  key: string;
  name: string;
  group?: string;
  share?: number;
  history: number[];
  forecast: number[];
  forecastTotal: number;
  low: number;
  high: number;
  stock80: number;
  last7Total: number;
  prev7Total: number;
  totalUnits: number;
  activeDays: number;
  lowData: boolean;
  dormant?: boolean;
}

export interface Result {
  level: Level;
  horizon: number;
  dataStart: string;
  dataEnd: string;
  dataDays: number;
  historyDates: string[];
  forecastDates: string[];
  method: string;
  methodLabel: string;
  backtest: {
    days: number;
    windows: number;
    from: string;
    to: string;
    scores: Record<string, Score>;
    modelLevelScores?: Record<string, Score>;
    labels: Record<string, string>;
    interval: IntervalRow[];
    stockCoverage: number | null;
  };
  totals: { history: number[]; forecast: number[]; forecastTotal: number; low: number; high: number; last7Total: number; prev7Total: number };
  seriesCount: number;
  series: Series[];
  prep: PrepStats;
  options: Options;
  /** Present when an event calendar was given. */
  events?: EventsInfo & { scoreWith: Score | null; scoreWithout: Score | null };
}

interface Internal {
  keys: string[];
  cuts: number[];
  bt: number;
  bo: number;
  levelsByCut: Map<number, number[]>;
  /** Predicted model totals per backtest cut (event multipliers included). */
  predByCut: Map<number, number[]>;
  fc: number[][];
  /** Final best-method weekly levels, weekday shape and window offset (for colour/size events). */
  level: number[];
  shape: number[];
  offset: number;
  events?: EventsInfo;
}

function buildSeries(i: number, d: Daily, fcRow: number[], lo: number, hi: number, p80: number, h0: number, extra: Partial<Series> = {}): Series {
  const { h, mat, nDays } = d;
  const total = fcRow.reduce((n, v) => n + v, 0);
  const all = sumRange(h[i], 0, nDays);
  const active = mat[i].reduce((n, v) => n + (Number.isNaN(v) ? 0 : 1), 0);
  return {
    key: d.keys[i],
    name: d.names.get(d.keys[i]) ?? d.keys[i],
    ...extra,
    history: Array.from(h[i].slice(h0)).map((v) => round(v, 2)),
    forecast: fcRow.map((v) => round(v, 2)),
    forecastTotal: round(total, 1),
    low: round(lo, 1),
    high: round(hi, 1),
    stock80: total > 0 ? Math.ceil(p80 - 1e-9) : 0,
    last7Total: sumRange(h[i], nDays - 7, nDays),
    prev7Total: sumRange(h[i], nDays - 14, nDays - 7),
    totalUnits: all,
    activeDays: active,
    lowData: active < 28 || all < 10,
  };
}

const sortSeries = (s: Series[]) => s.sort((a, b) => b.forecastTotal - a.forecastTotal || b.totalUnits - a.totalUnits || pyCmp(a.key, b.key));

/**
 * offset = days skipped after the last data day before the forecast window starts.
 * With offset 0 and horizon <= 28 this matches services/ml sales_forecast exactly.
 */
export function forecastSales(prepared: Prepared[], horizon = 7, historyDays = 28, maxWindows = 16, offset = 0, events: EventSpec[] = [], skuPrepared: Prepared[] = []): Omit<Result, 'prep' | 'options' | 'level'> & { _internal: Internal } {
  if (!(horizon >= 1 && horizon <= MAX_HORIZON)) throw new Error(`Số ngày dự báo phải từ 1 đến ${MAX_HORIZON}`);
  if (!(offset >= 0 && offset + horizon <= MAX_LEAD_DAYS)) throw new Error(`Chỉ dự báo được tối đa ${MAX_LEAD_DAYS} ngày sau ngày cuối có dữ liệu`);
  const d = dailyMatrix(prepared);
  const { h, mat, nDays, firstDay } = d;
  // With events, levels and weekday shape are learned from sales with event days normalised.
  let E: ReturnType<typeof buildEventContext> | null = null;
  if (events.length) {
    let sku: Parameters<typeof buildEventContext>[3];
    if (skuPrepared.length && events.some((e) => e.keys?.some(isSkuKey))) {
      const ds = dailyMatrix(skuPrepared);
      if (ds.firstDay !== firstDay || ds.nDays !== nDays) throw new Error('SKU and model data cover different periods');
      const gidx = new Map(d.keys.map((k, i) => [k, i]));
      const groups = ds.keys.map((k) => gidx.get(seriesKey(k, 'model')) ?? -1);
      const g0 = groups.map((g) => Math.max(0, g));
      sku = { grid: ds, groups, shares: (clean, upto) => skuShares(clean, g0, d.keys.length, upto) };
    }
    E = buildEventContext(events, d, (k) => k, sku);
  }
  const hf = E ? E.clean : h;
  const multSum = (s: number, a: number, b: number, upto: number) => {
    let m = 0;
    for (let t = a; t < b; t++) m += E!.mult(s, t, upto);
    return m;
  };
  if (nDays < MIN_HISTORY_DAYS) throw new Error(`Cần ít nhất ${MIN_HISTORY_DAYS} ngày dữ liệu (hiện có ${nDays} ngày)`);
  const startedBefore = (i: number, t: number) => {
    for (let k = 0; k < Math.min(t, nDays); k++) if (!Number.isNaN(mat[i][k])) return true;
    return false;
  };

  // Backtest the same lead time and window length, shortened only when the data is too short.
  const bo = Math.min(offset, Math.max(0, nDays - 21));
  const bt = Math.min(horizon, Math.max(1, nDays - 14 - bo));
  let cuts: number[] = [];
  for (let c = nDays - bo - bt; c > 13; c -= 7) cuts.push(c);
  cuts = cuts.slice(0, maxWindows).reverse();
  const perMethod = new Map<string, Part[]>();
  const seen: Set<string>[] = [];
  const levelsByCut = new Map<number, Record<string, number[]>>();
  const predsByCut = new Map<number, Record<string, number[]>>();
  for (const cut of cuts) {
    const levels = weeklyLevels(hf, cut, bt);
    levelsByCut.set(cut, levels);
    const act = h.map((_, i) => startedBefore(i, cut));
    const actual = h.map((r) => sumRange(r, cut + bo, cut + bo + bt)).filter((_, i) => act[i]);
    seen.push(new Set(Object.keys(levels)));
    for (const [name, lvl] of Object.entries(levels)) {
      const arr = perMethod.get(name) ?? perMethod.set(name, []).get(name)!;
      const pred = E ? lvl.map((v, s) => (v / 7) * multSum(s, cut + bo, cut + bo + bt, cut)) : lvl.map((v) => (v * bt) / 7);
      (predsByCut.get(cut) ?? predsByCut.set(cut, {}).get(cut)!)[name] = pred;
      arr.push([actual, pred.filter((_, i) => act[i])]);
    }
  }
  const common = seen.length ? [...seen[0]].filter((k) => seen.every((s) => s.has(k))) : ['weighted_4w'];
  const windows = seen.filter((s) => common.every((k) => s.has(k))).length;
  const scores: Record<string, Score> = {};
  for (const name of common) scores[name] = summarize(perMethod.get(name)!.slice(-windows));
  const best = common.sort((a, b) => scores[a].weeklyWape - scores[b].weeklyWape || SIMPLICITY[a] - SIMPLICITY[b])[0];
  for (const [name, parts] of perMethod) if (!common.includes(name)) scores[name] = { ...summarize(parts), partial: true };
  const bestParts = perMethod.get(best)!.slice(-windows);
  const interval = intervalTable(bestParts);
  const shopRatio = bestParts.map(([a, p]) => [a.reduce((n, v) => n + v, 0), p.reduce((n, v) => n + v, 0)]).filter(([, p]) => p > 0).map(([a, p]) => a / p);
  const shopQ = shopRatio.length >= 5 ? [quantile(shopRatio, 0.1), quantile(shopRatio, 0.9)] : [0.7, 1.3];

  const level = weeklyLevels(hf, nDays, horizon)[best];
  const shape = weekdayShape(hf, firstDay, nDays, horizon, offset);
  const fc = E ? level.map((l, s) => shape.map((sh, i) => (l / 7) * sh * E.mult(s, nDays + offset + i))) : level.map((l) => shape.map((s) => (l / 7) * s));
  const totals = fc.map((r) => r.reduce((n, v) => n + v, 0));
  const { lo, p80, hi } = applyInterval(totals, interval);
  const h0 = Math.max(0, nDays - historyDays);
  const series = sortSeries(d.keys.map((_, i) => ({ ...buildSeries(i, d, fc[i], lo[i], hi[i], p80[i], h0), dormant: sumRange(h[i], nDays - 56, nDays) === 0 })));
  const fcTotal = totals.reduce((n, v) => n + v, 0);
  const winCuts = windows ? cuts.slice(-windows) : [];
  return {
    horizon,
    dataStart: isoDay(firstDay),
    dataEnd: isoDay(firstDay + nDays - 1),
    dataDays: nDays,
    historyDates: Array.from({ length: nDays - h0 }, (_, i) => isoDay(firstDay + h0 + i)),
    forecastDates: Array.from({ length: horizon }, (_, i) => isoDay(firstDay + nDays + offset + i)),
    method: best,
    methodLabel: METHOD_LABELS[best],
    backtest: {
      days: bt,
      windows,
      from: isoDay(firstDay + (windows ? cuts[cuts.length - windows] : 0)),
      to: isoDay(firstDay + (cuts.length ? Math.min(nDays - 1, cuts[cuts.length - 1] + bo + bt - 1) : nDays - 1)),
      scores,
      labels: METHOD_LABELS,
      interval,
      stockCoverage: stockCoverage(bestParts, interval),
    },
    totals: {
      history: Array.from({ length: nDays - h0 }, (_, i) => round(h.reduce((n, r) => n + r[h0 + i], 0), 2)),
      forecast: Array.from({ length: horizon }, (_, j) => round(fc.reduce((n, r) => n + r[j], 0), 2)),
      forecastTotal: round(fcTotal, 1),
      low: round(fcTotal * shopQ[0], 1),
      high: round(fcTotal * shopQ[1], 1),
      last7Total: h.reduce((n, r) => n + sumRange(r, nDays - 7, nDays), 0),
      prev7Total: h.reduce((n, r) => n + sumRange(r, nDays - 14, nDays - 7), 0),
    },
    seriesCount: series.length,
    series,
    _internal: { keys: d.keys, cuts: winCuts, bt, bo, levelsByCut: new Map(winCuts.map((c) => [c, levelsByCut.get(c)![best]])), predByCut: new Map(winCuts.map((c) => [c, predsByCut.get(c)![best]])), fc, level, shape, offset, events: E?.info },
  };
}

function skuShares(h: Mat, groups: number[], nGroups: number, upto: number, weeks = 8, decay = 0.85, prior = 0.1): number[] {
  const lags = weeklyLags(h, upto, weeks);
  const recent = h.map((_, s) => lags.reduce((n, l, k) => n + l[s] * decay ** k, 0));
  const score = recent.map((r) => (r > 0 ? r + prior : 0));
  const totals = new Array(nGroups).fill(0);
  score.forEach((v, s) => (totals[groups[s]] += v));
  const share = score.map((v, s) => (totals[groups[s]] > 0 ? v / totals[groups[s]] : 0));
  const ever = h.map((r) => sumRange(r, 0, upto) > 0);
  const cnt = new Array(nGroups).fill(0);
  ever.forEach((e, s) => e && cnt[groups[s]]++);
  return share.map((v, s) => (totals[groups[s]] === 0 && ever[s] ? 1 / Math.max(cnt[groups[s]], 1) : v));
}

export function splitToSkus(model: ReturnType<typeof forecastSales>, preparedSku: Prepared[], historyDays = 28, events: EventSpec[] = []): Omit<Result, 'prep' | 'options' | 'level'> {
  const internal = model._internal;
  const midx = new Map(internal.keys.map((k, i) => [k, i]));
  const d = dailyMatrix(preparedSku);
  const { h: hRaw, mat, nDays } = d;
  // With events, shares come from sales with event days normalised (a stock-out does not shrink a size's
  // share) and each SKU gets its own day multipliers (a colour out of stock forecasts 0).
  const ctx = events.length ? buildEventContext(events, d, (k) => seriesKey(k, 'model')) : null;
  const h = ctx ? ctx.clean : hRaw;
  const daySum = (i: number, a: number, b: number) => {
    let m = 0;
    for (let t = a; t < b; t++) m += ctx!.mult(i, t);
    return m;
  };
  if (isoDay(d.firstDay + nDays - 1) !== model.dataEnd) throw new Error('SKU and model data cover different periods');
  const groupKeys = d.keys.map((k) => seriesKey(k, 'model'));
  const keep = groupKeys.map((g) => midx.has(g));
  const groups = groupKeys.map((g) => midx.get(g) ?? 0);
  const nG = internal.keys.length;
  const parts: Part[] = [];
  for (const cut of internal.cuts) {
    const lvl = internal.predByCut.get(cut)!;
    const share = skuShares(h, groups, nG, cut);
    const act = d.keys.map((_, i) => keep[i] && mat[i].slice(0, cut).some((v) => !Number.isNaN(v)));
    const lv = internal.levelsByCut.get(cut)!;
    const pred = ctx ? share.map((s, i) => (lv[groups[i]] / 7) * s * daySum(i, cut + internal.bo, cut + internal.bo + internal.bt)) : share.map((s, i) => lvl[groups[i]] * s);
    parts.push([hRaw.map((r) => sumRange(r, cut + internal.bo, cut + internal.bo + internal.bt)).filter((_, i) => act[i]), pred.filter((_, i) => act[i])]);
  }
  const score = parts.length ? summarize(parts) : null;
  const share = skuShares(h, groups, nG, nDays).map((s, i) => (keep[i] ? s : 0));
  const start = nDays + internal.offset;
  const fc = ctx
    ? d.keys.map((_, i) => internal.shape.map((sh, j) => (internal.level[groups[i]] / 7) * sh * share[i] * ctx.mult(i, start + j)))
    : d.keys.map((_, i) => internal.fc[groups[i]].map((v) => v * share[i]));
  const totals = fc.map((r) => r.reduce((n, v) => n + v, 0));
  const table = parts.length ? intervalTable(parts) : [];
  const { lo, p80, hi } = applyInterval(totals, table);
  const h0 = Math.max(0, nDays - historyDays);
  const series: Series[] = [];
  d.keys.forEach((_, i) => {
    if (!keep[i] || (totals[i] <= 0 && sumRange(hRaw[i], nDays - 56, nDays) === 0)) return;
    series.push(buildSeries(i, d, fc[i], lo[i], hi[i], p80[i], h0, { group: groupKeys[i], share: round(share[i], 4) }));
  });
  sortSeries(series);
  const { _internal: _drop, ...rest } = model;
  void _drop;
  if (ctx) {
    // shop totals = sum of the colour/size forecasts, so the two levels agree
    const day = rest.totals.forecast.map((_, j) => round(fc.reduce((n, r, i) => n + (keep[i] ? r[j] : 0), 0), 2));
    const tot = day.reduce((n, v) => n + v, 0);
    const k = rest.totals.forecastTotal > 0 ? tot / rest.totals.forecastTotal : 1;
    rest.totals = { ...rest.totals, forecast: day, forecastTotal: round(tot, 1), low: round(rest.totals.low * k, 1), high: round(rest.totals.high * k, 1) };
  }
  return {
    ...rest,
    series,
    seriesCount: series.length,
    methodLabel: `${model.methodLabel}, chia theo tỷ lệ bán của từng màu/size 8 tuần gần nhất`,
    backtest: { ...model.backtest, modelLevelScores: model.backtest.scores, scores: score ? { [model.method]: score } : model.backtest.scores, interval: table, stockCoverage: stockCoverage(parts, table) },
  };
}

/** historyDays only sets how many past days are returned for charts; it does not change the forecast. */
export function run(rows: Raw[][], opts: Partial<Options> = {}, historyDays = 28): Result {
  const o: Options = { ...DEFAULT_OPTIONS, ...opts };
  const lines = normalizeExport(rows);
  const clean = { excludeZeroPrice: o.excludeZeroPrice, subtractReturns: o.subtractReturns, maxUnitsPerOrder: o.maxUnitsPerOrder };
  const { rows: prepared, stats } = prepareLines(lines, 'model', clean);
  let offset = 0;
  if (o.startDate || o.endDate) {
    const s = parseIso(o.startDate), e = parseIso(o.endDate);
    if (s == null || e == null) throw new Error('Hãy chọn đủ ngày bắt đầu và ngày kết thúc');
    if (e < s) throw new Error('Ngày kết thúc phải sau ngày bắt đầu');
    const lastDay = prepared.reduce((m, p) => Math.max(m, p.day), -Infinity);
    if (!isFinite(lastDay)) throw new Error('Không có dòng bán hợp lệ để dự báo');
    if (s <= lastDay) throw new Error(`Ngày bắt đầu phải sau ngày cuối có dữ liệu (${dmyIso(isoDay(lastDay))})`);
    offset = s - lastDay - 1;
    o.horizon = e - s + 1;
  }
  const bad = validateEvents(o.events ?? []);
  if (bad) throw new Error(bad);
  const events = splitMixed(o.events ?? []);
  const skuRows = o.level === 'sku' || events.some((e) => e.keys?.some(isSkuKey)) ? prepareLines(lines, 'sku', clean).rows : [];
  const finish = (model: ReturnType<typeof forecastSales>, ev: EventSpec[]): Omit<Result, 'prep' | 'options' | 'level'> => {
    if (o.level === 'sku') return splitToSkus(model, skuRows, historyDays, ev);
    const { _internal: _drop, ...rest } = model;
    void _drop;
    return rest;
  };
  const model = forecastSales(prepared, o.horizon, historyDays, 16, offset, events, skuRows);
  const result = finish(model, events);
  if (events.length && model._internal.events) {
    // Same backtest without the calendar, so the page can show whether it helped.
    const plain = finish(forecastSales(prepared, o.horizon, historyDays, 16, offset), []);
    result.events = { ...model._internal.events, scoreWith: result.backtest.scores[result.method] ?? null, scoreWithout: plain.backtest.scores[plain.method] ?? null };
  }
  return { ...result, level: o.level, prep: stats, options: o };
}
