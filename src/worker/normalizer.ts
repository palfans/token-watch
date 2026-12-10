/**
 * Normalizer: RawTurn → UsageRecord (Req 3.4, 3.5, 3.6, 3.7).
 *
 * Parsers emit raw, overlapping token fields. This module performs the
 * disjoint-bucket decomposition so downstream code always sees five
 * non-overlapping buckets that sum to the documented total.
 *
 * This module MUST NOT import `vscode`.
 */

import type { RawAgyTurn, RawCodebuddyTurn, RawCodexTurn, RawClaudeTurn, RawTurn, UsageRecord } from "../shared/types";
import { makeVariantId } from "../shared/variant";

export function normalizeCodexTurn(raw: RawCodexTurn): UsageRecord {
  // Disjoint-bucket decomposition (Req 3.4):
  // Codex fields OVERLAP: cached ⊆ input, reasoning ⊆ output
  //
  // That containment is a promise the logs occasionally break: a per-component
  // delta can report more cached than input. Clamping only the subtraction while
  // keeping the whole cached figure made the five buckets add up to more than the
  // turn used - 1,082,736 tokens too many across 45 turns in one real set of logs.
  // Capping the contained bucket instead keeps the split exact: input and cache
  // sum back to the raw input, output and reasoning to the raw output.
  const cacheReadTokens = Math.min(raw.rawCachedInputTokens, raw.rawInputTokens);
  const inputTokens = raw.rawInputTokens - cacheReadTokens;
  const reasoningTokens = Math.min(raw.rawReasoningOutputTokens, raw.rawOutputTokens);
  const outputTokens = raw.rawOutputTokens - reasoningTokens;
  const cacheCreationTokens = 0; // Codex has no separate cache-creation field

  return {
    source: "codex",
    sessionId: raw.sessionId,
    dedupKey: raw.dedupKey,
    timestamp: raw.timestamp,
    model: raw.model,
    effort: raw.effort,
    variantId: makeVariantId(raw.model, raw.effort),
    workspace: raw.workspace,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    meta: raw.meta,
  };
}

export function normalizeClaudeTurn(raw: RawClaudeTurn): UsageRecord {
  // Claude fields are already disjoint (Req 3.5)
  return {
    source: "claude",
    sessionId: raw.sessionId,
    dedupKey: raw.dedupKey,
    timestamp: raw.timestamp,
    model: raw.model,
    effort: raw.effort,
    variantId: makeVariantId(raw.model, raw.effort),
    workspace: raw.workspace,
    inputTokens: raw.rawInputTokens,
    outputTokens: raw.rawOutputTokens,
    cacheReadTokens: raw.rawCacheReadTokens,
    cacheCreationTokens: raw.rawCacheCreationTokens,
    cacheCreation1hTokens: Math.min(raw.rawCacheCreation1hTokens ?? 0, raw.rawCacheCreationTokens),
    reasoningTokens: 0, // Claude has no separate reasoning-token field (Req 3.6)
    meta: raw.meta,
  };
}

export function normalizeAgyTurn(raw: RawAgyTurn): UsageRecord {
  // Antigravity fields are already disjoint: cache reads are reported apart
  // from the prompt tokens, the same way Claude reports them.
  return {
    source: "agy",
    sessionId: raw.sessionId,
    dedupKey: raw.dedupKey,
    timestamp: raw.timestamp,
    model: raw.model,
    effort: raw.effort,
    variantId: makeVariantId(raw.model, raw.effort),
    workspace: raw.workspace,
    inputTokens: raw.rawInputTokens,
    outputTokens: raw.rawOutputTokens,
    cacheReadTokens: raw.rawCacheReadTokens,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    meta: raw.meta,
  };
}

export function normalizeCodebuddyTurn(raw: RawCodebuddyTurn): UsageRecord {
  // CodeBuddy reports OpenAI-shaped usage, so the Codex decomposition applies:
  // the cached share is inside prompt_tokens and reasoning inside completion.
  const cacheReadTokens = Math.min(raw.rawCachedInputTokens, raw.rawInputTokens);
  const inputTokens = raw.rawInputTokens - cacheReadTokens;
  const reasoningTokens = Math.min(raw.rawReasoningOutputTokens, raw.rawOutputTokens);
  const outputTokens = raw.rawOutputTokens - reasoningTokens;

  return {
    source: "codebuddy",
    sessionId: raw.sessionId,
    dedupKey: raw.dedupKey,
    timestamp: raw.timestamp,
    model: raw.model,
    effort: raw.effort,
    variantId: makeVariantId(raw.model, raw.effort),
    workspace: raw.workspace,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens: 0,
    reasoningTokens,
    meta: raw.meta,
  };
}

export function normalize(raw: RawTurn): UsageRecord {
  switch (raw.source) {
    case "codex": return normalizeCodexTurn(raw);
    case "claude": return normalizeClaudeTurn(raw);
    case "agy": return normalizeAgyTurn(raw);
    case "codebuddy": return normalizeCodebuddyTurn(raw);
  }
}
