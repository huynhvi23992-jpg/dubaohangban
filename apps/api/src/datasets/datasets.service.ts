import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSourceKind, Prisma } from '@prisma/client';
import { open, unlink } from 'node:fs/promises';
import { z } from 'zod';
import { ConnectDatasetSchema } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { SecretsService } from '../crypto/secrets.service';
import { MlClient } from '../ml/ml-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, QueueService } from '../queue/queue.module';
import { StorageService } from '../storage/storage.service';
import { assertSafeOutboundUrl } from '../common/security';

export const FORMATS: Record<string, { format: string; mime: string }> = {
  '.csv': { format: 'csv', mime: 'text/csv' },
  '.xlsx': { format: 'excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.xls': { format: 'excel', mime: 'application/vnd.ms-excel' },
  '.json': { format: 'json', mime: 'application/json' },
  '.parquet': { format: 'parquet', mime: 'application/vnd.apache.parquet' },
};

/** Content sniffing so a renamed binary cannot masquerade as CSV/JSON. */
export async function sniffFormat(path: string, declared: string): Promise<boolean> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    const head = buf.subarray(0, bytesRead);
    if (declared === 'parquet') return head.subarray(0, 4).toString() === 'PAR1';
    if (declared === 'excel') return head[0] === 0x50 && head[1] === 0x4b /* PK zip */ || head.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
    if (head.includes(0)) return false; // text formats must not contain NUL bytes
    const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (declared === 'json') return text.startsWith('[') || text.startsWith('{');
    return text.length > 0; // csv
  } finally {
    await fh.close();
  }
}

@Injectable()
export class DatasetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly queues: QueueService,
    private readonly audit: AuditService,
    private readonly secrets: SecretsService,
    private readonly ml: MlClient,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  list(workspaceId: string) {
    return this.prisma.dataset.findMany({
      where: { workspaceId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      include: { versions: { orderBy: { version: 'desc' }, take: 1, select: { id: true, version: true, rowCount: true, columnCount: true, sizeBytes: true, profileStatus: true, format: true, createdAt: true } } },
    });
  }

  async get(workspaceId: string, id: string) {
    const ds = await this.prisma.dataset.findFirst({
      where: { id, workspaceId, deletedAt: null },
      include: { versions: { orderBy: { version: 'desc' }, select: { id: true, version: true, rowCount: true, columnCount: true, sizeBytes: true, sha256: true, profileStatus: true, profileError: true, format: true, createdAt: true } } },
    });
    if (!ds) throw new NotFoundException('Không tìm thấy bộ dữ liệu');
    return ds;
  }

  async version(workspaceId: string, versionId: string) {
    const v = await this.prisma.datasetVersion.findFirst({ where: { id: versionId, dataset: { workspaceId, deletedAt: null } }, include: { dataset: true } });
    if (!v) throw new NotFoundException('Không tìm thấy phiên bản dữ liệu');
    return v;
  }

  async upload(workspaceId: string, actorId: string, file: Express.Multer.File, name: string, datasetId?: string) {
    const ext = (file.originalname.match(/\.[a-z0-9]+$/i)?.[0] ?? '').toLowerCase();
    const fmt = FORMATS[ext];
    try {
      if (!fmt) throw new BadRequestException('Định dạng không được hỗ trợ (CSV, Excel, JSON, Parquet)');
      if (!(await sniffFormat(file.path, fmt.format))) throw new BadRequestException('Nội dung tệp không khớp với định dạng');
      const ds = datasetId
        ? await this.get(workspaceId, datasetId)
        : await this.prisma.dataset.create({ data: { workspaceId, name, sourceKind: 'UPLOAD', sourceConfig: { originalName: file.originalname.slice(0, 200) }, createdById: actorId }, include: { versions: true } });
      const nextVersion = (ds.versions[0]?.version ?? 0) + 1;
      const key = `workspaces/${workspaceId}/datasets/${ds.id}/v${nextVersion}/data${ext}`;
      const { sha256, sizeBytes } = await this.storage.putFile(key, file.path, fmt.mime);
      const version = await this.prisma.datasetVersion.create({
        data: { datasetId: ds.id, version: nextVersion, storageKey: key, format: fmt.format, sizeBytes: BigInt(sizeBytes), sha256, profileStatus: 'QUEUED' },
      });
      await this.audit.record({ workspaceId, actorId, action: 'dataset.uploaded', resourceType: 'dataset', resourceId: ds.id, metadata: { version: nextVersion, sizeBytes, sha256, format: fmt.format } });
      await this.queues.enqueue(QUEUES.profile, { workspaceId, versionId: version.id }, { actorId });
      return { datasetId: ds.id, versionId: version.id, version: nextVersion };
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }

  async connect(workspaceId: string, actorId: string, input: z.infer<typeof ConnectDatasetSchema>) {
    const sourceConfig: Record<string, unknown> = {};
    if (input.kind === 'GOOGLE_SHEETS') {
      const id = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(input.sheetUrl)?.[1];
      if (!id) throw new BadRequestException('URL Google Sheets không hợp lệ');
      sourceConfig.sheetId = id;
      sourceConfig.gid = /[#&?]gid=(\d+)/.exec(input.sheetUrl)?.[1] ?? '0';
    } else if (input.kind === 'S3') {
      sourceConfig.uri = input.uri;
    } else {
      sourceConfig.query = input.query;
    }
    const ds = await this.prisma.dataset.create({ data: { workspaceId, name: input.name, sourceKind: input.kind as DataSourceKind, sourceConfig: sourceConfig as Prisma.InputJsonValue, createdById: actorId } });
    if (input.kind === 'SQL') {
      const ref = `dataset:${ds.id}`;
      await this.secrets.store(workspaceId, ref, 'DATA_CONNECTION', input.connectionString, actorId);
      await this.prisma.dataset.update({ where: { id: ds.id }, data: { secretRef: ref } });
    }
    await this.audit.record({ workspaceId, actorId, action: 'dataset.connected', resourceType: 'dataset', resourceId: ds.id, metadata: { kind: input.kind } });
    await this.queues.enqueue(QUEUES.ingest, { workspaceId, datasetId: ds.id }, { actorId });
    return { datasetId: ds.id };
  }

  /** Worker: pulls data from an external source into a new immutable dataset version. */
  async ingest(workspaceId: string, datasetId: string): Promise<string> {
    const ds = await this.get(workspaceId, datasetId);
    const nextVersion = (ds.versions[0]?.version ?? 0) + 1;
    const cfg = ds.sourceConfig as Record<string, string>;
    let key: string;
    let format: string;
    let sha256: string;
    let sizeBytes: number;
    if (ds.sourceKind === 'GOOGLE_SHEETS') {
      const url = `https://docs.google.com/spreadsheets/d/${cfg.sheetId}/export?format=csv&gid=${cfg.gid}`;
      await assertSafeOutboundUrl(url, false);
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`Không tải được Google Sheet (HTTP ${res.status}). Hãy chia sẻ "Bất kỳ ai có liên kết".`);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > this.cfg.MAX_UPLOAD_MB * 1024 * 1024) throw new Error('Sheet vượt dung lượng cho phép');
      key = `workspaces/${workspaceId}/datasets/${ds.id}/v${nextVersion}/data.csv`;
      format = 'csv';
      ({ sha256, sizeBytes } = await this.storage.putBuffer(key, body, 'text/csv'));
    } else if (ds.sourceKind === 'SQL') {
      const conn = await this.secrets.reveal(workspaceId, ds.secretRef as string, 'dataset_ingest');
      key = `workspaces/${workspaceId}/datasets/${ds.id}/v${nextVersion}/data.parquet`;
      format = 'parquet';
      const out = await this.ml.extractSql(conn, cfg.query, this.storage.uri(key));
      sha256 = out.sha256;
      sizeBytes = 0;
    } else if (ds.sourceKind === 'S3') {
      const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(cfg.uri);
      if (!m) throw new Error('URI S3 không hợp lệ');
      const ext = (m[2].match(/\.[a-z0-9]+$/i)?.[0] ?? '.csv').toLowerCase();
      format = FORMATS[ext]?.format ?? 'csv';
      key = `workspaces/${workspaceId}/datasets/${ds.id}/v${nextVersion}/data${ext}`;
      await this.storage.copy(`${m[1]}/${m[2]}`, key);
      sha256 = '';
      sizeBytes = 0;
    } else {
      throw new Error('Nguồn dữ liệu không hỗ trợ ingest');
    }
    const version = await this.prisma.datasetVersion.create({
      data: { datasetId: ds.id, version: nextVersion, storageKey: key, format, sizeBytes: BigInt(sizeBytes), sha256: sha256 || null, profileStatus: 'QUEUED' },
    });
    await this.audit.record({ workspaceId, action: 'dataset.ingested', resourceType: 'dataset', resourceId: ds.id, metadata: { version: nextVersion, kind: ds.sourceKind } });
    await this.queues.enqueue(QUEUES.profile, { workspaceId, versionId: version.id });
    return version.id;
  }

  /** Worker: run automatic profiling in the ML service and store the result. */
  async runProfile(workspaceId: string, versionId: string, target?: string | null) {
    const v = await this.version(workspaceId, versionId);
    await this.prisma.datasetVersion.update({ where: { id: v.id }, data: { profileStatus: 'RUNNING', profileError: null } });
    try {
      const profile = await this.ml.profile(this.storage.uri(v.storageKey), v.format, target);
      await this.prisma.datasetVersion.update({
        where: { id: v.id },
        data: { profile: profile as Prisma.InputJsonValue, profileStatus: 'SUCCEEDED', rowCount: profile.rowCount as number, columnCount: profile.columnCount as number },
      });
      await this.audit.record({ workspaceId, action: 'dataset.profiled', resourceType: 'dataset_version', resourceId: v.id, metadata: { qualityScore: profile.qualityScore } });
    } catch (err) {
      await this.prisma.datasetVersion.update({ where: { id: v.id }, data: { profileStatus: 'FAILED', profileError: (err as Error).message.slice(0, 1000) } });
      throw err;
    }
  }

  async requestProfile(workspaceId: string, versionId: string, actorId: string, target?: string) {
    await this.version(workspaceId, versionId);
    await this.prisma.datasetVersion.update({ where: { id: versionId }, data: { profileStatus: 'QUEUED' } });
    await this.queues.enqueue(QUEUES.profile, { workspaceId, versionId, target }, { actorId });
  }

  async profile(workspaceId: string, versionId: string, actorId: string) {
    const v = await this.version(workspaceId, versionId);
    await this.audit.record({ workspaceId, actorId, action: 'dataset.profile_viewed', resourceType: 'dataset_version', resourceId: v.id });
    return { id: v.id, version: v.version, status: v.profileStatus, error: v.profileError, profile: v.profile, dataset: { id: v.dataset.id, name: v.dataset.name } };
  }

  async downloadUrl(workspaceId: string, versionId: string, actorId: string) {
    const v = await this.version(workspaceId, versionId);
    await this.audit.record({ workspaceId, actorId, action: 'dataset.downloaded', resourceType: 'dataset_version', resourceId: v.id });
    const ext = v.storageKey.split('.').pop();
    return { url: await this.storage.presignedGet(v.storageKey, `${v.dataset.name}-v${v.version}.${ext}`), expiresInSec: 300 };
  }

  async remove(workspaceId: string, id: string, actorId: string) {
    const ds = await this.get(workspaceId, id);
    await this.prisma.dataset.update({ where: { id: ds.id }, data: { deletedAt: new Date() } });
    if (ds.secretRef) await this.secrets.revokeAll(workspaceId, ds.secretRef, actorId);
    await this.audit.record({ workspaceId, actorId, action: 'dataset.deleted', resourceType: 'dataset', resourceId: id });
  }
}
