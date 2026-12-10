import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { PRICING_REMOTE_FILE_NAME } from "./config.js";
import { geminiRatesFromLitellm, LITELLM_PRICING_URL } from "../shared/remotePricing.js";
import type { PricingTable } from "../shared/types.js";

/** A refresh that hangs must not pin the extension host forever. */
const FETCH_TIMEOUT_MS = 30_000;

export interface PricingAutoUpdateOptions {
  /** Whether the schedule is on; a manual refresh ignores this. */
  enabled: boolean;
  /** Hours between refreshes; the config layer clamps it to at least 1. */
  intervalHours: number;
}

/**
 * Keeps the Gemini rates current by copying LiteLLM's published cost map into
 * global storage once per interval.
 *
 * A session rarely lasts a full day, so the work happens at startup whenever
 * the stored copy is older than the interval; the timer only covers windows
 * that stay open. The fetched rates are a separate file from the one a person
 * edits, and they rank last in the merge, so an automatic refresh can never
 * override a rate someone typed.
 */
export class PricingUpdater implements vscode.Disposable {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<PricingTable> | undefined;

  constructor(
    private readonly globalStoragePath: string,
    private readonly readOptions: () => PricingAutoUpdateOptions,
    private readonly onUpdated: (table: PricingTable) => void | Promise<void>,
  ) {}

  /**
   * Begin the schedule and refresh now if the stored copy has gone stale.
   *
   * Re-entrant: calling it again (after the settings change) replaces the
   * timer instead of stacking a second one.
   */
  start(): void {
    this.schedule();
    if (this.isStale()) {
      void this.refreshIfDue().catch((error: unknown) => {
        console.error("[TokenWatch] automatic pricing refresh failed:", error);
      });
    }
  }

  dispose(): void {
    this.clearTimer();
  }

  /**
   * Fetch and store the rates now, regardless of the schedule.
   *
   * Throws when the feed cannot be reached or no longer carries Gemini rates,
   * so the manual command can say what went wrong. An existing stored copy is
   * left untouched on failure.
   */
  async refresh(): Promise<PricingTable> {
    if (this.inFlight) { return this.inFlight; }
    const run = this.fetchAndStore();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async refreshIfDue(): Promise<void> {
    if (!this.isStale()) { return; }
    await this.refresh();
  }

  private async fetchAndStore(): Promise<PricingTable> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timeout.unref?.();
    let response: Response;
    try {
      response = await fetch(LITELLM_PRICING_URL, { signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      throw new Error(`the pricing feed answered ${response.status}`);
    }

    const table = geminiRatesFromLitellm(await response.json());
    this.write(table);
    await this.onUpdated(table);
    return table;
  }

  /** Replace the stored copy in one step, so a reader never sees half a file. */
  private write(table: PricingTable): void {
    const filePath = this.remoteFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(table, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, filePath);
  }

  private isStale(): boolean {
    const { enabled, intervalHours } = this.readOptions();
    if (!enabled) { return false; }
    try {
      const stat = fs.statSync(this.remoteFilePath());
      return Date.now() - stat.mtimeMs >= intervalHours * 3_600_000;
    } catch {
      return true;
    }
  }

  private schedule(): void {
    this.clearTimer();
    const { enabled, intervalHours } = this.readOptions();
    if (!enabled) { return; }
    this.timer = setInterval(() => {
      void this.refreshIfDue().catch((error: unknown) => {
        console.error("[TokenWatch] automatic pricing refresh failed:", error);
      });
    }, intervalHours * 3_600_000);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private remoteFilePath(): string {
    return path.join(this.globalStoragePath, PRICING_REMOTE_FILE_NAME);
  }
}
