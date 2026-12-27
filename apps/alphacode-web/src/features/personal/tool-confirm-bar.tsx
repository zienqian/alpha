import { useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { confirmAlfiAction, type AlfiStateView, type PersonalPendingConfirm } from "./api";

export function AlfiToolConfirmBar({
  items,
  onState,
}: {
  readonly items: readonly PersonalPendingConfirm[];
  readonly onState: (state: AlfiStateView) => void;
}) {
  const { t } = useTranslation();
  const inFlightRef = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [errorText, setErrorText] = useState<string | null>(null);

  const toolConfirms = items.filter(item => item.kind === "tool_confirm");
  if (toolConfirms.length === 0) return null;

  async function handleChoose(item: PersonalPendingConfirm, choice: string) {
    if (inFlightRef.current.has(item.id)) return;
    inFlightRef.current.add(item.id);
    setBusyIds(new Set(inFlightRef.current));
    setErrorText(null);
    try {
      const next = await confirmAlfiAction(item.taskId, item.id, choice);
      onState(next);
    } catch {
      setErrorText(t("workspace:alfiConfirmActionFailed"));
    } finally {
      inFlightRef.current.delete(item.id);
      setBusyIds(new Set(inFlightRef.current));
    }
  }

  return (
    <section
      aria-label={t("workspace:alfiConfirmBarLabel")}
      className="mx-auto mb-2.5 flex w-full max-w-[620px] flex-col gap-2"
    >
      {toolConfirms.map(item => {
        const busy = busyIds.has(item.id);
        return (
          <div
            key={item.id}
            className="flex flex-col gap-2 rounded-[18px] border border-status-warning-border bg-status-warning-bg/45 px-3.5 py-2.5 text-[13px] text-foreground shadow-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3"
          >
            <div className="flex min-w-0 items-start gap-2">
              <ShieldAlert
                className="mt-0.5 size-4 shrink-0 text-status-warning"
                aria-hidden="true"
              />
              <p className="min-w-0 flex-1 leading-[1.45] break-words [overflow-wrap:anywhere]">
                {item.prompt}
              </p>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-1.5">
              {item.options.map(option => (
                <button
                  key={option.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleChoose(item, option.id)}
                  className={cn(
                    "inline-flex h-[30px] items-center rounded-full px-3.5 text-xs font-medium transition-[background-color,color,transform,opacity] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50 enabled:active:scale-[0.96]",
                    option.style === "primary"
                      ? "bg-primary text-primary-foreground hover:bg-primary-hover"
                      : "border border-border bg-background text-foreground hover:bg-accent",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      {errorText && (
        <p role="alert" className="px-1 text-xs text-destructive">
          {errorText}
        </p>
      )}
    </section>
  );
}
