'use client';

import { Boxes, Rocket } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { CreateDeploymentForm } from '@/components/deploy-form';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState, Modal, PageHeader, Select, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { ALGO_LABELS, fmtDate, fmtMetric } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { RegisteredModel } from '@/lib/types';

const STAGE_LABEL: Record<string, string> = { NONE: 'Chưa gắn', STAGING: 'Staging', PRODUCTION: 'Production', ARCHIVED: 'Lưu trữ' };

function topMetrics(m: Record<string, unknown>) {
  return Object.entries(m)
    .filter(([, v]) => typeof v === 'number')
    .slice(0, 3)
    .map(([k, v]) => `${k}=${fmtMetric(v)}`)
    .join(' · ');
}

export default function RegistryPage() {
  const { data, error, loading, reload } = useWsApi<RegisteredModel[]>('/models');
  const { workspaceId } = useSession();
  const can = useCan();
  const toast = useToast();
  const router = useRouter();
  const [deployFor, setDeployFor] = useState<{ model: RegisteredModel; versionId: string } | null>(null);

  async function setStage(versionId: string, stage: string) {
    try {
      await api(`/workspaces/${workspaceId}/models/versions/${versionId}/stage`, { method: 'PATCH', json: { stage } });
      toast('success', 'Đã cập nhật stage');
      reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <>
      <PageHeader title="Model registry" description="Mọi phiên bản mô hình được đăng ký kèm chỉ số, chữ ký đầu vào và checksum artifact. Stage Production chỉ đạt được qua triển khai đã duyệt." />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <EmptyState icon={<Boxes className="h-8 w-8" />} title="Chưa có mô hình nào" description="Mô hình được đăng ký tự động sau mỗi lần huấn luyện thành công." />
      ) : (
        <div className="space-y-6">
          {data.map((m) => (
            <Card
              key={m.id}
              title={m.name}
              actions={
                can('deployment:write') &&
                m.versions.length > 0 && (
                  <Button size="sm" onClick={() => setDeployFor({ model: m, versionId: m.versions[0].id })}>
                    <Rocket className="h-4 w-4" aria-hidden />
                    Triển khai
                  </Button>
                )
              }
            >
              <Table head={['Phiên bản', 'Thuật toán', 'Chỉ số', 'Stage', 'Tạo lúc']} caption={`Phiên bản của ${m.name}`}>
                {m.versions.map((v) => (
                  <tr key={v.id}>
                    <Td className="font-medium">v{v.version}</Td>
                    <Td>{ALGO_LABELS[v.algorithm] ?? v.algorithm}</Td>
                    <Td className="font-mono text-xs">{topMetrics(v.metrics)}</Td>
                    <Td>
                      {can('model:promote') && v.stage !== 'PRODUCTION' ? (
                        <>
                          <label htmlFor={`stage-${v.id}`} className="sr-only">
                            Stage của v{v.version}
                          </label>
                          <Select id={`stage-${v.id}`} className="h-8 w-36" value={v.stage} onChange={(e) => setStage(v.id, e.target.value)}>
                            <option value="NONE">Chưa gắn</option>
                            <option value="STAGING">Staging</option>
                            <option value="ARCHIVED">Lưu trữ</option>
                          </Select>
                        </>
                      ) : (
                        <Badge>{STAGE_LABEL[v.stage] ?? v.stage}</Badge>
                      )}
                    </Td>
                    <Td className="whitespace-nowrap text-subtle">{fmtDate(v.createdAt)}</Td>
                  </tr>
                ))}
              </Table>
            </Card>
          ))}
        </div>
      )}

      <Modal open={deployFor !== null} onClose={() => setDeployFor(null)} title={`Triển khai ${deployFor?.model.name ?? ''}`}>
        {deployFor && (
          <CreateDeploymentForm
            versions={deployFor.model.versions.filter((v) => v.stage !== 'ARCHIVED').map((v) => ({ id: v.id, label: `v${v.version} · ${ALGO_LABELS[v.algorithm] ?? v.algorithm}` }))}
            defaultVersionId={deployFor.versionId}
            onDone={(d) => {
              toast('success', 'Đã tạo triển khai');
              router.push(`/deployments/${d.id}`);
            }}
          />
        )}
      </Modal>
    </>
  );
}
