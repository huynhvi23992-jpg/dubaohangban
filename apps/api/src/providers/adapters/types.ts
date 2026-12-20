export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
}

export interface ChatResponse {
  content: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number };
  latencyMs: number;
}

export interface HealthResult {
  ok: boolean;
  latencyMs: number;
  detail?: string;
}

export interface ProviderSettings {
  apiKey: string;
  baseUrl?: string;
  defaultModel: string;
  azureApiVersion?: string;
  timeoutMs?: number;
}

/** Provider-agnostic contract. Adding a provider = implementing this interface. */
export interface AiProvider {
  readonly kind: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
  health(): Promise<HealthResult>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
  }
}
