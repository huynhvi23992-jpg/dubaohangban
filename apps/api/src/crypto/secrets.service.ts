import { Global, Injectable, Module, NotFoundException } from '@nestjs/common';
import { SecretPurpose } from '@prisma/client';
import { maskSecret } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from './encryption.service';

export interface SecretMeta {
  ref: string;
  version: number;
  preview: string;
  createdAt: Date;
}

/**
 * Versioned secret store. Plaintext never leaves this service except through `reveal()`,
 * which is only called server-side right before an outbound call and is always audited.
 */
@Injectable()
export class SecretsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly enc: EncryptionService,
    private readonly audit: AuditService,
  ) {}

  private aad(workspaceId: string, ref: string, version: number): string {
    return `${workspaceId}|${ref}|v${version}`;
  }

  async store(workspaceId: string, ref: string, purpose: SecretPurpose, plaintext: string, actorId?: string): Promise<SecretMeta> {
    return this.prisma.$transaction(async (tx) => {
      const latest = await tx.secret.findFirst({ where: { ref }, orderBy: { version: 'desc' } });
      const version = (latest?.version ?? 0) + 1;
      const payload = this.enc.encrypt(plaintext, this.aad(workspaceId, ref, version));
      await tx.secret.updateMany({ where: { ref, active: true }, data: { active: false, revokedAt: new Date() } });
      const row = await tx.secret.create({
        data: {
          workspaceId,
          ref,
          purpose,
          version,
          ...payload,
          last4: plaintext.slice(-4),
          createdById: actorId,
        },
      });
      await this.audit.record({
        workspaceId,
        actorId,
        action: version === 1 ? 'secret.created' : 'secret.rotated',
        resourceType: 'secret',
        resourceId: ref,
        metadata: { version, purpose },
      });
      return { ref, version, preview: maskSecret(`${plaintext.slice(0, 3)}${'x'.repeat(8)}${plaintext.slice(-4)}`), createdAt: row.createdAt };
    });
  }

  async reveal(workspaceId: string, ref: string, reason: string): Promise<string> {
    const row = await this.prisma.secret.findFirst({ where: { workspaceId, ref, active: true } });
    if (!row) throw new NotFoundException('Không tìm thấy bí mật');
    await this.audit.record({ workspaceId, action: 'secret.used', resourceType: 'secret', resourceId: ref, metadata: { version: row.version, reason } });
    return this.enc.decrypt(row, this.aad(workspaceId, ref, row.version));
  }

  async meta(ref: string): Promise<SecretMeta | null> {
    const row = await this.prisma.secret.findFirst({ where: { ref, active: true }, select: { version: true, last4: true, createdAt: true } });
    return row ? { ref, version: row.version, preview: `…${row.last4}`, createdAt: row.createdAt } : null;
  }

  async revokeAll(workspaceId: string, ref: string, actorId?: string): Promise<void> {
    await this.prisma.secret.updateMany({ where: { workspaceId, ref, active: true }, data: { active: false, revokedAt: new Date() } });
    await this.audit.record({ workspaceId, actorId, action: 'secret.revoked', resourceType: 'secret', resourceId: ref });
  }

  /** Re-wrap all data keys under the active KEK. Run after adding a new KEK to MASTER_KEYS. */
  async rewrapAll(): Promise<number> {
    const rows = await this.prisma.secret.findMany({ where: { active: true } });
    for (const r of rows) {
      const { wrappedDek, kekId } = this.enc.rewrap(r);
      await this.prisma.secret.update({ where: { id: r.id }, data: { wrappedDek, kekId } });
    }
    return rows.length;
  }
}

@Global()
@Module({ providers: [EncryptionService, SecretsService], exports: [EncryptionService, SecretsService] })
export class CryptoModule {}
