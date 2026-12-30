import { useTranslation } from "@/i18n/react";
import { ShieldCheck } from "lucide-react";
import { AnimatedToolIcon, resolveToolIconKey } from "@/components/ui/animated-tool-icon";
import { Button } from "@/components/ui/button";
import type { ApprovalAnswerOptions, SessionView } from "@/features/sessions/api";

function extractRulePattern(rule: string): string {
  const open = rule.indexOf("(");
  if (open !== -1 && rule.endsWith(")")) {
    const inner = rule.slice(open + 1, -1).trim();
    if (inner) return inner;
  }
  return rule;
}

export function SessionApproval({ approval, disabled, onAnswer, onAllowAuto }: {
  approval: NonNullable<SessionView["state"]["approval"]>;
  disabled: boolean;
  onAnswer: (allow: boolean, options?: ApprovalAnswerOptions) => void;
  onAllowAuto?: () => void;
}) {
  const { t } = useTranslation();
  const commandPreview = approval.preview.type === "command" ? approval.preview : undefined;
  const suggestedRule = approval.suggestedRule?.trim() || undefined;
  const suggestedPattern = suggestedRule ? extractRulePattern(suggestedRule) : undefined;
  return (
    <section
      aria-label={t("tools:approval")}
      data-slot="session-approval"
      className="overflow-hidden rounded-lg border border-border bg-surface-sunken dark:bg-card"
    >
      <div className="flex items-start gap-2 px-3 py-2">
        <span className="mt-[0.1875rem] flex shrink-0 items-center text-muted-foreground" aria-hidden="true">
          <AnimatedToolIcon
            kind={resolveToolIconKey(approval.name, undefined, commandPreview?.command)}
            active={!disabled}
            className="size-3.5"
          />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-[0.8125rem] leading-[1.45] font-medium text-foreground">
            {t("tools:allow", { toolName: approval.name })}
          </p>
          {commandPreview && (
            <p className="font-mono text-xs leading-[1.4] break-all text-muted-foreground">
              {commandPreview.cwd} · {commandPreview.shell}
            </p>
          )}
        </div>
      </div>
      {commandPreview && (
        <pre className="max-h-32 overflow-auto overscroll-contain border-t border-separator bg-muted/45 px-3 py-2.5 font-mono text-[0.8125rem] leading-[1.5] text-foreground whitespace-pre-wrap wrap-break-word">
          <code>{commandPreview.command}</code>
        </pre>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-separator px-3 py-2">
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer(false)}>
          {t("tools:deny")}
        </Button>
        {suggestedRule && suggestedPattern && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            title={t("tools:sessionRuleHint", { rule: suggestedRule })}
            onClick={() => onAnswer(true, { scope: "session", rule: suggestedRule })}
          >
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            {t("tools:allowRuleForSession", { pattern: suggestedPattern })}
          </Button>
        )}
        {onAllowAuto && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={onAllowAuto}>
            {t("tools:allowAndAuto")}
          </Button>
        )}
        <Button size="sm" disabled={disabled} onClick={() => onAnswer(true)}>
          {t("tools:allowOnce")}
        </Button>
      </div>
    </section>
  );
}
