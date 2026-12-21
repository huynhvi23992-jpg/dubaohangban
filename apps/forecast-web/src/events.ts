/**
 * Event calendar: holidays, promotions, new arrivals, stock-outs, seasons
 * and market trends.
 *
 * Past events (inside the data) are taken out of the "normal" sales the
 * forecaster learns from: each affected day is replaced by the average of
 * the 28 normal days before it. The ratio actual / normal on those days is
 * the event's learned effect, pooled per event type.
 *
 * Effects are applied as day multipliers on the forecast. In the backtest an
 * event's own days use the effect learned from the OTHER events of its type
 * (leave-one-out), so the reported error is not flattered by the event itself.
 *
 * An event can target whole models ("181") or colours/sizes ("181-NAUMOCHA"
 * matches every size of that colour, "181-NAUMOCHA-L" one SKU). Colour/size
 * events are applied on the SKU grid; at model level their lost sales are
 * added back to the model, and on affected days the model is scaled by
 * 1 - share × (1 - multiplier) of the SKUs concerned.
 *
 * Seasons ("Theo mùa") learn per product and per season name: "Mùa nóng"
 * on model 181 uses how 181 sold in the OTHER "Mùa nóng" events (e.g. last
 * year's), so kaki can drop while polo rises in the same season. A product
 * with too little history in that season falls back to the season's pooled
 * ratio over all its products. Other types pool per type, as before.
 */

export type EventType = 'promo' | 'holiday' | 'arrival' | 'stockout' | 'season' | 'trend' | 'other';

export const EVENT_LABELS: Record<EventType, string> = {
  promo: 'Khuyến mãi',
  holiday: 'Lễ, Tết',
  arrival: 'Hàng mới về',
  stockout: 'Hết hàng',
  season: 'Theo mùa',
  trend: 'Xu thế thị trường',
  other: 'Khác',
};

export interface EventSpec {
  type: EventType;
  /** YYYY-MM-DD, inclusive */
  from: string;
  to: string;
  name?: string;
  /** Model codes ("181") or colour/size codes ("181-NAUMOCHA", "181-NAUMOCHA-L"); empty = all products. */
  keys?: string[];
  /** Expected change as a fraction (0.5 = +50%). Empty = learn from past events of the same type. */
  effect?: number | null;
}

export interface EventInfo {
  type: EventType;
  label: string;
  name: string;
  from: string;
  to: string;
  scope: string;
  /** Seasons: learned multiplier per model (or colour/size) for the forecast. */
  byProduct?: { key: string; multiplier: number; source: 'own' | 'season' }[];
  /** Number of products (series of the grid it was applied on) it touches. */
  matched: number;
  pastDays: number;
  futureDays: number;
  actualUnits: number;
  normalUnits: number;
  multiplier: number | null;
  source: 'fixed' | 'user' | 'learned' | 'none';
  unknownKeys: string[];
}

export interface EventTypeInfo {
  type: EventType;
  label: string;
  events: number;
  ratio: number | null;
}

export interface EventsInfo {
  items: EventInfo[];
  types: EventTypeInfo[];
  warnings: string[];
}

export interface Grid {
  h: Float64Array[];
  mat: Float64Array[];
  keys: string[];
  firstDay: number;
  nDays: number;
}

const MIN_NORMAL_UNITS = 5;
const clampRatio = (r: number) => Math.min(5, Math.max(0.2, r));
const DAY_MS = 86_400_000;
const toDay = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
export const isSkuKey = (k: string) => k.includes('-');
const up = (s: string) => s.toUpperCase();

/** Does event key K select series key `sk`? */
function matches(K: string, sk: string, modelOf: (k: string) => string): boolean {
  const k = up(K.trim());
  if (isSkuKey(k)) {
    const s = up(sk);
    return s === k || s.startsWith(`${k}-`);
  }
  return up(modelOf(sk)) === k;
}

export function validateEvents(events: EventSpec[]): string | null {
  if (events.length > 100) return 'Tối đa 100 sự kiện';
  for (const [i, e] of events.entries()) {
    const n = `Sự kiện ${i + 1}`;
    if (!(e.type in EVENT_LABELS)) return `${n}: loại sự kiện không hợp lệ`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(e.to ?? '') || !Number.isFinite(toDay(e.from)) || !Number.isFinite(toDay(e.to)))
      return `${n}: hãy chọn đủ ngày bắt đầu và kết thúc`;
    if (toDay(e.to) < toDay(e.from)) return `${n}: ngày kết thúc phải sau ngày bắt đầu`;
    if (toDay(e.to) - toDay(e.from) > 366) return `${n}: dài tối đa 1 năm`;
    if (e.effect != null && !(Number.isFinite(e.effect) && e.effect >= -1 && e.effect <= 10)) return `${n}: mức ảnh hưởng phải từ -100% đến +1000%`;
    if (e.keys && e.keys.some((k) => !/^[\p{L}\p{N}_.]{1,40}(-[\p{L}\p{N}_.]{1,40}){0,3}$/u.test(k))) return `${n}: mã mẫu hoặc mã màu/size không hợp lệ`;
    if ((e.name ?? '').length > 80) return `${n}: tên quá dài`;
  }
  return null;
}

type Ev = EventSpec & { id: number; a: number; b: number; series: number[] };

/** Event effects on one grid (models or SKUs) for the events given. */
interface Core {
  ev: Ev[];
  clean: Float64Array[];
  /** multiplier on day t; past days use leave-one-out ratios */
  mult: (s: number, t: number) => number;
  A: Map<number, number>;
  B: Map<number, number>;
  learnable: (e: Ev) => boolean;
  multOf: (e: Ev, loo: boolean) => { m: number | null; source: EventInfo['source'] };
  multOfS: (e: Ev, s: number, loo: boolean) => { m: number | null; own: boolean };
}

/** Events learn together when they share this key: seasons by name, other types by type. */
const groupOf = (e: EventSpec) => (e.type === 'season' ? `season|${(e.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')}` : e.type);
type Pooled = { A: Map<number, number>; B: Map<number, number>; type: Map<number, EventType>; group: Map<number, string> };

function core(all: EventSpec[], ids: number[], g: Grid, modelOf: (k: string) => string, pooled: Pooled): Core {
  const { h, mat, keys, firstDay, nDays } = g;
  const S = h.length;
  const ev: Ev[] = ids.map((id) => {
    const e = all[id];
    const series = keys.map((k, s) => (!e.keys?.length || e.keys.some((K) => matches(K, k, modelOf)) ? s : -1)).filter((s) => s >= 0);
    return { ...e, id, a: toDay(e.from) - firstDay, b: toDay(e.to) - firstDay, series };
  });
  const mark: Int32Array[] = Array.from({ length: S }, () => new Int32Array(nDays).fill(-1));
  const isOut = (id: number) => all[id].type === 'stockout';
  for (const e of ev)
    for (const s of e.series)
      for (let t = Math.max(0, e.a); t <= Math.min(nDays - 1, e.b); t++) if (mark[s][t] < 0 || !isOut(mark[s][t])) mark[s][t] = e.id; // stock-out wins

  const clean = h.map((r) => Float64Array.from(r));
  const normal = h.map(() => new Float64Array(nDays));
  for (let s = 0; s < S; s++)
    for (let t = 0; t < nDays; t++) {
      if (mark[s][t] < 0) continue;
      let sum = 0, n = 0;
      for (let u = t - 1; u >= 0 && n < 28 && u >= t - 120; u--) if (mark[s][u] < 0 && !Number.isNaN(mat[s][u])) { sum += h[s][u]; n++; }
      if (n < 7) for (let u = t + 1; u < nDays && n < 28 && u <= t + 120; u++) if (mark[s][u] < 0 && !Number.isNaN(mat[s][u])) { sum += h[s][u]; n++; }
      normal[s][t] = n ? sum / n : 0;
      clean[s][t] = normal[s][t];
    }
  const A = new Map<number, number>(), B = new Map<number, number>();
  const As = new Map<number, Float64Array>(), Bs = new Map<number, Float64Array>();
  for (let s = 0; s < S; s++)
    for (let t = 0; t < nDays; t++) {
      const id = mark[s][t];
      if (id < 0) continue;
      if (!As.has(id)) { As.set(id, new Float64Array(S)); Bs.set(id, new Float64Array(S)); }
      As.get(id)![s] += h[s][t];
      Bs.get(id)![s] += normal[s][t];
      A.set(id, (A.get(id) ?? 0) + h[s][t]);
      B.set(id, (B.get(id) ?? 0) + normal[s][t]);
      pooled.A.set(id, (pooled.A.get(id) ?? 0) + h[s][t]);
      pooled.B.set(id, (pooled.B.get(id) ?? 0) + normal[s][t]);
      pooled.type.set(id, all[id].type);
      pooled.group.set(id, groupOf(all[id]));
    }
  const learnable = (e: Ev) => e.type !== 'stockout' && (B.get(e.id) ?? 0) >= MIN_NORMAL_UNITS;
  // ratios pool over every grid's events of the same type (model and colour/size events)
  const ratioFor = (group: string, exclude: number | null): number | null => {
    let a = 0, b = 0;
    for (const [id, gr] of pooled.group) if (gr === group && id !== exclude && pooled.type.get(id) !== 'stockout' && (pooled.B.get(id) ?? 0) >= MIN_NORMAL_UNITS) { a += pooled.A.get(id) ?? 0; b += pooled.B.get(id) ?? 0; }
    return b >= MIN_NORMAL_UNITS ? clampRatio(a / b) : null;
  };
  const multOf = (e: Ev, loo: boolean): { m: number | null; source: EventInfo['source'] } => {
    if (e.type === 'stockout') return { m: 0, source: 'fixed' };
    if (e.effect != null) return { m: 1 + e.effect, source: 'user' };
    const r = ratioFor(groupOf(e), loo ? e.id : null);
    return r == null ? { m: null, source: 'none' } : { m: r, source: 'learned' };
  };
  // seasons: this product's own ratio in the other events of the same season
  const multOfS = (e: Ev, s: number, loo: boolean): { m: number | null; own: boolean } => {
    if (e.type === 'season' && e.effect == null) {
      const gr = groupOf(e);
      let a = 0, b = 0;
      for (const o of ev) if (o.id !== (loo ? e.id : -1) && groupOf(o) === gr) { a += As.get(o.id)?.[s] ?? 0; b += Bs.get(o.id)?.[s] ?? 0; }
      if (b >= MIN_NORMAL_UNITS) return { m: clampRatio(a / b), own: true };
    }
    return { m: multOf(e, loo).m, own: false };
  };
  const byId = new Map(ev.map((e) => [e.id, e]));
  let pastCache: Float64Array[] | null = null;
  const past = () => {
    if (pastCache) return pastCache;
    pastCache = h.map(() => new Float64Array(nDays).fill(1));
    for (let s = 0; s < S; s++) for (let t = 0; t < nDays; t++) if (mark[s][t] >= 0) pastCache[s][t] = multOfS(byId.get(mark[s][t])!, s, true).m ?? 1;
    return pastCache;
  };
  const fut = new Map<number, number>();
  const mult = (s: number, t: number) => {
    if (t < nDays) return past()[s][t];
    let m = 1, out = false;
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i];
      if (t < e.a || t > e.b || !e.series.includes(s)) continue;
      if (e.type === 'stockout') { out = true; break; }
      if (m === 1) {
        const k = e.id * S + s;
        if (!fut.has(k)) fut.set(k, multOfS(e, s, false).m ?? 1);
        m = fut.get(k)!;
      }
    }
    return out ? 0 : m;
  };
  return { ev, clean, mult, A, B, learnable, multOf, multOfS };
}

export interface EventContext {
  clean: Float64Array[];
  /** Multiplier for series s on day index t (t may be >= nDays); `upto` = data the shares may use. */
  mult: (s: number, t: number, upto?: number) => number;
  info: EventsInfo;
}

function describe(all: EventSpec[], cores: { c: Core; g: Grid; modelOf: (k: string) => string }[], knownModels: Set<string>, knownSkus: string[]): EventsInfo {
  const warnings: string[] = [];
  const items: EventInfo[] = all.map((spec, id) => {
    const hit = cores.map(({ c, g }) => ({ e: c.ev.find((x) => x.id === id), c, g })).find((x) => x.e)!;
    const { e, c, g } = hit as { e: Ev; c: Core; g: Grid };
    const label = EVENT_LABELS[spec.type];
    const pastDays = Math.max(0, Math.min(g.nDays - 1, e.b) - Math.max(0, e.a) + 1);
    const futureDays = Math.max(0, e.b - Math.max(g.nDays, e.a) + 1);
    const unknownKeys = (spec.keys ?? []).filter((K) => (isSkuKey(K) ? !knownSkus.some((s) => up(s) === up(K) || up(s).startsWith(`${up(K)}-`)) : !knownModels.has(up(K))));
    const { m, source } = c.multOf(e, false);
    const tag = `${label} ${spec.name ? `“${spec.name}” ` : ''}(${dm(spec.from)}–${dm(spec.to)})`;
    if (!e.series.length) warnings.push(`${tag}: không tìm thấy ${spec.keys?.length ? `mã ${spec.keys.map(up).join(', ')}` : 'sản phẩm nào'} trong file nên chưa được dùng.`);
    else if (futureDays > 0 && source === 'none')
      warnings.push(spec.type === 'season'
        ? `${tag}: dữ liệu cũ chưa có mùa ${spec.name ? `“${spec.name}”` : 'nào'} được ghi trong lịch, nên dự báo chưa tính mùa này. Hãy ghi thêm mùa đó của năm trước (cùng tên) hoặc nhập % dự kiến.`
        : `${tag}: chưa có đợt ${label.toLowerCase()} nào trong dữ liệu cũ để tự tính mức ảnh hưởng, nên dự báo chưa cộng thêm. Hãy nhập % dự kiến nếu muốn tính.`);
    if (unknownKeys.length && e.series.length) warnings.push(`Không tìm thấy mã ${unknownKeys.join(', ')} trong file.`);
    return {
      type: spec.type, label, name: spec.name ?? '', from: spec.from, to: spec.to,
      scope: spec.keys?.length ? spec.keys.map(up).join(', ') : 'Tất cả sản phẩm',
      matched: e.series.length, pastDays, futureDays,
      actualUnits: Math.round(c.A.get(id) ?? 0), normalUnits: Math.round(c.B.get(id) ?? 0),
      multiplier: m == null ? null : Math.round(m * 100) / 100, source, unknownKeys,
      ...(spec.type === 'season' && spec.effect == null && futureDays > 0
        ? { byProduct: e.series.flatMap((s) => { const r = c.multOfS(e, s, false); return r.m == null ? [] : [{ key: g.keys[s], multiplier: Math.round(r.m * 100) / 100, source: r.own ? 'own' as const : 'season' as const }]; }) }
        : {}),
    };
  });
  const types: EventTypeInfo[] = (Object.keys(EVENT_LABELS) as EventType[])
    .filter((t) => t !== 'season' && all.some((e) => e.type === t)) // seasons are learned per name and product: see items
    .map((t) => {
      if (t === 'stockout') return { type: t, label: EVENT_LABELS[t], events: all.filter((e) => e.type === t).length, ratio: 0 };
      let a = 0, b = 0, n = 0;
      for (const { c } of cores) for (const e of c.ev) if (e.type === t && c.learnable(e)) { a += c.A.get(e.id) ?? 0; b += c.B.get(e.id) ?? 0; n++; }
      return { type: t, label: EVENT_LABELS[t], events: n, ratio: b >= MIN_NORMAL_UNITS ? clampRatio(a / b) : null };
    });
  return { items, types, warnings };
}

/**
 * Context for the grid the forecaster works on.
 * - SKU level: `grid` is the SKU grid; every event is applied there.
 * - Model level: `grid` is the model grid; pass `sku` so colour/size events can be applied
 *   on SKUs and folded into the models. `shares(clean, upto)` gives each SKU's share of its model.
 */
export function buildEventContext(
  events: EventSpec[],
  grid: Grid,
  modelOf: (k: string) => string,
  sku?: { grid: Grid; groups: number[]; shares: (clean: Float64Array[], upto: number) => number[] },
): EventContext {
  const pooled: Pooled = { A: new Map(), B: new Map(), type: new Map(), group: new Map() };
  const allIds = events.map((_, i) => i);
  const skuIds = sku ? allIds.filter((i) => events[i].keys?.some(isSkuKey)) : [];
  // An event with both model and colour/size codes is split by the caller; see splitMixed().
  const modelIds = allIds.filter((i) => !skuIds.includes(i));
  const knownModels = new Set(grid.keys.map((k) => up(modelOf(k))));
  const knownSkus = sku ? sku.grid.keys : grid.keys;

  if (!sku || !skuIds.length) {
    const c = core(events, allIds, grid, modelOf, pooled);
    return { clean: c.clean, mult: (s, t) => c.mult(s, t), info: describe(events, [{ c, g: grid, modelOf }], knownModels, knownSkus) };
  }

  // colour/size events on the SKU grid first
  const skuModelOf = (k: string) => k.split('-')[0];
  const sc = core(events, skuIds, sku.grid, skuModelOf, pooled);
  const nG = grid.h.length;
  const adjH = grid.h.map((r) => Float64Array.from(r));
  const touched: number[][] = Array.from({ length: nG }, () => []);
  for (let i = 0; i < sku.grid.h.length; i++) {
    const gi = sku.groups[i];
    if (gi < 0) continue;
    let any = false;
    for (let t = 0; t < grid.nDays; t++) {
      const d = sc.clean[i][t] - sku.grid.h[i][t];
      if (d !== 0) { adjH[gi][t] += d; any = true; }
    }
    if (any || sc.ev.some((e) => e.series.includes(i))) touched[gi].push(i);
  }
  const mc = core(events, modelIds, { ...grid, h: adjH }, modelOf, pooled);
  const shareCache = new Map<number, number[]>();
  const shareAt = (upto: number) => shareCache.get(upto) ?? shareCache.set(upto, sku.shares(sc.clean, upto)).get(upto)!;
  const mult = (g: number, t: number, upto = grid.nDays) => {
    let m = mc.mult(g, t);
    if (touched[g].length) {
      const sh = shareAt(Math.min(upto, grid.nDays));
      let lost = 0;
      for (const i of touched[g]) lost += sh[i] * (1 - sc.mult(i, t));
      m *= Math.max(0, 1 - lost);
    }
    return m;
  };
  return { clean: mc.clean, mult, info: describe(events, [{ c: mc, g: grid, modelOf }, { c: sc, g: sku.grid, modelOf: skuModelOf }], knownModels, knownSkus) };
}

/** Split events that mix model codes and colour/size codes into one event per kind. */
export function splitMixed(events: EventSpec[]): EventSpec[] {
  return events.flatMap((e) => {
    const k = e.keys ?? [];
    const a = k.filter((x) => !isSkuKey(x)), b = k.filter(isSkuKey);
    return a.length && b.length ? [{ ...e, keys: a }, { ...e, keys: b }] : [e];
  });
}
