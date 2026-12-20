// Matched against the END of a key: `refreshToken`, `apiKey`, `clientSecret` are sensitive; `promptTokens`, `secretRef` are not.
const SENSITIVE_KEY = /(pass(word)?|passphrase|secret|token|api[-_]?key|authorization|cookie|credentials?|private[-_]?key|connection[-_]?string|dsn)$/i;

/** Show only a short prefix hint and the last 4 characters: `sk-…AbCd`. */
export function maskSecret(value: string | null | undefined, visible = 4): string {
  if (!value) return '';
  if (value.length <= visible + 2) return '•'.repeat(Math.max(value.length, 4));
  const prefixMatch = /^([a-z]{2,4}[-_])/i.exec(value);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  return `${prefix}…${value.slice(-visible)}`;
}

/** Patterns of well-known credentials that may appear inside free text. */
const INLINE_SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google
  /\bhf_[A-Za-z0-9]{20,}\b/g, // Hugging Face
  /\bmf_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // ModelForge endpoint keys
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s:@]+:[^\s@]+@/gi, // DSN with password
];

export function redactText(text: string): string {
  return INLINE_SECRET_PATTERNS.reduce((acc, re) => acc.replace(re, '[REDACTED]'), text);
}

/** Deep-clone an object replacing sensitive fields and inline secrets. */
export function redactObject<T>(input: T, depth = 0): T {
  if (depth > 8 || input === null || input === undefined) return input;
  if (typeof input === 'string') return redactText(input) as unknown as T;
  if (Array.isArray(input)) return input.map((v) => redactObject(v, depth + 1)) as unknown as T;
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) && v !== null && v !== undefined && typeof v !== 'object' ? '[REDACTED]' : redactObject(v, depth + 1);
    }
    return out as T;
  }
  return input;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}
