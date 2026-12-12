import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ModelPrice, Role } from './config';
import type { TokenUsage } from './llm';

export interface CostEntry {
  at: string;
  kind: 'llm' | 'tts';
  role: Role | 'narration';
  model: string;
  /** Model or voice provider id, e.g. "anthropic", "elevenlabs". */
  provider: string;
  usage?: TokenUsage;
  characters?: number;
  /** null when no price is configured for this model. */
  usd: number | null;
  cached?: boolean;
}

export interface CostBucket {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  characters: number;
  usd: number;
  /** Calls whose price was unknown (not counted in usd). */
  unpriced: number;
}

export interface CostSummary {
  totalUsd: number;
  byModel: Record<string, CostBucket>;
  byRole: Record<string, CostBucket>;
  cacheHits: number;
  since: string;
}

export function priceUsage(usage: TokenUsage, price: ModelPrice | undefined): number | null {
  if (!price) return null;
  const m = 1_000_000;
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheReadTokens * (price.cacheRead ?? price.input * 0.1) +
      usage.cacheWriteTokens * (price.cacheWrite ?? price.input * 1.25)) /
    m
  );
}

/**
 * Logs what every model call costs. Keeps running totals in memory (GET
 * /api/costs) and appends one JSON line per call to COST_LOG_FILE
 * (default ./logs/model-costs.jsonl; "off" disables the file).
 */
export class CostLedger {
  private entries: CostEntry[] = [];
  private cacheHits = 0;
  private readonly since = new Date().toISOString();
  private readonly file: string | null;

  constructor(
    private pricing: Record<string, ModelPrice>,
    private ttsPrices: Record<string, number> = {},
    file: string | null = process.env.COST_LOG_FILE ?? 'logs/model-costs.jsonl',
  ) {
    this.file = file && file !== 'off' ? resolve(file) : null;
  }

  recordLlm(role: Role, model: string, usage: TokenUsage, provider = 'anthropic'): CostEntry {
    return this.push({ at: new Date().toISOString(), kind: 'llm', role, model, provider, usage, usd: priceUsage(usage, this.pricing[model]) });
  }

  recordTts(provider: string, model: string, characters: number): CostEntry {
    const per1k = this.ttsPrices[provider];
    return this.push({
      at: new Date().toISOString(),
      kind: 'tts',
      role: 'narration',
      model,
      provider,
      characters,
      usd: per1k === undefined ? (provider === 'browser' ? 0 : null) : (characters / 1000) * per1k,
    });
  }

  recordCacheHit(): void {
    this.cacheHits++;
  }

  summary(): CostSummary {
    const byModel: Record<string, CostBucket> = {};
    const byRole: Record<string, CostBucket> = {};
    let totalUsd = 0;
    for (const e of this.entries) {
      for (const [map, key] of [
        [byModel, e.model],
        [byRole, e.role],
      ] as const) {
        const b = (map[key] ??= { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, characters: 0, usd: 0, unpriced: 0 });
        b.calls++;
        b.inputTokens += e.usage?.inputTokens ?? 0;
        b.outputTokens += e.usage?.outputTokens ?? 0;
        b.cacheReadTokens += e.usage?.cacheReadTokens ?? 0;
        b.cacheWriteTokens += e.usage?.cacheWriteTokens ?? 0;
        b.characters += e.characters ?? 0;
        if (e.usd === null) b.unpriced++;
        else b.usd += e.usd;
      }
      totalUsd += e.usd ?? 0;
    }
    return { totalUsd, byModel, byRole, cacheHits: this.cacheHits, since: this.since };
  }

  private push(e: CostEntry): CostEntry {
    this.entries.push(e);
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        appendFileSync(this.file, JSON.stringify(e) + '\n');
      } catch (err) {
        console.warn(`Cost log not written: ${(err as Error).message}`);
      }
    }
    return e;
  }
}
