import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { templateSentences } from '../../shared/template';
import type { StoryRequestContext } from '../../shared/types';

export interface TextRequest {
  system: string;
  user: string;
  model: string;
  context: StoryRequestContext;
  signal: AbortSignal;
  /** Key typed into the app for testing; else the server's .env key. */
  apiKey?: string;
}

/** One text model provider. Yields raw text chunks as they stream in. */
export interface TextProvider {
  id: string;
  stream(req: TextRequest): AsyncIterable<string>;
}

const maxTokensFor = (ctx: StoryRequestContext) => (ctx.intent === 'arrival' ? 1200 : 300);

export const anthropicText: TextProvider = {
  id: 'anthropic',
  async *stream({ system, user, model, context, signal, apiKey }) {
    const client = new Anthropic(apiKey ? { apiKey } : undefined);
    const stream = client.beta.messages.stream(
      {
        model,
        max_tokens: maxTokensFor(context),
        // Narration is short and latency-sensitive: low effort keeps time-to-first-word down.
        output_config: { effort: 'low' },
        // If a request is declined, let the API retry it on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        messages: [{ role: 'user', content: user }],
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') yield event.delta.text;
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') throw new Error('The model declined to tell this story.');
  },
};

export const openaiText: TextProvider = {
  id: 'openai',
  async *stream({ system, user, model, context, signal, apiKey }) {
    const client = new OpenAI(apiKey ? { apiKey } : undefined);
    const stream = await client.responses.create(
      { model, instructions: system, input: user, max_output_tokens: maxTokensFor(context), stream: true },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') yield event.delta;
    }
  },
};

export const geminiText: TextProvider = {
  id: 'gemini',
  async *stream({ system, user, model, context, signal, apiKey }) {
    const ai = new GoogleGenAI({ apiKey: apiKey ?? process.env.GEMINI_API_KEY });
    const stream = await ai.models.generateContentStream({
      model,
      contents: user,
      config: { systemInstruction: system, maxOutputTokens: maxTokensFor(context), abortSignal: signal },
    });
    for await (const chunk of stream) {
      if (chunk.text) yield chunk.text;
    }
  },
};

/** No AI: speaks the facts with a direction-aware opening. Works offline and in tests. */
export const templateText: TextProvider = {
  id: 'template',
  async *stream({ context }) {
    for (const s of templateSentences(context)) yield s + ' ';
  },
};

export const textProviders: Record<string, TextProvider> = {
  anthropic: anthropicText,
  openai: openaiText,
  gemini: geminiText,
  template: templateText,
};
