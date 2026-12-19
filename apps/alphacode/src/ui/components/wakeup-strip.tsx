import { useEffect, useState } from "react";
import type { SessionBackgroundTaskView, SessionLoopView } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { useTranslation } from "../../i18n/react";

function formatClock(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function WakeupStrip(props: {
  backgroundTasks?: readonly SessionBackgroundTaskView[];
  loops?: readonly SessionLoopView[];
  awaitingWakeup?: boolean;
}) {
  const { t } = useTranslation();
  const runningTasks = (props.backgroundTasks ?? []).filter(item => item.status === "running");
  const loops = props.loops ?? [];
  const hasTicking = runningTasks.length > 0 || loops.some(item => item.status === "scheduled");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!hasTicking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasTicking]);

  if (runningTasks.length === 0 && loops.length === 0) return null;

  const nonDaemon = runningTasks.filter(item => !item.isDaemon);
  const daemons = runningTasks.filter(item => item.isDaemon);
  const activeLoop = loops.find(item => item.status === "scheduled");

  const parts: string[] = [];
  if (nonDaemon.length > 0) {
    parts.push(t("chat:wakeup.runningTasks", { count: nonDaemon.length }));
  }
  if (activeLoop) {
    const countdown = formatClock(Math.max(0, activeLoop.nextFireAt - now));
    parts.push(t("chat:wakeup.nextWakeup", { time: countdown }));
  } else if (loops.length > 0) {
    parts.push(t("chat:wakeup.pausedLoops", { count: loops.length }));
  }
  if (daemons.length > 0) {
    parts.push(t("chat:wakeup.runningDaemons", { count: daemons.length }));
  }

  return (
    <box id="wakeup-strip" flexDirection="column" flexShrink={0} paddingX={1}>
      <text fg={props.awaitingWakeup ? colors.warning : colors.muted} height={1} truncate wrapMode="none">
        {props.awaitingWakeup ? "◌ " : "• "}
        {parts.join(" · ")}
        {props.awaitingWakeup ? ` · ${t("chat:wakeup.autoResumeHint")}` : ""}
      </text>
    </box>
  );
}
