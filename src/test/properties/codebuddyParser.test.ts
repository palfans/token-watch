import * as assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodebuddyParser } from "../../worker/parsers/codebuddy.js";
import { scan } from "../../worker/discovery.js";
import { normalize } from "../../worker/normalizer.js";
import { PricingEngine } from "../../worker/pricing.js";
import { DEFAULT_PRICING } from "../../shared/defaultPricing.js";
import type { ParseOutput, ResumeState } from "../../worker/parsers/types.js";

const SESSION_ID = "01a26028-a03c-762a-b3ce-40995c6a618f";
const CONVERSATION_ID = "01a26029f04877a39ae35d4dbd5c3abb";

function sessionPath(root: string, sessionId = SESSION_ID): string {
  const project = join(root, "projects", "home-zhucan-work-token-watch");
  mkdirSync(project, { recursive: true });
  return join(project, `${sessionId}.jsonl`);
}

interface Usage {
  prompt: number;
  completion: number;
  cached?: number;
  reasoning?: number;
}

function usageLine(options: {
  type?: string;
  step: number;
  conversationId?: string;
  model?: string;
  usage: Usage;
  name?: string;
  callId?: string;
  timestamp?: number;
  quota?: { model: string; percent: number; resetAtSeconds: number };
}): string {
  const { prompt, completion, cached = 0, reasoning = 0 } = options.usage;
  return JSON.stringify({
    type: options.type ?? "function_call",
    timestamp: String(options.timestamp ?? 1_796_760_026_830),
    sessionId: SESSION_ID,
    cwd: "/home/zhucan/work/token-watch",
    name: options.name,
    callId: options.callId,
    providerData: {
      conversationRequestId: options.conversationId ?? CONVERSATION_ID,
      stepSeq: options.step,
      model: options.model ?? "hy4",
      requestModelId: options.model ?? "hy4",
      rawUsage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: reasoning },
        prompt_cache_hit_tokens: cached,
        completion_thinking_tokens: reasoning,
        ...(options.quota
          ? { quota: { model: options.quota.model, percent: options.quota.percent, reset_at: String(options.quota.resetAtSeconds) } }
          : {}),
      },
    },
  }) + "\n";
}

async function parseFile(filePath: string, startOffset = 0, resumeState?: ResumeState): Promise<ParseOutput[]> {
  const batches: ParseOutput[] = [];
  await new CodebuddyParser().parse(
    {
      filePath,
      fileId: "test-file",
      startOffset,
      maxLineBytes: 1_048_576,
      resumeState,
    },
    (batch) => batches.push(batch),
  );
  return batches;
}

suite("CodeBuddy session parser", () => {
  let root: string;

  setup(() => {
    root = mkdtempSync(join(tmpdir(), "codebuddy-parser-"));
  });

  teardown(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("splits the overlapping OpenAI-shaped counts into disjoint buckets", async () => {
    const filePath = sessionPath(root);
    writeFileSync(filePath, usageLine({
      step: 1,
      usage: { prompt: 10_000, completion: 500, cached: 2_000, reasoning: 100 },
    }));

    const turns = (await parseFile(filePath)).flatMap((batch) => batch.rawTurns);
    assert.strictEqual(turns.length, 1);
    assert.strictEqual(turns[0].source, "codebuddy");
    assert.strictEqual(turns[0].sessionId, SESSION_ID);
    assert.strictEqual(turns[0].model, "hy4");
    assert.strictEqual(turns[0].workspace, "/home/zhucan/work/token-watch");

    const record = normalize(turns[0]);
    assert.strictEqual(record.inputTokens, 8_000);
    assert.strictEqual(record.cacheReadTokens, 2_000);
    assert.strictEqual(record.outputTokens, 400);
    assert.strictEqual(record.reasoningTokens, 100);
    assert.strictEqual(record.cacheCreationTokens, 0);
    assert.strictEqual(record.meta?.contextUsedTokens, 10_000);

    const cost = new PricingEngine(DEFAULT_PRICING).costOfAggregate(record.model, record);
    assert.strictEqual(cost.unknown, false);
    const expected =
      8_000 * 0.000417 / 1000 +
      2_000 * 0.000021 / 1000 +
      400 * 0.0012505 / 1000 +
      100 * 0.0012505 / 1000;
    assert.ok(Math.abs(cost.usd - expected) < 1e-12, `${cost.usd} != ${expected}`);
  });

  test("counts a step once even when its result and usage lines repeat it", async () => {
    const filePath = sessionPath(root);
    const call = usageLine({
      step: 4,
      usage: { prompt: 1_000, completion: 100 },
      name: "Bash",
      callId: "call_abc",
    });
    writeFileSync(filePath, [
      call,
      usageLine({ type: "function_call_result", step: 4, usage: { prompt: 1_000, completion: 100 }, name: "Bash" }),
      usageLine({ type: "model-usage", step: 4, usage: { prompt: 1_000, completion: 100 } }),
    ].join(""));

    const batches = await parseFile(filePath);
    const turns = batches.flatMap((batch) => batch.rawTurns);
    const tools = batches.flatMap((batch) => batch.toolEvents);
    assert.strictEqual(turns.length, 1);
    assert.deepStrictEqual(tools.map((tool) => tool.toolName), ["Bash"]);
    assert.strictEqual(tools[0].recordDedupKey, turns[0].dedupKey);
    assert.strictEqual(tools[0].eventKey, `${turns[0].dedupKey}#call_abc`);
  });

  test("reports the quota reading each usage line carries", async () => {
    const filePath = sessionPath(root);
    writeFileSync(filePath, [
      usageLine({
        step: 1,
        usage: { prompt: 1_000, completion: 100 },
        quota: { model: "deepseek-v4.1-flash", percent: 42, resetAtSeconds: 1_796_996_093 },
        timestamp: 1_796_915_943_229,
      }),
    ].join(""));

    const snapshots = (await parseFile(filePath)).flatMap((batch) => batch.quotaSnapshots ?? []);
    assert.strictEqual(snapshots.length, 1);
    assert.deepStrictEqual(snapshots[0], {
      source: "codebuddy",
      model: "deepseek-v4.1-flash",
      usedPercent: 42,
      resetAtUtc: 1_796_996_093_000,
      observedAtUtc: 1_796_915_943_229,
    });
  });

  test("carries counted steps across an append boundary", async () => {
    const filePath = sessionPath(root);
    const call = usageLine({ step: 7, usage: { prompt: 2_000, completion: 200 } });
    writeFileSync(filePath, call);

    const firstBatches = await parseFile(filePath);
    const offset = firstBatches[firstBatches.length - 1].endOffset;
    const endState = firstBatches[firstBatches.length - 1].endState;

    writeFileSync(filePath, call + [
      usageLine({ type: "function_call_result", step: 7, usage: { prompt: 2_000, completion: 200 } }),
      usageLine({ step: 8, usage: { prompt: 3_000, completion: 300 } }),
    ].join(""));

    const appended = (await parseFile(filePath, offset, endState)).flatMap((batch) => batch.rawTurns);
    assert.strictEqual(appended.length, 1);
    assert.strictEqual(appended[0].model, "hy4");
  });

  test("a free variant prices at zero instead of the fallback rate", async () => {
    const filePath = sessionPath(root);
    writeFileSync(filePath, usageLine({
      step: 1,
      model: "hy4-free",
      usage: { prompt: 50_000, completion: 5_000, cached: 40_000 },
    }));

    const turns = (await parseFile(filePath)).flatMap((batch) => batch.rawTurns);
    const cost = new PricingEngine(DEFAULT_PRICING).costOfAggregate(turns[0].model, normalize(turns[0]));
    assert.strictEqual(cost.unknown, false);
    assert.strictEqual(cost.usd, 0);
  });

  test("discovers the session logs under the projects root", () => {
    const filePath = sessionPath(root);
    writeFileSync(filePath, "");
    writeFileSync(join(root, "projects", "home-zhucan-work-token-watch", "storage.json"), "{}");
    writeFileSync(join(root, "history.jsonl"), "");

    const candidates = scan({ codebuddy: { enabled: true, path: join(root, "projects") } });
    assert.deepStrictEqual(candidates.map((candidate) => candidate.filePath), [filePath]);
    assert.strictEqual(candidates[0].source, "codebuddy");
  });
});
