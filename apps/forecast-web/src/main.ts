import type { Options, Result, Series } from './forecast';
import { downloadXlsx, type Cell } from './xlsx-write';

const MAX_FILE_MB = 60;
const WEEKDAY = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

// ---------- small DOM helpers (text only, never innerHTML) ----------
type Attrs = Record<string, string | number | boolean | undefined>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') el.className = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== false) el.append(k);
  return el;
}
const SVG = 'http://www.w3.org/2000/svg';
function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- formatting ----------
const nf0 = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
const num = (v: number, d = 0) => (d ? nf1 : nf0).format(v);
const pct = (v: number | null | undefined) => (v == null || !isFinite(v) ? '—' : `${nf0.format(v * 100)}%`);
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const dmy = (iso: string) => `${dm(iso)}/${iso.slice(0, 4)}`;
const dayHead = (iso: string) => `${WEEKDAY[new Date(`${iso}T00:00:00Z`).getUTCDay()]} ${dm(iso)}`;
function change(now: number, before: number): string {
  if (!before) return now ? 'mới' : '—';
  const c = now / before - 1;
  return `${c >= 0 ? '+' : ''}${pct(c)}`;
}

// ---------- form ----------
const form = $<HTMLFormElement>('form');
const fileInput = $<HTMLInputElement>('file');
const drop = $('drop');
const runBtn = $<HTMLButtonElement>('run');
const statusEl = $('status');
const results = $('results');
let file: File | null = null;

function setErr(id: string, msg: string, input?: HTMLElement) {
  $(id).textContent = msg;
  if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
}

function validateFile(f: File | null): string {
  if (!f) return 'Hãy chọn file đơn hàng.';
  const ext = f.name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'xls') return 'File .xls cũ chưa được hỗ trợ. Hãy mở bằng Excel và lưu lại dạng .xlsx.';
  if (!['xlsx', 'csv', 'txt'].includes(ext)) return 'Chỉ nhận file Excel .xlsx hoặc .csv.';
  if (f.size === 0) return 'File rỗng.';
  if (f.size > MAX_FILE_MB * 1024 * 1024) return `File lớn hơn ${MAX_FILE_MB} MB.`;
  return '';
}

function setFile(f: File | null) {
  file = f;
  $('file-name').textContent = f ? `${f.name} · ${num(f.size / 1024 / 1024, 1)} MB` : '';
  setErr('file-err', f ? validateFile(f) : '', fileInput);
}

fileInput.addEventListener('change', () => setFile(fileInput.files?.[0] ?? null));
for (const ev of ['dragenter', 'dragover'] as const)
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop'] as const)
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => {
  const f = e.dataTransfer?.files?.[0];
  if (f) setFile(f);
});

function readInt(id: string, min: number, max: number, label: string): number | null {
  const input = $<HTMLInputElement>(id);
  const raw = input.value.trim();
  const v = Number(raw);
  const msg = !raw ? `Hãy nhập ${label}.` : !Number.isInteger(v) || v < min || v > max ? `${label[0].toUpperCase()}${label.slice(1)} phải là số nguyên từ ${num(min)} đến ${num(max)}.` : '';
  setErr(`${id}-err`, msg, input);
  return msg ? null : v;
}
for (const [id, min, max, label] of [['horizon', 1, 28, 'số ngày dự báo'], ['maxUnits', 1, 100000, 'ngưỡng đơn sỉ']] as const)
  $(id).addEventListener('input', () => readInt(id, min, max, label));

let worker: Worker | null = null;
function compute(f: File, options: Options): Promise<Result> {
  worker?.terminate();
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  return new Promise((resolve, reject) => {
    w.onmessage = (e: MessageEvent<{ ok: boolean; result?: Result; error?: string }>) => {
      w.terminate();
      if (e.data.ok && e.data.result) resolve(e.data.result);
      else reject(new Error(e.data.error ?? 'Không tính được dự báo.'));
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'Trình duyệt không chạy được bộ tính toán.')); };
    f.arrayBuffer().then((data) => w.postMessage({ name: f.name, data, options }, [data]), reject);
  });
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('form-err').textContent = '';
  const fileMsg = validateFile(file);
  setErr('file-err', fileMsg, fileInput);
  const horizon = readInt('horizon', 1, 28, 'số ngày dự báo');
  const maxUnits = readInt('maxUnits', 1, 100000, 'ngưỡng đơn sỉ');
  if (fileMsg || horizon == null || maxUnits == null || !file) {
    (form.querySelector('[aria-invalid="true"]') as HTMLElement | null)?.focus();
    return;
  }
  const options: Options = {
    level: $<HTMLSelectElement>('level').value === 'sku' ? 'sku' : 'model',
    horizon,
    maxUnitsPerOrder: maxUnits,
    excludeZeroPrice: $<HTMLInputElement>('excludeZero').checked,
    subtractReturns: $<HTMLInputElement>('subtractReturns').checked,
  };
  runBtn.disabled = true;
  statusEl.textContent = 'Đang đọc file và thử các cách dự báo…';
  const t0 = performance.now();
  try {
    const r = await compute(file, options);
    statusEl.textContent = `Xong sau ${num((performance.now() - t0) / 1000, 1)} giây.`;
    render(r);
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    statusEl.textContent = '';
    $('form-err').textContent = err instanceof Error ? err.message : String(err);
  } finally {
    runBtn.disabled = false;
  }
});

// ---------- results ----------
let current: Result | null = null;
let selected: string | null = null;
let query = '';
let showDormant = false;

function render(r: Result) {
  current = r;
  selected = null;
  query = '';
  showDormant = false;
  results.hidden = false;
  results.replaceChildren(
    statsRow(r),
    h('div', { class: 'two' }, h('div', { class: 'card', id: 'chart-card' }), methodCard(r)),
    h('div', { class: 'card', id: 'table-card' }),
  );
  renderChart();
  renderTable();
}

function stat(label: string, value: string, hint?: string) {
  return h('div', { class: 'stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), hint ? h('p', { class: 'hint' }, hint) : null);
}

function levelLabel(r: Result) { return r.level === 'sku' ? 'mã màu/size' : 'mẫu'; }
function period(r: Result) { return `${dm(r.forecastDates[0])} – ${dm(r.forecastDates[r.forecastDates.length - 1])}`; }

function statsRow(r: Result) {
  const t = r.totals;
  const score = r.backtest.scores[r.method];
  return h('div', { class: 'stats' },
    stat(`Dự báo ${r.horizon} ngày tới`, `${num(t.forecastTotal)} sp`, `${period(r)} · thường trong khoảng ${num(Math.floor(t.low))}–${num(Math.ceil(t.high))}`),
    stat('7 ngày gần nhất', `${num(t.last7Total)} sp`, `Dự báo ${change(t.forecastTotal * (7 / r.horizon), t.last7Total)} so với tuần này${r.horizon !== 7 ? ' (quy về 7 ngày)' : ''}`),
    stat('7 ngày trước đó', `${num(t.prev7Total)} sp`, `Tuần này ${change(t.last7Total, t.prev7Total)}`),
    stat('Sai lệch khi thử lại', score ? `±${pct(score.weeklyWape)}` : '—', score ? `mỗi ${levelLabel(r)} / ${r.backtest.days} ngày · tổng shop ±${pct(score.totalError)}` : 'Chưa đủ dữ liệu để thử lại'),
  );
}

function methodCard(r: Result) {
  const scores = r.backtest.modelLevelScores ?? r.backtest.scores;
  const score = r.backtest.scores[r.method];
  const p = r.prep;
  const o = r.options;
  const parts: (Node | null)[] = [
    h('h2', {}, 'Cách tính'),
    h('p', { class: 'small' }, 'Phương pháp được chọn: ', h('strong', {}, r.methodLabel), `. Đã thử ${Object.keys(scores).length} cách trên ${r.backtest.windows} tuần gần nhất (${dm(r.backtest.from)} – ${dm(r.backtest.to)}), mỗi lần chỉ dùng dữ liệu trước tuần đó, rồi giữ cách sai lệch ít nhất.`),
    h('ul', {}, ...Object.entries(scores).sort((a, b) => a[1].weeklyWape - b[1].weeklyWape).map(([k, sc]) =>
      h('li', { class: k === r.method ? 'best' : '' }, h('span', {}, r.backtest.labels[k] ?? k), h('span', {}, `±${pct(sc.weeklyWape)}${sc.partial ? '*' : ''}`)))),
    r.backtest.modelLevelScores && score ? h('p', { class: 'hint' }, `Sai lệch trong danh sách tính theo mẫu. Khi chia theo màu/size: ±${pct(score.weeklyWape)} mỗi mã.`) : null,
    r.backtest.stockCoverage != null
      ? h('p', { class: 'note' }, 'Cột ', h('strong', {}, 'Nên chuẩn bị'), ` là số lượng đủ bán trong khoảng 8/10 trường hợp. Khi thử lại trên ${r.backtest.windows} tuần gần nhất, mức này đủ hàng ở ${pct(r.backtest.stockCoverage)} số lần.`)
      : null,
    h('p', { class: 'hint' }, `Dữ liệu ${dmy(r.dataStart)} – ${dmy(r.dataEnd)} (${num(r.dataDays)} ngày). Dùng ${num(p.usedLines)} dòng bán (${num(p.usedUnits)} sản phẩm) từ ${num(p.orders)} đơn. Đã loại ${num(p.cancelledOrders)} đơn huỷ${o.excludeZeroPrice ? ` và ${num(p.zeroPriceLines)} dòng giá 0đ` : ''}${o.subtractReturns ? `, trừ ${num(p.returnedUnits)} sản phẩm trả lại` : ''}.`),
    p.bulkOrders.length
      ? h('p', { class: 'hint' }, `Đã bỏ ${p.bulkOrders.length} đơn sỉ / bất thường (trên ${num(o.maxUnitsPerOrder ?? 0)} sp/đơn, tổng ${num(p.bulkUnits)} sp): ${p.bulkOrders.slice(0, 5).map((b) => `${b.orderId} ngày ${dm(b.date)} (${num(b.units)} sp)`).join(', ')}.`)
      : null,
    o.excludeZeroPrice && p.excludedTopItems.length
      ? h('p', { class: 'hint' }, `Hàng 0đ bị loại nhiều nhất: ${p.excludedTopItems.slice(0, 4).map((i) => `${i.name} (${num(i.units)})`).join(', ')}.`)
      : null,
    h('p', { class: 'hint' }, 'Dữ liệu càng dài (từ 6 tháng trở lên) dự báo càng sát. Dịp lễ, khuyến mãi, hết hàng không có trong dữ liệu sẽ không được tính tới.'),
  ];
  return h('div', { class: 'card method' }, ...parts);
}

// ---------- chart ----------
function niceTicks(max: number, count = 5): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((st) => st >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) out.push(+v.toFixed(6));
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

function renderChart() {
  const r = current;
  const card = document.getElementById('chart-card');
  if (!r || !card) return;
  const focus = r.series.find((x) => x.key === selected);
  const hist = focus ? focus.history : r.totals.history;
  const fc = focus ? focus.forecast : r.totals.forecast;
  const dates = [...r.historyDates, ...r.forecastDates];
  const nH = r.historyDates.length;
  const vals = [...hist, ...fc];
  const W = 760, H = 300, L = 44, R = 12, T = 12, B = 30;
  const ticks = niceTicks(Math.max(1, ...vals.filter((v) => v != null && isFinite(v))));
  const yMax = ticks[ticks.length - 1];
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, dates.length - 1);
  const y = (v: number) => T + (H - T - B) * (1 - v / yMax);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Biểu đồ số sản phẩm bán mỗi ngày${focus ? ` của ${focus.key}` : ''}, gồm ${nH} ngày đã bán và ${fc.length} ngày dự báo` });
  for (const t of ticks) {
    svg.append(s('line', { x1: L, x2: W - R, y1: y(t), y2: y(t), stroke: 'var(--viz-grid)', 'stroke-width': 1 }));
    svg.append(s('text', { x: L - 6, y: y(t) + 4, 'text-anchor': 'end' }, num(t, t % 1 ? 1 : 0)));
  }
  const every = Math.max(1, Math.ceil(dates.length / 8));
  dates.forEach((d, i) => {
    if ((dates.length - 1 - i) % every === 0) svg.append(s('text', { x: x(i), y: H - 8, 'text-anchor': 'middle' }, dm(d)));
  });
  svg.append(s('line', { x1: L, x2: W - R, y1: y(0), y2: y(0), stroke: 'var(--viz-axis)', 'stroke-width': 1 }));
  // forecast region shading
  svg.append(s('rect', { x: x(nH - 1), y: T, width: x(dates.length - 1) - x(nH - 1), height: H - T - B, fill: 'var(--band)' }));
  const path = (pts: [number, number][]) => pts.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const hp: [number, number][] = [];
  hist.forEach((v, i) => { if (v != null && isFinite(v)) hp.push([i, v]); });
  const fp: [number, number][] = hp.length ? [hp[hp.length - 1]] : [];
  fc.forEach((v, i) => fp.push([nH + i, v]));
  svg.append(s('path', { d: path(hp), fill: 'none', stroke: 'var(--series-1)', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  svg.append(s('path', { d: path(fp), fill: 'none', stroke: 'var(--series-2)', 'stroke-width': 2, 'stroke-dasharray': '5 4', 'stroke-linejoin': 'round' }));
  const guide = s('line', { y1: T, y2: H - B, stroke: 'var(--viz-axis)', 'stroke-width': 1, visibility: 'hidden' });
  const dot = s('circle', { r: 4, fill: 'var(--surface)', 'stroke-width': 2, visibility: 'hidden' });
  svg.append(guide, dot);

  const tip = h('div', { class: 'tip', hidden: true });
  const wrap = h('div', { class: 'chart' }, svg, tip);
  svg.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const i = Math.max(0, Math.min(dates.length - 1, Math.round(((px - L) / (W - L - R)) * (dates.length - 1))));
    const isF = i >= nH;
    const v = isF ? fc[i - nH] : hist[i];
    if (v == null || !isFinite(v)) { tip.hidden = true; return; }
    guide.setAttribute('x1', String(x(i))); guide.setAttribute('x2', String(x(i))); guide.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', String(x(i))); dot.setAttribute('cy', String(y(v)));
    dot.setAttribute('stroke', isF ? 'var(--series-2)' : 'var(--series-1)'); dot.setAttribute('visibility', 'visible');
    tip.replaceChildren(h('strong', {}, dayHead(dates[i])), h('br'), `${isF ? 'Dự báo' : 'Đã bán'}: ${num(v, isF ? 1 : 0)} sp`);
    tip.hidden = false;
    const left = (x(i) / W) * rect.width;
    tip.style.left = `${Math.min(rect.width - 140, Math.max(0, left + 10))}px`;
    tip.style.top = `${(y(v) / H) * rect.height - 50}px`;
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; guide.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });

  card.replaceChildren(
    h('div', { class: 'card-head' },
      h('div', {}, h('h2', {}, focus ? `${focus.key} · ${focus.name}` : 'Tổng số sản phẩm bán ra mỗi ngày'),
        h('p', { class: 'hint' }, focus ? 'Bấm lại dòng đang chọn trong bảng để xem tổng cả shop' : 'Bấm một dòng trong bảng bên dưới để xem riêng sản phẩm đó')),
      h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'sw1' }), 'Đã bán'), h('span', {}, h('i', { class: 'sw2' }), 'Dự báo'))),
    wrap,
  );
}

// ---------- table ----------
function visibleRows(r: Result): Series[] {
  const q = query.trim().toLowerCase();
  return r.series.filter((x) => (showDormant || !x.dormant) && (!q || x.key.toLowerCase().includes(q) || x.name.toLowerCase().includes(q)));
}

function renderTable() {
  const r = current;
  const card = document.getElementById('table-card');
  if (!r || !card) return;
  const dormantCount = r.series.filter((x) => x.dormant).length;
  const search = h('input', { type: 'search', placeholder: 'Tìm mã hoặc tên', 'aria-label': 'Tìm sản phẩm', value: query });
  search.addEventListener('input', () => { query = search.value; renderBody(); });
  const toggle = dormantCount
    ? (() => {
        const cb = h('input', { type: 'checkbox', checked: showDormant });
        cb.addEventListener('change', () => { showDormant = cb.checked; renderBody(); });
        return h('label', {}, cb, `Hiện ${dormantCount} ${levelLabel(r)} không bán 8 tuần qua`);
      })()
    : null;
  const dl = h('button', { type: 'button', class: 'btn' }, 'Tải Excel');
  dl.addEventListener('click', () => exportXlsx(r));
  const head = ['Mã', 'Tên', '7 ngày gần nhất', 'Dự báo', 'Khoảng', 'Nên chuẩn bị', 'Thay đổi', ...r.forecastDates.map(dayHead)];
  const table = h('table', {},
    h('caption', { class: 'sr' }, `Bảng dự báo theo ${levelLabel(r)}`),
    h('thead', {}, h('tr', {}, ...head.map((c) => h('th', { scope: 'col' }, c)))),
    h('tbody', { id: 'tbody' }), h('tfoot', { id: 'tfoot' }));
  card.replaceChildren(
    h('div', { class: 'card-head' }, h('h2', {}, `Dự báo theo ${levelLabel(r)} · ${period(r)}`), h('div', { class: 'toolbar' }, toggle, search, dl)),
    h('div', { class: 'table-wrap' }, table),
  );
  renderBody();
}

function renderBody() {
  const r = current;
  if (!r) return;
  const rows = visibleRows(r);
  const tbody = $('tbody');
  const frag = document.createDocumentFragment();
  for (const x of rows) {
    const active = x.key === selected;
    const tr = h('tr', { 'aria-selected': active ? 'true' : 'false', tabindex: 0, title: 'Bấm để xem biểu đồ của sản phẩm này' },
      h('td', { class: 'key' }, x.key),
      h('td', { class: 'name' }, x.name, x.lowData ? h('span', { class: 'badge' }, 'Ít dữ liệu') : null, x.dormant ? h('span', { class: 'badge' }, 'Không bán 8 tuần') : null),
      h('td', {}, num(x.last7Total)),
      h('td', { class: 'strong' }, num(x.forecastTotal)),
      h('td', { class: 'dim' }, `${num(Math.floor(x.low))}–${num(Math.ceil(x.high))}`),
      h('td', { class: 'strong' }, num(x.stock80)),
      h('td', { class: 'dim' }, change(x.forecastTotal, x.last7Total)),
      ...x.forecast.map((v) => h('td', { class: 'dim' }, num(v, 1))));
    const pick = () => { selected = active ? null : x.key; renderChart(); renderBody(); document.getElementById('chart-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); };
    tr.addEventListener('click', pick);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    frag.append(tr);
  }
  if (!rows.length) frag.append(h('tr', {}, h('td', { colspan: 7 + r.forecastDates.length, class: 'dim' }, 'Không có sản phẩm khớp.')));
  tbody.replaceChildren(frag);
  const sum = (f: (x: Series) => number) => rows.reduce((n, x) => n + f(x), 0);
  const fcDays = r.forecastDates.map((_, i) => sum((x) => x.forecast[i]));
  $('tfoot').replaceChildren(h('tr', {},
    h('td', {}, 'Tổng'),
    h('td', {}, rows.length === r.series.length ? `${r.seriesCount} ${levelLabel(r)}` : `${rows.length}/${r.seriesCount} ${levelLabel(r)} đang hiện`),
    h('td', {}, num(sum((x) => x.last7Total))),
    h('td', {}, num(sum((x) => x.forecastTotal))),
    h('td', {}, ''),
    h('td', {}, num(sum((x) => x.stock80))),
    h('td', {}, change(sum((x) => x.forecastTotal), sum((x) => x.last7Total))),
    ...fcDays.map((v) => h('td', {}, num(v, 1)))));
}

function exportXlsx(r: Result) {
  const head: Cell[] = ['Mã', 'Tên sản phẩm', `Đã bán 7 ngày gần nhất (${dm(r.historyDates[r.historyDates.length - 7] ?? r.dataStart)}–${dm(r.dataEnd)})`, `Dự báo tổng (${period(r)})`, 'Dự báo làm tròn', 'Thấp (10%)', 'Cao (90%)', 'Nên chuẩn bị (đủ 8/10 lần)', 'Thay đổi', ...r.forecastDates.map(dayHead), 'Ít dữ liệu'];
  const body: Cell[][] = r.series.map((x) => [x.key, x.name, x.last7Total, Math.round(x.forecastTotal * 10) / 10, Math.round(x.forecastTotal), Math.floor(x.low), Math.ceil(x.high), x.stock80, change(x.forecastTotal, x.last7Total), ...x.forecast.map((v) => Math.round(v * 10) / 10), x.lowData ? 'Có' : '']);
  const t = r.totals;
  const total: Cell[] = ['TỔNG', `${r.seriesCount} ${levelLabel(r)}`, t.last7Total, t.forecastTotal, Math.round(t.forecastTotal), Math.floor(t.low), Math.ceil(t.high), r.series.reduce((n, x) => n + x.stock80, 0), change(t.forecastTotal, t.last7Total), ...t.forecast.map((v) => Math.round(v * 10) / 10), ''];
  downloadXlsx(`du-bao-ban-hang-${r.forecastDates[0]}.xlsx`, [head, ...body, total], 'Dự báo', [16, 36, 18, 18, 12, 10, 10, 16, 10, ...r.forecastDates.map(() => 10), 10]);
}
