import * as assert from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgyParser } from "../../worker/parsers/agy.js";
import { scan } from "../../worker/discovery.js";
import { normalize } from "../../worker/normalizer.js";
import { PricingEngine } from "../../worker/pricing.js";
import { DEFAULT_PRICING } from "../../shared/defaultPricing.js";
import type { ParseOutput, ResumeState } from "../../worker/parsers/types.js";

const SESSION_ID = "f64311e8-dfc7-47f3-8f1c-98dbb06990e3";

function transcriptPath(root: string, sessionId = SESSION_ID): string {
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  return join(logs, "transcript_full.jsonl");
}

function line(value: Record<string, unknown>): string {
  return JSON.stringify(value) + "\n";
}

async function parseFile(filePath: string, startOffset = 0, resumeState?: ResumeState): Promise<ParseOutput[]> {
  const batches: ParseOutput[] = [];
  await new AgyParser().parse(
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

suite("Antigravity transcript parser", () => {
  let root: string;

  setup(() => {
    root = mkdtempSync(join(tmpdir(), "agy-parser-"));
  });

  teardown(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("maps the three disjoint token fields and takes the session id from the path", async () => {
    const filePath = transcriptPath(root);
    writeFileSync(filePath, [
      line({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-04T18:26:18Z", content: "hi" }),
      line({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T18:26:18Z",
        model: "gemini-3.8-flash-medium",
        input_tokens: 13_504,
        cache_read_tokens: 0,
        output_tokens: 1_330,
        content: "hello",
      }),
      line({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T18:27:18Z",
        model: "gemini-3.8-flash-medium",
        input_tokens: 2_178,
        cache_read_tokens: 115_612,
        output_tokens: 644,
        content: "again",
      }),
    ].join(""));

    const batches = await parseFile(filePath);
    const turns = batches.flatMap((batch) => batch.rawTurns);
    assert.strictEqual(turns.length, 2);
    assert.strictEqual(turns[0].source, "agy");
    assert.strictEqual(turns[0].sessionId, SESSION_ID);
    assert.strictEqual(turns[0].model, "gemini-3.8-flash");
    assert.strictEqual(turns[0].effort, "medium");
    const second = turns[1];
    assert.strictEqual(second.source, "agy");
    if (second.source !== "agy") { return; }
    assert.strictEqual(second.rawCacheReadTokens, 115_612);

    const record = normalize(turns[1]);
    assert.strictEqual(record.inputTokens, 2_178);
    assert.strictEqual(record.cacheReadTokens, 115_612);
    assert.strictEqual(record.outputTokens, 644);
    assert.strictEqual(record.cacheCreationTokens, 0);
    assert.strictEqual(record.variantId, "gemini-3.8-flash (medium)");

    const cost = new PricingEngine(DEFAULT_PRICING).costOfAggregate(record.model, record);
    assert.strictEqual(cost.unknown, false);
    const expected = 2_178 * 0.00075 / 1000 + 115_612 * 0.000075 / 1000 + 644 * 0.00375 / 1000;
    assert.ok(Math.abs(cost.usd - expected) < 1e-9, `${cost.usd} != ${expected}`);
  });

  test("charges a model-less compaction checkpoint to the session's last model", async () => {
    const filePath = transcriptPath(root);
    writeFileSync(filePath, [
      line({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-04T18:26:18Z",
        model: "gemini-3.8-flash-high",
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      }),
      line({
        step_index: 2,
        type: "CHECKPOINT",
        created_at: "2026-12-04T18:30:00Z",
        input_tokens: 315_828,
        cache_read_tokens: 0,
        output_tokens: 2_886,
      }),
    ].join(""));

    const turns = (await parseFile(filePath)).flatMap((batch) => batch.rawTurns);
    assert.strictEqual(turns.length, 2);
    assert.strictEqual(turns[1].model, "gemini-3.8-flash");
    assert.strictEqual(turns[1].effort, "high");
  });

  test("carries the last model across an append boundary", async () => {
    const filePath = transcriptPath(root);
    const first = line({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-04T18:26:18Z",
      model: "gemini-3.8-flash-high",
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    });
    writeFileSync(filePath, first);

    const firstBatches = await parseFile(filePath);
    const endState = firstBatches[firstBatches.length - 1].endState;
    const offset = firstBatches[firstBatches.length - 1].endOffset;

    writeFileSync(filePath, first + line({
      step_index: 2,
      type: "CHECKPOINT",
      created_at: "2026-12-04T18:30:00Z",
      input_tokens: 200,
      cache_read_tokens: 0,
      output_tokens: 20,
    }));

    const appended = (await parseFile(filePath, offset, endState)).flatMap((batch) => batch.rawTurns);
    assert.strictEqual(appended.length, 1);
    assert.strictEqual(appended[0].model, "gemini-3.8-flash");
    assert.strictEqual(appended[0].effort, "high");
  });

  test("discovers only the full transcript, never its duplicate or chunk files", () => {
    const full = transcriptPath(root);
    writeFileSync(full, "");
    writeFileSync(join(root, "brain", SESSION_ID, ".system_generated", "logs", "transcript.jsonl"), "");
    const chunks = join(root, "brain", SESSION_ID, ".system_generated", "logs", "chunks", "transcript_full");
    mkdirSync(chunks, { recursive: true });
    writeFileSync(join(chunks, "00000000.jsonl"), "");

    const candidates = scan({ agy: { enabled: true, path: root } });
    assert.deepStrictEqual(candidates.map((candidate) => candidate.filePath), [full]);
    assert.strictEqual(candidates[0].source, "agy");
  });
});
