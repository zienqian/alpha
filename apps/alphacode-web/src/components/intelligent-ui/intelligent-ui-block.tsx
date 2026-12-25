import { lazy, memo, Suspense } from "react";
import { ErrorBoundary } from "@/components/error-boundary";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const LazyIntelligentUiRenderer = lazy(() =>
  import("./intelligent-ui-renderer").then(module => ({ default: module.IntelligentUiRenderer })),
);

function IntelligentUiLoading({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn("my-2.5 space-y-2.5 rounded-xl border border-border/60 bg-card/50 p-4", className)}
    >
      <Skeleton className="h-4 w-1/3 rounded-md" />
      <Skeleton className="h-24 w-full rounded-lg" />
      <div className="flex gap-2">
        <Skeleton className="h-7 w-24 rounded-md" />
        <Skeleton className="h-7 w-20 rounded-md" />
      </div>
    </div>
  );
}

export interface IntelligentUiBlockProps {
  readonly content: string;
  readonly streaming?: boolean;
  readonly blockIndex: number;
  readonly className?: string;
}

export const IntelligentUiBlock = memo(function IntelligentUiBlock({
  content,
  streaming = false,
  blockIndex,
  className,
}: IntelligentUiBlockProps) {
  return (
    <ErrorBoundary variant="panel" scope={`intelligent-ui:${blockIndex}`} resetKeys={[content]}>
      <Suspense fallback={<IntelligentUiLoading className={className} />}>
        <LazyIntelligentUiRenderer
          content={content}
          streaming={streaming}
          blockIndex={blockIndex}
          className={className}
        />
      </Suspense>
    </ErrorBoundary>
  );
});
