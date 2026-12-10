import * as assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageStatusService, type UsageAccountLookups } from "../../host/UsageStatusService.js";
import { claudeCredentialsMissing } from "../../provider/claude/index.js";
import type { CodexConnection } from "../../provider/codex/index.js";
import type { ClaudeConnection } from "../../provider/claude/index.js";

const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10); });

suite("Quota unavailability reasons", () => {
  test("API-key sign-in is reported as such, and nothing is requested", async () => {
    let codexCalls = 0;
    const codex = {
      usageInfo: async () => { codexCalls += 1; return {}; },
      limitResets: async () => ({}),
      usageCacheInfo: () => ({}),
    } as unknown as CodexConnection;
    const claude = {
      usageInfo: async () => ({}),
      usageCacheInfo: () => ({}),
    } as unknown as ClaudeConnection;
    const accounts: UsageAccountLookups = {
      codexAuthMode: async () => "apikey",
      codexPlan: async () => undefined,
      claudePlan: async () => undefined,
    };

    const service = new UsageStatusService(undefined, { codex, claude, accounts });
    try {
      service.setConsumerActive("test", true);
      await settle();
      await service.refresh("codex", { force: true });
      await settle();

      const cache = service.getState().codexUsageCache;
      assert.strictEqual(cache?.unavailable, true);
      assert.strictEqual(cache?.unavailableReason, "apiKey");
      assert.strictEqual(codexCalls, 0, "an API-key sign-in has no quota endpoint to ask");
    } finally {
      service.dispose();
    }
  });

  test("Claude credentials are missing when the file is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-creds-"));
    try {
      const absent = join(dir, "credentials.json");
      assert.strictEqual(claudeCredentialsMissing({ credentialsFile: absent }), true);

      writeFileSync(absent, "{}");
      assert.strictEqual(claudeCredentialsMissing({ credentialsFile: absent }), false);

      // macOS may hold them in the Keychain instead, so the default path proves nothing.
      rmSync(absent);
      assert.strictEqual(claudeCredentialsMissing({ platform: "darwin" }), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
