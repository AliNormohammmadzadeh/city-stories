import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI, type GenerateContentResponseUsageMetadata } from '@google/genai';
import OpenAI from 'openai';
import type { Effort } from './config';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface LlmRequest {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  effort: Effort;
  /** When set, the reply is constrained to JSON matching this schema (structured outputs). */
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface LlmResult {
  text: string;
  /** The model that actually answered (differs from the request after a server-side fallback). */
  model: string;
  usage: TokenUsage;
}

/** The one seam between the orchestrator and a model API, so tests can swap in a fake. */
export interface LlmClient {
  complete(req: LlmRequest): Promise<LlmResult>;
  /** Yields text as it streams in, then calls onDone with the final text, model and usage. */
  stream(req: LlmRequest, onDone: (r: LlmResult) => void): AsyncIterable<string>;
}

/**
 * Server-side refusal fallback exists for Opus 5.x, Sonnet 5.5 and Fable;
 * Haiku 5.5 has none, so we don't send the beta to it.
 */
export function supportsServerFallback(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/.test(model);
}

type Usage = Pick<Anthropic.Beta.BetaUsage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'>;

export function toUsage(u: Usage | null | undefined): TokenUsage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

/** Claude through the official Anthropic SDK. */
export class AnthropicLlm implements LlmClient {
  private client: Anthropic;

  constructor(client?: Anthropic) {
    this.client = client ?? new Anthropic();
  }

  private params(req: LlmRequest): Anthropic.Beta.MessageCreateParamsNonStreaming {
    const fallback = supportsServerFallback(req.model);
    return {
      model: req.model,
      max_tokens: req.maxTokens,
      output_config: {
        effort: req.effort,
        ...(req.jsonSchema ? { format: { type: 'json_schema' as const, schema: req.jsonSchema } } : {}),
      },
      // If a request is declined, let the API retry it on a fallback model.
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
    };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    // Streamed under the hood so long, high-effort requests never hit HTTP timeouts.
    const msg = await this.client.beta.messages.stream(this.params(req), { signal: req.signal }).finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error(`${msg.model} declined this request.`);
    if (msg.stop_reason === 'max_tokens') throw new Error(`${msg.model} ran out of tokens (max_tokens ${req.maxTokens}).`);
    const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    return { text, model: msg.model, usage: toUsage(msg.usage) };
  }

  async *stream(req: LlmRequest, onDone: (r: LlmResult) => void): AsyncIterable<string> {
    const stream = this.client.beta.messages.stream(this.params(req), { signal: req.signal });
    let text = '';
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        text += event.delta.text;
        yield event.delta.text;
      }
    }
    const final = await stream.finalMessage();
    onDone({ text, model: final.model, usage: toUsage(final.usage) });
    if (final.stop_reason === 'refusal') throw new Error('The model declined to tell this story.');
  }
}

// ---- other providers, so any part can run on OpenAI or Gemini models too ----

/** OpenAI Responses API. */
export class OpenAiLlm implements LlmClient {
  constructor(private client: OpenAI) {}

  private params(req: LlmRequest) {
    return {
      model: req.model,
      instructions: req.system,
      input: req.user,
      max_output_tokens: req.maxTokens,
      ...(req.jsonSchema ? { text: { format: { type: 'json_schema' as const, name: 'result', schema: req.jsonSchema, strict: true } } } : {}),
    };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const res = await this.client.responses.create({ ...this.params(req), stream: false }, { signal: req.signal });
    return { text: res.output_text, model: res.model, usage: openAiUsage(res.usage) };
  }

  async *stream(req: LlmRequest, onDone: (r: LlmResult) => void): AsyncIterable<string> {
    const stream = await this.client.responses.create({ ...this.params(req), stream: true }, { signal: req.signal });
    let text = '';
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') {
        text += event.delta;
        yield event.delta;
      } else if (event.type === 'response.completed') {
        onDone({ text, model: event.response.model, usage: openAiUsage(event.response.usage) });
      }
    }
  }
}

function openAiUsage(u: OpenAI.Responses.ResponseUsage | undefined): TokenUsage {
  const cached = u?.input_tokens_details?.cached_tokens ?? 0;
  return { inputTokens: (u?.input_tokens ?? 0) - cached, outputTokens: u?.output_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
}

/** Google Gemini API. */
export class GeminiLlm implements LlmClient {
  constructor(private ai: GoogleGenAI) {}

  private params(req: LlmRequest) {
    return {
      model: req.model,
      contents: req.user,
      config: {
        systemInstruction: req.system,
        maxOutputTokens: req.maxTokens,
        abortSignal: req.signal,
        ...(req.jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema } : {}),
      },
    };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const res = await this.ai.models.generateContent(this.params(req));
    return { text: res.text ?? '', model: res.modelVersion ?? req.model, usage: geminiUsage(res.usageMetadata) };
  }

  async *stream(req: LlmRequest, onDone: (r: LlmResult) => void): AsyncIterable<string> {
    const stream = await this.ai.models.generateContentStream(this.params(req));
    let text = '';
    let usage: GenerateContentResponseUsageMetadata | undefined;
    for await (const chunk of stream) {
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      if (chunk.text) {
        text += chunk.text;
        yield chunk.text;
      }
    }
    onDone({ text, model: req.model, usage: geminiUsage(usage) });
  }
}

function geminiUsage(u: GenerateContentResponseUsageMetadata | undefined): TokenUsage {
  const cached = u?.cachedContentTokenCount ?? 0;
  return { inputTokens: (u?.promptTokenCount ?? 0) - cached, outputTokens: u?.candidatesTokenCount ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
}

export type LlmProvider = 'anthropic' | 'openai' | 'gemini';

/** Makes a client for a provider and API key. */
export function makeLlm(provider: LlmProvider, apiKey: string): LlmClient {
  if (provider === 'openai') return new OpenAiLlm(new OpenAI({ apiKey }));
  if (provider === 'gemini') return new GeminiLlm(new GoogleGenAI({ apiKey }));
  return new AnthropicLlm(new Anthropic({ apiKey }));
}
