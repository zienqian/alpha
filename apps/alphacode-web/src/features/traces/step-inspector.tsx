import { useState } from "react";
import type { TraceViewStep } from "@alpha/adk-trace/contracts";
import { useTranslation } from "@/i18n/react";
import { useTraceDetail } from "./api";
import { TraceIcon } from "./icons";
import { IconButton } from "./primitives";
import { offsetLabel, formatLatency, stepDuration, stepIcon } from "./format";
import { DetailSurface, TextSurface } from "./detail-surfaces";
import { traceEventDetail } from "./vendor/trace-event-presenter";

export function StepInspector({
  sessionId,
  traceId,
  revision,
  step,
  onClose,
}: {
  sessionId: string;
  traceId: string;
  revision: number;
  step: TraceViewStep;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const query = useTraceDetail(sessionId, traceId, step.stepId, revision);
  const [copied, setCopied] = useState(false);
  const detail = query.data;
  const modelMetricItems = detail?.metrics
    ? ([
        [t("traces:details_status"), detail.metrics.status],
        [t("traces:details_provider"), detail.metrics.provider],
        [t("traces:details_mode"), detail.metrics.modelId],
        [
          t("traces:input_tokens"),
          detail.metrics.inputTokens?.toLocaleString(i18n.language),
        ],
        [
          t("traces:output_tokens"),
          detail.metrics.outputTokens?.toLocaleString(i18n.language),
        ],
        [
          t("traces:details_cache_read"),
          detail.metrics.cacheReadTokens?.toLocaleString(i18n.language),
        ],
        [
          t("traces:details_cache_write"),
          detail.metrics.cacheWriteTokens?.toLocaleString(i18n.language),
        ],
        [
          t("traces:first_text"),
          detail.metrics.firstTextMs !== undefined
            ? formatLatency(detail.metrics.firstTextMs)
            : undefined,
        ],
        [
          t("traces:details_retries"),
          detail.metrics.retryCount !== undefined
            ? detail.metrics.retryCount.toLocaleString(i18n.language)
            : undefined,
        ],
        [
          t("traces:details_duration"),
          detail.metrics.durationMs !== undefined &&
          detail.metrics.durationMs !== null
            ? stepDuration(detail.metrics.durationMs)
            : undefined,
        ],
        [t("traces:details_error_code"), detail.metrics.errorCode],
      ].filter(([, value]) => value !== undefined) as [string, string][])
    : [];
  async function copy() {
    if (!detail) return;
    try {
      await navigator.clipboard.writeText(
        [
          step.label,
          detail.input && JSON.stringify(detail.input, null, 2),
          detail.output,
          detail.content,
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
      setCopied(true);
    } catch {
      /* Ignore clipboard failures without showing an error banner. */
    }
  }
  return (
    <aside className="inspector" aria-label={t("traces:run_info")}>
      <div className="inspector-head">
        <TraceIcon name={stepIcon(step)} size={16} />
        <h2 className="inspector-title">
          {step.kind === "text"
            ? t("traces:kind_text")
            : step.kind === "model"
              ? t("traces:model_request")
              : step.label}
        </h2>
        <div className="inspector-meta">
          <span className="mono">{offsetLabel(step.offsetMs)}</span>
          {step.durationMs !== null && (
            <>
              <span>·</span>
              <span>{stepDuration(step.durationMs)}</span>
            </>
          )}
        </div>
        <IconButton
          icon={copied ? "Check" : "Copy"}
          label={t("traces:copy_step")}
          disabled={!detail}
          onClick={() => void copy()}
        />
        <IconButton icon="X" label={t("traces:close_step")} onClick={onClose} />
      </div>
      {copied && (
        <p role="status" className="copy-feedback">
          {t("traces:copied")}
        </p>
      )}
      <div className="inspector-content">
        {query.isPending && (
          <p className="empty">{t("traces:detail_loading")}</p>
        )}
        {query.isError && (
          <div className="empty" role="alert">
            {t("traces:detail_error")}
            <button type="button" onClick={() => void query.refetch()}>
              {t("traces:retry")}
            </button>
          </div>
        )}
        {detail &&
          (detail.state === "missing" || detail.state === "not_captured") && (
            <p className="empty">{t(`traces:${detail.state}`)}</p>
          )}
        {modelMetricItems.length > 0 && (
          <section className="detail-section">
            <h3>{t("traces:step_metrics")}</h3>
            <dl className="model-metrics">
              {modelMetricItems.map(([label, value]) => (
                <div className="model-metric" key={label}>
                  <dt>{label}</dt>
                  <dd className="mono">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {detail?.input && !detail.metrics && (
          <section className="detail-section">
            <h3>{t("traces:step_input")}</h3>
            <div className="detail-body">
              <DetailSurface
                detail={traceEventDetail({
                  type: "tool_use",
                  tool: step.label,
                  input: detail.input,
                })}
              />
            </div>
          </section>
        )}
        {detail?.output !== undefined && !detail.metrics && (
          <section className="detail-section">
            <h3>{t("traces:step_result")}</h3>
            <div className="detail-body">
              <TextSurface text={detail.output} />
            </div>
          </section>
        )}
        {detail?.content !== undefined && (
          <section className="detail-section">
            <div className="detail-body">
              <TextSurface text={detail.content} />
            </div>
          </section>
        )}
        {detail?.state === "truncated" && (
          <p className="tool-detail-note">
            {t("traces:output_truncated_note")}
          </p>
        )}
      </div>
    </aside>
  );
}
