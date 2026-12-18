import { memo, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, Copy, Reply } from "lucide-react";
import { Markdown } from "@/components/markdown";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { TeamEmployeeRecord, TeamMessageView } from "./api";
import { ToolStepList } from "./channel-live-stream";
import { TeamAvatar } from "./team-avatar";

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

export interface ChannelMessageRowProps {
  readonly msg: TeamMessageView;
  readonly quotedTarget?: TeamMessageView;
  readonly members: readonly TeamEmployeeRecord[];
  readonly ghLinksCount: number;
  readonly flashed: boolean;
  readonly optimistic?: boolean;
  readonly onReply: (messageId: string) => void;
  readonly onJumpToMessage: (targetId: string) => void;
  readonly onOpenEmployee: (employeeId: string) => void;
  readonly onOpenDeliverDrawer: (tab: "artifacts" | "github") => void;
}

/**
 * Memoized message row so high-frequency live streaming deltas (14fps+) never
 * re-render historical Markdown bubbles in long team channels.
 */
export const ChannelMessageRow = memo(function ChannelMessageRow({
  msg,
  quotedTarget,
  members,
  ghLinksCount,
  flashed,
  optimistic = false,
  onReply,
  onJumpToMessage,
  onOpenEmployee,
  onOpenDeliverDrawer,
}: ChannelMessageRowProps) {
  const { t } = useTranslation();
  const [sideOpen, setSideOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable.
    }
  }

  function renderQuoteChip(onSky: boolean) {
    if (!quotedTarget) return null;
    return (
      <button
        type="button"
        onClick={() => onJumpToMessage(quotedTarget.id)}
        title={t("workspace:teamsChannelJumpSource")}
        className={cn(
          "mb-1.5 flex w-full items-center gap-1.5 overflow-hidden rounded-[10px] px-2.5 py-1 text-left text-[11.5px] leading-snug transition-colors",
          onSky
            ? "bg-white/16 text-white/90 hover:bg-white/24"
            : "bg-background text-muted-foreground hover:bg-muted/80",
        )}
      >
        <span className={cn("w-0.5 self-stretch rounded-full shrink-0", onSky ? "bg-white/80" : "bg-muted-foreground/60")} />
        <span className="min-w-0 truncate">
          <span className={cn("mr-1 font-semibold", onSky ? "text-white" : "text-foreground")}>{quotedTarget.authorName}</span>
          {quotedTarget.content.replace(/`/g, "")}
        </span>
      </button>
    );
  }

  if (msg.authorKind === "system") {
    const isFailure = /失败|错误|异常|已停止|failed|error/i.test(msg.content);
    return (
      <div id={`team-msg-${msg.id}`} className="my-0.5 flex justify-center">
        <div
          className={cn(
            "max-w-[90%] rounded-full px-3 py-1 text-center text-[11.5px] leading-relaxed",
            isFailure ? "bg-destructive/10 text-destructive" : "bg-muted/55 text-muted-foreground",
          )}
        >
          {msg.content}
        </div>
      </div>
    );
  }

  if (msg.authorKind === "user") {
    return (
      <div
        id={`team-msg-${msg.id}`}
        onDoubleClick={() => !optimistic && onReply(msg.id)}
        className={cn(
          "group/msg flex max-w-[78%] flex-col items-end self-end rounded-xl transition-colors",
          flashed && "bg-accent ring-4 ring-accent",
          optimistic && "opacity-80",
        )}
      >
        <div className="flex max-w-full flex-row-reverse items-center gap-1">
          <div className="min-w-0 max-w-full rounded-[18px] rounded-br-[6px] bg-primary px-3.5 py-2 text-[13px] leading-[1.52] text-primary-foreground">
            {renderQuoteChip(true)}
            <div className="break-words whitespace-pre-wrap">{msg.content}</div>
          </div>
          {!optimistic && (
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
              <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label={t("workspace:teamsChannelCopyMessage")}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
              </button>
              <button
                type="button"
                onClick={() => onReply(msg.id)}
                aria-label={t("workspace:teamsChannelQuoteAction")}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Reply className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {msg.sideChat && (
        <div className="my-0.5 flex flex-col items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSideOpen(prev => !prev)}
            className="rounded-full px-2.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            {sideOpen ? "▾" : "▸"} {msg.sideChat.label} · {sideOpen ? t("workspace:teamsChannelSideChatCollapse") : t("workspace:teamsChannelSideChatListen")}
          </button>
          {sideOpen && (
            <div className="w-full max-w-[470px] space-y-1.5 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {msg.sideChat.messages.map((sm, idx) => (
                <div key={idx} className="flex gap-1.5 leading-relaxed">
                  <span className="shrink-0 font-semibold text-foreground">{sm.authorName}</span>
                  <span>{sm.content}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div
        id={`team-msg-${msg.id}`}
        onDoubleClick={() => onReply(msg.id)}
        className={cn(
          "group/msg flex items-end gap-2.5 rounded-xl transition-colors",
          flashed && "bg-accent ring-4 ring-accent",
        )}
      >
        <button
          type="button"
          onClick={() => msg.authorKind === "employee" && onOpenEmployee(msg.authorId)}
          className="shrink-0"
        >
          <TeamAvatar
            initial={msg.authorInitial ?? msg.authorName.slice(0, 1)}
            tone={msg.authorTone ?? "sky"}
            size="md"
          />
        </button>

        <div className="flex min-w-0 max-w-[82%] flex-col items-start gap-1">
          <div className="flex flex-wrap items-baseline gap-1.5 pl-1">
            <span className="text-[11.5px] font-medium text-foreground/85">{msg.authorName}</span>
            {msg.authorRole && <span className="text-[10.5px] text-muted-foreground/80">{msg.authorRole}</span>}
            <span className="text-[10px] tabular-nums text-muted-foreground/70">{formatClock(msg.createdAt)}</span>
            {msg.traceSummary && (
              msg.traceSteps && msg.traceSteps.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setTraceOpen(prev => !prev)}
                  aria-expanded={traceOpen}
                  className="inline-flex items-center gap-0.5 rounded bg-muted/70 px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground/85 transition-colors hover:bg-muted hover:text-foreground"
                >
                  {traceOpen
                    ? <ChevronDown className="size-2.5 shrink-0" aria-hidden="true" />
                    : <ChevronRight className="size-2.5 shrink-0" aria-hidden="true" />}
                  <span>{msg.traceSummary}</span>
                </button>
              ) : (
                <span className="rounded bg-muted/70 px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground/80">
                  {msg.traceSummary}
                </span>
              )
            )}
            {msg.handoffTo && msg.handoffTo.length > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded bg-muted/60 px-1.5 py-px text-[10px] text-muted-foreground">
                <ArrowRight className="size-2.5 shrink-0" aria-hidden="true" />
                <span>
                  {msg.handoffTo.map(id => `@${members.find(m => m.id === id)?.name ?? id}`).join(" ")}
                </span>
              </span>
            )}
          </div>

          <div className="flex max-w-full items-center gap-1">
            <div
              className={cn(
                "relative min-w-0 max-w-full rounded-[18px] rounded-bl-[6px] bg-muted/75 px-3.5 py-2.5 text-[13px] leading-[1.56] text-foreground dark:bg-muted/60",
                msg.kind === "bug" && "pl-4 before:absolute before:bottom-2.5 before:left-1.5 before:top-2.5 before:w-[2.5px] before:rounded-full before:bg-status-warning/70",
              )}
            >
              {renderQuoteChip(false)}
              <div className="prose-sm break-words">
                <Markdown>{msg.content}</Markdown>
              </div>
              {traceOpen && msg.traceSteps && msg.traceSteps.length > 0 && (
                <ToolStepList steps={msg.traceSteps} />
              )}
              {msg.deliverMeta && (
                <div className="mt-2 space-y-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const isPrCard = msg.deliverMeta?.title.startsWith("PR #")
                        || (ghLinksCount > 0 && !msg.deliverMeta?.raceCandidates && msg.deliverMeta?.tag !== "方案交付");
                      onOpenDeliverDrawer(isPrCard ? "github" : "artifacts");
                    }}
                    className="flex w-full items-center justify-between gap-2.5 rounded-[10px] border border-border/80 bg-background px-2.5 py-1.5 text-left text-xs transition-colors hover:border-input"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="size-1.5 shrink-0 rounded-full bg-status-success" />
                      <span className="truncate font-medium text-foreground">{msg.deliverMeta.title}</span>
                      <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">{msg.deliverMeta.meta}</span>
                    </span>
                    <span className="shrink-0 rounded-md border border-status-success-border bg-status-success-bg px-1.5 py-0.5 font-mono text-[10.5px] text-status-success">
                      {msg.deliverMeta.tag}
                    </span>
                  </button>
                  {msg.deliverMeta.raceCandidates && msg.deliverMeta.raceCandidates.length > 0 && (
                    <div className="grid grid-cols-2 gap-1.5">
                      {msg.deliverMeta.raceCandidates.map(cand => (
                        <div
                          key={cand.label}
                          className={cn(
                            "rounded-[10px] border px-2.5 py-1.5 text-[11px]",
                            cand.winner
                              ? "border-status-success-border bg-status-success-bg text-foreground"
                              : "border-border/70 bg-background/70 text-muted-foreground",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1 font-medium">
                            <span>{cand.label} · {cand.employeeName}</span>
                            <span className="font-mono tabular-nums">
                              {t("workspace:teamsRaceScore", { score: cand.score })}
                              {cand.winner ? ` · ${t("workspace:teamsRaceWinner")}` : ""}
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-[10.5px] opacity-85">{cand.summary}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
              <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label={t("workspace:teamsChannelCopyMessage")}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
              </button>
              <button
                type="button"
                onClick={() => onReply(msg.id)}
                aria-label={t("workspace:teamsChannelQuoteAction")}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Reply className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
