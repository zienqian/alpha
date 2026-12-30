import { useRenderer } from "@opentui/react";
import { useMemo, useSyncExternalStore } from "react";
import type { StyledText } from "@opentui/core";
import { shimmerFrame, shimmerGlyphs, shimmerTiming } from "../shimmer";
import { useMotion } from "../motion";
import { colors } from "../theme";

export function ShimmerText(props: { text: string; animated: boolean; color?: string }) {
  const renderer = useRenderer();
  // Native rendering handles color quantization. Missing RGB detection must not disable ANSI-256 shimmer.
  const noColor = process.env.NO_COLOR !== undefined;
  const animated = useMotion(props.animated && !noColor);
  const { text } = props;
  const { widthMethod } = renderer;
  const shimmerStore = useMemo(() => {
    let content: string | StyledText = text;
    return {
      getSnapshot: () => content,
      subscribe(notify: () => void) {
        content = text;
        if (!animated || !text) return () => undefined;
        const layout = shimmerGlyphs(text, widthMethod);
        const started = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = () => {
          const elapsed = performance.now() - started;
          const phase = (elapsed - shimmerTiming.delay) % shimmerTiming.period;
          if (elapsed < shimmerTiming.delay) timer = setTimeout(tick, shimmerTiming.delay - elapsed);
          else if (phase < shimmerTiming.sweep) {
            content = shimmerFrame(layout, elapsed);
            notify();
            timer = setTimeout(tick, 40);
          } else {
            content = text;
            notify();
            timer = setTimeout(tick, shimmerTiming.period - phase);
          }
        };
        timer = setTimeout(tick, shimmerTiming.delay);
        return () => {
          clearTimeout(timer);
          content = text;
        };
      },
    };
  }, [text, animated, widthMethod]);
  const content = useSyncExternalStore(shimmerStore.subscribe, shimmerStore.getSnapshot);
  return <text id="activity-label" content={content} fg={props.color ?? colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none" />;
}
