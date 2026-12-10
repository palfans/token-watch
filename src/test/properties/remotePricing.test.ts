import * as assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { geminiRatesFromLitellm } from "../../shared/remotePricing.js";
import {
  effectivePricingOverrides,
  PRICING_FILE_NAME,
  PRICING_REMOTE_FILE_NAME,
} from "../../host/config.js";

suite("Gemini rates from the LiteLLM cost map", () => {
  test("converts USD per token to USD per 1K and keeps the three buckets", () => {
    const table = geminiRatesFromLitellm({
      "gemini/gemini-4-neon": {
        input_cost_per_token: 3e-6,
        output_cost_per_token: 1.5e-5,
        cache_read_input_token_cost: 1.5e-7,
      },
    });
    assert.deepStrictEqual(table, {
      "gemini-4-neon": {
        inputPer1K: 0.003,
        outputPer1K: 0.015,
        cachedInputPer1K: 0.00015,
      },
    });
  });

  test("keeps only Gemini models, with the provider prefix stripped", () => {
    const table = geminiRatesFromLitellm({
      "vertex_ai/gemini-4-carbon": { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 },
      "openai/gpt-5.4": { input_cost_per_token: 2.5e-6, output_cost_per_token: 1.5e-5 },
      "anthropic/claude-sonnet-5": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 },
    });
    assert.deepStrictEqual(Object.keys(table), ["gemini-4-carbon"]);
  });

  test("prefers the Gemini API entry over the same model on Vertex", () => {
    const table = geminiRatesFromLitellm({
      "vertex_ai/gemini-4-neon": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
      "gemini/gemini-4-neon": { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
    });
    assert.deepStrictEqual(table["gemini-4-neon"], { inputPer1K: 0.003, outputPer1K: 0.015 });
  });

  test("skips resellers and entries missing a side of the price", () => {
    const table = geminiRatesFromLitellm({
      "openrouter/google/gemini-4-neon": { input_cost_per_token: 9e-6, output_cost_per_token: 9e-5 },
      "gemini/gemini-4-argon": { input_cost_per_token: 4e-6 },
      "gemini/gemini-4-hydrogen": { input_cost_per_token: 1.5e-6, output_cost_per_token: 7.5e-6 },
    });
    assert.deepStrictEqual(Object.keys(table), ["gemini-4-hydrogen"]);
  });

  test("refuses a feed with no Gemini rates instead of emptying the table", () => {
    assert.throws(
      () => geminiRatesFromLitellm({ "openai/gpt-5.4": { input_cost_per_token: 1e-6 } }),
      /no Gemini rates/,
    );
    assert.throws(() => geminiRatesFromLitellm(null), /not a JSON object/);
  });
});

suite("Pricing source precedence", () => {
  test("fetched rates rank behind settings, and the hand-edited file wins over both", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-pricing-"));
    try {
      writeFileSync(
        join(dir, PRICING_REMOTE_FILE_NAME),
        JSON.stringify({
          "gemini-4-neon": { inputPer1K: 1, outputPer1K: 2 },
          "gemini-4-carbon": { inputPer1K: 1, outputPer1K: 2 },
          "gemini-4-argon": { inputPer1K: 1, outputPer1K: 2 },
        }),
      );
      writeFileSync(
        join(dir, PRICING_FILE_NAME),
        JSON.stringify({ "gemini-4-carbon": { inputPer1K: 5, outputPer1K: 6 } }),
      );

      const merged = effectivePricingOverrides(
        { "gemini-4-neon": { inputPer1K: 3, outputPer1K: 4 } },
        dir,
      );

      assert.deepStrictEqual(merged["gemini-4-neon"], { inputPer1K: 3, outputPer1K: 4 });
      assert.deepStrictEqual(merged["gemini-4-carbon"], { inputPer1K: 5, outputPer1K: 6 });
      assert.deepStrictEqual(merged["gemini-4-argon"], { inputPer1K: 1, outputPer1K: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
