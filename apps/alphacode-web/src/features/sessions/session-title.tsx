import { useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useTranslation } from "@/i18n/react";

export function SessionTitle({ title, pending }: { title: string; pending: boolean }) {
  const { t } = useTranslation();
  const pendingEpochRef = useRef({ pending, epoch: 0 });
  if (pendingEpochRef.current.pending !== pending) {
    pendingEpochRef.current = {
      pending,
      epoch: pendingEpochRef.current.epoch + (pending ? 1 : 0),
    };
  }
  const pendingEpoch = pendingEpochRef.current.epoch;
  const [expiredEpoch, setExpiredEpoch] = useState<number | null>(null);
  const expired = pending && expiredEpoch === pendingEpoch;
  useEffect(() => {
    if (!pending) return;
    // A disconnected client may keep an old pending snapshot. Reveal its
    // usable fallback title instead of leaving a skeleton on screen forever.
    const timer = setTimeout(() => setExpiredEpoch(pendingEpoch), 8_000);
    return () => clearTimeout(timer);
  }, [pending, pendingEpoch]);
  if (!pending || expired) return <span className="min-w-0 flex-1 truncate text-left">{title.trim() || t("sessions:new")}</span>;
  return <span className="min-w-0 flex-1" aria-busy="true">
    <span role="status" className="sr-only">{t("sessions:generatingTitle")}</span>
    <Skeleton aria-hidden="true" className="h-3 w-28 max-w-full rounded-sm bg-sidebar-foreground/10 motion-reduce:animate-none" />
  </span>;
}
