/**
 * Antigravity JSONL parser.
 *
 * Streams `brain/<session>/.system_generated/logs/transcript_full.jsonl`, where
 * every model call is one line carrying `model`, `input_tokens`,
 * `cache_read_tokens`, `output_tokens` and `created_at`. The three token fields
 * are already disjoint, so the normalizer maps them straight through.
 *
 * `CHECKPOINT` lines (a compaction request) carry tokens but no `model`; they
 * are charged to the model the session used last, which is carried across
 * append boundaries in `recentRequestIds`.
 *
 * This module MUST NOT import `vscode`.
 */

import { basename, dirname } from "node:path";
import { createHash } from "node:crypto";
import { readLines } from "./lineReader";
import type { ParseInput, ParseOutput, ResumeState, SessionMeta, SourceParser } from "./types";
import type { Effort, RawAgyTurn } from "../../shared/types";

/**
 * Substrings that mark a line as carrying token counts. An assistant turn that
 * writes a large file is one long line that still carries `input_tokens`.
 */
const AGY_USAGE_MARKERS = ['"input_tokens"'] as const;
const MODEL_RESUME_PREFIX = "agy-model:";
const UNKNOWN_MODEL = "unknown";
/**
 * Antigravity appends the thinking level to the model id, e.g.
 * `gemini-3.8-flash-high`. The level changes how many tokens are spent, not
 * the per-token rate, so it is split off and the base id is what the pricing
 * table carries.
 */
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;

interface AgyLogLine {
  step_index?: number;
  type?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}

export class AgyParser implements SourceParser {
  async parse(input: ParseInput, sink: (batch: ParseOutput) => void): Promise<void> {
    const { filePath, fileId, startOffset, endOffset, maxLineBytes, resumeState, checkpointTurns } = input;
    const fileScope = scopedFileId(fileId ?? filePath);
    const sessionId = sessionIdFromPath(filePath) ?? fileScope;

    const rawTurns: RawAgyTurn[] = [];
    let malformedCount = 0;
    let sessionMeta: SessionMeta | undefined;
    let lastModel = resumeModel(resumeState) ?? "";

    const currentResumeState = (): ResumeState => ({
      runningTotals: resumeState?.runningTotals ?? {},
      recentRequestIds: lastModel ? [`${MODEL_RESUME_PREFIX}${lastModel}`] : [],
    });

    /** Hand off everything accumulated so far; `boundaryOffset` is the first byte not covered. */
    const emitCheckpoint = (boundaryOffset: number): void => {
      sink({
        rawTurns: rawTurns.splice(0),
        toolEvents: [],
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

    const stats = await readLines(
      { filePath, startOffset, endOffset, maxLineBytes, usageMarkers: AGY_USAGE_MARKERS },
      (line, byteOffset, isCompleteLine) => {
        if (checkpointTurns && rawTurns.length >= checkpointTurns) {
          emitCheckpoint(byteOffset);
        }

        if (!line.includes('"input_tokens"')) {
          return;
        }

        let parsed: AgyLogLine;
        try {
          parsed = JSON.parse(line) as AgyLogLine;
        } catch {
          if (!isCompleteLine) {
            // The session is being written right now; leave the cursor before it.
            return false;
          }
          malformedCount++;
          return;
        }

        if (typeof parsed.input_tokens !== "number") {
          return;
        }
        const timestamp = parsed.created_at ? Date.parse(parsed.created_at) : NaN;
        if (!Number.isFinite(timestamp)) {
          return;
        }

        const model = typeof parsed.model === "string" && parsed.model ? parsed.model : lastModel || UNKNOWN_MODEL;
        if (typeof parsed.model === "string" && parsed.model) {
          lastModel = parsed.model;
        }

        if (!sessionMeta) {
          sessionMeta = { sessionId };
        }

        const stepIndex = typeof parsed.step_index === "number" ? parsed.step_index : byteOffset;
        const { model: baseModel, effort } = splitModelId(model);
        rawTurns.push({
          source: "agy",
          sessionId,
          timestamp,
          model: baseModel,
          effort,
          dedupKey: `agy:${sessionId}:${fileScope}:${stepIndex}`,
          rawInputTokens: parsed.input_tokens,
          rawCacheReadTokens: typeof parsed.cache_read_tokens === "number" ? parsed.cache_read_tokens : 0,
          rawOutputTokens: typeof parsed.output_tokens === "number" ? parsed.output_tokens : 0,
        });
      },
    );

    sink({
      rawTurns,
      toolEvents: [],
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

/** Recover the last model from a previous batch's resume state. */
function resumeModel(resumeState: ResumeState | undefined): string | undefined {
  const entry = resumeState?.recentRequestIds.find((value) => value.startsWith(MODEL_RESUME_PREFIX));
  return entry?.slice(MODEL_RESUME_PREFIX.length) || undefined;
}

/** Split the thinking-level suffix off a model id. */
function splitModelId(raw: string): { model: string; effort?: Effort } {
  const match = raw.match(EFFORT_SUFFIX);
  if (!match) {
    return { model: raw };
  }
  return { model: raw.slice(0, -match[0].length), effort: match[1] as Effort };
}

/**
 * The session id is the `brain/<uuid>` directory holding the transcript, so it
 * survives the transcript being rewritten or rotated.
 */
function sessionIdFromPath(filePath: string): string | undefined {
  const logsDir = dirname(filePath);
  const systemDir = dirname(logsDir);
  if (basename(logsDir) !== "logs" || basename(systemDir) !== ".system_generated") {
    return undefined;
  }
  return basename(dirname(systemDir)) || undefined;
}

function scopedFileId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
