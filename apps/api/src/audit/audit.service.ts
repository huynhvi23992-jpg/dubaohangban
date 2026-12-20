import { Controller, Get, Global, Injectable, Logger, Module, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { redactObject } from '@modelforge/shared';
import { z } from 'zod';
import { currentContext } from '../common/context';
import { RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceGuard } from '../workspaces/workspace.guard';

export interface AuditEntry {
  workspaceId?: string | null;
  actorId?: string | null;
  actorType?: 'user' | 'api_key' | 'system';
  action: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: 'success' | 'failure' | 'denied';
  metadata?: Record<string, unknown>;
}

/** Append-only audit trail. There is intentionally no update/delete API. */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('Audit');

  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry): Promise<void> {
    const ctx = currentContext();
    try {
      await this.prisma.auditLog.create({
        data: {
          workspaceId: entry.workspaceId ?? null,
          actorId: entry.actorId ?? ctx?.userId ?? null,
          actorType: entry.actorType ?? (entry.actorId || ctx?.userId ? 'user' : 'system'),
          action: entry.action,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          outcome: entry.outcome ?? 'success',
          metadata: redactObject(entry.metadata ?? {}) as Prisma.InputJsonValue,
          ip: ctx?.ip,
          userAgent: ctx?.userAgent,
          correlationId: ctx?.correlationId,
        },
      });
    } catch (err) {
      // Auditing must never break the main flow, but failures are loud in logs/alerts.
      this.logger.error({ action: entry.action, err: (err as Error).message }, 'audit_write_failed');
    }
  }
}

const AuditQuery = z.object({
  action: z.string().max(100).optional(),
  actorId: z.string().uuid().optional(),
  resourceType: z.string().max(50).optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller('workspaces/:workspaceId/audit-logs')
@UseGuards(WorkspaceGuard)
export class AuditController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequirePermission('audit:read')
  async list(@Param('workspaceId', ParseUUIDPipe) workspaceId: string, @Query(new ZodPipe(AuditQuery)) q: z.infer<typeof AuditQuery>) {
    const items = await this.prisma.auditLog.findMany({
      where: {
        workspaceId,
        action: q.action ? { startsWith: q.action } : undefined,
        actorId: q.actorId,
        resourceType: q.resourceType,
      },
      orderBy: { createdAt: 'desc' },
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = items.length > q.limit;
    return { items: items.slice(0, q.limit), nextCursor: hasMore ? items[q.limit - 1].id : null };
  }
}

@Global()
@Module({ providers: [AuditService], controllers: [AuditController], exports: [AuditService] })
export class AuditModule {}
