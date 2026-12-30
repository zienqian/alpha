import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import type { ModelActivity } from "./api";

export function SessionRetry({ retry, disabled, onCancel }: {
  retry: NonNullable<ModelActivity["retry"]>;
  disabled: boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((retry.nextAttemptAt - now) / 1000));
  return (
    <div
      data-slot="session-retry"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border bg-surface-sunken px-3 py-2.5 text-[0.8125rem] leading-[1.45] dark:bg-card"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <LoaderCircle
          className="mt-[0.1875rem] size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p role="status" className="font-medium text-foreground">
            {t("sessions:modelRetry", { attempt: retry.attempt, max: retry.maxAttempts })}
          </p>
          <p className="text-xs leading-[1.45] text-muted-foreground tabular-nums" aria-live="off">
            {seconds > 0
              ? t("sessions:modelRetryWait", { seconds })
              : t("sessions:modelRetryConnecting")}
          </p>
        </div>
      </div>
      <Button size="sm" variant="outline" disabled={disabled} onClick={onCancel}>
        {t("sessions:stopRetry")}
      </Button>
    </div>
  );
}
