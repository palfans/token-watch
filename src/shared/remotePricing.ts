/**
 * Turn LiteLLM's published cost map into Gemini rates for the pricing table.
 *
 * LiteLLM maintains a machine-readable copy of the vendor price pages, which
 * is the one feed that covers every Gemini model as it ships. Only the Gemini
 * entries are taken: the bundled OpenAI and Claude rates carry long-context
 * tiers and cache-write rates that this feed does not express, so replacing
 * them would lose detail instead of refreshing it.
 *
 * This module MUST NOT import `vscode`.
 */

import type { ModelRate, PricingTable } from "./types.js";

export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** LiteLLM records USD per token; the pricing table uses USD per 1K tokens. */
const TOKENS_PER_UNIT = 1_000;

/**
 * Providers whose Gemini entries are acceptable, and which wins when two of
 * them publish the same model id.
 *
 * `gemini` is the Gemini API itself, which is what the bundled rates describe.
 * `vertex_ai` is the same model sold through Vertex; it only fills in a model
 * the Gemini API entry does not cover. Anything else (OpenRouter and other
 * resellers) is a marked-up third-party price and is skipped.
 */
const GEMINI_PROVIDERS = new Map<string, number>([
  ["gemini", 3],
  ["", 2],
  ["vertex_ai", 1],
]);

interface LitellmEntry {
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
}

/**
 * Extract the Gemini rates from a parsed LiteLLM cost map.
 *
 * Throws when the payload is not the expected object, or when it holds no
 * Gemini rates at all — an empty result means the feed moved or changed shape,
 * and writing it over the stored rates would silently unprice every model.
 */
export function geminiRatesFromLitellm(raw: unknown): PricingTable {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("The pricing feed is not a JSON object.");
  }

  const table: PricingTable = {};
  const winningPriority = new Map<string, number>();

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const { provider, model } = splitKey(key);
    const priority = GEMINI_PROVIDERS.get(provider);
    if (priority === undefined || !model.startsWith("gemini-")) {
      continue;
    }
    if (!value || typeof value !== "object") {
      continue;
    }

    const entry = value as LitellmEntry;
    const inputPer1K = perThousand(entry.input_cost_per_token);
    const outputPer1K = perThousand(entry.output_cost_per_token);
    if (inputPer1K === undefined || outputPer1K === undefined) {
      continue;
    }

    const current = winningPriority.get(model);
    if (current !== undefined && current > priority) {
      continue;
    }

    const rate: ModelRate = { inputPer1K, outputPer1K };
    const cachedInputPer1K = perThousand(entry.cache_read_input_token_cost);
    if (cachedInputPer1K !== undefined) {
      rate.cachedInputPer1K = cachedInputPer1K;
    }
    table[model] = rate;
    winningPriority.set(model, priority);
  }

  if (Object.keys(table).length === 0) {
    throw new Error("The pricing feed carried no Gemini rates.");
  }
  return table;
}

/** Split `gemini/gemini-2.5-pro` into its provider and model id. */
function splitKey(key: string): { provider: string; model: string } {
  const slash = key.lastIndexOf("/");
  return slash === -1
    ? { provider: "", model: key }
    : { provider: key.slice(0, slash), model: key.slice(slash + 1) };
}

/** Convert USD per token to USD per 1K tokens, trimming float noise. */
function perThousand(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value * TOKENS_PER_UNIT * 1e12) / 1e12;
}
