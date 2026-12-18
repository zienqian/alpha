import { useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Circle, FileCode2, LoaderCircle } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { TeamChannelBlackboard, TeamEmployeeRecord } from "./api";

export function ChannelBlackboard({
  blackboard,
  members,
}: {
  readonly blackboard: TeamChannelBlackboard;
  readonly members: readonly TeamEmployeeRecord[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  const hasContent =
    Boolean(blackboard.summary)
    || blackboard.tasks.length > 0
    || blackboard.decisions.length > 0
    || blackboard.keyFiles.length > 0;
  if (!hasContent) return null;

  const doneCount = blackboard.tasks.filter(task => task.status === "done").length;
  const totalCount = blackboard.tasks.length;
  const memberName = (id?: string) => (id ? members.find(m => m.id === id)?.name ?? id : undefined);

  return (
    <div className="border-b border-border/60 bg-muted/25 px-4 py-1.5">
      <div className="mx-auto w-full max-w-[580px]">
        <button
          type="button"
          onClick={() => setOpen(prev => !prev)}
          aria-expanded={open}
          className="flex w-full items-center gap-2 rounded-lg py-0.5 text-left text-xs transition-colors hover:text-foreground"
        >
          {open
            ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className="shrink-0 font-medium text-foreground/85">{t("workspace:teamsBlackboardTitle")}</span>
          {totalCount > 0 && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-px font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {doneCount}/{totalCount}
            </span>
          )}
          {blackboard.summary && (
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
              {blackboard.summary}
            </span>
          )}
        </button>

        {open && (
          <div className="mt-2 space-y-2.5 pb-1.5 text-xs">
            {blackboard.tasks.length > 0 && (
              <ul className="space-y-1">
                {blackboard.tasks.map(task => {
                  const owner = memberName(task.ownerId);
                  return (
                    <li key={task.id} className="flex items-start gap-2 rounded-lg bg-background/80 px-2.5 py-1.5">
                      {task.status === "done" ? (
                        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-status-success" aria-hidden="true" />
                      ) : task.status === "in_progress" ? (
                        <LoaderCircle className="mt-0.5 size-3.5 shrink-0 text-foreground/75 motion-safe:animate-spin" aria-hidden="true" />
                      ) : task.status === "blocked" ? (
                        <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
                      ) : (
                        <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className={cn("font-medium text-foreground", task.status === "done" && "line-through opacity-70")}>
                            {task.title}
                          </span>
                          {owner && (
                            <span className="rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
                              @{owner}
                            </span>
                          )}
                        </div>
                        {task.note && <p className="mt-0.5 text-[11px] text-muted-foreground">{task.note}</p>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {blackboard.decisions.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] font-semibold text-muted-foreground">{t("workspace:teamsBlackboardDecisions")}</div>
                <ul className="space-y-0.5 pl-1 text-[11.5px] text-foreground/85">
                  {blackboard.decisions.map((item, idx) => (
                    <li key={idx}>• {item}</li>
                  ))}
                </ul>
              </div>
            )}

            {blackboard.keyFiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {blackboard.keyFiles.map(file => (
                  <span
                    key={file}
                    className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                  >
                    <FileCode2 className="size-2.5 shrink-0" aria-hidden="true" />
                    <span className="max-w-[200px] truncate">{file}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
