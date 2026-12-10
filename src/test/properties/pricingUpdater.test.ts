import * as assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PricingUpdater } from "../../host/PricingUpdater.js";
import { PRICING_REMOTE_FILE_NAME } from "../../host/config.js";

/** A Response-shaped object; the updater only reads ok, status and json(). */
function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const FEED = {
  "gemini/gemini-4-neon": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 1.5e-7,
  },
};

const originalFetch = globalThis.fetch;

suite("PricingUpdater", () => {
  let dir: string;

  setup(() => {
    dir = mkdtempSync(join(tmpdir(), "tw-updater-"));
  });

  teardown(() => {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  function stubFetch(status: number, body: unknown): { calls: number } {
    const counter = { calls: 0 };
    globalThis.fetch = (async () => {
      counter.calls += 1;
      return response(body, status);
    }) as typeof fetch;
    return counter;
  }

  function options(enabled = true, intervalHours = 24) {
    return { enabled, intervalHours };
  }

  function storedFile(): string {
    return join(dir, PRICING_REMOTE_FILE_NAME);
  }

  test("refresh() stores the fetched rates and reports them", async () => {
    stubFetch(200, FEED);
    const reported: unknown[] = [];
    const updater = new PricingUpdater(dir, () => options(), (table) => { reported.push(table); });

    const table = await updater.refresh();

    assert.deepStrictEqual(table, {
      "gemini-4-neon": { inputPer1K: 0.003, outputPer1K: 0.015, cachedInputPer1K: 0.00015 },
    });
    assert.deepStrictEqual(JSON.parse(readFileSync(storedFile(), "utf8")), table);
    assert.strictEqual(reported.length, 1);
    updater.dispose();
  });

  test("a failed fetch leaves the stored copy alone", async () => {
    const previous = { "gemini-4-neon": { inputPer1K: 9, outputPer1K: 9 } };
    writeFileSync(storedFile(), JSON.stringify(previous));
    stubFetch(503, {});

    const updater = new PricingUpdater(dir, () => options(), () => undefined);
    await assert.rejects(updater.refresh(), /503/);

    assert.deepStrictEqual(JSON.parse(readFileSync(storedFile(), "utf8")), previous);
    updater.dispose();
  });

  test("start() fetches only when the stored copy is older than the interval", async () => {
    // Fresh copy: nothing to do.
    writeFileSync(storedFile(), JSON.stringify({}));
    const fresh = stubFetch(200, FEED);
    new PricingUpdater(dir, () => options(), () => undefined).start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(fresh.calls, 0);

    // Same copy, aged past the interval: it fetches.
    const aged = Date.now() - 25 * 3_600_000;
    utimesSync(storedFile(), aged / 1000, aged / 1000);
    const stale = stubFetch(200, FEED);
    const updater = new PricingUpdater(dir, () => options(), () => undefined);
    updater.start();
    await waitFor(() => stale.calls === 1);
    updater.dispose();
  });

  test("start() does nothing while the schedule is off", async () => {
    const counter = stubFetch(200, FEED);
    const updater = new PricingUpdater(dir, () => options(false), () => undefined);
    updater.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(counter.calls, 0);
    assert.strictEqual(statSync(dir).isDirectory(), true);
    updater.dispose();
  });
});

/** Poll until done() is true, so a passing test does not depend on a fixed sleep. */
async function waitFor(done: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) { throw new Error("timed out waiting for the refresh"); }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
