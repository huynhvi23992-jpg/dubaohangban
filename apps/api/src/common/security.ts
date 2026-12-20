import { BadRequestException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    return mapped ? isPrivateIp(mapped[1]) : false;
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) || // link-local incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    a >= 224
  );
}

/**
 * SSRF guard for user-supplied provider URLs (custom OpenAI-compatible / Azure endpoints).
 * Requires https and rejects hosts resolving to private, loopback or metadata addresses unless
 * explicitly allowed for on-prem development.
 */
export async function assertSafeOutboundUrl(raw: string, allowPrivate: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('URL không hợp lệ');
  }
  if (url.username || url.password) throw new BadRequestException('URL không được chứa thông tin đăng nhập');
  if (allowPrivate) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new BadRequestException('Chỉ hỗ trợ http/https');
    return url;
  }
  if (url.protocol !== 'https:') throw new BadRequestException('Endpoint phải dùng HTTPS');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((r) => r.address);
  if (addresses.length === 0) throw new BadRequestException('Không phân giải được tên miền');
  if (addresses.some(isPrivateIp)) throw new BadRequestException('Endpoint trỏ tới địa chỉ nội bộ không được phép');
  return url;
}

export const __test = { isPrivateIp };
