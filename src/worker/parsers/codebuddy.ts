/**
 * CodeBuddy JSONL parser.
 *
 * One session file per conversation under `projects/<project>/<session>.jsonl`.
 * Every assistant step that called the model carries `providerData.rawUsage`
 * with OpenAI-shaped counts: `prompt_tokens` includes the cached part, and
 * `reasoning_tokens` sits inside `completion_tokens`. A step is identified by
 * `conversationRequestId` + `stepSeq`; the `function_call_result` and
 * `model-usage` lines for a step repeat the same usage, so they are skipped
 * rather than counted twice.
 *
 * This module MUST NOT import `vscode`.
 */

import { readLines } from "./lineReader";
import type { ParseInput, ParseOutput, ResumeState, SessionMeta, SourceParser } from "./types";
import type { QuotaSnapshotRow, RawCodebuddyTurn, ToolEvent } from "../../shared/types";
import { createHash } from "node:crypto";

/** How many step ids to carry across an append boundary for duplicate skipping. */
const MAX_RECENT_STEPS = 20;

/** A CodeBuddy line carrying counts is one large JSON state; keep it countable. */
const CODEBUDDY_USAGE_MARKERS = ['"rawUsage"'] as const;

interface CodebuddyUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_cache_hit_tokens?: number;
  completion_thinking_tokens?: number;
  /** How much of this model's allowance is spent, and when it resets. */
  quota?: {
    model?: string;
    percent?: number;
    reset_at?: string | number;
  };
}

interface CodebuddyProviderData {
  conversationRequestId?: string;
  stepSeq?: number;
  model?: string;
  requestModelId?: string;
  rawUsage?: CodebuddyUsage;
}

interface CodebuddyLogLine {
  type?: string;
  timestamp?: string | number;
  sessionId?: string;
  cwd?: string;
  name?: string;
  callId?: string;
  providerData?: CodebuddyProviderData;
}

export class CodebuddyParser implements SourceParser {
  async parse(input: ParseInput, sink: (batch: ParseOutput) => void): Promise<void> {
    const { filePath, fileId, startOffset, endOffset, maxLineBytes, resumeState, checkpointTurns } = input;
    const fileScope = scopedFileId(fileId ?? filePath);
    const fallbackSessionId = filePath.split(/[\\/]/).pop()?.replace(/\.jsonl$/, "") ?? "";

    const rawTurns: RawCodebuddyTurn[] = [];
    const toolEvents: ToolEvent[] = [];
    const quotaSnapshots: QuotaSnapshotRow[] = [];
    let malformedCount = 0;
    let sessionMeta: SessionMeta | undefined;

    /** Step ids already counted, newest last; seeded from the previous batch. */
    const recentSteps = [...(resumeState?.recentRequestIds ?? [])];
    const seenSteps = new Set(recentSteps.slice(-MAX_RECENT_STEPS));

    const rememberStep = (stepId: string): void => {
      seenSteps.add(stepId);
      if (recentSteps[recentSteps.length - 1] === stepId) { return; }
      recentSteps.push(stepId);
      while (recentSteps.length > MAX_RECENT_STEPS) {
        seenSteps.delete(recentSteps.shift() as string);
      }
    };

    const currentResumeState = (): ResumeState => ({
      runningTotals: resumeState?.runningTotals ?? {},
      recentRequestIds: recentSteps.slice(-MAX_RECENT_STEPS),
    });

    /**
     * Hand off everything accumulated so far and start a fresh batch.
     * `boundaryOffset` is the first byte NOT covered by the batch.
     */
    const emitCheckpoint = (boundaryOffset: number): void => {
      sink({
        rawTurns: rawTurns.splice(0),
        toolEvents: toolEvents.splice(0),
        quotaSnapshots: quotaSnapshots.splice(0),
        endOffset: boundaryOffset,
        endState: currentResumeState(),
        malformedCount,
        oversizedCount: 0,
        oversizedRecoveredCount: 0,
        oversizedLostUsageCount: 0,
        sessionMeta,
      });
      malformedCount = 0;
    };

    const stats = await readLines({ filePath, startOffset, endOffset, maxLineBytes, usageMarkers: CODEBUDDY_USAGE_MARKERS }, (line, byteOffset, isCompleteLine) => {
      if (checkpointTurns && rawTurns.length >= checkpointTurns) {
        emitCheckpoint(byteOffset);
      }

      if (!line.includes('"rawUsage"')) {
        return;
      }

      let parsed: CodebuddyLogLine;
      try {
        parsed = JSON.parse(line) as CodebuddyLogLine;
      } catch {
        if (!isCompleteLine) {
          return false;
        }
        malformedCount++;
        return;
      }

      const provider = parsed.providerData;
      const usage = provider?.rawUsage;
      if (!provider || !usage) {
        return;
      }

      const sessionId: string = parsed.sessionId || fallbackSessionId;
      if (!sessionId) {
        return;
      }
      const model: string = provider.model || provider.requestModelId || "";
      if (!model) {
        return;
      }

      const timestamp = Number(parsed.timestamp);
      if (!Number.isFinite(timestamp)) {
        return;
      }

      // Every usage line carries a quota reading, including the duplicates that
      // are skipped below: the newest one is what the card shows.
      const quota = quotaSnapshot(usage, timestamp);
      if (quota) { quotaSnapshots.push(quota); }

      const conversationId = provider.conversationRequestId ?? "";
      const stepSeq = provider.stepSeq;
      // The log's own ids survive a re-read or a copied file, where the file's
      // identity does not; use them whenever both are present.
      const stepId = conversationId !== "" && typeof stepSeq === "number"
        ? `${conversationId}:${stepSeq}`
        : "";
      const dedupKey = stepId
        ? `codebuddy:${sessionId}:${stepId}`
        : `codebuddy:${sessionId}:${fileScope}:${byteOffset}`;

      if (stepId) {
        if (seenSteps.has(stepId)) {
          // Still collect the tool call: a repeated line for one step can be a
          // parallel call, whose usage is shared but whose tool is its own.
          const tool = toolEventFor(parsed, dedupKey, sessionId, timestamp);
          if (tool) { toolEvents.push(tool); }
          return;
        }
        rememberStep(stepId);
      }

      if (!sessionMeta) {
        sessionMeta = { sessionId, cwd: parsed.cwd };
      }

      const promptTokens = usage.prompt_tokens ?? 0;
      const completionTokens = usage.completion_tokens ?? 0;
      const cachedInput = usage.prompt_tokens_details?.cached_tokens
        ?? usage.prompt_cache_hit_tokens
        ?? 0;
      const reasoning = usage.completion_tokens_details?.reasoning_tokens
        ?? usage.completion_thinking_tokens
        ?? 0;

      rawTurns.push({
        source: "codebuddy",
        sessionId,
        timestamp,
        model,
        workspace: parsed.cwd || undefined,
        dedupKey,
        meta: { contextUsedTokens: promptTokens },
        rawInputTokens: promptTokens,
        rawCachedInputTokens: cachedInput,
        rawOutputTokens: completionTokens,
        rawReasoningOutputTokens: reasoning,
        rawTotalTokens: usage.total_tokens ?? promptTokens + completionTokens,
      });

      const tool = toolEventFor(parsed, dedupKey, sessionId, timestamp);
      if (tool) { toolEvents.push(tool); }
    });

    sink({
      rawTurns,
      toolEvents,
      quotaSnapshots,
      endOffset: stats.endOffset,
      endState: currentResumeState(),
      malformedCount,
      oversizedCount: stats.oversizedSkippedCount,
      oversizedRecoveredCount: stats.oversizedRecoveredCount,
      oversizedLostUsageCount: stats.oversizedLostUsageCount,
      sessionMeta,
    });
  }
}

/** The quota reading in a usage object, if it carries one. */
function quotaSnapshot(usage: CodebuddyUsage, observedAtUtc: number): QuotaSnapshotRow | undefined {
  const quota = usage.quota;
  if (!quota || typeof quota.model !== "string" || quota.model === "") {
    return undefined;
  }
  const percent = Number(quota.percent);
  if (!Number.isFinite(percent)) {
    return undefined;
  }
  const resetSeconds = Number(quota.reset_at);
  return {
    source: "codebuddy",
    model: quota.model,
    usedPercent: Math.min(100, Math.max(0, percent)),
    ...(Number.isFinite(resetSeconds) && resetSeconds > 0 ? { resetAtUtc: resetSeconds * 1000 } : {}),
    observedAtUtc,
  };
}

/** The tool a `function_call` line invoked, if it invoked one. */
function toolEventFor(
  parsed: CodebuddyLogLine,
  dedupKey: string,
  sessionId: string,
  timestamp: number,
): ToolEvent | undefined {
  if (parsed.type !== "function_call" || !parsed.name) {
    return undefined;
  }
  // A call id is stable across re-reads; the line index is not.
  const suffix = parsed.callId || parsed.name;
  return {
    source: "codebuddy",
    sessionId,
    timestamp,
    toolName: parsed.name,
    isSidechain: false,
    recordDedupKey: dedupKey,
    eventKey: `${dedupKey}#${suffix}`,
  };
}

function scopedFileId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
