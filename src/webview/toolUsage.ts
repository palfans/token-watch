import type { ToolUsageRow } from "../shared/storeTypes";
import type { Source } from "../shared/types";

export type ToolSourceFilter = "all" | Source;

export const TOOL_SOURCE_ORDER: readonly Source[] = ["codex", "claude", "agy", "codebuddy"];

const TOOL_SOURCE_LABELS: Record<Source, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  codebuddy: "CodeBuddy",
};

export interface ToolUsageSummary {
  totalCalls: number;
  sourceCalls: Array<{ source: Source; count: number }>;
  uniqueTools: number;
}

export function summarizeToolUsage(rows: ToolUsageRow[]): ToolUsageSummary {
  const counts = new Map<Source, number>();
  for (const row of rows) {
    counts.set(row.source, (counts.get(row.source) ?? 0) + row.count);
  }

  const sourceCalls = TOOL_SOURCE_ORDER
    .filter((source) => (counts.get(source) ?? 0) > 0)
    .map((source) => ({ source, count: counts.get(source) as number }));

  return {
    totalCalls: sourceCalls.reduce((sum, entry) => sum + entry.count, 0),
    sourceCalls,
    uniqueTools: new Set(rows.map((row) => row.toolName)).size,
  };
}

export function formatToolSourceSummary(summary: ToolUsageSummary): string {
  return summary.sourceCalls
    .map((entry) => `${TOOL_SOURCE_LABELS[entry.source]} ${entry.count.toLocaleString()} calls`)
    .join(" · ");
}

export function filterToolUsage(
  rows: ToolUsageRow[],
  source: ToolSourceFilter,
): ToolUsageRow[] {
  return source === "all" ? rows : rows.filter((row) => row.source === source);
}

export function toolSourceLabel(source: Source): string {
  return TOOL_SOURCE_LABELS[source];
}
