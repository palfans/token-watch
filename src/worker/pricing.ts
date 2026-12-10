/**
 * Pricing engine — computes USD cost from token sums and a pricing table.
 *
 * Reasoning tokens are billed at the model's output rate (documented assumption).
 * Cache writes to the 1-hour cache are billed at 2x the input rate, Anthropic's
 * standard multiplier; `cacheCreationPer1K` is the 5-minute (1.25x) write rate.
 * If a model has no entry in the table, cost is 0 and `unknown` is flagged.
 * Missing individual rates within a ModelRate are treated as 0 for that bucket.
 *
 * A model id may carry a gateway prefix — `bss/gpt-6-luna`, `copilot/claude-sonnet-5.5`
 * — where the leading segments name the proxy that served the request, not a
 * different model. Those resolve to the base id (see `resolveRate`) instead of
 * dropping to the fallback rate.
 *
 * This module MUST NOT import `vscode`.
 */

import type { ModelRate, PricingTable, CumulativeTotals, TokenSums } from "../shared/types.js";
import { FALLBACK_RATE } from "../shared/defaultPricing.js";

export const LONG_CONTEXT_THRESHOLD_TOKENS = 272_000;

/** Anthropic bills writes to the 1-hour cache at 2x the base input rate. */
const CACHE_WRITE_1H_INPUT_MULTIPLIER = 2;

/** Token sums plus the 1-hour share of the cache writes, which only affects price. */
export type PricedTokens = TokenSums & { cacheCreation1hTokens?: number };

export interface PricingContext {
  contextUsedTokens?: number;
}

export interface CostBreakdown {
  usd: number;
  /** True when the model has no entry in the pricing table (Req 6.3, 7.13). */
  unknown: boolean;
  effectiveModel: string;
  longContextApplied: boolean;
  longContextMissingRate: boolean;
}

export interface LongContextStatus {
  thresholdTokens: number;
  requested: boolean;
  applied: boolean;
  missingRate: boolean;
  effectiveModel: string;
}

export class PricingEngine {
  private readonly table: PricingTable;
  private readonly fallbackRate: ModelRate;

  constructor(table: PricingTable, fallbackRate?: ModelRate) {
    this.table = table;
    this.fallbackRate = fallbackRate ?? FALLBACK_RATE;
  }

  /**
   * Compute cost for a set of cumulative token totals (e.g. from parser resume state).
   */
  costOfTokens(model: string, t: CumulativeTotals, context?: PricingContext): CostBreakdown {
    return this.compute(model, t, context);
  }

  /**
   * Compute cost for aggregate token sums (e.g. from stored daily/session aggregates).
   * Same logic — TokenSums has the same five fields.
   */
  costOfAggregate(model: string, agg: PricedTokens, context?: PricingContext): CostBreakdown {
    return this.compute(model, agg, context);
  }

  /**
   * Return models from `seen` that cannot be priced from the table (Req 15.2).
   *
   * A gateway-prefixed id whose base model has a rate is mapped, not unmapped.
   */
  unmappedModels(seen: Set<string>): string[] {
    const result: string[] = [];
    for (const model of seen) {
      if (!this.resolveRate(model)) {
        result.push(model);
      }
    }
    return result;
  }

  fallbackModelRate(): ModelRate {
    return { ...this.fallbackRate };
  }

  longContextStatus(model: string, contextUsedTokens?: number): LongContextStatus {
    const requested = contextUsedTokens !== undefined && contextUsedTokens > LONG_CONTEXT_THRESHOLD_TOKENS;
    if (!requested) {
      return {
        thresholdTokens: LONG_CONTEXT_THRESHOLD_TOKENS,
        requested: false,
        applied: false,
        missingRate: false,
        effectiveModel: model,
      };
    }

    const resolved = this.resolveRate(longContextModelId(model));
    return {
      thresholdTokens: LONG_CONTEXT_THRESHOLD_TOKENS,
      requested: true,
      applied: resolved !== undefined,
      missingRate: resolved === undefined,
      effectiveModel: resolved ? resolved.id : model,
    };
  }

  /**
   * Rate for a model id, letting a gateway prefix fall through to the base id.
   *
   * The stored id is left as it was logged — the prefix says which gateway
   * served the request, which is worth keeping — but it must not decide the
   * price. An exact entry wins, so a gateway can still be priced deliberately;
   * otherwise one leading segment at a time is dropped until something
   * matches. Without this, `bss/gpt-6-luna` billed as GPT-5: about ten times
   * what the model actually cost.
   */
  private resolveRate(model: string): { id: string; rate: ModelRate } | undefined {
    let id = model;
    for (;;) {
      if (Object.hasOwn(this.table, id)) {
        return { id, rate: this.table[id] };
      }
      const slash = id.indexOf("/");
      if (slash === -1) {
        return undefined;
      }
      id = id.slice(slash + 1);
    }
  }

  private compute(model: string, t: CumulativeTotals | PricedTokens, context?: PricingContext): CostBreakdown {
    const longContext = this.longContextStatus(model, context?.contextUsedTokens);
    const resolved = this.resolveRate(longContext.effectiveModel);
    let rate: ModelRate | undefined = resolved?.rate;
    let unknown = false;

    if (!rate) {
      // Use fallback rate — still compute cost so it's never $0 for real usage
      rate = this.fallbackRate;
      unknown = true;
    }

    const write1h = "cacheCreation1hTokens" in t
      ? Math.min(t.cacheCreation1hTokens ?? 0, t.cacheCreationTokens)
      : 0;
    const usd =
      (t.inputTokens / 1000) * (rate.inputPer1K ?? 0) +
      (t.cacheReadTokens / 1000) * (rate.cachedInputPer1K ?? 0) +
      ((t.cacheCreationTokens - write1h) / 1000) * (rate.cacheCreationPer1K ?? 0) +
      (write1h / 1000) * (rate.inputPer1K ?? 0) * CACHE_WRITE_1H_INPUT_MULTIPLIER +
      (t.outputTokens / 1000) * (rate.outputPer1K ?? 0) +
      // Reasoning tokens billed at output rate (documented assumption)
      (t.reasoningTokens / 1000) * (rate.outputPer1K ?? 0);

    return {
      usd,
      unknown,
      effectiveModel: resolved?.id ?? model,
      longContextApplied: longContext.applied,
      longContextMissingRate: longContext.missingRate,
    };
  }
}

function longContextModelId(model: string): string {
  return model.endsWith("-long-context") ? model : `${model}-long-context`;
}
