'use client';

import { TrendingUp, Upload } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FormEvent, useEffect, useState } from 'react';
import { CreateSalesForecastSchema } from '@modelforge/shared';
import { UploadDatasetForm } from '@/components/dataset-forms';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, Field, Input, LoadingState, Modal, PageHeader, Select, StatusBadge, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { fmtDate, fmtNumber, fmtPct } from '@/lib/format';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Dataset, SalesForecastItem } from '@/lib/types';

const dayFmt = (iso?: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '—');

export default function ForecastsPage() {
  const can = useCan();
  const list = useWsApi<SalesForecastItem[]>('/forecasts', []);
  return (
    <>
      <PageHeader
        title="Dự báo bán hàng"
        description="Tải file đơn hàng (xuất từ Sapo hoặc bảng có cột ngày, mã hàng, số lượng). Hệ thống tự cộng số lượng bán theo ngày cho từng sản phẩm và dự báo những ngày tới."
      />
      {can('training:run') && <CreateForecast onCreated={list.reload} />}
      <h2 className="mb-3 mt-8 text-base font-semibold">Các lần dự báo</h2>
      {list.loading && !list.data ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data?.length ? (
        <EmptyState icon={<TrendingUp className="h-8 w-8" />} title="Chưa có bản dự báo nào" description="Chọn file đơn hàng ở trên để tạo bản dự báo đầu tiên." />
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <Table head={['Tên', 'Dữ liệu', 'Dự báo cho', 'Tổng dự báo', 'So với 7 ngày gần nhất', 'Trạng thái', 'Tạo lúc']} caption="Danh sách bản dự báo">
            {list.data.map((f) => {
              const s = f.summary;
              const change = s && s.last7Total ? s.forecastTotal / s.last7Total - 1 : null;
              return (
                <tr key={f.id}>
                  <Td>
                    {f.status === 'SUCCEEDED' ? (
                      <Link href={`/forecasts/${f.id}`} className="font-medium hover:underline">
                        {f.name}
                      </Link>
                    ) : (
                      <span className="font-medium">{f.name}</span>
                    )}
                    <p className="text-xs text-subtle">{f.params.level === 'sku' ? 'Theo mã màu/size' : 'Theo mẫu'}</p>
                  </Td>
                  <Td>
                    {f.datasetVersion.dataset.name} <span className="text-subtle">v{f.datasetVersion.version}</span>
                  </Td>
                  <Td className="whitespace-nowrap">{s ? `${dayFmt(s.forecastFrom)} – ${dayFmt(s.forecastTo)}` : '—'}</Td>
                  <Td className="tabular-nums">
                    {s ? `${fmtNumber(s.forecastTotal, 0)} sản phẩm` : '—'}
                    {s?.forecastLow != null && s.forecastHigh != null && <p className="text-xs text-subtle">khoảng {fmtNumber(s.forecastLow, 0)}–{fmtNumber(s.forecastHigh, 0)}</p>}
                  </Td>
                  <Td className="tabular-nums">{change == null ? '—' : `${change >= 0 ? '+' : ''}${fmtPct(change, 0)}`}</Td>
                  <Td>
                    <StatusBadge status={f.status} />
                    {f.error && <p className="mt-1 max-w-xs text-xs text-danger">{f.error}</p>}
                  </Td>
                  <Td className="whitespace-nowrap text-subtle">{fmtDate(f.createdAt)}</Td>
                </tr>
              );
            })}
          </Table>
        </div>
      )}
    </>
  );
}

function CreateForecast({ onCreated }: { onCreated: () => void }) {
  const { workspaceId } = useSession();
  const router = useRouter();
  const toast = useToast();
  const datasets = useWsApi<Dataset[]>('/datasets', []);
  const [versionId, setVersionId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const options = (datasets.data ?? []).filter((d) => d.versions[0]).map((d) => ({ id: d.versions[0].id, label: `${d.name} (v${d.versions[0].version}${d.versions[0].rowCount ? `, ${fmtNumber(d.versions[0].rowCount)} dòng` : ''})` }));
  useEffect(() => {
    if (!versionId && options[0]) setVersionId(options[0].id);
  }, [options, versionId]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(CreateSalesForecastSchema, {
      datasetVersionId: versionId || undefined,
      name: fd.get('name'),
      level: fd.get('level'),
      horizon: fd.get('horizon'),
      excludeZeroPrice: fd.get('excludeZeroPrice') === 'on',
      subtractReturns: fd.get('subtractReturns') === 'on',
      maxUnitsPerOrder: fd.get('maxUnitsPerOrder'),
    });
    setErrors(errors);
    setFormError(null);
    if (!data) return;
    setBusy(true);
    try {
      const res = await api<{ id: string }>(`/workspaces/${workspaceId}/forecasts`, { method: 'POST', json: data });
      toast('success', 'Đã tính xong dự báo');
      router.push(`/forecasts/${res.id}`);
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
      onCreated();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Tạo dự báo mới">
      <form onSubmit={onSubmit} noValidate className="grid gap-4 p-4 md:grid-cols-2">
        {formError && (
          <p role="alert" className="text-sm text-danger md:col-span-2">
            {formError}
          </p>
        )}
        <Field label="File đơn hàng" error={errors.datasetVersionId} hint="Dùng phiên bản mới nhất của bộ dữ liệu. File Sapo tải lên nguyên bản, không cần chỉnh sửa.">
          {(p) => (
            <div className="flex gap-2">
              <Select {...p} value={versionId} onChange={(e) => setVersionId(e.target.value)} disabled={datasets.loading && !datasets.data}>
                {!options.length && <option value="">Chưa có dữ liệu, hãy tải file lên</option>}
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
              <Button type="button" variant="secondary" onClick={() => setUploadOpen(true)} className="shrink-0">
                <Upload className="h-4 w-4" aria-hidden />
                Tải file
              </Button>
            </div>
          )}
        </Field>
        <Field label="Tên bản dự báo" error={errors.name}>
          {(p) => <Input {...p} name="name" defaultValue="Dự báo tuần tới" maxLength={120} required />}
        </Field>
        <Field label="Dự báo theo" error={errors.level} hint="Theo mẫu: gộp mọi màu/size của một mẫu (phần mã trước dấu “-”, ví dụ 169). Theo mã: từng màu/size, ít dữ liệu hơn nên kém chính xác hơn.">
          {(p) => (
            <Select {...p} name="level" defaultValue="model">
              <option value="model">Mẫu sản phẩm (khuyên dùng)</option>
              <option value="sku">Từng mã màu / size</option>
            </Select>
          )}
        </Field>
        <Field label="Số ngày dự báo" error={errors.horizon} hint="Từ 1 đến 28 ngày, tính từ ngày sau ngày cuối cùng có trong file.">
          {(p) => <Input {...p} name="horizon" type="number" min={1} max={28} defaultValue={7} required />}
        </Field>
        <Field label="Bỏ đơn sỉ / bất thường từ" error={errors.maxUnitsPerOrder} hint="Đơn có tổng số sản phẩm lớn hơn mức này (ví dụ đơn sỉ 2.000 cái) bị loại để không làm lệch dự báo bán lẻ.">
          {(p) => <Input {...p} name="maxUnitsPerOrder" type="number" min={1} max={100000} defaultValue={50} required />}
        </Field>
        <fieldset className="space-y-2 md:col-span-2">
          <legend className="text-sm font-medium">Lọc dữ liệu</legend>
          <p className="text-xs text-subtle">Đơn đã huỷ luôn được loại ra. Thông tin khách hàng (tên, số điện thoại, địa chỉ) không được đọc vào kết quả.</p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="excludeZeroPrice" defaultChecked className="h-4 w-4" />
            Bỏ dòng giá 0đ (quà tặng, bao bì, hộp)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="subtractReturns" className="h-4 w-4" />
            Trừ số lượng khách trả hàng
          </label>
        </fieldset>
        <div className="flex items-center gap-3 md:col-span-2">
          <Button type="submit" loading={busy} disabled={!options.length}>
            {busy ? 'Đang tính dự báo…' : 'Tính dự báo'}
          </Button>
          {busy && <span className="text-sm text-subtle">Thường mất vài giây đến một phút tuỳ số sản phẩm.</span>}
        </div>
      </form>
      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="Tải file đơn hàng">
        <UploadDatasetForm
          defaultName="Đơn hàng"
          onDone={(r) => {
            setUploadOpen(false);
            setVersionId(r.versionId);
            datasets.reload();
            toast('success', 'Đã tải file lên');
          }}
        />
      </Modal>
    </Card>
  );
}
