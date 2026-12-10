import { formatPercent } from "../../shared/codexUsage";
import type { QuotaSnapshotRow } from "../../shared/types";
import { useQuery } from "../hooks/useQuery";
import { useTranslation } from "../i18n";
import { formatUsageTime } from "../usageCacheDisplay";

/** Models shown at once; more spent-up models are never hidden by the cap. */
const MAX_ROWS = 4;

/**
 * What CodeBuddy reports about its own allowance.
 *
 * The numbers come from the logs, not from an account API: every model call
 * carries the share of that model's quota already spent and when it resets, so
 * the card is as fresh as the last call and needs no network.
 */
export function CodebuddyQuotaCard() {
  const result = useQuery("dashboard");
  const { t, locale } = useTranslation();
  if (!result || result.view !== "dashboard") { return null; }

  // Absent when the host predates this card; the rest of the panel still works.
  const rows = (result.quotaSnapshots ?? [])
    .filter((row) => row.source === "codebuddy")
    .slice(0, MAX_ROWS);
  if (rows.length === 0) { return null; }

  const observedAt = Math.max(...rows.map((row) => row.observedAtUtc));

  return (
    <section className="tw-overflow-hidden tw-rounded-lg tw-border tw-border-edge tw-bg-card">
      <div className="tw-p-3">
        <div className="tw-flex tw-items-center tw-justify-between tw-gap-3">
          <span className="tw-min-w-0 tw-truncate tw-text-[10px] tw-font-medium tw-uppercase tw-tracking-wide">
            {t("quota.codebuddy")}
          </span>
          <span className="tw-shrink-0 tw-text-[9px] tw-text-[var(--vscode-descriptionForeground)]">
            {formatUsageTime(t("quota.cachedAt"), observedAt, locale)}
          </span>
        </div>
        <div className="tw-mt-1.5 tw-grid tw-grid-cols-2 tw-gap-x-3 tw-gap-y-1.5">
          {rows.map((row) => (
            <QuotaEntry key={row.model} row={row} locale={locale} />
          ))}
        </div>
      </div>
    </section>
  );
}

function QuotaEntry({ row, locale }: { row: QuotaSnapshotRow; locale: string }) {
  const { t } = useTranslation();
  const reset = formatReset(row.resetAtUtc, locale);
  return (
    <div className="tw-min-w-0">
      <div className="tw-truncate tw-text-[8px] tw-text-[var(--vscode-descriptionForeground)]">
        {row.model}
      </div>
      <div className="tw-mt-0.5 tw-flex tw-min-w-0 tw-flex-wrap tw-items-baseline tw-gap-x-1.5 tw-text-[10px] tw-tabular-nums">
        <span className="tw-font-semibold tw-text-[var(--vscode-foreground)]">
          {formatPercent(Math.max(0, 100 - row.usedPercent))}
        </span>
        {reset && (
          <span className="tw-truncate tw-text-[var(--vscode-descriptionForeground)]">
            {t("quota.reset", { value: reset })}
          </span>
        )}
      </div>
    </div>
  );
}

/** Time of day when the window resets today, the date when it resets later. */
function formatReset(resetAtUtc: number | undefined, locale: string): string | undefined {
  if (typeof resetAtUtc !== "number" || !Number.isFinite(resetAtUtc)) { return undefined; }
  const reset = new Date(resetAtUtc);
  return resetAtUtc - Date.now() <= 86_400_000
    ? new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(reset)
    : new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(reset);
}
