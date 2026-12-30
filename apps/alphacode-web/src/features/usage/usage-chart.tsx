import { useId, useMemo, useState } from "react";
import { useTranslation } from "@/i18n/react";
import type { UsageProviderBreakdown, UsageTimeBucket } from "./api";
import { formatBucketShortDate, formatCompactTokens, formatUsageUsd } from "./api";

export interface ProviderSeriesColor {
  readonly stroke: string;
  readonly fill: string;
  readonly dotClass: string;
}

const DEFAULT_COLOR: ProviderSeriesColor = {
  stroke: "var(--usage-series-1, #7c6fe6)",
  fill: "var(--usage-series-1, #7c6fe6)",
  dotClass: "bg-[#7c6fe6] dark:bg-[#9589ff]",
};

const SERIES_PALETTE: readonly ProviderSeriesColor[] = [
  DEFAULT_COLOR,
  { stroke: "var(--usage-series-2, currentColor)", fill: "var(--usage-series-2, currentColor)", dotClass: "bg-foreground" },
  { stroke: "var(--usage-series-3, #0f9d76)", fill: "var(--usage-series-3, #0f9d76)", dotClass: "bg-[#0f9d76] dark:bg-[#34d399]" },
  { stroke: "var(--usage-series-4, #d97706)", fill: "var(--usage-series-4, #d97706)", dotClass: "bg-[#d97706] dark:bg-[#fbbf24]" },
  { stroke: "var(--usage-series-5, #0284c7)", fill: "var(--usage-series-5, #0284c7)", dotClass: "bg-[#0284c7] dark:bg-[#38bdf8]" },
  { stroke: "var(--usage-series-6, #e11d48)", fill: "var(--usage-series-6, #e11d48)", dotClass: "bg-[#e11d48] dark:bg-[#fb7185]" },
];

export function getProviderSeriesColor(index: number): ProviderSeriesColor {
  return SERIES_PALETTE[index % SERIES_PALETTE.length] ?? DEFAULT_COLOR;
}

function niceUpperBound(rawMax: number, mode: "cost" | "tokens"): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return mode === "cost" ? 1 : 1000;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const normalized = rawMax / magnitude;
  let niceFactor: number;
  if (normalized <= 1.2) niceFactor = 1.2;
  else if (normalized <= 1.5) niceFactor = 1.5;
  else if (normalized <= 2) niceFactor = 2;
  else if (normalized <= 3) niceFactor = 3;
  else if (normalized <= 4.5) niceFactor = 4.5;
  else if (normalized <= 6) niceFactor = 6;
  else if (normalized <= 7.5) niceFactor = 7.5;
  else niceFactor = 10;
  return niceFactor * magnitude;
}

/**
 * Generates a monotone cubic Bezier SVG path clamped to [0, yZero] so
 * non-negative usage peaks never overshoot below zero.
 */
function buildMonotonePath(points: readonly { x: number; y: number }[], yZero: number): string {
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) {
    return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  }

  const n = points.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    if (!p0 || !p1) continue;
    const d = p1.x - p0.x;
    dx.push(d);
    slope.push(d === 0 ? 0 : (p1.y - p0.y) / d);
  }

  const m: number[] = new Array<number>(n).fill(0);
  m[0] = slope[0] ?? 0;
  m[n - 1] = slope[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i++) {
    const prev = slope[i - 1] ?? 0;
    const next = slope[i] ?? 0;
    if (prev * next <= 0) {
      m[i] = 0;
    } else {
      m[i] = (prev + next) / 2;
    }
  }

  // Fritsch-Carlson monotonicity clamp
  for (let i = 0; i < n - 1; i++) {
    const s = slope[i] ?? 0;
    if (Math.abs(s) < 1e-9) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = (m[i] ?? 0) / s;
      const b = (m[i + 1] ?? 0) / s;
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * s;
        m[i + 1] = t * b * s;
      }
    }
  }

  let d = `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const h = dx[i] ?? 0;
    if (!p0 || !p1) continue;
    const c1x = p0.x + h / 3;
    const c1y = Math.min(yZero, p0.y + ((m[i] ?? 0) * h) / 3);
    const c2x = p1.x - h / 3;
    const c2y = Math.min(yZero, p1.y - ((m[i + 1] ?? 0) * h) / 3);
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return d;
}

export function UsageAreaChart({
  series,
  providers,
  mode,
  bucketKind,
  language,
  ariaLabel,
  totalLabel,
}: {
  series: readonly UsageTimeBucket[];
  providers: readonly UsageProviderBreakdown[];
  mode: "cost" | "tokens";
  bucketKind: "hour" | "day";
  language: string;
  ariaLabel: string;
  totalLabel: string;
}) {
  const { t } = useTranslation();
  const uid = useId().replace(/:/g, "");
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const width = 580;
  const height = 216;
  const padLeft = 64;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 28;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;
  const yZero = padTop + plotHeight;

  const displayedProviders = useMemo(() => providers.slice(0, 6), [providers]);

  const { maxVal, providerPaths, xTickIndices, yTicks } = useMemo(() => {
    let rawMax = 0;
    for (const bucket of series) {
      if (displayedProviders.length === 0) {
        const val = mode === "cost" ? bucket.totalUsd : bucket.totalTokens;
        if (val > rawMax) rawMax = val;
      } else {
        for (const prov of displayedProviders) {
          const entry = bucket.byProvider[prov.id];
          const val = entry ? (mode === "cost" ? entry.usd : entry.tokens) : 0;
          if (val > rawMax) rawMax = val;
        }
      }
    }

    const upper = niceUpperBound(rawMax, mode);
    const count = series.length;
    const xFor = (idx: number) =>
      count <= 1 ? padLeft + plotWidth / 2 : padLeft + (idx / (count - 1)) * plotWidth;
    const yFor = (val: number) => yZero - Math.max(0, Math.min(1, val / upper)) * plotHeight;

    const paths = displayedProviders.map((prov, provIndex) => {
      const pts = series.map((bucket, idx) => {
        const entry = bucket.byProvider[prov.id];
        const val = entry ? (mode === "cost" ? entry.usd : entry.tokens) : 0;
        return { x: xFor(idx), y: yFor(val) };
      });
      const linePath = buildMonotonePath(pts, yZero);
      const firstPt = pts[0];
      const lastPt = pts[pts.length - 1];
      const areaPath = firstPt && lastPt
        ? `${linePath} L ${lastPt.x.toFixed(2)} ${yZero.toFixed(2)} L ${firstPt.x.toFixed(2)} ${yZero.toFixed(2)} Z`
        : "";
      return {
        provider: prov,
        color: getProviderSeriesColor(provIndex),
        linePath,
        areaPath,
        points: pts,
      };
    });

    const ticks = [0, upper / 3, (upper * 2) / 3, upper].map(v => ({
      value: v,
      y: yFor(v),
    }));

    const xTicks = count === 0
      ? []
      : count <= 3
        ? series.map((_, i) => i)
        : [0, Math.floor((count - 1) / 2), count - 1];

    return {
      maxVal: upper,
      providerPaths: paths,
      xTickIndices: xTicks,
      yTicks: ticks,
    };
  }, [series, displayedProviders, mode, plotWidth, plotHeight, yZero]);

  const hoveredBucket = hoveredIndex !== null ? series[hoveredIndex] : undefined;
  const hoveredX = hoveredIndex !== null && series.length > 1
    ? padLeft + (hoveredIndex / (series.length - 1)) * plotWidth
    : padLeft + plotWidth / 2;

  const formatYAxis = (value: number) => {
    if (value <= 0) return "0";
    if (mode === "cost") return formatUsageUsd(value, language);
    return formatCompactTokens(value);
  };

  const handlePointerMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (series.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = ((event.clientX - rect.left) / rect.width) * width;
    const clamped = Math.max(padLeft, Math.min(padLeft + plotWidth, relX));
    const ratio = series.length <= 1 ? 0 : (clamped - padLeft) / plotWidth;
    const index = Math.round(ratio * (series.length - 1));
    setHoveredIndex(Math.max(0, Math.min(series.length - 1, index)));
  };

  return (
    <div className="relative select-none">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[216px] w-full overflow-visible text-foreground"
        role="img"
        aria-label={ariaLabel}
        onMouseMove={handlePointerMove}
        onMouseLeave={() => setHoveredIndex(null)}
      >
        <defs>
          {providerPaths.map((item, idx) => (
            <linearGradient
              key={item.provider.id}
              id={`usage-grad-${uid}-${idx}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={item.color.fill} stopOpacity="0.22" />
              <stop offset="100%" stopColor={item.color.fill} stopOpacity="0.03" />
            </linearGradient>
          ))}
        </defs>

        {/* Horizontal grid lines + Y-axis labels */}
        {yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={padLeft}
              y1={tick.y}
              x2={width - padRight}
              y2={tick.y}
              stroke="currentColor"
              strokeOpacity={idx === 0 ? 0.16 : 0.08}
              strokeWidth={1}
            />
            <text
              x={padLeft - 8}
              y={tick.y + 3.5}
              textAnchor="end"
              className="fill-muted-foreground text-[10.5px] tabular-nums"
            >
              {formatYAxis(tick.value)}
            </text>
          </g>
        ))}

        {/* Provider area fills & strokes */}
        {providerPaths.map((item, idx) => (
          <g key={item.provider.id}>
            {item.areaPath && (
              <path
                d={item.areaPath}
                fill={`url(#usage-grad-${uid}-${idx})`}
              />
            )}
            {item.linePath && (
              <path
                d={item.linePath}
                fill="none"
                stroke={item.color.stroke}
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </g>
        ))}

        {/* Hover guideline & active points */}
        {hoveredIndex !== null && hoveredBucket && (
          <g>
            <line
              x1={hoveredX}
              y1={padTop}
              x2={hoveredX}
              y2={yZero}
              stroke="currentColor"
              strokeOpacity={0.22}
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            {providerPaths.map(item => {
              const pt = item.points[hoveredIndex];
              if (!pt || pt.y >= yZero - 0.5) return null;
              return (
                <circle
                  key={item.provider.id}
                  cx={pt.x}
                  cy={pt.y}
                  r={3.25}
                  fill="var(--popover)"
                  stroke={item.color.stroke}
                  strokeWidth={2}
                />
              );
            })}
          </g>
        )}

        {/* X-axis tick labels */}
        {xTickIndices.map(idx => {
          const bucket = series[idx];
          if (!bucket) return null;
          const x = series.length <= 1
            ? padLeft + plotWidth / 2
            : padLeft + (idx / (series.length - 1)) * plotWidth;
          const anchor = idx === 0 ? "start" : idx === series.length - 1 ? "end" : "middle";
          return (
            <text
              key={bucket.key}
              x={x}
              y={height - 6}
              textAnchor={anchor}
              className="fill-muted-foreground text-[10.5px] tabular-nums"
            >
              {formatBucketShortDate(bucket.startMs, bucketKind, language)}
            </text>
          );
        })}
      </svg>

      {/* Interactive hover tooltip */}
      {hoveredIndex !== null && hoveredBucket && maxVal > 0 && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-[164px] rounded-xl border border-border bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-sm"
          style={{
            left: hoveredX > width * 0.62 ? undefined : `${Math.min(72, (hoveredX / width) * 100 + 2)}%`,
            right: hoveredX > width * 0.62 ? `${Math.min(72, ((width - hoveredX) / width) * 100 + 2)}%` : undefined,
          }}
        >
          <div className="mb-1.5 flex items-center justify-between gap-3 border-b border-separator pb-1 font-medium text-foreground">
            <span>{formatBucketShortDate(hoveredBucket.startMs, bucketKind, language)}</span>
            <span className="font-mono tabular-nums">
              {mode === "cost"
                ? formatUsageUsd(hoveredBucket.totalUsd, language)
                : formatCompactTokens(hoveredBucket.totalTokens)}
            </span>
          </div>
          <div className="space-y-1">
            {displayedProviders.map((prov, idx) => {
              const entry = hoveredBucket.byProvider[prov.id];
              const val = entry ? (mode === "cost" ? entry.usd : entry.tokens) : 0;
              if (val <= 0) return null;
              const color = getProviderSeriesColor(idx);
              return (
                <div key={prov.id} className="flex items-center justify-between gap-3 text-[11px]">
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <span className={`size-2 shrink-0 rounded-full ${color.dotClass}`} aria-hidden="true" />
                    <span className="truncate">{prov.name}</span>
                  </span>
                  <span className="font-mono text-foreground tabular-nums">
                    {mode === "cost" ? formatUsageUsd(val, language) : formatCompactTokens(val)}
                  </span>
                </div>
              );
            })}
            {hoveredBucket.totalTokens === 0 && (
              <div className="text-[11px] text-muted-foreground">
                {t("workspace:usage.zeroTotal", { label: totalLabel })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
