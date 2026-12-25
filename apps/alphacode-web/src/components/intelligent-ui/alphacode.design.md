---
name: AlphaCode
colors:
  light:
    background: "#ffffff"
    surface: "#ffffff"
    foreground: "#0a0a0a"
    muted: "#f6f6f6"
    muted-foreground: "#636363"
    border: "#e8e8e8"
    primary: "#171717"
    on-primary: "#fafafa"
    accent: "#2563eb"
    on-accent: "#ffffff"
    success: "#15803d"
    on-success: "#ffffff"
    warning: "#b45309"
    on-warning: "#ffffff"
    danger: "#dc2626"
    on-danger: "#ffffff"
    info: "#0284c7"
    on-info: "#ffffff"
    chart-1: "#7c6fe6"
    chart-2: "#18181b"
    chart-3: "#0f9d76"
    chart-4: "#d97706"
    chart-5: "#0284c7"
    chart-6: "#e11d48"
  dark:
    background: "#121212"
    surface: "#181818"
    foreground: "#f4f4f5"
    muted: "#222222"
    muted-foreground: "#a1a1aa"
    border: "#2c2c2c"
    primary: "#ededed"
    on-primary: "#171717"
    accent: "#60a5fa"
    on-accent: "#0b1220"
    success: "#34d399"
    on-success: "#052e16"
    warning: "#fbbf24"
    on-warning: "#2e1a02"
    danger: "#f87171"
    on-danger: "#2c0707"
    info: "#38bdf8"
    on-info: "#082f49"
    chart-1: "#9589ff"
    chart-2: "#e4e4e7"
    chart-3: "#34d399"
    chart-4: "#fbbf24"
    chart-5: "#38bdf8"
    chart-6: "#fb7185"
typography:
  headline-md:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.015em"
  body-md:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.55
  mono:
    fontFamily: 'ui-monospace, "SFMono-Regular", "Cascadia Mono", "Cascadia Code", Menlo, Monaco, Consolas, monospace'
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: 6px
  md: 8px
  lg: 10px
spacing:
  unit: 4px
motion:
  surface-enter:
    duration: 200ms
    timingFunction: "cubic-bezier(0.16, 1, 0.3, 1)"
  emphasis:
    duration: 360ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
---

## AlphaCode Design Principles

- Restrained neutral surfaces with crisp hairline borders and high text contrast.
- Reserve accent color for the single primary action or key emphasis; reserve semantic colors strictly for status.
- Prefer compact, scannable layouts that fit comfortably inside a 728px desktop column and stack cleanly on narrow viewports.
