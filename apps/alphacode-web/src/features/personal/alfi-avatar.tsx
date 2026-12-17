import { useId } from "react";
import { useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import { cn } from "@/lib/utils";

export function AlfiAvatar({ className, active = false }: { className?: string; active?: boolean }) {
  const gradientId = useId();
  const reducedMotion = useReducedMotion();

  return (
    <div className="relative flex items-center justify-center">
      {active && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-[-4px] rounded-full bg-foreground/10 blur-md motion-safe:animate-pulse"
        />
      )}
      <m.div
        animate={active && !reducedMotion ? { y: [0, -2, 0], scale: [1, 1.03, 1] } : { y: 0, scale: 1 }}
        transition={active && !reducedMotion
          ? { duration: 2.2, repeat: Infinity, ease: "easeInOut" }
          : { duration: 0.2, ease: "easeOut" }}
        className="relative"
      >
        <svg width={44} height={40} viewBox="0 0 48 44" fill="none" aria-hidden="true" className={cn("drop-shadow-[0_2px_6px_rgba(0,0,0,0.06)]", className)}>
          <defs>
            <radialGradient id={gradientId} cx="38%" cy="28%" r="70%">
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="68%" stopColor="#F2F2F2" />
              <stop offset="100%" stopColor="#E4E4E4" />
            </radialGradient>
          </defs>
          <path
            d="M12 16C12 9.5 16 6 19.5 11.5C22.2 10.5 25.8 10.5 28.5 11.5C32 6 36 9.5 36 16C39.5 19 41 23 40 27.5C38.8 33 32.5 36.5 24 36.5C15.5 36.5 9.2 33 8 27.5C7 23 8.5 19 12 16Z"
            fill={`url(#${gradientId})`}
            stroke="rgba(0,0,0,0.08)"
            strokeWidth="1"
          />
          <ellipse cx="20.2" cy="21.5" rx="1.8" ry="2.2" fill="#171717" />
          <ellipse cx="27.8" cy="21.5" rx="1.8" ry="2.2" fill="#171717" />
          <path d="M22.4 25.4C23.3 26.4 24.7 26.4 25.6 25.4" stroke="#171717" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M16.5 33.8C20.5 35.4 27.5 35.4 31.5 33.8" stroke="#262626" strokeWidth="2.8" strokeLinecap="round" />
        </svg>
      </m.div>
    </div>
  );
}

export function AlfiMiniIcon({ className }: { className?: string }) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <circle cx="12" cy="12" r="8.75" fill="currentColor" fillOpacity="0.1" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9.6" cy="11.2" r="1.2" fill="currentColor" />
      <circle cx="14.4" cy="11.2" r="1.2" fill="currentColor" />
      <path d="M9.6 15.2C11 16.1 13 16.1 14.4 15.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
