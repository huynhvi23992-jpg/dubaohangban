/**
 * Event calendar: holidays, promotions, new arrivals, stock-outs.
 *
 * Past events (inside the data) are taken out of the "normal" sales the
 * forecaster learns from: each affected day is replaced by the average of
 * the 28 normal days before it. The ratio actual / normal on those days is
 * the event's learned effect, pooled per event type.
 *
 * Effects are applied as day multipliers on the forecast. In the backtest an
 * event's own days use the effect learned from the OTHER events of its type
 * (leave-one-out), so the reported error is not flattered by the event itself.
 */

export type EventType = 'promo' | 'holiday' | 'arrival' | 'stockout' | 'other';

export const EVENT_LABELS: Record<EventType, string> = {
  promo: 'Khuyến mãi',
  holiday: 'Lễ, Tết',
  arrival: 'Hàng mới về',
  stockout: 'Hết hàng',
  other: 'Khác',
};

export interface EventSpec {
  type: EventType;
  /** YYYY-MM-DD, inclusive */
  from: string;
  to: string;
  name?: string;
  /** Model codes (part before the first "-"); empty = all products. */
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
  /** Days of the event inside the data / inside the forecast window. */
  pastDays: number;
  futureDays: number;
  /** Units actually sold vs the normal level on the past days (in scope). */
  actualUnits: number;
  normalUnits: number;
  /** Multiplier applied to forecast days, and where it came from. */
  multiplier: number | null;
  source: 'fixed' | 'user' | 'learned' | 'none';
  /** Codes in `keys` that match no product in the file. */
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

const MIN_NORMAL_UNITS = 5;
const clampRatio = (r: number) => Math.min(5, Math.max(0.2, r));

export interface EventContext {
  /** Sales with event days replaced by normal levels. */
  clean: Float64Array[];
  /** Backtest day multipliers (leave-one-out), series x days. */
  pastMult: Float64Array[];
  /** Multiplier for series s on day index t (t may be >= nDays). */
  mult: (s: number, t: number) => number;
  info: EventsInfo;
}

const DAY_MS = 86_400_000;
const toDay = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);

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
    if (e.keys && e.keys.some((k) => !/^[\p{L}\p{N}_.]{1,40}$/u.test(k))) return `${n}: mã mẫu không hợp lệ`;
    if ((e.name ?? '').length > 80) return `${n}: tên quá dài`;
  }
  return null;
}

/**
 * @param keys series keys of the matrix
 * @param modelOf maps a series key to its model code (identity at model level)
 */
export function buildEventContext(events: EventSpec[], h: Float64Array[], mat: Float64Array[], keys: string[], modelOf: (k: string) => string, firstDay: number, nDays: number): EventContext {
  const S = h.length;
  const models = keys.map(modelOf);
  const knownModels = new Set(models);
  const ev = events.map((e, id) => {
    const scope = e.keys?.length ? new Set(e.keys.map((k) => k.trim().toUpperCase())) : null;
    const series = models.map((m, s) => (!scope || scope.has(m.toUpperCase()) ? s : -1)).filter((s) => s >= 0);
    return { ...e, id, a: toDay(e.from) - firstDay, b: toDay(e.to) - firstDay, series, scope };
  });

  // mark past event days per series (later events win on overlap)
  const mark: Int32Array[] = Array.from({ length: S }, () => new Int32Array(nDays).fill(-1));
  for (const e of ev) for (const s of e.series) for (let t = Math.max(0, e.a); t <= Math.min(nDays - 1, e.b); t++) mark[s][t] = e.id;

  // normal level for marked days: mean of the 28 previous unmarked days (else the next 28)
  const clean = h.map((r) => Float64Array.from(r));
  const normal = h.map(() => new Float64Array(nDays));
  for (let s = 0; s < S; s++) {
    for (let t = 0; t < nDays; t++) {
      if (mark[s][t] < 0) continue;
      let sum = 0, n = 0;
      for (let u = t - 1; u >= 0 && n < 28 && u >= t - 120; u--) if (mark[s][u] < 0 && !Number.isNaN(mat[s][u])) { sum += h[s][u]; n++; }
      if (n < 7) for (let u = t + 1; u < nDays && n < 28 && u <= t + 120; u++) if (mark[s][u] < 0 && !Number.isNaN(mat[s][u])) { sum += h[s][u]; n++; }
      const v = n ? sum / n : 0;
      normal[s][t] = v;
      clean[s][t] = v;
    }
  }

  // learned effect per event and per type
  const A = new Map<number, number>(), B = new Map<number, number>();
  for (let s = 0; s < S; s++) for (let t = 0; t < nDays; t++) {
    const id = mark[s][t];
    if (id < 0) continue;
    A.set(id, (A.get(id) ?? 0) + h[s][t]);
    B.set(id, (B.get(id) ?? 0) + normal[s][t]);
  }
  const learnable = (e: (typeof ev)[number]) => e.type !== 'stockout' && (B.get(e.id) ?? 0) >= MIN_NORMAL_UNITS;
  const ratioFor = (type: EventType, exclude: number | null): number | null => {
    let a = 0, b = 0;
    for (const e of ev) if (e.type === type && e.id !== exclude && learnable(e)) { a += A.get(e.id) ?? 0; b += B.get(e.id) ?? 0; }
    return b >= MIN_NORMAL_UNITS ? clampRatio(a / b) : null;
  };
  const multOf = (e: (typeof ev)[number], loo: boolean): { m: number | null; source: EventInfo['source'] } => {
    if (e.type === 'stockout') return { m: 0, source: 'fixed' };
    if (e.effect != null) return { m: 1 + e.effect, source: 'user' };
    const r = ratioFor(e.type, loo ? e.id : null);
    return r == null ? { m: null, source: 'none' } : { m: r, source: 'learned' };
  };

  const pastMult = h.map(() => new Float64Array(nDays).fill(1));
  for (let s = 0; s < S; s++) for (let t = 0; t < nDays; t++) {
    const id = mark[s][t];
    if (id < 0) continue;
    const m = multOf(ev[id], true).m;
    pastMult[s][t] = m ?? 1;
  }

  const futureMult = ev.map((e) => multOf(e, false));
  const mult = (s: number, t: number) => {
    if (t < nDays) return pastMult[s][t];
    let m = 1;
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i];
      if (t >= e.a && t <= e.b && e.series.includes(s)) { m = futureMult[i].m ?? 1; break; }
    }
    return m;
  };

  const warnings: string[] = [];
  const items: EventInfo[] = ev.map((e, i) => {
    const pastDays = Math.max(0, Math.min(nDays - 1, e.b) - Math.max(0, e.a) + 1);
    const futureDays = Math.max(0, e.b - Math.max(nDays, e.a) + 1);
    const unknownKeys = e.scope ? [...e.scope].filter((k) => ![...knownModels].some((m) => m.toUpperCase() === k)) : [];
    const { m, source } = futureMult[i];
    const label = EVENT_LABELS[e.type];
    if (!e.series.length) warnings.push(`${label} ${e.name ? `“${e.name}” ` : ''}(${dm(e.from)}–${dm(e.to)}): không có mã mẫu nào khớp trong file nên chưa được dùng.`);
    else if (futureDays > 0 && source === 'none')
      warnings.push(`${label} ${e.name ? `“${e.name}” ` : ''}(${dm(e.from)}–${dm(e.to)}): chưa có đợt ${label.toLowerCase()} nào trong dữ liệu cũ để tự tính mức ảnh hưởng, nên dự báo chưa cộng thêm. Hãy nhập % dự kiến nếu muốn tính.`);
    if (unknownKeys.length && e.series.length) warnings.push(`Không tìm thấy mã mẫu ${unknownKeys.join(', ')} trong file.`);
    return {
      type: e.type,
      label,
      name: e.name ?? '',
      from: e.from,
      to: e.to,
      scope: e.scope ? [...e.scope].join(', ') : 'Tất cả sản phẩm',
      pastDays,
      futureDays,
      actualUnits: Math.round(A.get(e.id) ?? 0),
      normalUnits: Math.round(B.get(e.id) ?? 0),
      multiplier: m == null ? null : Math.round(m * 100) / 100,
      source,
      unknownKeys,
    };
  });
  const types: EventTypeInfo[] = (Object.keys(EVENT_LABELS) as EventType[])
    .filter((t) => ev.some((e) => e.type === t))
    .map((t) => ({ type: t, label: EVENT_LABELS[t], events: ev.filter((e) => e.type === t && learnable(e)).length, ratio: t === 'stockout' ? 0 : ratioFor(t, null) }));
  return { clean, pastMult, mult, info: { items, types, warnings } };
}

const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
