import type { ProviderKind } from '@modelforge/shared';
import { postJson } from './http';
import { AiProvider, ChatRequest, ChatResponse, HealthResult, ProviderError, ProviderSettings } from './types';

async function timedHealth(fn: () => Promise<unknown>): Promise<HealthResult> {
  const started = Date.now();
  try {
    await fn();
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, detail: (err as Error).message.slice(0, 300) };
  }
}

const PING: ChatRequest = { messages: [{ role: 'user', content: 'ping' }], maxTokens: 1, temperature: 0 };

interface OpenAiChat {
  choices: { message: { content: string | null } }[];
  model: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/** OpenAI, Hugging Face router, and any OpenAI-compatible endpoint (vLLM, Ollama, LM Studio, …). */
export class OpenAICompatibleProvider implements AiProvider {
  constructor(
    readonly kind: string,
    protected readonly s: ProviderSettings,
    private readonly defaultBase: string,
  ) {}

  protected url(): string {
    return `${(this.s.baseUrl || this.defaultBase).replace(/\/+$/, '')}/chat/completions`;
  }

  protected headers(): Record<string, string> {
    return { authorization: `Bearer ${this.s.apiKey}` };
  }

  protected body(req: ChatRequest): Record<string, unknown> {
    return {
      model: req.model || this.s.defaultModel,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
      max_tokens: req.maxTokens ?? 2048,
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
    };
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const { data, latencyMs } = await postJson<OpenAiChat>(this.url(), this.body(req), this.headers(), this.s.timeoutMs);
    const content = data.choices?.[0]?.message?.content;
    if (content == null) throw new ProviderError('Phản hồi rỗng từ nhà cung cấp');
    return {
      content,
      model: data.model ?? req.model ?? this.s.defaultModel,
      usage: { promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0 },
      latencyMs,
    };
  }

  health(): Promise<HealthResult> {
    return timedHealth(() => this.chat(PING));
  }
}

export class AzureOpenAIProvider extends OpenAICompatibleProvider {
  constructor(s: ProviderSettings) {
    super('AZURE_OPENAI', s, '');
  }
  protected url(): string {
    // baseUrl: https://<resource>.openai.azure.com ; defaultModel = deployment name
    const base = (this.s.baseUrl ?? '').replace(/\/+$/, '');
    return `${base}/openai/deployments/${encodeURIComponent(this.s.defaultModel)}/chat/completions?api-version=${encodeURIComponent(this.s.azureApiVersion || '2024-10-21')}`;
  }
  protected headers(): Record<string, string> {
    return { 'api-key': this.s.apiKey };
  }
  protected body(req: ChatRequest): Record<string, unknown> {
    const { model: _model, ...rest } = super.body(req);
    return rest;
  }
}

interface AnthropicResponse {
  content: { type: string; text?: string }[];
  model: string;
  usage?: { input_tokens: number; output_tokens: number };
}

export class AnthropicProvider implements AiProvider {
  readonly kind = 'ANTHROPIC';
  constructor(private readonly s: ProviderSettings) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const messages = req.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
    const base = (this.s.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    const { data, latencyMs } = await postJson<AnthropicResponse>(
      `${base}/v1/messages`,
      {
        model: req.model || this.s.defaultModel,
        max_tokens: req.maxTokens ?? 2048,
        temperature: req.temperature ?? 0.2,
        ...(system ? { system: req.json ? `${system}\n\nTrả lời DUY NHẤT bằng một đối tượng JSON hợp lệ.` : system } : {}),
        messages,
      },
      { 'x-api-key': this.s.apiKey, 'anthropic-version': '2023-06-01' },
      this.s.timeoutMs,
    );
    const content = data.content?.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('') ?? '';
    return {
      content,
      model: data.model,
      usage: { promptTokens: data.usage?.input_tokens ?? 0, completionTokens: data.usage?.output_tokens ?? 0 },
      latencyMs,
    };
  }

  health(): Promise<HealthResult> {
    return timedHealth(() => this.chat(PING));
  }
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  modelVersion?: string;
}

export class GeminiProvider implements AiProvider {
  readonly kind = 'GEMINI';
  constructor(private readonly s: ProviderSettings) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const model = req.model || this.s.defaultModel;
    const base = (this.s.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = req.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    const { data, latencyMs } = await postJson<GeminiResponse>(
      `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        contents,
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: { temperature: req.temperature ?? 0.2, maxOutputTokens: req.maxTokens ?? 2048, ...(req.json ? { responseMimeType: 'application/json' } : {}) },
      },
      // Header (not query string) so the key never appears in URLs or proxy logs.
      { 'x-goog-api-key': this.s.apiKey },
      this.s.timeoutMs,
    );
    const content = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!content) throw new ProviderError('Phản hồi rỗng từ Gemini');
    return {
      content,
      model: data.modelVersion ?? model,
      usage: { promptTokens: data.usageMetadata?.promptTokenCount ?? 0, completionTokens: data.usageMetadata?.candidatesTokenCount ?? 0 },
      latencyMs,
    };
  }

  health(): Promise<HealthResult> {
    return timedHealth(() => this.chat(PING));
  }
}

export const DEFAULT_MODELS: Record<ProviderKind, string> = {
  OPENAI: 'gpt-4o-mini',
  ANTHROPIC: 'claude-sonnet-5-5',
  GEMINI: 'gemini-2.0-flash',
  AZURE_OPENAI: 'my-deployment',
  HUGGINGFACE: 'meta-llama/Llama-3.3-70B-Instruct',
  OPENAI_COMPATIBLE: 'llama3.1',
};

export function createProvider(kind: ProviderKind, s: ProviderSettings): AiProvider {
  switch (kind) {
    case 'OPENAI':
      return new OpenAICompatibleProvider(kind, s, 'https://api.openai.com/v1');
    case 'HUGGINGFACE':
      return new OpenAICompatibleProvider(kind, s, 'https://router.huggingface.co/v1');
    case 'OPENAI_COMPATIBLE':
      return new OpenAICompatibleProvider(kind, s, s.baseUrl ?? '');
    case 'AZURE_OPENAI':
      return new AzureOpenAIProvider(s);
    case 'ANTHROPIC':
      return new AnthropicProvider(s);
    case 'GEMINI':
      return new GeminiProvider(s);
  }
}
