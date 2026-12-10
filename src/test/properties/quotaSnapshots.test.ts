import * as assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { UsageStore } from "../../worker/store/UsageStore.js";
import { quotaSnapshots } from "../../worker/store/queries.js";
import type { FileContribution } from "../../shared/storeTypes.js";
import type { QuotaSnapshotRow } from "../../shared/types.js";

const EMPTY_CONTRIBUTION: FileContribution = {
  daily: [],
  sessions: [],
  recordKeys: [],
  toolEventCount: 0,
};

let SQL: SqlJsStatic;

suite("Stored quota snapshots", () => {
  let dir: string;
  let store: UsageStore;

  suiteSetup(async () => {
    SQL = await initSqlJs({ locateFile: (file) => require.resolve(`sql.js/dist/${file}`) });
  });

  setup(async () => {
    dir = mkdtempSync(join(tmpdir(), "quota-snapshots-"));
    store = new UsageStore();
    await store.open(join(dir, "usage.db"), SQL);
    await store.migrateOrRebuild();
  });

  teardown(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function apply(row: QuotaSnapshotRow): void {
    store.applyFileResult("file-1", {
      records: [],
      toolEvents: [],
      contribution: EMPTY_CONTRIBUTION,
      quotaSnapshots: [row],
    });
  }

  test("keeps only the newest reading per model", () => {
    apply({ source: "codebuddy", model: "hy4", usedPercent: 10, observedAtUtc: 1_000 });
    apply({ source: "codebuddy", model: "hy4", usedPercent: 55, observedAtUtc: 2_000 });
    // An older reading arriving late must not undo the newer one.
    apply({ source: "codebuddy", model: "hy4", usedPercent: 30, observedAtUtc: 1_500 });

    const rows = quotaSnapshots(store.database, 3_000);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].usedPercent, 55);
  });

  test("lists the models by how spent they are", () => {
    apply({ source: "codebuddy", model: "hy3", usedPercent: 12, observedAtUtc: 1_000 });
    apply({ source: "codebuddy", model: "hy4", usedPercent: 80, observedAtUtc: 1_000 });

    assert.deepStrictEqual(
      quotaSnapshots(store.database, 2_000).map((row) => row.model),
      ["hy4", "hy3"],
    );
  });

  test("drops readings that no longer describe the current window", () => {
    apply({ source: "codebuddy", model: "hy4", usedPercent: 80, observedAtUtc: 1_000 });

    assert.strictEqual(quotaSnapshots(store.database, 1_000 + 6 * 24 * 3_600_000).length, 1);
    assert.strictEqual(quotaSnapshots(store.database, 1_000 + 8 * 24 * 3_600_000).length, 0);
  });

  test("drops a reading whose reset has already happened", () => {
    apply({
      source: "codebuddy",
      model: "hy4",
      usedPercent: 80,
      resetAtUtc: 5_000,
      observedAtUtc: 1_000,
    });

    assert.strictEqual(quotaSnapshots(store.database, 4_000).length, 1);
    assert.strictEqual(quotaSnapshots(store.database, 6_000).length, 0);
  });

  test("survives a reopen", async () => {
    apply({ source: "codebuddy", model: "hy4", usedPercent: 80, observedAtUtc: 1_000 });
    await store.flush();

    const reopened = new UsageStore();
    try {
      await reopened.open(join(dir, "usage.db"), SQL);
      await reopened.migrateOrRebuild();
      assert.deepStrictEqual(
        quotaSnapshots(reopened.database, 2_000).map((row) => row.model),
        ["hy4"],
      );
    } finally {
      reopened.close();
    }
  });
});
