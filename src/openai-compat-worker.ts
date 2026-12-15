import { isRecord } from './core.js';
import {
  buildContextFaultPrompt,
  buildInitialWorkerPrompt,
  buildPatchRevisionPrompt,
  buildProtocolRepairPrompt,
  type PatchRevisionFeedback,
} from './providers/shared/prompt.js';
import { parseResponse, WorkerProtocolError } from './protocol.js';
import {
  recordProtocolDiagnostics,
  recordTurnUsage,
  type ProviderUsage,
} from './telemetry.js';
import type { PromptManifest, TurnKind, WorkerResponse } from './types.js';
import {
  selectNewContextPages,
  withTimeout,
  workerTurnTimeoutMs,
  type Worker,
  type WorkerInput,
} from './worker.js';

export type OpenAICompatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type OpenAICompatOptions = {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  reasoningEffort?: string;
  temperature?: number;
  fetchFn?: typeof fetch;
};

type ChatCompletionPayload = {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
    cost?: number;
  };
  error?: { message?: string };
};

const SYSTEM_PROMPT =
  'You are a constrained Lattice provider. Return pure canonical JSON only, without Markdown fences or explanatory prose.';

function extractTextContent(
  content: string | Array<{ type?: string; text?: string }> | null | undefined,
) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part?.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
  }
  return '';
}

/** Strip an accidental Markdown JSON fence while leaving malformed text to the parser. */
export function unwrapJsonFence(raw: string) {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function openAICompatUsage(
  usage: ChatCompletionPayload['usage'],
): ProviderUsage | null {
  if (
    !usage ||
    typeof usage.prompt_tokens !== 'number' ||
    typeof usage.completion_tokens !== 'number'
  ) {
    return null;
  }
  return {
    input_tokens: usage.prompt_tokens,
    cached_input_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    output_tokens: usage.completion_tokens,
    reasoning_output_tokens:
      usage.completion_tokens_details?.reasoning_tokens ?? 0,
    ...(typeof usage.cost === 'number' ? { cost_usd: usage.cost } : {}),
  };
}

/**
 * Zero-dependency worker for any OpenAI-compatible Chat Completions endpoint
 * (OpenAI, OpenRouter, Google Gemini OpenAI compatibility, Groq, vLLM, Ollama).
 * The endpoint receives only bounded context pages and opaque edit handles;
 * no tool execution or filesystem access is exposed.
 */
export class OpenAICompatibleWorker implements Worker {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly reasoningEffort?: string;
  private readonly temperature: number;
  private readonly fetchFn: typeof fetch;
  private readonly messages: OpenAICompatMessage[] = [];
  private readonly sentPageIds = new Set<string>();
  private repaired = false;
  threadId?: string;

  constructor(options: OpenAICompatOptions = {}) {
    const rawBase =
      options.baseUrl ??
      process.env.LATTICE_OPENAI_BASE_URL ??
      'https://api.openai.com/v1';
    this.baseUrl = rawBase.replace(/\/+$/, '');
    this.apiKey =
      options.apiKey ??
      process.env.LATTICE_OPENAI_API_KEY ??
      process.env.OPENAI_API_KEY;
    const model = options.model ?? process.env.LATTICE_OPENAI_MODEL;
    if (!model) {
      throw new Error(
        'OpenAI-compatible worker requires --model or LATTICE_OPENAI_MODEL',
      );
    }
    this.model = model;
    this.reasoningEffort = options.reasoningEffort;
    this.temperature = options.temperature ?? 0;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async run(input: WorkerInput): Promise<WorkerResponse> {
    this.sentPageIds.clear();
    this.messages.length = 0;
    this.repaired = false;
    this.threadId = `openai-compat:${this.model}`;
    this.messages.push({ role: 'system', content: SYSTEM_PROMPT });
    return this.turn(input, 'initial');
  }

  async continue(input: WorkerInput): Promise<WorkerResponse> {
    if (this.messages.length === 0) {
      throw new Error('OpenAI-compatible worker has no active conversation');
    }
    return this.turn(input, 'context_fault');
  }

  async revise(
    input: WorkerInput,
    feedback: PatchRevisionFeedback,
  ): Promise<WorkerResponse> {
    if (this.messages.length === 0) {
      throw new Error('OpenAI-compatible worker has no active conversation');
    }
    return this.exchange(
      input,
      'patch_revision',
      buildPatchRevisionPrompt(input.metrics, feedback),
    );
  }

  private async turn(
    input: WorkerInput,
    kind: Extract<TurnKind, 'initial' | 'context_fault'>,
  ): Promise<WorkerResponse> {
    const pages = selectNewContextPages(input.pages, this.sentPageIds);
    const built =
      kind === 'initial'
        ? buildInitialWorkerPrompt(input, pages)
        : buildContextFaultPrompt(input.metrics, pages, input.editGrants);
    return this.exchange(input, kind, built);
  }

  private async callEndpoint(
    userText: string,
    signal: AbortSignal,
  ): Promise<{ finalResponse: string; usage: ProviderUsage | null }> {
    const nextMessages: OpenAICompatMessage[] = [
      ...this.messages,
      { role: 'user', content: userText },
    ];
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: nextMessages,
      temperature: this.temperature,
      response_format: { type: 'json_object' },
      ...(this.reasoningEffort
        ? { reasoning_effort: this.reasoningEffort }
        : {}),
    };
    const response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const rawBody = await response.text();
    let payload: ChatCompletionPayload;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      payload = isRecord(parsed) ? (parsed as ChatCompletionPayload) : {};
    } catch {
      throw new Error(
        `OpenAI-compatible endpoint returned non-JSON HTTP ${response.status}`,
      );
    }
    if (!response.ok) {
      const detail = payload.error?.message ?? rawBody.slice(0, 300);
      throw new Error(
        `OpenAI-compatible endpoint failed (HTTP ${response.status}): ${detail}`,
      );
    }
    const content = extractTextContent(payload.choices?.[0]?.message?.content);
    this.messages.push({ role: 'user', content: userText });
    this.messages.push({ role: 'assistant', content });
    return {
      finalResponse: unwrapJsonFence(content),
      usage: openAICompatUsage(payload.usage),
    };
  }

  private async runTurn(
    input: WorkerInput,
    kind: TurnKind,
    text: string,
  ) {
    const started = Date.now();
    try {
      const result = await withTimeout(
        workerTurnTimeoutMs(),
        input.signal,
        (signal) => this.callEndpoint(text, signal),
      );
      recordTurnUsage(input.metrics, kind, result.usage, Date.now() - started);
      return result;
    } catch (error) {
      recordTurnUsage(input.metrics, kind, null, Date.now() - started);
      throw error;
    }
  }

  private async exchange(
    input: WorkerInput,
    kind: TurnKind,
    built: { text: string; manifest: PromptManifest },
  ): Promise<WorkerResponse> {
    input.metrics.promptManifests.push(built.manifest);
    const result = await this.runTurn(input, kind, built.text);
    try {
      return parseResponse(result.finalResponse, {
        onDiagnostics: (diagnostics) =>
          recordProtocolDiagnostics(input.metrics, diagnostics),
      });
    } catch (error) {
      if (
        this.repaired ||
        !(error instanceof WorkerProtocolError) ||
        !error.repairable
      ) {
        throw error;
      }
      this.repaired = true;
      input.metrics.protocolRepairTurns += 1;
      input.onProtocolRepair?.();
      const repair = buildProtocolRepairPrompt(input.metrics, error.message);
      input.metrics.promptManifests.push(repair.manifest);
      const repaired = await this.runTurn(input, 'protocol_repair', repair.text);
      return parseResponse(repaired.finalResponse, {
        onDiagnostics: (diagnostics) =>
          recordProtocolDiagnostics(input.metrics, diagnostics),
      });
    }
  }
}
