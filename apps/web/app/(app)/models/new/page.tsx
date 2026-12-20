'use client';

import clsx from 'clsx';
import { Check, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { CreateProjectSchema, PROBLEM_TYPES } from '@modelforge/shared';
import { UploadDatasetForm } from '@/components/dataset-forms';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, Field, Input, LoadingState, PageHeader, Select, StatusBadge, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtInt, PROBLEM_LABELS } from '@/lib/format';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Dataset, ProfileResponse, Provider } from '@/lib/types';

const STEPS = ['Mô tả', 'Dữ liệu', 'Nhà cung cấp & ràng buộc', 'Xác nhận'];
const EXAMPLES = [
  'Dự đoán khách hàng có rời bỏ dịch vụ trong 30 ngày tới hay không, ưu tiên mô hình dễ giải thích.',
  'Dự báo doanh thu theo ngày cho 14 ngày tới từ dữ liệu bán hàng lịch sử.',
  'Phân loại phản hồi khách hàng thành tích cực, tiêu cực hoặc trung lập.',
  'Phát hiện giao dịch bất thường trong dữ liệu thanh toán.',
];

interface FormState {
  name: string;
  prompt: string;
  datasetId: string;
  datasetVersionId: string;
  targetColumn: string;
  problemType: string;
  providerConnectionId: string;
  maxTrainingMinutes: number;
  interpretability: 'low' | 'medium' | 'high';
  maxLatencyMs: number;
  allowDeepLearning: boolean;
  shareSampleRowsWithProvider: boolean;
}

const INITIAL: FormState = {
  name: '',
  prompt: '',
  datasetId: '',
  datasetVersionId: '',
  targetColumn: '',
  problemType: '',
  providerConnectionId: '',
  maxTrainingMinutes: 30,
  interpretability: 'medium',
  maxLatencyMs: 300,
  allowDeepLearning: false,
  shareSampleRowsWithProvider: false,
};

function toPayload(f: FormState) {
  return {
    name: f.name,
    prompt: f.prompt,
    datasetVersionId: f.datasetVersionId,
    providerConnectionId: f.providerConnectionId || null,
    targetColumn: f.targetColumn || null,
    problemType: f.problemType || null,
    constraints: {
      maxTrainingMinutes: f.maxTrainingMinutes,
      interpretability: f.interpretability,
      maxLatencyMs: f.maxLatencyMs,
      allowDeepLearning: f.allowDeepLearning,
      shareSampleRowsWithProvider: f.shareSampleRowsWithProvider,
    },
  };
}

// Fields validated on each step before moving on.
const STEP_FIELDS: string[][] = [['name', 'prompt'], ['datasetVersionId', 'targetColumn', 'problemType'], ['providerConnectionId', 'constraints'], []];

export default function NewModelPage() {
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const { workspaceId } = useSession();
  const [step, setStep] = useState(0);
  const [f, setF] = useState<FormState>(INITIAL);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [showUpload, setShowUpload] = useState(false);
  const datasets = useWsApi<Dataset[]>('/datasets');
  const providers = useWsApi<Provider[]>(can('provider:read') ? '/providers' : null);
  const [profile, setProfile] = useState<ProfileResponse | null>(null);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((s) => ({ ...s, [k]: v }));

  // Load the column list of the chosen dataset version (poll while profiling runs).
  useEffect(() => {
    if (!f.datasetVersionId || !workspaceId) return setProfile(null);
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const p = await api<ProfileResponse>(`/workspaces/${workspaceId}/datasets/versions/${f.datasetVersionId}/profile`);
        if (stop) return;
        setProfile(p);
        if (['PENDING', 'QUEUED', 'RUNNING'].includes(p.status)) timer = setTimeout(load, 3000);
      } catch {
        if (!stop) setProfile(null);
      }
    };
    load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [f.datasetVersionId, workspaceId]);

  function check(upTo: number): boolean {
    const { errors: all } = validate(CreateProjectSchema, toPayload(f));
    const wanted = STEP_FIELDS.slice(0, upTo + 1).flat();
    const errs: FieldErrors = {};
    for (const [k, v] of Object.entries(all)) if (wanted.some((w) => k === w || k.startsWith(`${w}.`))) errs[k] = v;
    if (upTo >= 1 && !f.datasetVersionId) errs.datasetVersionId = 'Chọn hoặc tải lên một bộ dữ liệu';
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function submit() {
    const { data, errors } = validate(CreateProjectSchema, toPayload(f));
    setErrors(errors);
    if (!data) return toast('error', 'Vui lòng kiểm tra lại thông tin');
    setBusy(true);
    try {
      const p = await api<{ id: string }>(`/workspaces/${workspaceId}/projects`, { method: 'POST', json: data });
      toast('success', 'Đã tạo dự án, hệ thống đang lập kế hoạch huấn luyện');
      router.push(`/projects/${p.id}`);
    } catch (e) {
      setErrors(serverFieldErrors(e));
      toast('error', errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  if (!can('project:write')) {
    return <EmptyState title="Bạn không có quyền tạo mô hình" description="Vai trò hiện tại chỉ được xem. Hãy liên hệ quản trị viên workspace." />;
  }

  const selectedDataset = datasets.data?.find((d) => d.id === f.datasetId);
  const columns = profile?.profile?.columns ?? [];
  const selectedProvider = providers.data?.find((p) => p.id === f.providerConnectionId);

  return (
    <>
      <PageHeader title="Tạo mô hình mới" description="Mô tả mục tiêu bằng ngôn ngữ tự nhiên, ModelForge sẽ lập kế hoạch, huấn luyện và so sánh các mô hình." />

      <ol className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Các bước">
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? 'step' : undefined} className={clsx('flex items-center gap-2 rounded-md border px-3 py-2 text-sm', i === step ? 'border-primary text-primary' : 'border-border text-subtle')}>
            <span className={clsx('inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs', i < step ? 'bg-primary text-primary-fg' : 'border border-current')}>
              {i < step ? <Check className="h-3 w-3" aria-hidden /> : i + 1}
            </span>
            <span className="truncate">{s}</span>
            {i < step && <span className="sr-only">(đã xong)</span>}
          </li>
        ))}
      </ol>

      <Card>
        {step === 0 && (
          <div className="space-y-4">
            <Field label="Tên dự án" error={errors.name}>
              {(p) => <Input {...p} value={f.name} onChange={(e) => set('name', e.target.value)} maxLength={120} placeholder="Ví dụ: Dự đoán khách hàng rời bỏ" />}
            </Field>
            <Field label="Mô tả mô hình bạn muốn xây dựng" hint="Nêu mục tiêu, biến cần dự đoán, ràng buộc. Không dán dữ liệu nhạy cảm hoặc API key vào đây." error={errors.prompt}>
              {(p) => <Textarea {...p} rows={6} value={f.prompt} onChange={(e) => set('prompt', e.target.value)} maxLength={4000} />}
            </Field>
            <div>
              <p className="mb-2 text-xs font-medium text-subtle">Gợi ý</p>
              <div className="flex flex-wrap gap-2">
                {EXAMPLES.map((ex) => (
                  <button key={ex} type="button" onClick={() => set('prompt', ex)} className="rounded-full border border-border px-3 py-1 text-left text-xs hover:bg-muted">
                    {ex}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-right text-xs text-subtle tabular-nums">{f.prompt.length}/4000</p>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            {datasets.loading ? (
              <LoadingState rows={2} />
            ) : datasets.error ? (
              <ErrorState error={datasets.error} onRetry={datasets.reload} />
            ) : (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Bộ dữ liệu" error={errors.datasetVersionId}>
                    {(p) => (
                      <Select
                        {...p}
                        value={f.datasetId}
                        onChange={(e) => {
                          const ds = datasets.data?.find((d) => d.id === e.target.value);
                          setF((s) => ({ ...s, datasetId: e.target.value, datasetVersionId: ds?.versions[0]?.id ?? '', targetColumn: '' }));
                        }}
                      >
                        <option value="">— Chọn bộ dữ liệu —</option>
                        {datasets.data?.map((d) => (
                          <option key={d.id} value={d.id} disabled={!d.versions.length}>
                            {d.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  {selectedDataset && (
                    <Field label="Phiên bản">
                      {(p) => (
                        <Select {...p} value={f.datasetVersionId} onChange={(e) => set('datasetVersionId', e.target.value)}>
                          {selectedDataset.versions.map((v) => (
                            <option key={v.id} value={v.id}>
                              v{v.version} · {fmtInt(v.rowCount)} dòng
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  )}
                </div>

                {!showUpload ? (
                  <Button variant="secondary" size="sm" onClick={() => setShowUpload(true)}>
                    Tải lên dữ liệu mới
                  </Button>
                ) : (
                  <div className="rounded-md border border-border p-4">
                    <UploadDatasetForm
                      onDone={async (r) => {
                        await datasets.reload();
                        setF((s) => ({ ...s, datasetId: r.datasetId, datasetVersionId: r.versionId, targetColumn: '' }));
                        setShowUpload(false);
                        toast('success', 'Đã tải lên, đang phân tích dữ liệu');
                      }}
                    />
                  </div>
                )}

                {profile && (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-subtle">Phân tích dữ liệu:</span>
                    <StatusBadge status={profile.status} />
                    {profile.profile && (
                      <span className="text-subtle">
                        {fmtInt(profile.profile.rowCount)} dòng · {profile.profile.columnCount} cột · điểm chất lượng {profile.profile.qualityScore}/100
                      </span>
                    )}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Biến mục tiêu (tuỳ chọn)" hint={columns.length ? 'Để trống nếu muốn AI tự đề xuất.' : 'Danh sách cột hiện ra khi phân tích xong.'} error={errors.targetColumn}>
                    {(p) => (
                      <Select {...p} value={f.targetColumn} onChange={(e) => set('targetColumn', e.target.value)} disabled={!columns.length}>
                        <option value="">— Để AI đề xuất —</option>
                        {columns.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name} ({c.semanticType})
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Field label="Loại bài toán (tuỳ chọn)" error={errors.problemType}>
                    {(p) => (
                      <Select {...p} value={f.problemType} onChange={(e) => set('problemType', e.target.value)}>
                        <option value="">— Để AI xác định —</option>
                        {PROBLEM_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {PROBLEM_LABELS[t]}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>
              </>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <Field
              label="Nhà cung cấp AI để lập kế hoạch"
              hint={providers.data?.length ? 'Không chọn: dùng bộ lập kế hoạch heuristic nội bộ, không gửi dữ liệu ra ngoài.' : 'Chưa có nhà cung cấp nào, hệ thống sẽ dùng heuristic nội bộ.'}
              error={errors.providerConnectionId}
            >
              {(p) => (
                <Select {...p} value={f.providerConnectionId} onChange={(e) => set('providerConnectionId', e.target.value)}>
                  <option value="">Heuristic nội bộ (không dùng AI bên ngoài)</option>
                  {providers.data?.map((pr) => (
                    <option key={pr.id} value={pr.id} disabled={pr.status === 'DOWN'}>
                      {pr.name} · {pr.defaultModel} {pr.status === 'DOWN' ? '(mất kết nối)' : ''}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {!providers.data?.length && can('provider:manage') && (
              <p className="text-sm">
                <Link href="/settings/providers" className="text-primary hover:underline">
                  Thêm nhà cung cấp AI
                </Link>
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Thời gian huấn luyện tối đa (phút)" error={errors['constraints.maxTrainingMinutes']}>
                {(p) => <Input {...p} type="number" min={1} max={1440} value={f.maxTrainingMinutes} onChange={(e) => set('maxTrainingMinutes', Number(e.target.value))} />}
              </Field>
              <Field label="Độ trễ dự đoán tối đa (ms)" error={errors['constraints.maxLatencyMs']}>
                {(p) => <Input {...p} type="number" min={1} max={60000} value={f.maxLatencyMs} onChange={(e) => set('maxLatencyMs', Number(e.target.value))} />}
              </Field>
              <Field label="Mức dễ giải thích">
                {(p) => (
                  <Select {...p} value={f.interpretability} onChange={(e) => set('interpretability', e.target.value as FormState['interpretability'])}>
                    <option value="high">Cao (ưu tiên mô hình tuyến tính, cây)</option>
                    <option value="medium">Trung bình</option>
                    <option value="low">Thấp (ưu tiên độ chính xác)</option>
                  </Select>
                )}
              </Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={f.allowDeepLearning} onChange={(e) => set('allowDeepLearning', e.target.checked)} />
              <span>Cho phép mô hình học sâu (cần PyTorch trên máy chủ ML)</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={f.shareSampleRowsWithProvider} disabled={!f.providerConnectionId} onChange={(e) => set('shareSampleRowsWithProvider', e.target.checked)} />
              <span>
                Gửi vài dòng dữ liệu mẫu cho nhà cung cấp AI
                <span className="block text-xs text-subtle">Mặc định tắt: chỉ gửi thống kê tổng hợp (tên cột, kiểu, tỷ lệ thiếu). Giá trị giống bí mật luôn được che.</span>
              </span>
            </label>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4 text-sm">
            <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
              <div>
                <dt className="text-subtle">Tên dự án</dt>
                <dd className="font-medium">{f.name}</dd>
              </div>
              <div>
                <dt className="text-subtle">Dữ liệu</dt>
                <dd className="font-medium">{selectedDataset ? `${selectedDataset.name} (v${selectedDataset.versions.find((v) => v.id === f.datasetVersionId)?.version ?? '?'})` : '—'}</dd>
              </div>
              <div>
                <dt className="text-subtle">Biến mục tiêu</dt>
                <dd className="font-medium">{f.targetColumn || 'AI đề xuất'}</dd>
              </div>
              <div>
                <dt className="text-subtle">Loại bài toán</dt>
                <dd className="font-medium">{f.problemType ? PROBLEM_LABELS[f.problemType] : 'AI xác định'}</dd>
              </div>
              <div>
                <dt className="text-subtle">Lập kế hoạch bởi</dt>
                <dd className="font-medium">{selectedProvider ? `${selectedProvider.name} (${selectedProvider.defaultModel})` : 'Heuristic nội bộ'}</dd>
              </div>
              <div>
                <dt className="text-subtle">Ràng buộc</dt>
                <dd className="font-medium">
                  ≤ {f.maxTrainingMinutes} phút · ≤ {f.maxLatencyMs} ms · giải thích: {f.interpretability}
                </dd>
              </div>
            </dl>
            <div>
              <p className="text-subtle">Mô tả</p>
              <p className="mt-1 whitespace-pre-wrap rounded-md bg-muted p-3">{f.prompt}</p>
            </div>
            <p className="flex items-start gap-2 rounded-md border border-border p-3 text-xs text-subtle">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              AI chỉ chọn thuật toán và tham số trong danh sách cho phép. Mã huấn luyện được sinh từ template và chạy trong môi trường cô lập; bạn có thể xem và sửa kế hoạch trước khi huấn luyện.
            </p>
          </div>
        )}

        <div className="mt-6 flex justify-between gap-2 border-t border-border pt-4">
          <Button variant="secondary" onClick={() => setStep((s) => s - 1)} disabled={step === 0}>
            Quay lại
          </Button>
          {step < STEPS.length - 1 ? (
            <Button onClick={() => check(step) && setStep((s) => s + 1)}>Tiếp tục</Button>
          ) : (
            <Button onClick={submit} loading={busy}>
              Tạo và lập kế hoạch
            </Button>
          )}
        </div>
      </Card>
    </>
  );
}
