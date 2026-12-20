'use client';

import { ArrowLeft, Download, Search, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { LineChart } from '@/components/charts';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, ErrorState, Input, LoadingState, Modal, PageHeader, Stat, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { errMsg } from '@/lib/forms';
import { fmtDate, fmtNumber, fmtPct } from '@/lib/format';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { ForecastResult, ForecastSeries, SalesForecastDetail } from '@/lib/types';
import { downloadXlsx } from '@/lib/xlsx';

const WEEKDAY = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const ts = (iso: string) => new Date(`${iso}T00:00:00`).getTime();
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const dayHead = (iso: string) => `${WEEKDAY[new Date(`${iso}T00:00:00`).getDay()]} ${dm(iso)}`;
const fmtX = (x: number) => {
  const d = new Date(x);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
};

function change(now: number, before: number): string {
  if (!before) return now ? 'mới' : '—';
  const c = now / before - 1;
  return `${c >= 0 ? '+' : ''}${fmtPct(c, 0)}`;
}

/** History + forecast as two lines that meet at the last observed day. */
function lines(r: ForecastResult, history: number[], forecast: number[]) {
  const hist = r.historyDates.map((d, i) => ({ x: ts(d), y: history[i] ?? null }));
  const last = hist.at(-1);
  const fc = r.forecastDates.map((d, i) => ({ x: ts(d), y: forecast[i] ?? null }));
  return [
    { name: 'Đã bán', points: hist },
    { name: 'Dự báo', points: last ? [last, ...fc] : fc },
  ];
}

export default function ForecastDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { workspaceId } = useSession();
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const { data, error, loading, reload } = useWsApi<SalesForecastDetail>(`/forecasts/${id}`, [id]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const r = data?.result ?? null;
  const rows = useMemo(() => {
    if (!r) return [];
    const q = query.trim().toLowerCase();
    return q ? r.series.filter((s) => s.key.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)) : r.series;
  }, [r, query]);

  if (loading && !data) return <LoadingState />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data || !r) return <ErrorState error={new Error(data?.error ?? 'Bản dự báo chưa có kết quả')} />;

  const focus: ForecastSeries | undefined = r.series.find((s) => s.key === selected) ?? undefined;
  const score = r.backtest.scores[r.method];
  const levelLabel = r.level === 'sku' ? 'mã màu/size' : 'mẫu';
  const period = `${dm(r.forecastDates[0])} – ${dm(r.forecastDates.at(-1)!)}`;

  function exportXlsx() {
    if (!r || !data) return;
    const head = ['Mã', 'Tên sản phẩm', `Đã bán 7 ngày gần nhất (${dm(r.historyDates.at(-7) ?? r.dataStart)}–${dm(r.dataEnd)})`, `Dự báo tổng (${period})`, 'Dự báo làm tròn', 'Thay đổi', ...r.forecastDates.map(dayHead), 'Ít dữ liệu'];
    const body = r.series.map((s) => [s.key, s.name, s.last7Total, Math.round(s.forecastTotal * 10) / 10, Math.round(s.forecastTotal), change(s.forecastTotal, s.last7Total), ...s.forecast.map((v) => Math.round(v * 10) / 10), s.lowData ? 'Có' : '']);
    const total = ['TỔNG', `${r.seriesCount} ${levelLabel}`, r.totals.last7Total, r.totals.forecastTotal, Math.round(r.totals.forecastTotal), change(r.totals.forecastTotal, r.totals.last7Total), ...r.totals.forecast.map((v) => Math.round(v * 10) / 10), ''];
    downloadXlsx(`du-bao-ban-hang-${r.forecastDates[0]}.xlsx`, [head, ...body, total], 'Dự báo', [16, 36, 18, 18, 12, 10, ...r.forecastDates.map(() => 10), 10]);
  }

  async function remove() {
    setBusy(true);
    try {
      await api(`/workspaces/${workspaceId}/forecasts/${id}`, { method: 'DELETE' });
      toast('success', 'Đã xoá bản dự báo');
      router.push('/forecasts');
    } catch (err) {
      toast('error', errMsg(err));
      setBusy(false);
    }
  }

  return (
    <>
      <Link href="/forecasts" className="mb-3 inline-flex items-center gap-1 text-sm text-subtle hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden /> Dự báo bán hàng
      </Link>
      <PageHeader
        title={data.name}
        description={`Từ ${data.datasetVersion.dataset.name} v${data.datasetVersion.version} · dữ liệu ${dm(r.dataStart)}/${r.dataStart.slice(0, 4)} – ${dm(r.dataEnd)}/${r.dataEnd.slice(0, 4)} (${r.dataDays} ngày) · tạo ${fmtDate(data.createdAt)}`}
        actions={
          <div className="flex gap-2">
            <Button variant="secondary" onClick={exportXlsx}>
              <Download className="h-4 w-4" aria-hidden /> Tải Excel
            </Button>
            {can('training:run') && (
              <Button variant="ghost" onClick={() => setConfirmDelete(true)} aria-label="Xoá bản dự báo">
                <Trash2 className="h-4 w-4" aria-hidden />
              </Button>
            )}
          </div>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={`Dự báo ${period}`} value={`${fmtNumber(r.totals.forecastTotal, 0)} sp`} hint={`${r.horizon} ngày, ${r.seriesCount} ${levelLabel}`} />
        <Stat label="7 ngày gần nhất" value={`${fmtNumber(r.totals.last7Total, 0)} sp`} hint={`Dự báo ${change(r.totals.forecastTotal, r.totals.last7Total)} so với tuần này`} />
        <Stat label="7 ngày trước đó" value={`${fmtNumber(r.totals.prev7Total, 0)} sp`} hint={`Tuần này ${change(r.totals.last7Total, r.totals.prev7Total)}`} />
        <Stat label="Sai lệch khi thử lại" value={score ? `±${fmtPct(score.weeklyWape, 0)}` : '—'} hint={score ? `mỗi ${levelLabel} / tuần · tổng shop ±${fmtPct(score.totalError, 0)}` : undefined} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <LineChart
            title={focus ? `${focus.key} · ${focus.name}` : 'Tổng số sản phẩm bán ra mỗi ngày'}
            description={focus ? 'Bấm lại dòng đang chọn trong bảng để xem tổng cả shop' : 'Bấm một dòng trong bảng bên dưới để xem riêng sản phẩm đó'}
            series={focus ? lines(r, focus.history, focus.forecast) : lines(r, r.totals.history, r.totals.forecast)}
            formatX={fmtX}
            formatY={(v) => fmtNumber(v, v < 10 && v % 1 ? 1 : 0)}
            yLabel="Số sản phẩm"
          />
        </div>
        <Card title="Cách tính">
          <div className="space-y-3 p-4 text-sm">
            <p>
              Phương pháp được chọn: <strong>{r.methodLabel}</strong>. Hệ thống thử {Object.keys(r.backtest.scores).length} cách trên {r.backtest.windows} tuần gần nhất ({dm(r.backtest.from)} – {dm(r.backtest.to)}), mỗi lần chỉ dùng dữ liệu trước tuần đó, rồi giữ cách sai lệch ít nhất.
            </p>
            <ul className="space-y-1 text-xs">
              {Object.entries(r.backtest.scores)
                .sort((a, b) => a[1].weeklyWape - b[1].weeklyWape)
                .map(([k, s]) => (
                  <li key={k} className="flex justify-between gap-2">
                    <span className={k === r.method ? 'font-semibold' : 'text-subtle'}>{r.backtest.labels[k] ?? k}</span>
                    <span className="tabular-nums">±{fmtPct(s.weeklyWape, 0)}</span>
                  </li>
                ))}
            </ul>
            <div className="border-t border-border pt-3 text-xs text-subtle">
              <p>
                Dùng {fmtNumber(r.prep.usedLines)} dòng bán ({fmtNumber(r.prep.usedUnits)} sản phẩm) từ {fmtNumber(r.prep.orders)} đơn. Đã loại {fmtNumber(r.prep.cancelledOrders)} đơn huỷ
                {data.params.excludeZeroPrice ? ` và ${fmtNumber(r.prep.zeroPriceLines)} dòng giá 0đ` : ''}
                {data.params.subtractReturns ? `, trừ ${fmtNumber(r.prep.returnedUnits)} sản phẩm trả lại` : ''}.
              </p>
              {data.params.excludeZeroPrice && r.prep.excludedTopItems.length > 0 && (
                <p className="mt-1">Hàng 0đ bị loại nhiều nhất: {r.prep.excludedTopItems.slice(0, 4).map((i) => `${i.name} (${fmtNumber(i.units)})`).join(', ')}.</p>
              )}
              <p className="mt-2">Dữ liệu càng dài (từ 6 tháng trở lên) dự báo càng sát. Dịp lễ, khuyến mãi, hết hàng không có trong dữ liệu sẽ không được tính tới.</p>
            </div>
          </div>
        </Card>
      </div>

      <Card
        className="mt-6"
        title={`Dự báo theo ${levelLabel}`}
        actions={
          <label className="relative block w-64 max-w-full">
            <span className="sr-only">Tìm sản phẩm</span>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle" aria-hidden />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Tìm mã hoặc tên" className="h-9 pl-8" />
          </label>
        }
      >
        <Table head={['Mã', 'Tên', '7 ngày gần nhất', 'Dự báo', 'Thay đổi', ...r.forecastDates.map(dayHead)]} caption="Bảng dự báo theo sản phẩm">
          {rows.map((s) => {
            const active = s.key === selected;
            return (
              <tr key={s.key} className={active ? 'bg-muted' : 'cursor-pointer hover:bg-muted/60'} onClick={() => setSelected(active ? null : s.key)}>
                <Td className="whitespace-nowrap font-mono text-xs">
                  <button type="button" className="text-left hover:underline" aria-pressed={active} onClick={(e) => (e.stopPropagation(), setSelected(active ? null : s.key))}>
                    {s.key}
                  </button>
                </Td>
                <Td>
                  <span className="block max-w-[16rem] truncate" title={s.name}>
                    {s.name}
                  </span>
                  {s.lowData && <Badge>Ít dữ liệu</Badge>}
                </Td>
                <Td className="tabular-nums">{fmtNumber(s.last7Total)}</Td>
                <Td className="font-semibold tabular-nums">{fmtNumber(s.forecastTotal, 0)}</Td>
                <Td className="whitespace-nowrap tabular-nums text-subtle">{change(s.forecastTotal, s.last7Total)}</Td>
                {s.forecast.map((v, i) => (
                  <Td key={i} className="tabular-nums text-subtle">
                    {fmtNumber(v, 1)}
                  </Td>
                ))}
              </tr>
            );
          })}
          <tr className="border-t-2 border-border font-semibold">
            <Td>Tổng</Td>
            <Td>{rows.length === r.series.length ? `${r.seriesCount} ${levelLabel}` : `${rows.length}/${r.seriesCount} ${levelLabel} đang lọc`}</Td>
            <Td className="tabular-nums">{fmtNumber(rows.reduce((n, s) => n + s.last7Total, 0))}</Td>
            <Td className="tabular-nums">{fmtNumber(rows.reduce((n, s) => n + s.forecastTotal, 0), 0)}</Td>
            <Td>{null}</Td>
            {r.forecastDates.map((_, i) => (
              <Td key={i} className="tabular-nums">
                {fmtNumber(rows.reduce((n, s) => n + (s.forecast[i] ?? 0), 0), 0)}
              </Td>
            ))}
          </tr>
        </Table>
        {!rows.length && <p className="p-4 text-sm text-subtle">Không có sản phẩm khớp “{query}”.</p>}
      </Card>

      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Xoá bản dự báo?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Huỷ
            </Button>
            <Button variant="danger" loading={busy} onClick={remove}>
              Xoá
            </Button>
          </>
        }
      >
        <p className="text-sm">Bản dự báo “{data.name}” sẽ bị xoá. File đơn hàng gốc vẫn được giữ.</p>
      </Modal>
    </>
  );
}
