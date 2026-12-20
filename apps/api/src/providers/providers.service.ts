import { Body, Controller, Delete, Get, HttpCode, HttpException, HttpStatus, Inject, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ProviderConnection } from '@prisma/client';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CreateProviderSchema, ProviderKind, RotateProviderKeySchema, UpdateProviderSchema } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { assertSafeOutboundUrl } from '../common/security';
import { ZodPipe } from '../common/zod.pipe';
import { APP_CONFIG, AppConfig } from '../config/config';
import { SecretsService } from '../crypto/secrets.service';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceGuard } from '../workspaces/workspace.guard';
import { createProvider } from './adapters/adapters';
import { ChatRequest, ChatResponse, ProviderError } from './adapters/types';

const period = () => new Date().toISOString().slice(0, 7);

/** Public shape – never contains the key, only a masked preview. */
function view(p: ProviderConnection, keyPreview: string | null, keyVersion: number | null) {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    baseUrl: p.baseUrl,
    defaultModel: p.defaultModel,
    status: p.status,
    lastHealthAt: p.lastHealthAt,
    lastHealthLatencyMs: p.lastHealthLatencyMs,
    lastHealthError: p.lastHealthError,
    monthlyRequestLimit: p.monthlyRequestLimit,
    monthlyTokenLimit: p.monthlyTokenLimit === null ? null : Number(p.monthlyTokenLimit),
    keyPreview,
    keyVersion,
    createdAt: p.createdAt,
  };
}

@Injectable()
export class ProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  private async get(workspaceId: string, id: string): Promise<ProviderConnection> {
    const p = await this.prisma.providerConnection.findFirst({ where: { id, workspaceId, deletedAt: null } });
    if (!p) throw new NotFoundException('Không tìm thấy kết nối nhà cung cấp');
    return p;
  }

  private async withMeta(p: ProviderConnection) {
    const meta = await this.secrets.meta(p.secretRef);
    return view(p, meta?.preview ?? null, meta?.version ?? null);
  }

  async list(workspaceId: string) {
    const rows = await this.prisma.providerConnection.findMany({ where: { workspaceId, deletedAt: null }, orderBy: { createdAt: 'desc' } });
    const usage = await this.prisma.providerUsage.findMany({ where: { connectionId: { in: rows.map((r) => r.id) }, period: period() } });
    return Promise.all(
      rows.map(async (r) => {
        const u = usage.find((x) => x.connectionId === r.id);
        return { ...(await this.withMeta(r)), usage: { requests: u?.requests ?? 0, failures: u?.failures ?? 0, tokens: Number((u?.promptTokens ?? 0n) + (u?.completionTokens ?? 0n)) } };
      }),
    );
  }

  async create(workspaceId: string, actor: AuthUser, input: z.infer<typeof CreateProviderSchema>) {
    if (input.baseUrl) await assertSafeOutboundUrl(input.baseUrl, this.cfg.ALLOW_PRIVATE_PROVIDER_URLS);
    const created = await this.prisma.providerConnection.create({
      data: {
        workspaceId,
        name: input.name,
        kind: input.kind,
        baseUrl: input.baseUrl,
        defaultModel: input.defaultModel,
        config: input.azureApiVersion ? { azureApiVersion: input.azureApiVersion } : {},
        secretRef: 'pending',
        monthlyRequestLimit: input.monthlyRequestLimit ?? null,
        monthlyTokenLimit: input.monthlyTokenLimit == null ? null : BigInt(input.monthlyTokenLimit),
        createdById: actor.id,
      },
    });
    const ref = `provider:${created.id}`;
    await this.secrets.store(workspaceId, ref, 'PROVIDER_API_KEY', input.apiKey, actor.id);
    const p = await this.prisma.providerConnection.update({ where: { id: created.id }, data: { secretRef: ref } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'provider.connected', resourceType: 'provider', resourceId: p.id, metadata: { kind: p.kind, model: p.defaultModel } });
    return this.withMeta(p);
  }

  async update(workspaceId: string, id: string, actor: AuthUser, input: z.infer<typeof UpdateProviderSchema>) {
    await this.get(workspaceId, id);
    const p = await this.prisma.providerConnection.update({
      where: { id },
      data: {
        name: input.name,
        defaultModel: input.defaultModel,
        monthlyRequestLimit: input.monthlyRequestLimit,
        monthlyTokenLimit: input.monthlyTokenLimit === undefined ? undefined : input.monthlyTokenLimit === null ? null : BigInt(input.monthlyTokenLimit),
      },
    });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'provider.updated', resourceType: 'provider', resourceId: id, metadata: { fields: Object.keys(input) } });
    return this.withMeta(p);
  }

  async rotate(workspaceId: string, id: string, actor: AuthUser, apiKey: string) {
    const p = await this.get(workspaceId, id);
    await this.secrets.store(workspaceId, p.secretRef, 'PROVIDER_API_KEY', apiKey, actor.id);
    await this.prisma.providerConnection.update({ where: { id }, data: { status: 'UNKNOWN' } });
    return this.healthCheck(workspaceId, id, actor);
  }

  async remove(workspaceId: string, id: string, actor: AuthUser) {
    const p = await this.get(workspaceId, id);
    await this.secrets.revokeAll(workspaceId, p.secretRef, actor.id);
    await this.prisma.providerConnection.update({ where: { id }, data: { deletedAt: new Date() } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'provider.deleted', resourceType: 'provider', resourceId: id });
  }

  private async client(p: ProviderConnection, reason: string) {
    const apiKey = await this.secrets.reveal(p.workspaceId, p.secretRef, reason);
    const cfg = (p.config ?? {}) as { azureApiVersion?: string };
    return createProvider(p.kind as ProviderKind, { apiKey, baseUrl: p.baseUrl ?? undefined, defaultModel: p.defaultModel, azureApiVersion: cfg.azureApiVersion, timeoutMs: 90_000 });
  }

  async healthCheck(workspaceId: string, id: string, actor?: AuthUser) {
    const p = await this.get(workspaceId, id);
    if (p.baseUrl) await assertSafeOutboundUrl(p.baseUrl, this.cfg.ALLOW_PRIVATE_PROVIDER_URLS);
    const h = await (await this.client(p, 'health_check')).health();
    const status = !h.ok ? 'DOWN' : h.latencyMs > 10_000 ? 'DEGRADED' : 'HEALTHY';
    const updated = await this.prisma.providerConnection.update({
      where: { id },
      data: { status, lastHealthAt: new Date(), lastHealthLatencyMs: h.latencyMs, lastHealthError: h.ok ? null : h.detail },
    });
    await this.audit.record({ workspaceId, actorId: actor?.id, action: 'provider.health_check', resourceType: 'provider', resourceId: id, outcome: h.ok ? 'success' : 'failure', metadata: { latencyMs: h.latencyMs } });
    return this.withMeta(updated);
  }

  /**
   * The single choke-point for every outbound AI call: enforces usage limits, records usage
   * and writes an audit entry (prompt is hashed, never stored raw in the audit log).
   */
  async chat(workspaceId: string, connectionId: string, req: ChatRequest, purpose: string): Promise<ChatResponse> {
    const p = await this.get(workspaceId, connectionId);
    if (p.baseUrl) await assertSafeOutboundUrl(p.baseUrl, this.cfg.ALLOW_PRIVATE_PROVIDER_URLS);
    const usage = await this.prisma.providerUsage.findUnique({ where: { connectionId_period: { connectionId, period: period() } } });
    if (p.monthlyRequestLimit && (usage?.requests ?? 0) >= p.monthlyRequestLimit) {
      throw new HttpException({ message: 'Đã vượt giới hạn số lần gọi nhà cung cấp trong tháng', error: 'quota_exceeded' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (p.monthlyTokenLimit && (usage ? usage.promptTokens + usage.completionTokens : 0n) >= p.monthlyTokenLimit) {
      throw new HttpException({ message: 'Đã vượt giới hạn token trong tháng', error: 'quota_exceeded' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const promptHash = createHash('sha256').update(req.messages.map((m) => m.content).join('\n')).digest('hex');
    const provider = await this.client(p, purpose);
    try {
      const res = await provider.chat(req);
      await this.prisma.providerUsage.upsert({
        where: { connectionId_period: { connectionId, period: period() } },
        create: { connectionId, period: period(), requests: 1, promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens },
        update: { requests: { increment: 1 }, promptTokens: { increment: res.usage.promptTokens }, completionTokens: { increment: res.usage.completionTokens } },
      });
      await this.audit.record({
        workspaceId,
        action: 'provider.call',
        resourceType: 'provider',
        resourceId: connectionId,
        metadata: { purpose, model: res.model, promptHash, promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens, latencyMs: res.latencyMs },
      });
      return res;
    } catch (err) {
      await this.prisma.providerUsage.upsert({
        where: { connectionId_period: { connectionId, period: period() } },
        create: { connectionId, period: period(), requests: 1, failures: 1 },
        update: { requests: { increment: 1 }, failures: { increment: 1 } },
      });
      await this.audit.record({ workspaceId, action: 'provider.call', resourceType: 'provider', resourceId: connectionId, outcome: 'failure', metadata: { purpose, promptHash, error: (err as Error).message } });
      if (err instanceof ProviderError) throw new HttpException({ message: err.message, error: 'provider_error' }, HttpStatus.BAD_GATEWAY);
      throw err;
    }
  }
}

@Controller('workspaces/:workspaceId/providers')
@UseGuards(WorkspaceGuard)
export class ProvidersController {
  constructor(private readonly svc: ProvidersService) {}

  @Get()
  @RequirePermission('provider:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Post()
  @RequirePermission('provider:manage')
  create(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(CreateProviderSchema)) body: z.infer<typeof CreateProviderSchema>) {
    return this.svc.create(ws, u, body);
  }

  @Patch(':id')
  @RequirePermission('provider:manage')
  update(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(UpdateProviderSchema)) body: z.infer<typeof UpdateProviderSchema>) {
    return this.svc.update(ws, id, u, body);
  }

  @Post(':id/rotate-key')
  @RequirePermission('provider:manage')
  rotate(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(RotateProviderKeySchema)) body: z.infer<typeof RotateProviderKeySchema>) {
    return this.svc.rotate(ws, id, u, body.apiKey);
  }

  @Post(':id/health')
  @HttpCode(200)
  @RequirePermission('provider:use')
  health(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.healthCheck(ws, id, u);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('provider:manage')
  remove(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.remove(ws, id, u);
  }
}

@Module({ controllers: [ProvidersController], providers: [ProvidersService], exports: [ProvidersService] })
export class ProvidersModule {}
