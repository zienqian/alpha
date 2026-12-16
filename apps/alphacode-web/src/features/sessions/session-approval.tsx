import { useTranslation } from "@/i18n/react";
import { ShieldCheck } from "lucide-react";
import { AnimatedToolIcon, resolveToolIconKey } from "@/components/ui/animated-tool-icon";
import { Button } from "@/components/ui/button";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import type { ApprovalAnswerOptions, SessionView } from "@/features/sessions/api";

function extractRulePattern(rule: string): string {
  const open = rule.indexOf("(");
  if (open !== -1 && rule.endsWith(")")) {
    const inner = rule.slice(open + 1, -1).trim();
    if (inner) return inner;
  }
  return rule;
}

// https://ui.shadcn.com/docs/ai-elements/radix/confirmation — Item + CodeBlock approval card.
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
    <section aria-label={t("tools:approval")} className="mb-3">
      <Item variant="outline" size="sm" className="flex-col items-stretch gap-2.5 bg-card">
        <div className="flex flex-wrap items-start gap-3">
          <ItemMedia variant="icon" className="text-foreground">
            <AnimatedToolIcon
              kind={resolveToolIconKey(approval.name, undefined, commandPreview?.command)}
              active={!disabled}
            />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{t("tools:allow", { toolName: approval.name })}</ItemTitle>
            {commandPreview && (
              <ItemDescription className="font-mono text-[0.6875rem] break-all">
                {commandPreview.cwd} · {commandPreview.shell}
              </ItemDescription>
            )}
          </ItemContent>
          <ItemActions className="ms-auto flex-wrap">
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer(false)}>{t("tools:deny")}</Button>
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
              <Button size="sm" variant="outline" disabled={disabled} onClick={onAllowAuto}>{t("tools:allowAndAuto")}</Button>
            )}
            <Button size="sm" disabled={disabled} onClick={() => onAnswer(true)}>{t("tools:allowOnce")}</Button>
          </ItemActions>
        </div>
        {commandPreview && (
          <CodeBlock size="sm">
            <CodeBlockContent wrap className="max-h-32">{commandPreview.command}</CodeBlockContent>
          </CodeBlock>
        )}
      </Item>
    </section>
  );
}
