import { redactText } from '@modelforge/shared';
import { ProviderError } from './types';

/** fetch wrapper: timeout, bounded retries on 429/5xx, and error messages scrubbed of secrets. */
export async function postJson<T>(url: string, body: unknown, headers: Record<string, string>, timeoutMs = 60_000, retries = 2): Promise<{ data: T; latencyMs: number }> {
  let lastErr: ProviderError | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error', // never follow redirects (SSRF hardening)
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = redactText((await res.text().catch(() => '')).slice(0, 500));
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new ProviderError(`Nhà cung cấp trả về lỗi ${res.status}: ${text}`, res.status, retryable);
        if (!retryable || attempt === retries) throw lastErr;
      } else {
        return { data: (await res.json()) as T, latencyMs };
      }
    } catch (err) {
      if (err instanceof ProviderError && !err.retryable) throw err;
      const e = err as Error;
      lastErr = err instanceof ProviderError ? err : new ProviderError(`Không kết nối được nhà cung cấp: ${e.name === 'TimeoutError' ? 'hết thời gian chờ' : redactText(e.message)}`, undefined, true);
      if (attempt === retries) throw lastErr;
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
  }
  throw lastErr ?? new ProviderError('unknown provider error');
}
