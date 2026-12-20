'use client';

/**
 * Small dependency-free SVG charts following the dataviz method:
 * one y-axis, thin marks (2px lines, 4px rounded bar ends), recessive grid, hover tooltips /
 * crosshair, legend for ≥ 2 series, text in text tokens, and a table view for every chart.
 * Colors come from CSS variables (validated reference palette; dark mode has its own steps).
 */
import { ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { fmtNumber } from '@/lib/format';

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (!isFinite(min) || !isFinite(max)) return [0];
  if (min === max) return [min];
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? mag * 10;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 0.001; v += step) ticks.push(Number(v.toPrecision(12)));
  // The top tick must cover the maximum, otherwise the highest marks are clipped.
  while ((ticks.at(-1) ?? start) < max - step * 0.001) ticks.push(Number(((ticks.at(-1) ?? start) + step).toPrecision(12)));
  return ticks;
}

const compact = (n: number) => new Intl.NumberFormat('vi-VN', { notation: 'compact', maximumFractionDigits: 2 }).format(n);

/** Frame: title, optional legend, chart/table toggle (table is the accessible fallback). */
export function ChartFrame({
  title,
  description,
  legend,
  table,
  children,
}: {
  title: string;
  description?: string;
  legend?: { name: string; color: string }[];
  table: { head: string[]; rows: (string | number)[][] };
  children: ReactNode;
}) {
  const [showTable, setShowTable] = useState(false);
  const id = useId();
  return (
    <figure className="space-y-2" aria-labelledby={`${id}-t`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <figcaption id={`${id}-t`} className="text-sm font-semibold">
            {title}
          </figcaption>
          {description && <p className="text-xs text-subtle">{description}</p>}
        </div>
        <button type="button" onClick={() => setShowTable((s) => !s)} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted" aria-pressed={showTable}>
          {showTable ? 'Xem biểu đồ' : 'Xem bảng'}
        </button>
      </div>
      {legend && legend.length >= 2 && (
        <ul className="flex flex-wrap gap-4 text-xs" aria-label="Chú giải">
          {legend.map((l) => (
            <li key={l.name} className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: l.color }} aria-hidden />
              {l.name}
            </li>
          ))}
        </ul>
      )}
      {showTable ? (
        <div className="max-h-80 overflow-auto rounded border border-border">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">{title}</caption>
            <thead className="sticky top-0 bg-muted">
              <tr>
                {table.head.map((h) => (
                  <th key={h} scope="col" className="px-2 py-1.5 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {table.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} className="px-2 py-1 tabular-nums">
                      {typeof c === 'number' ? fmtNumber(c, Math.abs(c) >= 100 ? 0 : 4) : c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div aria-hidden="true">{children}</div>
      )}
    </figure>
  );
}

function Tooltip({ x, y, width, children }: { x: number; y: number; width: number; children: ReactNode }) {
  const left = Math.min(Math.max(x + 12, 0), width - 180);
  return (
    <div className="pointer-events-none absolute z-10 w-44 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs shadow-lg" style={{ left, top: Math.max(0, y - 8) }}>
      {children}
    </div>
  );
}

export interface LineSeries {
  name: string;
  points: { x: number; y: number | null }[];
}

/** Multi-series line chart (≤ 3 series, one y-axis) with crosshair + tooltip. */
export function LineChart({
  title,
  description,
  series,
  height = 220,
  formatX = (x) => new Date(x).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }),
  formatY = compact,
  yLabel,
}: {
  title: string;
  description?: string;
  series: LineSeries[];
  height?: number;
  formatX?: (x: number) => string;
  formatY?: (y: number) => string;
  yLabel: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const s = series.slice(0, 3);
  const xs = useMemo(() => Array.from(new Set(s.flatMap((x) => x.points.map((p) => p.x)))).sort((a, b) => a - b), [s]);
  const ys = s.flatMap((x) => x.points.map((p) => p.y).filter((v): v is number => v != null));
  const m = { l: 48, r: 12, t: 8, b: 24 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;
  const yMax = Math.max(0, ...ys);
  const yMin = Math.min(0, ...ys);
  const ticks = niceTicks(yMin, yMax || 1);
  const top = ticks.at(-1) ?? 1;
  const bottom = ticks[0] ?? 0;
  const xMin = xs[0] ?? 0;
  const xMax = xs.at(-1) ?? 1;
  const sx = (x: number) => m.l + (xMax === xMin ? iw / 2 : ((x - xMin) / (xMax - xMin)) * iw);
  const sy = (y: number) => m.t + ih - ((y - bottom) / (top - bottom || 1)) * ih;

  const legend = s.map((x, i) => ({ name: x.name, color: SERIES[i] }));
  const table = { head: ['Thời điểm', ...s.map((x) => x.name)], rows: xs.map((x) => [formatX(x), ...s.map((ser) => ser.points.find((p) => p.x === x)?.y ?? '—')]) };

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left + m.l;
    let best = 0;
    xs.forEach((x, i) => {
      if (Math.abs(sx(x) - px) < Math.abs(sx(xs[best]) - px)) best = i;
    });
    setHover(xs.length ? best : null);
  };

  return (
    <ChartFrame title={title} description={description} legend={legend} table={table}>
      <div ref={ref} className="relative w-full">
        {xs.length === 0 ? (
          <p className="flex items-center justify-center text-sm text-subtle" style={{ height }}>
            Chưa có dữ liệu trong khoảng thời gian này
          </p>
        ) : (
          <svg width={width} height={height} role="img" aria-label={`${title}: ${yLabel}`}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={m.l} x2={width - m.r} y1={sy(t)} y2={sy(t)} stroke="var(--viz-grid)" strokeWidth={1} />
                <text x={m.l - 6} y={sy(t)} textAnchor="end" dominantBaseline="middle" className="fill-subtle text-[10px]">
                  {formatY(t)}
                </text>
              </g>
            ))}
            {[xs[0], xs[Math.floor(xs.length / 2)], xs.at(-1)!]
              .filter((v, i, a) => a.indexOf(v) === i)
              .map((x) => (
                <text key={x} x={sx(x)} y={height - 6} textAnchor="middle" className="fill-subtle text-[10px]">
                  {formatX(x)}
                </text>
              ))}
            {s.map((ser, i) => {
              const pts = ser.points.filter((p) => p.y != null).sort((a, b) => a.x - b.x);
              const d = pts.map((p, j) => `${j ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.y as number).toFixed(1)}`).join('');
              return (
                <g key={ser.name} className="viz-mark">
                  <path d={d} fill="none" stroke={SERIES[i]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                  {pts.length === 1 && <circle cx={sx(pts[0].x)} cy={sy(pts[0].y as number)} r={4} fill={SERIES[i]} />}
                </g>
              );
            })}
            {hover != null && (
              <g>
                <line x1={sx(xs[hover])} x2={sx(xs[hover])} y1={m.t} y2={m.t + ih} stroke="var(--viz-axis)" strokeWidth={1} strokeDasharray="3 3" />
                {s.map((ser, i) => {
                  const p = ser.points.find((q) => q.x === xs[hover]);
                  return p?.y != null ? <circle key={ser.name} cx={sx(p.x)} cy={sy(p.y)} r={4} fill={SERIES[i]} stroke="var(--viz-surface)" strokeWidth={2} /> : null;
                })}
              </g>
            )}
            <rect x={m.l} y={m.t} width={iw} height={ih} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
          </svg>
        )}
        {hover != null && xs[hover] != null && (
          <Tooltip x={sx(xs[hover])} y={m.t} width={width}>
            <p className="mb-1 font-medium">{formatX(xs[hover])}</p>
            {s.map((ser, i) => (
              <p key={ser.name} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1">
                  <span className="inline-block h-2 w-2 rounded-sm" style={{ background: SERIES[i] }} />
                  {ser.name}
                </span>
                <span className="tabular-nums">{(() => {
                  const v = ser.points.find((p) => p.x === xs[hover])?.y;
                  return v == null ? '—' : formatY(v);
                })()}</span>
              </p>
            ))}
          </Tooltip>
        )}
      </div>
    </ChartFrame>
  );
}

/** Horizontal bar chart for one measure across categories (feature importance, metric by model). */
export function BarChart({
  title,
  description,
  items,
  valueLabel,
  formatValue = (v: number) => fmtNumber(v, 4),
  highlight,
}: {
  title: string;
  description?: string;
  items: { label: string; value: number }[];
  valueLabel: string;
  formatValue?: (v: number) => string;
  highlight?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const rowH = 22;
  const gap = 2;
  const labelW = Math.min(180, Math.floor(width * 0.35));
  const valueW = 64;
  const iw = Math.max(40, width - labelW - valueW - 8);
  const max = Math.max(...items.map((i) => Math.abs(i.value)), 1e-9);
  const height = items.length * (rowH + gap);
  return (
    <ChartFrame title={title} description={description} table={{ head: ['Mục', valueLabel], rows: items.map((i) => [i.label, i.value]) }}>
      <div ref={ref} className="relative w-full">
        <svg width={width} height={height} role="img" aria-label={title}>
          {items.map((it, i) => {
            const y = i * (rowH + gap);
            const w = Math.max(2, (Math.abs(it.value) / max) * iw);
            return (
              <g key={it.label} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <rect x={0} y={y} width={width} height={rowH} fill={hover === i ? 'rgb(var(--muted))' : 'transparent'} />
                <text x={labelW - 8} y={y + rowH / 2} textAnchor="end" dominantBaseline="middle" className="fill-fg text-[11px]">
                  {it.label.length > 26 ? `${it.label.slice(0, 25)}…` : it.label}
                </text>
                <path
                  className="viz-mark"
                  d={`M${labelW},${y + 3} h${w - 4} a4,4 0 0 1 4,4 v${rowH - 14} a4,4 0 0 1 -4,4 h${-(w - 4)} z`}
                  fill={highlight && it.label !== highlight ? 'var(--seq-100)' : 'var(--series-1)'}
                />
                <text x={labelW + w + 6} y={y + rowH / 2} dominantBaseline="middle" className="fill-subtle text-[11px] tabular-nums">
                  {formatValue(it.value)}
                </text>
              </g>
            );
          })}
        </svg>
        {hover != null && (
          <Tooltip x={labelW} y={hover * (rowH + gap) + rowH} width={width}>
            <p className="font-medium">{items[hover].label}</p>
            <p className="tabular-nums">
              {valueLabel}: {formatValue(items[hover].value)}
            </p>
          </Tooltip>
        )}
      </div>
    </ChartFrame>
  );
}

/** Histogram from precomputed bin edges/counts (2px gaps between bars, rounded tops). */
export function Histogram({ title, edges, counts, height = 160 }: { title: string; edges: number[]; counts: number[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const m = { l: 36, r: 4, t: 6, b: 20 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;
  const max = Math.max(...counts, 1);
  const bw = counts.length ? iw / counts.length : iw;
  const ticks = niceTicks(0, max, 3);
  const top = ticks.at(-1) || 1;
  const label = (i: number) => `${compact(edges[i])} – ${compact(edges[i + 1])}`;
  return (
    <ChartFrame title={title} table={{ head: ['Khoảng', 'Số dòng'], rows: counts.map((c, i) => [label(i), c]) }}>
      <div ref={ref} className="relative w-full">
        <svg width={width} height={height} role="img" aria-label={title}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.l} x2={width - m.r} y1={m.t + ih - (t / top) * ih} y2={m.t + ih - (t / top) * ih} stroke="var(--viz-grid)" />
              <text x={m.l - 4} y={m.t + ih - (t / top) * ih} textAnchor="end" dominantBaseline="middle" className="fill-subtle text-[10px]">
                {compact(t)}
              </text>
            </g>
          ))}
          {counts.map((c, i) => {
            const h = (c / top) * ih;
            const x = m.l + i * bw + 1;
            const w = Math.max(1, bw - 2);
            const r = Math.min(4, w / 2, h);
            return (
              <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <rect x={m.l + i * bw} y={m.t} width={bw} height={ih} fill="transparent" />
                {c > 0 && (
                  <path
                    className="viz-mark"
                    d={`M${x},${m.t + ih} v${-(h - r)} a${r},${r} 0 0 1 ${r},${-r} h${w - 2 * r} a${r},${r} 0 0 1 ${r},${r} v${h - r} z`}
                    fill={hover === i ? 'var(--seq-700)' : 'var(--series-1)'}
                  />
                )}
              </g>
            );
          })}
          {edges.length > 1 && (
            <>
              <text x={m.l} y={height - 4} className="fill-subtle text-[10px]">
                {compact(edges[0])}
              </text>
              <text x={width - m.r} y={height - 4} textAnchor="end" className="fill-subtle text-[10px]">
                {compact(edges.at(-1)!)}
              </text>
            </>
          )}
        </svg>
        {hover != null && (
          <Tooltip x={m.l + hover * bw} y={m.t} width={width}>
            <p className="font-medium">{label(hover)}</p>
            <p className="tabular-nums">{fmtNumber(counts[hover])} dòng</p>
          </Tooltip>
        )}
      </div>
    </ChartFrame>
  );
}

function mix(a: [number, number, number], b: [number, number, number], t: number) {
  return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(' ')})`;
}
const hex = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];

/**
 * Heatmap. `mode="sequential"` (one hue light→dark, e.g. confusion matrix) or
 * `mode="diverging"` (two hues with a neutral gray midpoint, e.g. correlation −1…1).
 * Every cell also prints its value, so identity never relies on color alone.
 */
export function Heatmap({ title, description, rows, cols, matrix, mode, rowLabel, colLabel }: { title: string; description?: string; rows: string[]; cols: string[]; matrix: (number | null)[][]; mode: 'sequential' | 'diverging'; rowLabel: string; colLabel: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<[number, number] | null>(null);
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const read = () => setDark(document.documentElement.dataset.theme === 'dark');
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  const n = cols.length;
  const labelW = Math.min(120, Math.floor(width * 0.25));
  const cell = Math.max(14, Math.min(48, Math.floor((width - labelW) / Math.max(n, 1))));
  const flat = matrix.flat().filter((v): v is number => v != null);
  const max = Math.max(...flat.map(Math.abs), 1e-9);
  // Selected (not flipped) steps per theme.
  const seqLo = hex(dark ? '#1d2a3a' : '#eaf3fe');
  const seqHi = hex(dark ? '#84b9f3' : '#0e3d7e');
  const mid = hex(dark ? '#3a3a3a' : '#e6e6e6');
  const neg = hex(dark ? '#e76624' : '#c0501c');
  const pos = hex(dark ? '#338ced' : '#1b64be');
  const color = (v: number | null) => {
    if (v == null) return 'transparent';
    if (mode === 'sequential') return mix(seqLo, seqHi, Math.abs(v) / max);
    return v >= 0 ? mix(mid, pos, Math.min(1, v)) : mix(mid, neg, Math.min(1, -v));
  };
  const textOn = (v: number | null) => {
    if (v == null) return 'rgb(var(--fg))';
    const t = mode === 'sequential' ? Math.abs(v) / max : Math.abs(v);
    return t > 0.55 ? (dark ? '#0e0e0f' : '#ffffff') : 'rgb(var(--fg))';
  };
  const showValues = cell >= 30;
  const height = rows.length * cell + 64;
  return (
    <ChartFrame
      title={title}
      description={description}
      table={{ head: [`${rowLabel} \\ ${colLabel}`, ...cols], rows: rows.map((r, i) => [r, ...matrix[i].map((v) => (v == null ? '—' : v))]) }}
    >
      <div ref={ref} className="relative w-full overflow-x-auto">
        <svg width={Math.max(width, labelW + n * cell + 8)} height={height} role="img" aria-label={title}>
          {cols.map((c, j) => (
            <text key={c} x={labelW + j * cell + cell / 2} y={height - 52} textAnchor="end" transform={`rotate(-40 ${labelW + j * cell + cell / 2} ${height - 52})`} className="fill-subtle text-[10px]">
              {c.length > 14 ? `${c.slice(0, 13)}…` : c}
            </text>
          ))}
          {rows.map((r, i) => (
            <g key={r}>
              <text x={labelW - 6} y={i * cell + cell / 2} textAnchor="end" dominantBaseline="middle" className="fill-subtle text-[10px]">
                {r.length > 18 ? `${r.slice(0, 17)}…` : r}
              </text>
              {matrix[i].map((v, j) => (
                <g key={j} onMouseEnter={() => setHover([i, j])} onMouseLeave={() => setHover(null)}>
                  <rect className="viz-mark" x={labelW + j * cell + 1} y={i * cell + 1} width={cell - 2} height={cell - 2} rx={2} fill={color(v)} stroke={hover?.[0] === i && hover?.[1] === j ? 'rgb(var(--fg))' : 'none'} strokeWidth={2} />
                  {showValues && v != null && (
                    <text x={labelW + j * cell + cell / 2} y={i * cell + cell / 2} textAnchor="middle" dominantBaseline="middle" fontSize={10} fill={textOn(v)} className="tabular-nums">
                      {mode === 'diverging' ? v.toFixed(2) : compact(v)}
                    </text>
                  )}
                </g>
              ))}
            </g>
          ))}
        </svg>
        {hover && (
          <Tooltip x={labelW + hover[1] * cell} y={hover[0] * cell + cell} width={width}>
            <p>
              {rowLabel}: <span className="font-medium">{rows[hover[0]]}</span>
            </p>
            <p>
              {colLabel}: <span className="font-medium">{cols[hover[1]]}</span>
            </p>
            <p className="tabular-nums">Giá trị: {matrix[hover[0]][hover[1]] == null ? '—' : fmtNumber(matrix[hover[0]][hover[1]] as number, mode === 'diverging' ? 3 : 0)}</p>
          </Tooltip>
        )}
      </div>
    </ChartFrame>
  );
}
