/**
 * Prisma returns BigInt for BIGINT columns (e.g. DatasetVersion.sizeBytes), which JSON.stringify
 * cannot serialize. Emit a number when it is exactly representable, otherwise a decimal string.
 * Imported for its side effect by PrismaService, so it applies to the API, the worker and tests.
 */
declare global {
  interface BigInt {
    toJSON(): number | string;
  }
}

if (!(BigInt.prototype as { toJSON?: unknown }).toJSON) {
  Object.defineProperty(BigInt.prototype, 'toJSON', {
    value(this: bigint) {
      return this <= BigInt(Number.MAX_SAFE_INTEGER) && this >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(this) : this.toString();
    },
    writable: true,
    configurable: true,
  });
}

export {};
