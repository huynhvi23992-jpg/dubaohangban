import '@fontsource/libre-franklin/400.css';
import '@fontsource/libre-franklin/600.css';
import '@fontsource/libre-franklin/800.css';
import type { Options, Result, Series } from './forecast';
import { downloadXlsx, type Cell } from './xlsx-write';
import { EVENT_LABELS, type EventSpec, type EventType } from './events';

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
$('maxUnits').addEventListener('input', () => readInt('maxUnits', 1, 100000, 'ngưỡng đơn sỉ'));

// ---- forecast period ----
const isoLocal = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const periodValue = () => (form.querySelector('input[name="period"]:checked') as HTMLInputElement | null)?.value ?? '7';
const startInput = $<HTMLInputElement>('startDate');
const endInput = $<HTMLInputElement>('endDate');
function onPeriod() {
  const custom = periodValue() === 'custom';
  $('custom').hidden = !custom;
  $('period-hint').textContent = custom
    ? 'Chọn ngày sau ngày cuối cùng có trong file, dài tối đa 92 ngày.'
    : 'Tính từ ngày sau ngày cuối cùng có trong file.';
  if (custom && !startInput.value) {
    const tomorrow = isoLocal(new Date(Date.now() + 86_400_000));
    startInput.value = tomorrow;
    endInput.value = addDays(tomorrow, 29);
  }
  setErr('period-err', '');
}
form.querySelectorAll('input[name="period"]').forEach((el) => el.addEventListener('change', onPeriod));
for (const el of [startInput, endInput]) el.addEventListener('change', () => readPeriod());

// ---- event calendar editor (kept in this browser's localStorage) ----
interface EventRow { type: EventType; name: string; from: string; to: string; keys: string; pct: string }
const EV_STORE = 'dubao-hang-ban.events.v1';
let evRows: EventRow[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(EV_STORE) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && x.type in EVENT_LABELS).slice(0, 100).map((x) => ({ type: x.type, name: String(x.name ?? '').slice(0, 80), from: String(x.from ?? ''), to: String(x.to ?? ''), keys: String(x.keys ?? '').slice(0, 200), pct: String(x.pct ?? '') })) : [];
  } catch { return []; }
})();
const saveEvents = () => { try { localStorage.setItem(EV_STORE, JSON.stringify(evRows)); } catch { /* storage full or blocked: keep in memory */ } };
const evBox = $('events');

function renderEvents() {
  $('clear-events').hidden = evRows.length === 0;
  evBox.replaceChildren(...evRows.map((row, i) => {
    const typeSel = h('select', { 'aria-label': `Loại sự kiện ${i + 1}` }, ...(Object.entries(EVENT_LABELS) as [EventType, string][]).map(([v, l]) => h('option', { value: v, selected: v === row.type }, l)));
    const name = h('input', { type: 'text', maxlength: 80, placeholder: 'Tên (ví dụ Sale 12.12)', value: row.name, 'aria-label': `Tên sự kiện ${i + 1}` });
    const from = h('input', { type: 'date', value: row.from, 'aria-label': `Sự kiện ${i + 1} từ ngày` });
    const to = h('input', { type: 'date', value: row.to, 'aria-label': `Sự kiện ${i + 1} đến ngày` });
    const keys = h('input', { type: 'text', maxlength: 200, placeholder: 'Tất cả sản phẩm', value: row.keys, 'aria-label': `Sự kiện ${i + 1} áp dụng cho mã mẫu hoặc mã màu/size` });
    const pct = h('input', { type: 'number', min: -100, max: 1000, step: 1, inputmode: 'decimal', placeholder: row.type === 'stockout' ? '−100' : 'Tự học', value: row.type === 'stockout' ? '' : row.pct, disabled: row.type === 'stockout', 'aria-label': `Sự kiện ${i + 1} mức ảnh hưởng dự kiến, phần trăm` });
    const del = h('button', { type: 'button', class: 'btn ghost small-btn del', 'aria-label': `Xoá sự kiện ${i + 1}` }, '✕');
    const sync = () => {
      evRows[i] = { type: typeSel.value as EventType, name: name.value, from: from.value, to: to.value, keys: keys.value, pct: pct.value };
      saveEvents();
    };
    for (const el of [name, from, to, keys, pct]) el.addEventListener('input', sync);
    typeSel.addEventListener('change', () => { sync(); renderEvents(); });
    del.addEventListener('click', () => { evRows.splice(i, 1); saveEvents(); renderEvents(); });
    return h('div', { class: 'ev-row', 'data-i': i },
      h('label', { class: 'ev-type' }, h('span', {}, 'Loại'), typeSel),
      h('label', { class: 'ev-name' }, h('span', {}, 'Tên'), name),
      h('label', {}, h('span', {}, 'Từ ngày'), from),
      h('label', {}, h('span', {}, 'Đến ngày'), to),
      h('label', { class: 'ev-keys' }, h('span', {}, 'Áp dụng cho (mã mẫu / màu / size)'), keys),
      h('label', { class: 'ev-pct' }, h('span', {}, 'Ảnh hưởng %'), pct),
      del);
  }));
}
$('add-event').addEventListener('click', () => {
  const last = evRows[evRows.length - 1];
  evRows.push({ type: last?.type ?? 'promo', name: '', from: '', to: '', keys: '', pct: '' });
  saveEvents();
  renderEvents();
  (evBox.lastElementChild?.querySelector('input[type="date"]') as HTMLInputElement | null)?.focus();
});
$('clear-events').addEventListener('click', () => {
  if (!confirm('Xoá toàn bộ lịch sự kiện đã nhập?')) return;
  evRows = [];
  saveEvents();
  renderEvents();
});
renderEvents();

/** Validates the calendar; returns the events or null after showing an error. */
function readEvents(): EventSpec[] | null {
  evBox.querySelectorAll('.ev-row').forEach((el) => el.classList.remove('bad'));
  const out: EventSpec[] = [];
  for (const [i, r] of evRows.entries()) {
    const fail = (msg: string) => {
      setErr('events-err', `Sự kiện ${i + 1}: ${msg}`);
      evBox.querySelector(`[data-i="${i}"]`)?.classList.add('bad');
      return null;
    };
    if (!r.from || !r.to) return fail('hãy chọn đủ ngày bắt đầu và kết thúc.');
    if (daysBetween(r.from, r.to) < 0) return fail('ngày kết thúc phải sau ngày bắt đầu.');
    if (daysBetween(r.from, r.to) > 366) return fail('dài tối đa 1 năm.');
    const keys = r.keys.split(/[,;\s]+/).map((k) => k.trim()).filter(Boolean);
    if (keys.some((k) => !/^[\p{L}\p{N}_.]{1,40}(-[\p{L}\p{N}_.]{1,40}){0,3}$/u.test(k))) return fail('mã chỉ gồm chữ, số và dấu gạch ngang, cách nhau bằng dấu phẩy (ví dụ 169, 181-NAUMOCHA, 181-NAUMOCHA-L).');
    let effect: number | null = null;
    if (r.type !== 'stockout' && r.pct.trim() !== '') {
      const v = Number(r.pct);
      if (!Number.isFinite(v) || v < -100 || v > 1000) return fail('mức ảnh hưởng phải từ -100 đến 1000 (%).');
      effect = v / 100;
    }
    out.push({ type: r.type, from: r.from, to: r.to, name: r.name.trim() || undefined, keys: keys.length ? keys : undefined, effect });
  }
  setErr('events-err', '');
  return out;
}

/** Returns the period options, or null after showing an error. */
function readPeriod(): Pick<Options, 'horizon' | 'startDate' | 'endDate'> | null {
  const v = periodValue();
  if (v !== 'custom') { setErr('period-err', ''); return { horizon: Number(v) }; }
  const s = startInput.value, e = endInput.value;
  let msg = '';
  if (!s || !e) msg = 'Hãy chọn đủ ngày bắt đầu và ngày kết thúc.';
  else if (daysBetween(s, e) < 0) msg = 'Ngày kết thúc phải sau ngày bắt đầu.';
  else if (daysBetween(s, e) + 1 > 92) msg = `Khoảng đang chọn dài ${daysBetween(s, e) + 1} ngày. Hãy chọn tối đa 92 ngày.`;
  setErr('period-err', msg);
  startInput.setAttribute('aria-invalid', msg && !s ? 'true' : 'false');
  endInput.setAttribute('aria-invalid', msg ? 'true' : 'false');
  return msg ? null : { horizon: daysBetween(s, e) + 1, startDate: s, endDate: e };
}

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
  const periodOpts = readPeriod();
  const events = readEvents();
  const maxUnits = readInt('maxUnits', 1, 100000, 'ngưỡng đơn sỉ');
  if (fileMsg || periodOpts == null || events == null || maxUnits == null || !file) {
    (form.querySelector('[aria-invalid="true"]') as HTMLElement | null)?.focus();
    return;
  }
  const options: Options = {
    level: $<HTMLSelectElement>('level').value === 'sku' ? 'sku' : 'model',
    ...periodOpts,
    events,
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
    render(r, file.name);
    window.scrollTo({ top: 0 });
  } catch (err) {
    statusEl.textContent = '';
    $('form-err').textContent = err instanceof Error ? err.message : String(err);
  } finally {
    runBtn.disabled = false;
  }
});

// ---------- results: dashboard ----------
let current: Result | null = null;
let selected: string | null = null;
let query = '';
let showDormant = false;

const setup = $('setup');

const sumOf = (xs: number[]) => xs.reduce((n, v) => n + (isFinite(v) ? v : 0), 0);
/** Forecast scaled to 7 days so it compares with "last 7 days" whatever the horizon. */
const per7 = (r: Result, v: number) => (v * 7) / r.horizon;
/**
 * What a forecast total is compared with: the same number of past days when the
 * returned history is long enough, otherwise the last 7 days with the forecast scaled to 7 days.
 */
function base(r: Result, hist: number[], fcTotal: number): { now: number; before: number; label: string; same: boolean } {
  const n = r.horizon;
  if (hist.length >= n) return { now: fcTotal, before: sumOf(hist.slice(-n)), label: `${n} ngày gần nhất`, same: true };
  return { now: per7(r, fcTotal), before: sumOf(hist.slice(-7)), label: '7 ngày gần nhất (quy về 7 ngày)', same: false };
}
const gapDays = (r: Result) => daysBetween(r.dataEnd, r.forecastDates[0]) - 1;
const levelLabel = (r: Result) => (r.level === 'sku' ? 'mã màu/size' : 'mẫu');
const period = (r: Result) => `${dm(r.forecastDates[0])} – ${dm(r.forecastDates[r.forecastDates.length - 1])}`;

/** Complete 7-day blocks ending on the last data day. */
function weeks(hist: number[], dates: string[]): { start: string; total: number }[] {
  const out: { start: string; total: number }[] = [];
  for (let end = hist.length; end - 7 >= 0; end -= 7) {
    const seg = hist.slice(end - 7, end);
    out.unshift({ start: dates[end - 7], total: sumOf(seg.map((v) => (v == null || !isFinite(v) ? 0 : v))) });
  }
  return out;
}

// ---- shared tooltip ----
const tip = h('div', { class: 'tip', role: 'status', hidden: true });
document.body.append(tip);
function showTip(e: PointerEvent | FocusEvent, kids: (Node | string)[]) {
  tip.replaceChildren(...kids);
  tip.hidden = false;
  let x: number, y: number;
  if ('clientX' in e && e.clientX) { x = e.clientX; y = e.clientY; }
  else { const b = (e.target as Element).getBoundingClientRect(); x = b.left + b.width / 2; y = b.top; }
  const w = tip.offsetWidth, hh = tip.offsetHeight;
  tip.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, x + 14))}px`;
  tip.style.top = `${Math.max(8, y - hh - 12)}px`;
}
const hideTip = () => { tip.hidden = true; };
function hoverable(el: Element, kids: () => (Node | string)[]) {
  el.addEventListener('pointermove', (e) => showTip(e as PointerEvent, kids()));
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('focus', (e) => showTip(e as FocusEvent, kids()));
  el.addEventListener('blur', hideTip);
}

// ---- delta pill: icon + sign + label, colour only on the icon ----
function delta(now: number, before: number, suffix = ''): HTMLElement {
  if (!before) return h('span', { class: 'delta flat' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, '•'), now >= 0.5 ? 'mới bán' : 'không đổi');
  const c = now / before - 1;
  const dir = Math.abs(c) < 0.03 ? 'flat' : c > 0 ? 'up' : 'down';
  return h('span', { class: `delta ${dir}` },
    h('span', { class: 'ico', 'aria-hidden': 'true' }, dir === 'up' ? '▲' : dir === 'down' ? '▼' : '●'),
    h('span', { class: 'sr' }, dir === 'up' ? 'tăng ' : dir === 'down' ? 'giảm ' : 'gần như không đổi '),
    `${c > 0 ? '+' : ''}${pct(c)}${suffix}`);
}

function card(cls: string, title: string, sub: string | null, ...body: (Node | null)[]) {
  return h('section', { class: `card ${cls}` }, h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, title), sub ? h('p', { class: 'hint' }, sub) : null)), ...body);
}

function render(r: Result, fileName: string) {
  current = r;
  selected = null;
  query = '';
  showDormant = false;
  setup.hidden = true;
  results.hidden = false;
  const again = h('button', { type: 'button', class: 'btn ghost' }, 'Đổi file / thiết lập');
  again.addEventListener('click', () => { setup.hidden = false; setup.scrollIntoView({ behavior: 'smooth' }); fileInput.focus(); });
  const dl = h('button', { type: 'button', class: 'btn primary' }, '⬇ Tải Excel');
  dl.addEventListener('click', () => exportXlsx(r));
  results.replaceChildren(
    h('div', { class: 'filebar' },
      h('div', {},
        h('div', { class: 'eyebrow' }, 'Kết quả dự báo'),
        h('div', { class: 'filebar-name' }, fileName),
        h('div', { class: 'hint' }, `Dữ liệu ${dmy(r.dataStart)} – ${dmy(r.dataEnd)} (${num(r.dataDays)} ngày) · theo ${levelLabel(r)} · dự báo ${period(r)} (${num(r.horizon)} ngày)`)),
      h('div', { class: 'filebar-actions' }, again, dl)),
    h('div', { class: 'hero-row' }, heroCard(r), kpiGrid(r)),
    h('div', { class: 'grid-3' },
      card('span-2', 'Số lượng bán theo tuần', `${Math.min(12, weeks(r.totals.history, r.historyDates).length)} tuần gần nhất và dự báo · cột đỏ đậm là dự báo`, weeklyChart(r)),
      card('', 'Bán theo thứ trong tuần', 'Trung bình mỗi ngày, 8 tuần gần nhất', weekdayChart(r))),
    h('div', { class: 'grid-3' },
      h('section', { class: 'card span-2', id: 'chart-card' }),
      card('', r.horizon === 7 && !gapDays(r) ? 'Bán chạy nhất tuần tới' : `Bán chạy nhất ${period(r)}`, 'Bấm để xem biểu đồ riêng', topList(r))),
    h('div', { class: 'grid-3' },
      card('span-2', 'Biến động đáng chú ý', `Dự báo so với ${base(r, r.totals.history, 0).label}, xếp theo số lượng chênh lệch. Bấm để xem biểu đồ.`,
        h('div', { class: 'movers-cols' },
          h('div', {}, h('h3', {}, h('span', { class: 'delta up' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, '▲'), 'Đang tăng')), movers(r, 'up')),
          h('div', {}, h('h3', {}, h('span', { class: 'delta down' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, '▼'), 'Đang giảm')), movers(r, 'down')))),
      methodCard(r)),
    ...(r.events ? [eventsCard(r)] : []),
    h('section', { class: 'card', id: 'table-card' }),
  );
  renderChart();
  renderTable();
}

// ---- hero: the one number, its range and last week on one scale ----
function heroCard(r: Result) {
  const t = r.totals;
  const lo = Math.floor(t.low), hi = Math.ceil(t.high), f = t.forecastTotal;
  const b = base(r, t.history, f);
  const last = b.same ? b.before : null;
  const max = Math.max(hi, last ?? 0, 1) * 1.08;
  const at = (v: number) => `${((v / max) * 100).toFixed(2)}%`;
  const scale = h('div', { class: 'range', role: 'img', 'aria-label': `Dự báo ${num(f)} sản phẩm, thường trong khoảng ${num(lo)} đến ${num(hi)}${last != null ? `, 7 ngày gần nhất bán ${num(last)}` : ''}` },
    h('div', { class: 'range-track' }),
    h('div', { class: 'range-band' }),
    h('div', { class: 'range-mark' }),
    last != null ? h('div', { class: 'range-last' }) : null);
  const band = scale.querySelector('.range-band') as HTMLElement;
  band.style.left = at(lo);
  band.style.width = `calc(${at(hi)} - ${at(lo)})`;
  (scale.querySelector('.range-mark') as HTMLElement).style.left = at(f);
  if (last != null) (scale.querySelector('.range-last') as HTMLElement).style.left = at(last);
  const legend = h('div', { class: 'range-legend' },
    h('span', {}, h('i', { class: 'k-band' }), `Khoảng thường gặp ${num(lo)}–${num(hi)}`),
    h('span', {}, h('i', { class: 'k-mark' }), `Dự báo ${num(f)}`),
    last != null ? h('span', {}, h('i', { class: 'k-last' }), `${b.label} ${num(last)}`) : null);
  return h('section', { class: 'card hero' },
    h('div', { class: 'eyebrow' }, `Dự báo bán ${period(r)}${r.horizon !== 7 ? ` · ${num(r.horizon)} ngày` : ''}`),
    h('div', { class: 'hero-value' }, num(f), h('span', { class: 'unit' }, 'sản phẩm')),
    h('div', { class: 'hero-delta' }, delta(b.now, b.before), h('span', { class: 'hint' }, ` so với ${b.label} (${num(b.before)} sp)`)),
    scale, legend);
}

function sparkline(vals: number[], extra?: number): SVGSVGElement {
  const W = 120, H = 34, all = extra != null ? [...vals, extra] : vals;
  const mx = Math.max(1, ...all);
  const n = all.length;
  const x = (i: number) => 3 + (i * (W - 6)) / Math.max(1, n - 1);
  const y = (v: number) => H - 3 - (v / mx) * (H - 8);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark', 'aria-hidden': 'true' });
  svg.append(s('path', { d: vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''), fill: 'none', stroke: 'var(--series-1)', 'stroke-width': 1.75, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  if (extra != null) {
    svg.append(s('path', { d: `M${x(n - 2)},${y(vals[vals.length - 1])}L${x(n - 1)},${y(extra)}`, stroke: 'var(--series-2)', 'stroke-width': 1.75, 'stroke-dasharray': '3 2', fill: 'none' }));
    svg.append(s('circle', { cx: x(n - 1), cy: y(extra), r: 3, fill: 'var(--series-2)', stroke: 'var(--surface)', 'stroke-width': 1.5 }));
  } else svg.append(s('circle', { cx: x(n - 1), cy: y(vals[n - 1]), r: 3, fill: 'var(--series-1)', stroke: 'var(--surface)', 'stroke-width': 1.5 }));
  return svg;
}

function meter(v: number, label: string) {
  const m = h('div', { class: 'meter', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(v * 100), 'aria-label': label }, h('div', { class: 'meter-fill' }));
  (m.firstChild as HTMLElement).style.width = `${Math.max(0, Math.min(1, v)) * 100}%`;
  return m;
}

function kpi(label: string, value: string, ...rest: (Node | string | null)[]) {
  return h('div', { class: 'kpi' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), ...rest);
}

function kpiGrid(r: Result) {
  const t = r.totals;
  const score = r.backtest.scores[r.method];
  const wk = weeks(t.history, r.historyDates).map((w) => w.total);
  const stock = sumOf(r.series.map((x) => x.stock80));
  const active = r.series.filter((x) => !x.dormant).length;
  const growing = r.series.filter((x) => { const b = base(r, x.history, x.forecastTotal); return !x.dormant && b.before > 0 && b.now > b.before * 1.1; }).length;
  const cov = r.backtest.stockCoverage;
  return h('div', { class: 'kpis' },
    kpi('7 ngày gần nhất', `${num(t.last7Total)} sp`, h('div', { class: 'kpi-foot' }, delta(t.last7Total, t.prev7Total), h('span', { class: 'hint' }, ` so với 7 ngày trước (${num(t.prev7Total)})`)), sparkline(wk, per7(r, t.forecastTotal))),
    kpi('Nên chuẩn bị', `${num(stock)} sp`, h('p', { class: 'hint' }, cov != null ? `Cộng mức đủ hàng 8/10 lần của từng ${levelLabel(r)}. Khi thử lại, đủ hàng ${pct(cov)} số lần.` : `Cộng mức đủ hàng 8/10 lần của từng ${levelLabel(r)}.`), cov != null ? meter(cov, 'Tỷ lệ đủ hàng khi thử lại') : null),
    kpi('Độ chính xác', score ? `±${pct(score.weeklyWape)}` : '—', h('p', { class: 'hint' }, score ? `Sai lệch trung bình mỗi ${levelLabel(r)} khi thử dự báo ${num(r.backtest.days)} ngày. Cả shop: ±${pct(score.totalError)}.${r.events?.scoreWithout ? ` Nếu không dùng lịch sự kiện: ±${pct(r.events.scoreWithout.weeklyWape)}.` : ''}` : 'Chưa đủ dữ liệu để thử lại.'), score ? meter(1 - Math.min(1, score.totalError), 'Độ chính xác tổng shop') : null),
    kpi(`${levelLabel(r)[0].toUpperCase()}${levelLabel(r).slice(1)} đang bán`, num(active), h('p', { class: 'hint' }, `${num(growing)} ${levelLabel(r)} dự báo tăng trên 10% · ${num(r.series.length - active)} không bán 8 tuần qua`)),
  );
}

// ---- weekly bars: history in blue, forecast weeks in orange ----
function roundedBar(x: number, y: number, w: number, hgt: number, r = 4) {
  if (hgt <= 0) return '';
  const rr = Math.min(r, w / 2, hgt);
  return `M${x},${y + hgt}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + hgt}Z`;
}
function niceTicks(max: number, count = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((st) => st >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) out.push(+v.toFixed(6));
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}
function axes(svg: SVGSVGElement, ticks: number[], L: number, R: number, y: (v: number) => number) {
  for (const t of ticks) {
    svg.append(s('line', { x1: L, x2: R, y1: y(t), y2: y(t), stroke: t ? 'var(--viz-grid)' : 'var(--viz-axis)', 'stroke-width': 1 }));
    svg.append(s('text', { x: L - 6, y: y(t) + 4, 'text-anchor': 'end', class: 'tick' }, num(t, t % 1 ? 1 : 0)));
  }
}

function weeklyChart(r: Result) {
  const hist = weeks(r.totals.history, r.historyDates).slice(-12).map((w) => ({ ...w, kind: 'hist' as const, days: 7 }));
  const fc: { start: string; total: number; kind: 'fc'; days: number }[] = [];
  for (let i = 0; i < r.forecastDates.length; i += 7) {
    const seg = r.totals.forecast.slice(i, i + 7);
    fc.push({ start: r.forecastDates[i], total: sumOf(seg), kind: 'fc', days: seg.length });
  }
  const bars = [...hist, ...fc];
  const W = 760, H = 250, L = 40, R = W - 8, T = 22, B = 28;
  const ticks = niceTicks(Math.max(1, ...bars.map((b) => b.total)));
  const yMax = ticks[ticks.length - 1];
  const y = (v: number) => T + (H - T - B) * (1 - v / yMax);
  const slot = (R - L) / bars.length;
  const bw = Math.min(40, slot - 6);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Biểu đồ cột số lượng bán ${hist.length} tuần gần nhất và ${fc.length} tuần dự báo` });
  axes(svg, ticks, L, R, y);
  const prev = hist.length ? hist[hist.length - 1].total : 0;
  bars.forEach((b, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    const g = s('g', { tabindex: 0, class: 'mark' });
    g.append(s('rect', { x: L + i * slot, y: T, width: slot, height: H - T - B, fill: 'transparent' }));
    g.append(s('path', { d: roundedBar(x, y(b.total), bw, y(0) - y(b.total)), fill: b.kind === 'fc' ? (b.days < 7 ? 'var(--series-2-soft)' : 'var(--series-2)') : 'var(--series-1)' }));
    const showLabel = i === hist.length || i === hist.length - 1 || (b.kind === 'fc' && fc.length <= 4);
    if (showLabel) svg.append(s('text', { x: x + bw / 2, y: y(b.total) - 6, 'text-anchor': 'middle', class: 'val' }, num(b.total)));
    const every = Math.max(1, Math.ceil(bars.length / 10));
    if ((i - hist.length) % every === 0 || (i === bars.length - 1 && b.days < 7)) svg.append(s('text', { x: x + bw / 2, y: H - 9, 'text-anchor': 'middle', class: 'tick' }, b.days < 7 ? `${b.days} ngày` : dm(b.start)));
    hoverable(g, () => [h('strong', {}, `${b.kind === 'fc' ? 'Dự báo' : 'Tuần'} ${dm(b.start)}${b.days < 7 ? ` (${b.days} ngày)` : ''}`), h('br'), `${num(b.total)} sp`, ...(b.kind === 'fc' && b.days === 7 && prev ? [h('br'), `so với tuần gần nhất: ${change(b.total, prev)}`] : [])]);
    svg.append(g);
  });
  // separator between history and forecast
  const sx = L + hist.length * slot;
  svg.append(s('line', { x1: sx, x2: sx, y1: T - 14, y2: H - B, stroke: 'var(--viz-axis)', 'stroke-dasharray': '3 3', 'stroke-width': 1 }));
  svg.append(s('text', { x: sx + 4, y: T - 6, class: 'tick' }, 'Dự báo →'));
  const partial = fc.length && fc[fc.length - 1].days < 7 ? fc[fc.length - 1].days : 0;
  return h('div', {}, h('div', { class: 'chart wide' }, svg),
    partial ? h('p', { class: 'hint' }, `Cột cam nhạt cuối cùng chỉ gồm ${partial} ngày cuối của khoảng dự báo.`) : null,
    gapDays(r) > 0 ? h('p', { class: 'hint' }, `Khoảng dự báo bắt đầu ${gapDays(r)} ngày sau ngày cuối có dữ liệu.`) : null);
}

function weekdayChart(r: Result) {
  const hist = r.totals.history, dates = r.historyDates;
  const sums = Array(7).fill(0), cnt = Array(7).fill(0);
  for (let i = Math.max(0, hist.length - 56); i < hist.length; i++) {
    const v = hist[i];
    if (v == null || !isFinite(v)) continue;
    const d = new Date(`${dates[i]}T00:00:00Z`).getUTCDay(); // 0 = CN
    sums[d] += v; cnt[d]++;
  }
  const order = [1, 2, 3, 4, 5, 6, 0];
  const avg = order.map((d) => (cnt[d] ? sums[d] / cnt[d] : 0));
  const best = avg.indexOf(Math.max(...avg));
  const W = 360, H = 250, L = 32, R = W - 6, T = 22, B = 28;
  const ticks = niceTicks(Math.max(1, ...avg));
  const yMax = ticks[ticks.length - 1];
  const y = (v: number) => T + (H - T - B) * (1 - v / yMax);
  const slot = (R - L) / 7, bw = Math.min(30, slot - 8);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Trung bình bán mỗi ngày theo thứ; bán nhiều nhất vào ${WEEKDAY[order[best]]}` });
  axes(svg, ticks, L, R, y);
  avg.forEach((v, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    const g = s('g', { tabindex: 0, class: 'mark' });
    g.append(s('rect', { x: L + i * slot, y: T, width: slot, height: H - T - B, fill: 'transparent' }));
    g.append(s('path', { d: roundedBar(x, y(v), bw, y(0) - y(v)), fill: i === best ? 'var(--series-1)' : 'var(--series-1-soft)' }));
    svg.append(s('text', { x: x + bw / 2, y: H - 9, 'text-anchor': 'middle', class: i === best ? 'tick strong' : 'tick' }, WEEKDAY[order[i]]));
    if (i === best) svg.append(s('text', { x: x + bw / 2, y: y(v) - 6, 'text-anchor': 'middle', class: 'val' }, num(v, 1)));
    hoverable(g, () => [h('strong', {}, WEEKDAY[order[i]] === 'CN' ? 'Chủ nhật' : `Thứ ${WEEKDAY[order[i]].slice(1)}`), h('br'), `Trung bình ${num(v, 1)} sp/ngày`]);
    svg.append(g);
  });
  const mean = sumOf(avg) / 7;
  return h('div', {},
    h('div', { class: 'chart' }, svg),
    h('p', { class: 'note' }, 'Bán mạnh nhất vào ', h('strong', {}, WEEKDAY[order[best]] === 'CN' ? 'Chủ nhật' : `Thứ ${WEEKDAY[order[best]].slice(1)}`), mean ? `, cao hơn ${pct(avg[best] / mean - 1)} so với ngày trung bình.` : '.'));
}

function pick(key: string | null) {
  selected = key;
  renderChart();
  renderBody();
  document.querySelectorAll<HTMLElement>('.top-item').forEach((el) => el.setAttribute('aria-pressed', el.dataset.key === selected ? 'true' : 'false'));
  document.getElementById('chart-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function topList(r: Result) {
  const top = r.series.filter((x) => !x.dormant).sort((a, b) => b.forecastTotal - a.forecastTotal).slice(0, 7);
  const max = Math.max(1, ...top.map((x) => x.forecastTotal));
  const list = h('ol', { class: 'toplist' });
  top.forEach((x, i) => {
    const bar = h('span', { class: 'top-bar' });
    bar.style.width = `${(x.forecastTotal / max) * 100}%`;
    const btn = h('button', { type: 'button', class: 'top-item', 'aria-pressed': 'false', 'data-key': x.key },
      h('span', { class: 'rank' }, String(i + 1)),
      h('span', { class: 'top-main' },
        h('span', { class: 'top-line' }, h('span', { class: 'top-name' }, x.name || x.key), h('span', { class: 'top-val' }, num(x.forecastTotal))),
        h('span', { class: 'top-track' }, bar),
        h('span', { class: 'top-sub' }, h('span', { class: 'mono' }, x.key), (() => { const b = base(r, x.history, x.forecastTotal); return delta(b.now, b.before); })(), h('span', {}, `chuẩn bị ${num(x.stock80)}`))));
    btn.addEventListener('click', () => pick(selected === x.key ? null : x.key));
    list.append(h('li', {}, btn));
  });
  return list;
}

function movers(r: Result, dir: 'up' | 'down') {
  const rows = r.series
    .filter((x) => !x.dormant && (x.last7Total >= 3 || per7(r, x.forecastTotal) >= 3))
    .map((x) => ({ x, b: base(r, x.history, x.forecastTotal) }))
    .map(({ x, b }) => ({ x, b, d: b.now - b.before }))
    .filter((m) => (dir === 'up' ? m.d >= 1 : m.d <= -1))
    .sort((a, b) => (dir === 'up' ? b.d - a.d : a.d - b.d))
    .slice(0, 5);
  if (!rows.length) return h('p', { class: 'hint' }, dir === 'up' ? 'Không có sản phẩm nào dự báo tăng rõ.' : 'Không có sản phẩm nào dự báo giảm rõ.');
  const ul = h('ul', { class: 'movers' });
  for (const { x, b: bb, d } of rows) {
    const b = h('button', { type: 'button', class: 'mover' },
      h('span', { class: 'mover-name' }, h('span', {}, x.name || x.key), h('span', { class: 'hint mono' }, x.key)),
      h('span', { class: 'mover-val' }, h('strong', {}, `${d > 0 ? '+' : ''}${num(d)} sp`), delta(bb.now, bb.before)),
      h('span', { class: 'hint mover-from' }, `${num(bb.before)} → ${num(bb.now)}`));
    b.addEventListener('click', () => pick(x.key));
    ul.append(h('li', {}, b));
  }
  return ul;
}

function methodCard(r: Result) {
  const scores = r.backtest.modelLevelScores ?? r.backtest.scores;
  const score = r.backtest.scores[r.method];
  const p = r.prep;
  const o = r.options;
  return h('section', { class: 'card method' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'Cách tính'), h('p', { class: 'hint' }, `Đã thử ${Object.keys(scores).length} cách trên ${r.backtest.windows} tuần (${dm(r.backtest.from)} – ${dm(r.backtest.to)})`))),
    h('p', { class: 'small' }, 'Đang dùng: ', h('strong', {}, r.methodLabel), '. Mỗi lần thử chỉ dùng dữ liệu trước tuần đó, rồi giữ cách sai lệch ít nhất.'),
    h('ul', {}, ...Object.entries(scores).sort((a, b) => a[1].weeklyWape - b[1].weeklyWape).map(([k, sc]) =>
      h('li', { class: k === r.method ? 'best' : '' }, h('span', {}, k === r.method ? '✓ ' : '', r.backtest.labels[k] ?? k), h('span', {}, `±${pct(sc.weeklyWape)}${sc.partial ? '*' : ''}`)))),
    r.backtest.modelLevelScores && score ? h('p', { class: 'hint' }, `Sai lệch trong danh sách tính theo mẫu. Khi chia theo màu/size: ±${pct(score.weeklyWape)} mỗi mã.`) : null,
    h('details', {},
      h('summary', {}, 'Dữ liệu đã dùng và đã loại'),
      h('p', { class: 'hint' }, `Dùng ${num(p.usedLines)} dòng bán (${num(p.usedUnits)} sản phẩm) từ ${num(p.orders)} đơn. Đã loại ${num(p.cancelledOrders)} đơn huỷ${o.excludeZeroPrice ? ` và ${num(p.zeroPriceLines)} dòng giá 0đ` : ''}${o.subtractReturns ? `, trừ ${num(p.returnedUnits)} sản phẩm trả lại` : ''}.`),
      p.bulkOrders.length ? h('p', { class: 'hint' }, `Đã bỏ ${p.bulkOrders.length} đơn sỉ / bất thường (trên ${num(o.maxUnitsPerOrder ?? 0)} sp/đơn, tổng ${num(p.bulkUnits)} sp): ${p.bulkOrders.slice(0, 5).map((b) => `${b.orderId} ngày ${dm(b.date)} (${num(b.units)} sp)`).join(', ')}.`) : null,
      o.excludeZeroPrice && p.excludedTopItems.length ? h('p', { class: 'hint' }, `Hàng 0đ bị loại nhiều nhất: ${p.excludedTopItems.slice(0, 4).map((i) => `${i.name} (${num(i.units)})`).join(', ')}.`) : null,
      h('p', { class: 'hint' }, 'Dữ liệu càng dài (từ 6 tháng trở lên) dự báo càng sát. Dịp lễ, khuyến mãi, hết hàng không có trong dữ liệu sẽ không được tính tới.')));
}

// ---------- event calendar card ----------
function eventsCard(r: Result) {
  const ev = r.events!;
  const w = ev.scoreWith, wo = ev.scoreWithout;
  const better = w && wo ? wo.weeklyWape - w.weeklyWape : 0;
  const head = w && wo
    ? h('div', { class: 'ev-compare' },
        h('div', {}, h('div', { class: 'label' }, 'Khi dùng lịch'), h('div', { class: 'big' }, `±${pct(w.weeklyWape)}`)),
        h('div', {}, h('div', { class: 'label' }, 'Không dùng lịch'), h('div', { class: 'big dim' }, `±${pct(wo.weeklyWape)}`)),
        h('p', { class: 'hint' },
          Math.abs(better) < 0.005
            ? 'Lịch sự kiện gần như không thay đổi độ chính xác khi thử lại trên dữ liệu cũ.'
            : better > 0
              ? `Thử lại trên dữ liệu cũ, lịch sự kiện giúp sai lệch mỗi ${levelLabel(r)} giảm ${num(better * 100)} điểm % (cả shop: ±${pct(wo.totalError)} → ±${pct(w.totalError)}).`
              : `Thử lại trên dữ liệu cũ, lịch sự kiện làm sai lệch tăng ${num(-better * 100)} điểm %. Hãy kiểm tra lại ngày và mã mẫu của các sự kiện.`))
    : null;
  const effect = (i: NonNullable<Result['events']>['items'][number]) => {
    if (i.type === 'stockout') return i.futureDays ? 'Dự báo 0 sp trong những ngày này' : 'Đã bỏ khỏi mức bán bình thường';
    const past = i.pastDays && i.normalUnits >= 5 ? `Đã bán ×${num(i.actualUnits / i.normalUnits, 1)} so với bình thường (${num(i.actualUnits)} / ${num(i.normalUnits)} sp)` : i.pastDays ? 'Đã bỏ khỏi mức bán bình thường' : '';
    if (i.byProduct?.length) {
      const list = [...i.byProduct].sort((x, y) => x.multiplier - y.multiplier).map((b) => `${b.key} ×${num(b.multiplier, 2)}${b.source === 'season' ? '*' : ''}`).join(' · ');
      const star = i.byProduct.some((b) => b.source === 'season') ? ' (* = mẫu chưa đủ dữ liệu mùa này, dùng mức chung của mùa)' : '';
      return [past, `Dự báo theo từng mẫu, học từ cùng mùa năm trước: ${list}${star}`].filter(Boolean).join(' · ');
    }
    const fut = !i.futureDays ? '' : i.multiplier == null ? 'Chưa cộng vào dự báo (chưa có dữ liệu để học)' : `Dự báo ×${num(i.multiplier, 2)}${i.source === 'user' ? ' (theo % đã nhập)' : ' (học từ các đợt cùng loại)'}`;
    return [past, fut].filter(Boolean).join(' · ');
  };
  const table = h('table', {},
    h('caption', { class: 'sr' }, 'Các sự kiện đã dùng'),
    h('thead', {}, h('tr', {}, ...['Loại', 'Tên', 'Thời gian', 'Áp dụng cho', 'Thuộc', 'Ảnh hưởng'].map((c) => h('th', { scope: 'col' }, c)))),
    h('tbody', {}, ...ev.items.map((i) => h('tr', { class: 'static' },
      h('td', {}, h('span', { class: `ev-tag t-${i.type}` }, i.label)),
      h('td', {}, i.name || '—'),
      h('td', { class: 'dim' }, i.from === i.to ? dmy(i.from) : `${dmy(i.from)} – ${dmy(i.to)}`),
      h('td', { class: 'dim' }, i.scope),
      h('td', { class: 'dim' }, i.pastDays && i.futureDays ? 'Đã qua và sắp tới' : i.futureDays ? 'Sắp tới' : i.pastDays ? 'Đã qua' : 'Ngoài dữ liệu'),
      h('td', {}, effect(i))))));
  const learned = ev.types.filter((t) => t.type !== 'stockout' && t.ratio != null);
  return h('section', { class: 'card events-card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'Lịch sự kiện'), h('p', { class: 'hint' }, `${ev.items.length} sự kiện đã dùng cho lần dự báo này`))),
    head,
    learned.length ? h('div', { class: 'ev-learned' }, ...learned.map((t) => h('span', { class: 'delta' }, `${t.label}: bán ×${num(t.ratio!, 2)} so với ngày thường (học từ ${t.events} đợt)`))) : null,
    ev.warnings.length ? h('ul', { class: 'ev-warn' }, ...ev.warnings.map((x) => h('li', {}, x))) : null,
    h('div', { class: 'table-wrap' }, table));
}

// ---------- daily chart ----------
function renderChart() {
  const r = current;
  const card = document.getElementById('chart-card');
  if (!r || !card) return;
  const focus = r.series.find((x) => x.key === selected);
  const keep = Math.min(28, r.historyDates.length);
  const hDates = r.historyDates.slice(-keep);
  const hist = (focus ? focus.history : r.totals.history).slice(-keep);
  const fc = focus ? focus.forecast : r.totals.forecast;
  const total = focus ? focus.forecastTotal : r.totals.forecastTotal;
  const lowR = total ? (focus ? focus.low : r.totals.low) / total : 1;
  const highR = total ? (focus ? focus.high : r.totals.high) / total : 1;
  const gap = gapDays(r);
  const gapDates = Array.from({ length: gap }, (_, i) => addDays(r.dataEnd, i + 1));
  const dates = [...hDates, ...gapDates, ...r.forecastDates];
  const nH = hDates.length + gap; // index where the forecast starts
  const W = 760, H = 330, L = 40, R = W - 10, T = 14, B = 28;
  const vals = [...hist, ...fc.map((v) => v * highR)].filter((v) => v != null && isFinite(v));
  const ticks = niceTicks(Math.max(1, ...vals));
  const yMax = ticks[ticks.length - 1];
  const x = (i: number) => L + (i * (R - L)) / Math.max(1, dates.length - 1);
  const y = (v: number) => T + (H - T - B) * (1 - v / yMax);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Biểu đồ số sản phẩm bán mỗi ngày${focus ? ` của ${focus.key}` : ''}: ${nH} ngày đã bán và ${fc.length} ngày dự báo` });
  axes(svg, ticks, L, R, y);
  // event periods inside the visible range
  const evShown = (r.events?.items ?? []).filter((e) => e.to >= dates[0] && e.from <= dates[dates.length - 1] && (!focus || e.scope === 'Tất cả sản phẩm' || e.scope.split(', ').some((k) => { const f = focus.key.toUpperCase(), g = (focus.group ?? focus.key).toUpperCase(); return k === g || k === f || f.startsWith(`${k}-`) || k.startsWith(`${f}-`); })));
  for (const e of evShown) {
    const a = Math.max(0, daysBetween(dates[0], e.from)), b = Math.min(dates.length - 1, daysBetween(dates[0], e.to));
    const half = (R - L) / Math.max(1, dates.length - 1) / 2;
    const rect = s('rect', { x: x(a) - half, y: T, width: x(b) - x(a) + 2 * half, height: H - T - B, fill: e.type === 'stockout' ? 'var(--event-out)' : 'var(--event)' });
    rect.append(s('title', {}, `${e.label}${e.name ? ` · ${e.name}` : ''}: ${dm(e.from)} – ${dm(e.to)}`));
    svg.append(rect);
  }
  const every = Math.max(1, Math.ceil(dates.length / 8));
  dates.forEach((d, i) => { if ((dates.length - 1 - i) % every === 0) svg.append(s('text', { x: x(i), y: H - 8, 'text-anchor': 'middle', class: 'tick' }, dm(d))); });
  // range band for the forecast days (10%–90%)
  const up = fc.map((v, i) => `${i ? 'L' : 'M'}${x(nH + i).toFixed(1)},${y(v * highR).toFixed(1)}`).join('');
  const dn = fc.map((v, i) => `L${x(nH + i).toFixed(1)},${y(v * lowR).toFixed(1)}`).reverse().join('');
  if (fc.length > 1) svg.append(s('path', { d: `${up}${dn}Z`, fill: 'var(--band)' }));
  const path = (pts: [number, number][]) => pts.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const hp: [number, number][] = [];
  hist.forEach((v, i) => { if (v != null && isFinite(v)) hp.push([i, v]); });
  const fp: [number, number][] = hp.length && !gap ? [hp[hp.length - 1]] : [];
  fc.forEach((v, i) => fp.push([nH + i, v]));
  // soft area under history
  if (hp.length > 1) svg.append(s('path', { d: `${path(hp)}L${x(hp[hp.length - 1][0])},${y(0)}L${x(hp[0][0])},${y(0)}Z`, fill: 'var(--area)' }));
  svg.append(s('path', { d: path(hp), fill: 'none', stroke: 'var(--series-1)', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  svg.append(s('path', { d: path(fp), fill: 'none', stroke: 'var(--series-2)', 'stroke-width': 2, 'stroke-dasharray': '5 4', 'stroke-linejoin': 'round' }));
  const guide = s('line', { y1: T, y2: H - B, stroke: 'var(--viz-axis)', 'stroke-width': 1, visibility: 'hidden' });
  const dot = s('circle', { r: 4.5, fill: 'var(--surface)', 'stroke-width': 2, visibility: 'hidden' });
  svg.append(guide, dot);
  svg.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const i = Math.max(0, Math.min(dates.length - 1, Math.round(((px - L) / (R - L)) * (dates.length - 1))));
    const isF = i >= nH;
    const v = isF ? fc[i - nH] : i < hist.length ? hist[i] : null;
    if (v == null || !isFinite(v)) { hideTip(); guide.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); return; }
    guide.setAttribute('x1', String(x(i))); guide.setAttribute('x2', String(x(i))); guide.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', String(x(i))); dot.setAttribute('cy', String(y(v)));
    dot.setAttribute('stroke', isF ? 'var(--series-2)' : 'var(--series-1)'); dot.setAttribute('visibility', 'visible');
    showTip(e, [h('strong', {}, dayHead(dates[i])), h('br'), isF ? `Dự báo: ${num(v, 1)} sp (khoảng ${num(v * lowR, 1)}–${num(v * highR, 1)})` : `Đã bán: ${num(v)} sp`]);
  });
  svg.addEventListener('pointerleave', () => { hideTip(); guide.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
  const back = focus ? h('button', { type: 'button', class: 'btn ghost small-btn' }, '← Xem cả shop') : null;
  back?.addEventListener('click', () => pick(null));
  card.replaceChildren(
    h('div', { class: 'card-head' },
      h('div', {}, h('h2', {}, focus ? `${focus.key} · ${focus.name}` : 'Bán mỗi ngày · cả shop'),
        h('p', { class: 'hint' }, focus ? `Dự báo ${num(focus.forecastTotal)} sp · nên chuẩn bị ${num(focus.stock80)} sp` : '4 tuần gần nhất và dự báo. Bấm một sản phẩm để xem riêng.')),
      h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'sw1' }), 'Đã bán'), h('span', {}, h('i', { class: 'sw2' }), 'Dự báo'), h('span', {}, h('i', { class: 'swb' }), 'Khoảng 10–90%'), r.events ? h('span', {}, h('i', { class: 'swe' }), 'Sự kiện') : null, back)),
    h('div', { class: 'chart wide' }, svg),
  );
  scrollWideToEnd();
}

/** On narrow screens wide charts scroll sideways; start at the newest data and the forecast. */
function scrollWideToEnd() {
  requestAnimationFrame(() => document.querySelectorAll<HTMLElement>('.chart.wide').forEach((el) => { el.scrollLeft = el.scrollWidth; }));
}

// ---------- table ----------
/** Forecast columns: one per day up to 14 days, otherwise one per 7-day block. */
function fcCols(r: Result): { label: string; idx: number[] }[] {
  const d = r.forecastDates;
  if (d.length <= 14) return d.map((x, i) => ({ label: dayHead(x), idx: [i] }));
  const out: { label: string; idx: number[] }[] = [];
  for (let i = 0; i < d.length; i += 7) {
    const idx = Array.from({ length: Math.min(7, d.length - i) }, (_, k) => i + k);
    out.push({ label: `${dm(d[i])}–${dm(d[idx[idx.length - 1]])}`, idx });
  }
  return out;
}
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
  const head = ['Mã', 'Tên', '8 tuần qua', `Đã bán ${base(r, r.totals.history, 0).label.replace(' (quy về 7 ngày)', '')}`, 'Dự báo', 'Khoảng', 'Nên chuẩn bị', 'Thay đổi', ...fcCols(r).map((c) => c.label)];
  const table = h('table', {},
    h('caption', { class: 'sr' }, `Bảng dự báo theo ${levelLabel(r)}`),
    h('thead', {}, h('tr', {}, ...head.map((c) => h('th', { scope: 'col' }, c)))),
    h('tbody', { id: 'tbody' }), h('tfoot', { id: 'tfoot' }));
  card.replaceChildren(
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, `Chi tiết theo ${levelLabel(r)}`), h('p', { class: 'hint' }, `${period(r)}${r.horizon > 14 ? ' · cột cuối là tổng từng tuần' : ''} · bấm một dòng để xem biểu đồ`)), h('div', { class: 'toolbar' }, toggle, search)),
    h('div', { class: 'table-wrap' }, table),
  );
  renderBody();
}

function renderBody() {
  const r = current;
  if (!r) return;
  const rows = visibleRows(r);
  const cols = fcCols(r);
  const tbody = $('tbody');
  const frag = document.createDocumentFragment();
  for (const x of rows) {
    const active = x.key === selected;
    const wk = weeks(x.history, r.historyDates).slice(-8).map((w) => w.total);
    const b = base(r, x.history, x.forecastTotal);
    const tr = h('tr', { 'aria-selected': active ? 'true' : 'false', tabindex: 0 },
      h('td', { class: 'key' }, x.key),
      h('td', { class: 'name' }, x.name, x.lowData ? h('span', { class: 'badge' }, 'Ít dữ liệu') : null, x.dormant ? h('span', { class: 'badge' }, 'Không bán 8 tuần') : null),
      h('td', { class: 'sparkcell' }, wk.length > 1 ? sparkline(wk, per7(r, x.forecastTotal)) : null),
      h('td', {}, num(b.before)),
      h('td', { class: 'strong' }, num(x.forecastTotal)),
      h('td', { class: 'dim' }, `${num(Math.floor(x.low))}–${num(Math.ceil(x.high))}`),
      h('td', { class: 'strong' }, num(x.stock80)),
      h('td', {}, delta(b.now, b.before)),
      ...cols.map((c) => h('td', { class: 'dim' }, num(sumOf(c.idx.map((k) => x.forecast[k])), c.idx.length > 1 ? 0 : 1))));
    tr.addEventListener('click', () => pick(active ? null : x.key));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(active ? null : x.key); } });
    frag.append(tr);
  }
  if (!rows.length) frag.append(h('tr', {}, h('td', { colspan: 8 + cols.length, class: 'dim' }, 'Không có sản phẩm khớp.')));
  tbody.replaceChildren(frag);
  const sum = (f: (x: Series) => number) => rows.reduce((n, x) => n + f(x), 0);
  const fcDays = cols.map((c) => sum((x) => sumOf(c.idx.map((k) => x.forecast[k]))));
  $('tfoot').replaceChildren(h('tr', {},
    h('td', {}, 'Tổng'),
    h('td', {}, rows.length === r.series.length ? `${r.seriesCount} ${levelLabel(r)}` : `${rows.length}/${r.seriesCount} ${levelLabel(r)} đang hiện`),
    h('td', {}, ''),
    h('td', {}, num(sum((x) => base(r, x.history, 0).before))),
    h('td', {}, num(sum((x) => x.forecastTotal))),
    h('td', {}, ''),
    h('td', {}, num(sum((x) => x.stock80))),
    h('td', {}, (() => { const now = sum((x) => base(r, x.history, x.forecastTotal).now), before = sum((x) => base(r, x.history, 0).before); return change(now, before); })()),
    ...fcDays.map((v) => h('td', {}, num(v, cols[0]?.idx.length > 1 ? 0 : 1)))));
}

function exportXlsx(r: Result) {
  const bl = base(r, r.totals.history, 0);
  const n = bl.same ? r.horizon : 7;
  const head: Cell[] = ['Mã', 'Tên sản phẩm', `Đã bán ${n} ngày gần nhất (${dm(r.historyDates[r.historyDates.length - n] ?? r.dataStart)}–${dm(r.dataEnd)})`, `Dự báo tổng (${period(r)})`, 'Dự báo làm tròn', 'Thấp (10%)', 'Cao (90%)', 'Nên chuẩn bị (đủ 8/10 lần)', 'Thay đổi', ...r.forecastDates.map(dayHead), 'Ít dữ liệu'];
  const body: Cell[][] = r.series.map((x) => { const b = base(r, x.history, x.forecastTotal); return [x.key, x.name, b.before, Math.round(x.forecastTotal * 10) / 10, Math.round(x.forecastTotal), Math.floor(x.low), Math.ceil(x.high), x.stock80, change(b.now, b.before), ...x.forecast.map((v) => Math.round(v * 10) / 10), x.lowData ? 'Có' : '']; });
  const t = r.totals;
  const bt = base(r, t.history, t.forecastTotal);
  const total: Cell[] = ['TỔNG', `${r.seriesCount} ${levelLabel(r)}`, bt.before, t.forecastTotal, Math.round(t.forecastTotal), Math.floor(t.low), Math.ceil(t.high), r.series.reduce((n, x) => n + x.stock80, 0), change(bt.now, bt.before), ...t.forecast.map((v) => Math.round(v * 10) / 10), ''];
  downloadXlsx(`du-bao-ban-hang-${r.forecastDates[0]}.xlsx`, [head, ...body, total], 'Dự báo', [16, 36, 18, 18, 12, 10, 10, 16, 10, ...r.forecastDates.map(() => 10), 10]);
}
