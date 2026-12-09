/* Layout and interaction adapted from Multica 10f0ab3. See third-party notice. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Dialog, DropdownMenu, Popover } from "radix-ui";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type {
  TraceRunStatus,
  TraceView,
  TraceViewStep,
} from "@alpha/adk-trace/contracts";
import { useTranslation } from "@/i18n/react";
import { copyTrace, useTraceSearch, useTraceView } from "./api";
import { TraceIcon } from "./icons";
import { Hint, IconButton, useTracePortal } from "./primitives";
import {
  buildTraceMarkdownReport,
  filterKey,
  formatLatency,
  groupRows,
  laneTotal,
} from "./format";
import { RunTimeline } from "./run-timeline";
import { TranscriptRow } from "./transcript-rows";
import { StepInspector } from "./step-inspector";
import multicaLogo from "./assets/multica.svg";
import "./trace.css";

export const statusKey = (status: TraceRunStatus) =>
  (
    ({
      running: "status_running",
      completed: "status_completed",
      failed: "status_failed",
      cancelled: "run_cancelled",
      refused: "run_refused",
      limited: "run_limited",
      incomplete: "run_incomplete",
      unknown: "run_unknown",
    }) as const
  )[status];
function RunHeader({
  view,
  onClose,
}: {
  view: TraceView;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const container = useTracePortal();
  const { summary } = view;
  const running = summary.runStatus === "running",
    completed = summary.runStatus === "completed";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const duration =
    summary.durationMs ??
    (running ? Math.max(0, now - summary.startedAtMs) : null);
  const total =
    summary.inputTokens !== null && summary.outputTokens !== null
      ? summary.inputTokens + summary.outputTokens
      : null;
  const cacheHitRate =
    view.metrics?.cacheHitRate ??
    (summary.cacheReadTokens !== undefined &&
    summary.inputTokens !== null &&
    summary.inputTokens > 0
      ? Math.min(1, Math.max(0, summary.cacheReadTokens / summary.inputTokens))
      : null);
  const retryCount = view.metrics?.retryCount ?? summary.retryCount ?? 0;
  const facts = [
    [t("traces:details_runtime"), view.agentName],
    [t("traces:details_provider"), view.provider],
    [t("traces:details_mode"), view.modelId],
    [t("traces:details_workdir"), view.workspace],
    [
      t("traces:details_started"),
      new Date(summary.startedAtMs).toLocaleString(i18n.language),
    ],
    [
      t("traces:details_completed"),
      summary.durationMs === null
        ? undefined
        : new Date(summary.startedAtMs + summary.durationMs).toLocaleString(
            i18n.language,
          ),
    ],
    [
      t("traces:details_model_calls"),
      summary.totalModelCalls > 0
        ? summary.totalModelCalls.toLocaleString(i18n.language)
        : undefined,
    ],
    [
      t("traces:input_tokens"),
      summary.inputTokens?.toLocaleString(i18n.language),
    ],
    [
      t("traces:output_tokens"),
      summary.outputTokens?.toLocaleString(i18n.language),
    ],
    [
      t("traces:details_cache_read"),
      summary.cacheReadTokens !== undefined
        ? summary.cacheReadTokens.toLocaleString(i18n.language)
        : undefined,
    ],
    [
      t("traces:details_cache_write"),
      summary.cacheWriteTokens !== undefined
        ? summary.cacheWriteTokens.toLocaleString(i18n.language)
        : undefined,
    ],
    [
      t("traces:details_cache_hit_rate"),
      cacheHitRate !== null ? `${Math.round(cacheHitRate * 100)}%` : undefined,
    ],
    [
      t("traces:details_ttft"),
      view.metrics?.avgFirstTextMs != null
        ? formatLatency(view.metrics.avgFirstTextMs)
        : undefined,
    ],
    [
      t("traces:details_retries"),
      retryCount > 0 ? retryCount.toLocaleString(i18n.language) : undefined,
    ],
  ];
  return (
    <header className="header">
      <div className="header-line">
        <span
          className={`badge ${running ? "running" : completed ? "completed" : summary.runStatus === "failed" ? "failed" : "neutral"}`}
        >
          <TraceIcon
            name={running ? "Loader2" : completed ? "CheckCircle2" : "XCircle"}
            className={running ? "spin" : ""}
          />
          {t(`traces:${statusKey(summary.runStatus)}`)}
        </span>
        <div className="identity">
          <span className="avatar">
            <TraceIcon name="Bot" size={14} />
          </span>
          <span className="agent-name">{view.agentName}</span>
        </div>
        <div className="provenance">
          {view.provider && <span>{view.provider}</span>}
          {view.modelId && (
            <>
              <span>·</span>
              <span>{view.modelId}</span>
            </>
          )}
          {duration !== null && (
            <>
              <span>·</span>
              <span>
                {t("traces:fact_took", {
                  duration: laneTotal(duration),
                })}
              </span>
            </>
          )}
        </div>
        {total !== null && (
          <Hint
            label={t(
              cacheHitRate !== null
                ? "traces:usage_chip_title"
                : "traces:recorded_usage",
            )}
          >
            <span className="usage">
              <TraceIcon name="Coins" />
              {total.toLocaleString(i18n.language)}
              {cacheHitRate !== null && cacheHitRate > 0 && (
                <span className="usage-cache">
                  <TraceIcon name="Zap" />
                  {t("traces:cache_hit_short", {
                    percent: Math.round(cacheHitRate * 100),
                  })}
                </span>
              )}
            </span>
          </Hint>
        )}
        <div className="header-actions">
          <Popover.Root>
            <Popover.Trigger asChild>
              <IconButton icon="Info" label={t("traces:run_info")} />
            </Popover.Trigger>
            <Popover.Portal container={container}>
              <Popover.Content
                className="popup info-popup"
                align="end"
                sideOffset={8}
              >
                <h3>{t("traces:run_info")}</h3>
                {facts.map(
                  ([label, value]) =>
                    value !== undefined && (
                      <div className="info-row" key={label}>
                        <span>{label}</span>
                        <span>{value}</span>
                      </div>
                    ),
                )}
                <div className="brand-attribution">
                  <a
                    href="https://github.com/multica-ai/multica"
                    target="_blank"
                    rel="noreferrer"
                  >
                    <img src={multicaLogo} alt={t("traces:brand_name")} />
                    {t("traces:source")}
                  </a>
                  <span> · </span>
                  <a
                    href="/third-party/multica/LICENSE"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("traces:license")}
                  </a>
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <IconButton icon="X" label={t("traces:close")} onClick={onClose} />
        </div>
      </div>
    </header>
  );
}
function downloadTextFile(filename: string, text: string, mimeType: string) {
  const blob = new Blob([text], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function Transcript({
  sessionId,
  view,
  selectedId,
  onSelectId,
}: {
  sessionId: string;
  view: TraceView;
  selectedId?: string;
  onSelectId: (id: string | undefined) => void;
}) {
  const { t } = useTranslation();
  const container = useTracePortal();
  const list = useRef<VirtuosoHandle>(null);
  const [search, setSearch] = useState(""),
    [filters, setFilters] = useState<Set<string>>(() => new Set()),
    [errorsOnly, setErrorsOnly] = useState(false),
    [newest, setNewest] = useState(false),
    [copied, setCopied] = useState(false);
  const [atLiveEnd, setAtLiveEnd] = useState(true);
  const searchResult = useTraceSearch(
    sessionId,
    view.summary.traceId,
    search,
    view.summary.revision,
  );
  const errorCount = useMemo(
    () =>
      view.metrics?.errorSteps ??
      view.steps.filter((s) => s.status === "error" || s.status === "denied")
        .length,
    [view.metrics?.errorSteps, view.steps],
  );
  const steps = useMemo(() => {
    const matches = new Set(searchResult.data?.stepIds);
    return view.steps.filter(
      (step) =>
        (!errorsOnly || step.status === "error" || step.status === "denied") &&
        (!filters.size || filters.has(filterKey(step))) &&
        (!search.trim() || matches.has(step.stepId)),
    );
  }, [view.steps, errorsOnly, filters, search, searchResult.data]);
  const rows = useMemo(() => {
    const grouped = groupRows(steps);
    return newest ? grouped.reverse() : grouped;
  }, [steps, newest]);
  const orderedSteps = useMemo(
    () => (newest ? [...steps].reverse() : steps),
    [steps, newest],
  );
  const selected = view.steps.find((s) => s.stepId === selectedId);
  const categories = useMemo(
    () => [...new Set(view.steps.map(filterKey))],
    [view.steps],
  );
  const labelFor = (key: string) =>
    key.startsWith("tool:")
      ? key.slice(5)
      : key === "text"
        ? t("traces:kind_text")
        : key === "error"
          ? t("traces:kind_error")
          : t("traces:model_request");
  const choose = (step: TraceViewStep) =>
    onSelectId(selectedId === step.stepId ? undefined : step.stepId);
  function scrollToStep(stepId: string) {
    const index = rows.findIndex((r) =>
      r.kind === "group"
        ? r.steps.some((s) => s.stepId === stepId)
        : r.stepId === stepId,
    );
    if (index >= 0) {
      list.current?.scrollToIndex({ index, align: "center", behavior: "auto" });
    }
  }
  function seek(ms: number) {
    const step = steps.find((s) => s.offsetMs >= ms) ?? steps.at(-1);
    if (!step) return;
    onSelectId(step.stepId);
    scrollToStep(step.stepId);
  }
  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!orderedSteps.length) return;
    event.preventDefault();
    const currentIndex = selectedId
      ? orderedSteps.findIndex((s) => s.stepId === selectedId)
      : -1;
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      currentIndex === -1
        ? event.key === "ArrowDown"
          ? 0
          : orderedSteps.length - 1
        : Math.min(
            orderedSteps.length - 1,
            Math.max(0, currentIndex + delta),
          );
    const target = orderedSteps[nextIndex];
    if (!target) return;
    onSelectId(target.stepId);
    scrollToStep(target.stepId);
  }
  async function copy() {
    try {
      const value = await copyTrace(
        sessionId,
        view.summary.traceId,
        orderedSteps.map((s) => s.stepId),
      );
      await navigator.clipboard.writeText(value.text);
      setCopied(true);
    } catch {
      /* Ignore clipboard failures without showing an error banner. */
    }
  }
  async function exportMarkdown() {
    let copiedText: string | undefined;
    if (orderedSteps.length) {
      try {
        const value = await copyTrace(
          sessionId,
          view.summary.traceId,
          orderedSteps.map((s) => s.stepId),
        );
        copiedText = value.text;
      } catch {
        /* Fallback to view metadata and steps when step detail copy fails. */
      }
    }
    const markdown = buildTraceMarkdownReport(
      view,
      orderedSteps,
      {
        title: t("traces:dialog_title"),
        traceId: t("traces:trace_id"),
        status: t("traces:details_status"),
        provider: t("traces:details_provider"),
        model: t("traces:details_mode"),
        duration: t("traces:details_duration"),
        modelCalls: t("traces:details_model_calls"),
        inputTokens: t("traces:input_tokens"),
        outputTokens: t("traces:output_tokens"),
        cacheRead: t("traces:details_cache_read"),
        cacheWrite: t("traces:details_cache_write"),
        cacheHit: t("traces:details_cache_hit_rate"),
        ttft: t("traces:details_ttft"),
        retries: t("traces:details_retries"),
        trigger: t("traces:trigger_text"),
        steps: t("traces:steps_section"),
        details: t("traces:details_section"),
      },
      copiedText,
    );
    downloadTextFile(
      `trace-${view.summary.traceId.slice(0, 8)}.md`,
      markdown,
      "text/markdown;charset=utf-8",
    );
  }
  function exportJson() {
    downloadTextFile(
      `trace-${view.summary.traceId.slice(0, 8)}.json`,
      JSON.stringify(view, null, 2),
      "application/json;charset=utf-8",
    );
  }
  return (
    <>
      {view.triggerSummary && (
        <div className="trigger">
          <span className="trigger-label">{t("traces:trigger_text")}</span>
          <p>{view.triggerSummary}</p>
        </div>
      )}
      {view.outcome && (
        <div className="outcome">
          <span className="outcome-label">{t("traces:outcome_label")}</span>
          {view.outcome.files > 0 && (
            <span className="chip">
              <TraceIcon name="FilePen" />
              <strong>
                {t("traces:outcome_files", { count: view.outcome.files })}
              </strong>
              {view.outcome.added > 0 && (
                <span className="success mono">+{view.outcome.added}</span>
              )}
              {view.outcome.removed > 0 && (
                <span className="error mono">−{view.outcome.removed}</span>
              )}
            </span>
          )}
          {view.outcome.commands > 0 && (
            <span className="chip">
              <TraceIcon name="Terminal" />
              <strong>
                {t("traces:outcome_commands", { count: view.outcome.commands })}
              </strong>
            </span>
          )}
        </div>
      )}
      {view.lanes && (
        <RunTimeline
          lanes={view.lanes}
          selectedOffset={selected?.offsetMs}
          onSeek={seek}
        />
      )}
      <div className="toolbar">
        <Hint label={t("traces:search_scope")}>
          <label className="search">
            <TraceIcon name="Search" />
            <input
              maxLength={500}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("traces:search_placeholder")}
              aria-label={t("traces:search_placeholder")}
            />
          </label>
        </Hint>
        <span className="count">
          {steps.length === view.steps.length
            ? t("traces:steps_count", { count: steps.length })
            : t("traces:steps_filtered", {
                shown: steps.length,
                total: view.steps.length,
              })}
        </span>
        {(errorCount > 0 || errorsOnly) && (
          <button
            type="button"
            aria-pressed={errorsOnly}
            aria-label={t("traces:errors_only_label")}
            className={["filter-button", "error-toggle", errorsOnly ? "active" : ""].filter(Boolean).join(" ")}
            onClick={() => setErrorsOnly((current) => !current)}
          >
            <TraceIcon name="CircleAlert" />
            <span>{t("traces:errors_only", { count: errorCount })}</span>
          </button>
        )}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              aria-label={t("traces:filter")}
              className={`filter-button ${filters.size ? "active" : ""}`}
            >
              <TraceIcon name="Filter" />
              <span className="filter-label">{t("traces:filter")}</span>
              {filters.size > 0 && (
                <span className="filter-number">{filters.size}</span>
              )}
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal container={container}>
            <DropdownMenu.Content className="popup" align="end" sideOffset={4}>
              {categories.map((key) => (
                <DropdownMenu.CheckboxItem
                  className="menu-item"
                  key={key}
                  checked={filters.has(key)}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(checked) =>
                    setFilters((previous) => {
                      const next = new Set(previous);
                      if (checked) next.add(key);
                      else next.delete(key);
                      return next;
                    })
                  }
                >
                  <span className="check-slot">
                    <DropdownMenu.ItemIndicator>
                      <TraceIcon name="Check" />
                    </DropdownMenu.ItemIndicator>
                  </span>
                  {labelFor(key)}
                </DropdownMenu.CheckboxItem>
              ))}
              {filters.size > 0 && (
                <>
                  <DropdownMenu.Separator className="menu-separator" />
                  <DropdownMenu.Item
                    className="menu-item"
                    onSelect={() => setFilters(new Set())}
                  >
                    {t("traces:clear_filters")}
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton
              icon="MoreHorizontal"
              label={t("traces:more_actions")}
            />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal container={container}>
            <DropdownMenu.Content className="popup" align="end" sideOffset={4}>
              <DropdownMenu.Item
                className="menu-item"
                onSelect={() => {
                  setNewest(!newest);
                  setAtLiveEnd(true);
                  list.current?.scrollToIndex({ index: 0 });
                }}
              >
                <TraceIcon
                  name={newest ? "ArrowDownNarrowWide" : "ArrowUpNarrowWide"}
                />
                {t(
                  newest
                    ? "traces:sort_chronological"
                    : "traces:sort_newest_first",
                )}
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="menu-separator" />
              <DropdownMenu.Item
                className="menu-item"
                disabled={!steps.length}
                onSelect={() => void copy()}
              >
                <TraceIcon name="Copy" />
                {t(
                  search || filters.size || errorsOnly
                    ? "traces:copy_filtered"
                    : "traces:copy_all",
                )}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="menu-item"
                onSelect={() => void exportMarkdown()}
              >
                <TraceIcon name="Download" />
                {t("traces:export_markdown")}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="menu-item"
                onSelect={() => exportJson()}
              >
                <TraceIcon name="FileText" />
                {t("traces:export_json")}
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {copied && (
        <p className="copy-feedback" role="status">
          {t("traces:copied")}
        </p>
      )}
      {search.trim() && searchResult.isFetching && (
        <p className="copy-feedback" role="status">
          {t("traces:loading")}
        </p>
      )}
      {searchResult.isError && (
        <p className="trace-health" role="alert">
          {t("traces:load_error")}
        </p>
      )}
      <div className={`body ${selected ? "has-inspector" : ""}`}>
        <div className="list" onKeyDown={handleListKeyDown}>
          {rows.length ? (
            <Virtuoso
              ref={list}
              style={{ height: "100%", flex: 1 }}
              data={rows}
              computeItemKey={(_, row) => row.stepId}
              increaseViewportBy={300}
              followOutput={(atBottom) =>
                !newest && atBottom ? "auto" : false
              }
              atBottomStateChange={(bottom) => {
                if (!newest) setAtLiveEnd(bottom);
              }}
              atTopStateChange={(top) => {
                if (newest) setAtLiveEnd(top);
              }}
              itemsRendered={() => {
                if (newest && atLiveEnd)
                  list.current?.scrollToIndex({ index: 0, behavior: "auto" });
              }}
              itemContent={(_, row) => (
                <TranscriptRow
                  row={row}
                  selectedId={selectedId}
                  onSelect={choose}
                />
              )}
            />
          ) : (
            <p className="empty">
              {t(
                search || filters.size || errorsOnly
                  ? "traces:no_matches"
                  : view.summary.runStatus === "running"
                    ? "traces:waiting_events"
                    : "traces:no_data",
              )}
            </p>
          )}
        </div>
        {selected && (
          <StepInspector
            key={selected.stepId}
            sessionId={sessionId}
            traceId={view.summary.traceId}
            revision={view.summary.revision}
            step={selected}
            onClose={() => onSelectId(undefined)}
          />
        )}
      </div>
    </>
  );
}
export function TraceDialog({
  sessionId,
  traceId,
  onClose,
}: {
  sessionId: string;
  traceId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const container = useTracePortal();
  const query = useTraceView(sessionId, traceId);
  const view = query.data;
  const [selectedId, setSelectedId] = useState<string>();
  const notice =
    query.connection === "error" || query.connection === "reconnecting"
      ? "disconnected"
      : view?.health.persistence === "memory" ||
          view?.health.persistence === "degraded"
        ? "memory"
        : view &&
            (view.summary.captureStatus !== "complete" ||
              view.health.droppedEvents > 0)
          ? "partial"
          : view?.summary.sessionPersistence === "unsaved"
            ? "unsaved"
            : undefined;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal container={container}>
        <Dialog.Overlay className="backdrop" />
        <Dialog.Content
          className="dialog"
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (selectedId) {
              event.preventDefault();
              setSelectedId(undefined);
            }
          }}
        >
          <Dialog.Title className="sr-only">
            {t("traces:dialog_title")}
          </Dialog.Title>
          {view ? (
            <RunHeader view={view} onClose={onClose} />
          ) : (
            <header className="header">
              <div className="header-line">
                <span className="agent-name">{t("traces:dialog_title")}</span>
                <span style={{ flex: 1 }} />
                <IconButton
                  icon="X"
                  label={t("traces:close")}
                  onClick={onClose}
                />
              </div>
            </header>
          )}
          {notice && (
            <p className="trace-health" role="status">
              {t(`traces:${notice}`)}
            </p>
          )}
          {query.isError && (
            <p className="trace-health" role="alert">
              {t("traces:load_error")}
              <button type="button" onClick={() => void query.refetch()}>
                {t("traces:retry")}
              </button>
            </p>
          )}
          {view ? (
            <Transcript
              sessionId={sessionId}
              view={view}
              selectedId={selectedId}
              onSelectId={setSelectedId}
            />
          ) : (
            <div className="empty dialog-empty">
              {t(query.isPending ? "traces:loading" : "traces:no_data")}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
