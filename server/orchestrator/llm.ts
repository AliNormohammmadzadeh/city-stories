import Anthropic from '@anthropic-ai/sdk';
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
