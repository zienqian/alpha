// shadcn/ui Radix Rhea registry: https://ui.shadcn.com/r/styles/radix-rhea/trace.json
// Calibrated to workspace Lucide icons, compact density and logical properties.
import type { ComponentProps, ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

export function Trace({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="trace"
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      {...props}
    />
  );
}

export type TraceStatus = "running" | "error" | "pending" | "warning";

export function TraceLine({ className, status, ...props }: ComponentProps<"span"> & { status?: TraceStatus }) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        "flex w-fit max-w-full min-w-0 items-center gap-1.5 text-[0.8125rem] leading-[1.4] text-muted-foreground/85 transition-colors duration-150 ease-out in-[a,button]:cursor-pointer in-[a:hover,button:hover]:text-foreground data-[status=error]:text-status-danger data-[status=error]:in-[a:hover,button:hover]:text-status-danger data-[status=warning]:text-status-warning data-[status=warning]:in-[a:hover,button:hover]:text-status-warning data-[status=pending]:opacity-60 data-[status=running]:*:data-[slot=trace-title]:shimmer",
        className,
      )}
      {...props}
    />
  );
}

export function TraceIcon({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-icon"
      aria-hidden="true"
      className={cn(
        "flex size-icon shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-icon [[data-slot=trace-title]~&]:-ms-1",
        className,
      )}
      {...props}
    />
  );
}

export function TraceTitle({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-title"
      className={cn("min-w-0 truncate tabular-nums motion-reduce:shimmer-none", className)}
      {...props}
    />
  );
}

export function TraceDescription({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-description"
      className={cn("shrink-0 text-[0.8125rem] leading-[1.4] text-muted-foreground/65 tabular-nums", className)}
      {...props}
    />
  );
}

export function TraceCollapsible({ className, ...props }: Omit<ComponentProps<typeof Collapsible>, "asChild" | "open"> & (
  { open?: undefined } | { open: boolean; onOpenChange: NonNullable<ComponentProps<typeof Collapsible>["onOpenChange"]> }
)) {
  return <Collapsible data-slot="trace-collapsible" className={cn("flex w-full min-w-0 flex-col", className)} {...props} />;
}

export function TraceCollapsibleTrigger({
  className,
  children,
  accessory,
  trailing,
  divider = false,
  ...props
}: Omit<ComponentProps<typeof CollapsibleTrigger>, "asChild"> & {
  accessory?: ReactNode;
  trailing?: ReactNode;
  divider?: boolean;
}) {
  if (accessory) {
    return (
      <div
        data-slot="turn-process-header"
        data-divider={divider ? "true" : undefined}
        className={cn(
          "group/trace-collapsible-trigger flex min-h-7 w-full items-center justify-between gap-3 pt-0.5",
          divider ? "border-b border-separator pb-2" : "pb-1",
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CollapsibleTrigger
            data-slot="trace-collapsible-trigger"
            data-divider={divider ? "true" : undefined}
            className={cn(
              "group/trace-trigger -ms-2 inline-flex min-h-7 min-w-0 cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-start text-muted-foreground transition-colors duration-150 ease-out outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 has-[[data-status=error]]:text-status-danger has-[[data-status=warning]]:text-status-warning",
              className,
            )}
            {...props}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              {children}
              <ChevronRight
                aria-hidden="true"
                className="size-3.5 shrink-0 stroke-[1.75] text-muted-foreground/70 transition-[transform,color] duration-150 ease-out group-hover/trace-trigger:text-foreground group-aria-expanded/trace-trigger:rotate-90 rtl:-scale-x-100"
              />
            </span>
          </CollapsibleTrigger>
          {accessory}
        </div>
        {trailing}
      </div>
    );
  }
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      data-divider={divider ? "true" : undefined}
      className={cn(
        "group/trace-collapsible-trigger min-h-6 min-w-0 cursor-pointer rounded-sm text-start transition-colors duration-150 ease-out outline-none focus-visible:ring-2 focus-visible:ring-ring/45 has-[[data-status=error]]:text-status-danger has-[[data-status=warning]]:text-status-warning",
        divider
          ? "flex w-full items-center justify-between gap-3 rounded-none border-b border-separator pb-2 pt-0.5 text-foreground/80 hover:text-foreground"
          : "inline-flex w-fit max-w-full items-center gap-1 py-0.5 text-muted-foreground/80 hover:text-foreground",
        className,
      )}
      {...props}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {children}
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 stroke-[1.75] text-muted-foreground/70 transition-[transform,color] duration-150 ease-out group-hover/trace-collapsible-trigger:text-foreground group-aria-expanded/trace-collapsible-trigger:rotate-90 rtl:-scale-x-100"
        />
      </span>
      {trailing}
    </CollapsibleTrigger>
  );
}

export function TraceCollapsibleContent({ className, children, ...props }: Omit<ComponentProps<typeof CollapsibleContent>, "asChild">) {
  return (
    <CollapsibleContent
      data-slot="trace-collapsible-content"
      className="min-w-0"
      {...props}
    >
      <div
        data-slot="trace-collapsible-content-inner"
        className={cn(
          "mt-2 mb-1 ms-1 min-w-0 border-s border-border/70 pe-1 ps-3.5 text-xs leading-[1.5] wrap-break-word text-muted-foreground",
          className,
        )}
      >
        {children}
      </div>
    </CollapsibleContent>
  );
}
