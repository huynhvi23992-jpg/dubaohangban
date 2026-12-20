import { Inject, Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { APP_CONFIG, AppConfig } from '../config/config';

export interface EncryptedPayload {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  /** DEK wrapped by the KEK: iv(12) | tag(16) | ciphertext(32) */
  wrappedDek: Buffer;
  kekId: string;
}

/**
 * Key-encryption-key provider. The local implementation reads KEKs from MASTER_KEYS;
 * swap for AWS KMS / GCP KMS / Vault Transit by implementing the same two methods.
 */
export interface KeyProvider {
  activeKekId(): string;
  wrap(dek: Buffer, kekId: string): Buffer;
  unwrap(wrapped: Buffer, kekId: string): Buffer;
}

export class LocalKeyProvider implements KeyProvider {
  private readonly keys = new Map<string, Buffer>();

  constructor(masterKeys: string, private readonly activeId: string) {
    for (const entry of masterKeys.split(',').map((s) => s.trim()).filter(Boolean)) {
      const idx = entry.indexOf(':');
      if (idx < 1) throw new Error('MASTER_KEYS sai định dạng, cần "<id>:<base64>"');
      const key = Buffer.from(entry.slice(idx + 1), 'base64');
      if (key.length !== 32) throw new Error(`KEK "${entry.slice(0, idx)}" phải dài đúng 32 byte`);
      this.keys.set(entry.slice(0, idx), key);
    }
    if (!this.keys.has(activeId)) throw new Error(`MASTER_KEY_ACTIVE_ID "${activeId}" không có trong MASTER_KEYS`);
  }

  activeKekId(): string {
    return this.activeId;
  }

  wrap(dek: Buffer, kekId: string): Buffer {
    const kek = this.key(kekId);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', kek, iv);
    c.setAAD(Buffer.from(`kek:${kekId}`));
    const ct = Buffer.concat([c.update(dek), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }

  unwrap(wrapped: Buffer, kekId: string): Buffer {
    const kek = this.key(kekId);
    const d = createDecipheriv('aes-256-gcm', kek, wrapped.subarray(0, 12));
    d.setAAD(Buffer.from(`kek:${kekId}`));
    d.setAuthTag(wrapped.subarray(12, 28));
    return Buffer.concat([d.update(wrapped.subarray(28)), d.final()]);
  }

  private key(id: string): Buffer {
    const k = this.keys.get(id);
    if (!k) throw new Error(`Không tìm thấy KEK ${id}`);
    return k;
  }
}

/** AES-256-GCM envelope encryption: a fresh data key per secret, wrapped by the KEK. */
@Injectable()
export class EncryptionService {
  private readonly kms: KeyProvider;

  constructor(@Inject(APP_CONFIG) cfg: AppConfig) {
    this.kms = new LocalKeyProvider(cfg.MASTER_KEYS, cfg.MASTER_KEY_ACTIVE_ID);
  }

  /** `aad` binds the ciphertext to its owner (e.g. workspace + ref) so rows cannot be swapped. */
  encrypt(plaintext: string, aad: string): EncryptedPayload {
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const kekId = this.kms.activeKekId();
    const payload = { ciphertext, iv, authTag: cipher.getAuthTag(), wrappedDek: this.kms.wrap(dek, kekId), kekId };
    dek.fill(0);
    return payload;
  }

  decrypt(p: EncryptedPayload, aad: string): string {
    const dek = this.kms.unwrap(p.wrappedDek, p.kekId);
    try {
      const d = createDecipheriv('aes-256-gcm', dek, p.iv);
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(p.authTag);
      return Buffer.concat([d.update(p.ciphertext), d.final()]).toString('utf8');
    } finally {
      dek.fill(0);
    }
  }

  /** Re-wrap a DEK under the currently active KEK (KEK rotation without touching ciphertext). */
  rewrap(p: EncryptedPayload): Pick<EncryptedPayload, 'wrappedDek' | 'kekId'> {
    const dek = this.kms.unwrap(p.wrappedDek, p.kekId);
    const kekId = this.kms.activeKekId();
    const wrappedDek = this.kms.wrap(dek, kekId);
    dek.fill(0);
    return { wrappedDek, kekId };
  }
}
