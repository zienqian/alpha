---
name: intelligent-ui
description: Author inline streaming Intelligent UI blocks (`iui` fenced blocks) for interactive charts, calculators, comparisons, option pickers, tables, and visual explainers inside AlphaCode replies.
user-invocable: false
---

# Intelligent UI (` ```iui `)

Write interactive, native-rendered interfaces directly inside your Markdown reply by placing **IUI markup** inside a fenced ```` ```iui ```` code block. AlphaCode streams and renders each ```` ```iui ```` block inline alongside your prose using native React + UI SDK controls, synced to the user's Light/Dark theme.

## When to use ```` ```iui ```` vs HTML preview

- **Use ```` ```iui ```` (preferred)**: data trends/comparisons (`<Chart>`), KPI summaries (`<Stat>`), interactive calculators/simulators (`<Slider>`, `<NumberInput>`), filterable/sortable tables (`<DataTable>`), tabbed walkthroughs (`<Tabs>`), option pickers (`<SegmentedControl>`), interactive SVG diagrams, or decision cards that hand a choice back to the conversation with `send(...)`.
- **Use plain Markdown**: short factual answers, simple code snippets, or single-paragraph explanations.
- **Use `ui` (`action: "preview"` then `action: "render"`) as escape hatch**: only when previewing a workspace `.html` file, or when you genuinely need raw `<canvas>`/WebGL/arbitrary custom JavaScript animations that IUI cannot express.

## Authoring Rules

1. **Always wrap IUI markup in a ```` ```iui ```` fence** inside your Markdown reply so prose, code blocks, and local file links remain intact around it.
2. **Put state first, answer second, controls beside what they change.** Declare `<state>` and `<derive>` at the top of the block.
3. **Never write raw JS scripts, `onclick="..."`, `<iframe>`, or `setCount(...)`.** Use `<state>`, `<derive>`, `bind:value={name}`, `on:click={...}`, and built-in actions (`send`, `copy`, `toast`, `reset`, `open`).
4. **Never write JSX tags inside `{...}` expressions** (no `{cond ? <badge>A</badge> : null}`). Use `{#if cond}...{:else}...{/if}` and `{#each items as item (item.id)}...{/each}`.
5. **Nest UI SDK parts properly.** Call `ui({ action: "docs", name: "Tabs" })` (or `Select`, `Accordion`, `Dialog`, `Switch`, `Checkbox`) whenever you are unsure of its sub-parts or props.
6. **Verify complex blocks in <5ms with `ui({ action: "check", markup })`** if you write non-trivial expressions, loops, or multi-part UI SDK widgets.
7. **Hand decisions back with `send(...)`**: when the user clicks a primary decision button, call `send("Clear summary of the user's choice", { ...state })` so the next turn starts cleanly.
8. **Use design tokens, not hardcoded colors**: use semantic color props (`color="muted"`, `color="success"`, `color="warning"`, `color="danger"`, `color="accent"`) and CSS vars (`var(--iui-color-accent)`, `var(--iui-color-border)`, `var(--iui-color-surface)`, `var(--iui-color-muted)`). Never use emoji as UI icons — use `<icon name="lucide-name" />`.
9. **Keep prose concise**: do not repeat numbers or options already visible inside the ```` ```iui ```` block.

## Syntax Quick Reference

| Syntax | Purpose |
| :--- | :--- |
| `<state x={10} mode="fast" />` | Declare reactive local state (add `persist` to survive reloads) |
| `<derive total={x * 2} />` | Computed values (read-only; never assign to a derived name) |
| `{expr}` | Interpolate value (`round`, `ceil`, `floor`, `min`, `max`, `sumBy`, `avgBy`, `range`, `last`, `currency`, `percent`, `num`, `signed`) |
| `bind:value={x}` / `bind:checked={flag}` | Two-way bind UI SDK controls to state |
| `on:click={x += 1; toast("Updated")}` | Mutate state or trigger actions (`send`, `copy`, `toast`, `reset`, `open`) |
| `{#if a}...{:else if b}...{:else}...{/if}` | Conditional rendering |
| `{#each list as item, i (item.id)}...{/each}` | List rendering with stable key |
| `<style> .box { ... } </style>` | Scoped CSS for this block only (supports `@container iui (width < 560px)`) |
| `<define name="RowItem" props="item">...</define>` | Reusable local component within the block |

## Core Primitives & Presets

- **Layout**: `<card padding={4} gap={3}>`, `<box gap={2}>`, `<row gap={3} align="center" wrap>`, `<grid columns={2} gap={3}>`, `<grid-item span={2}>`, `<spacer />`, `<divider />`
- **Typography & visuals**: `<title level={3}>`, `<text size="sm" color="muted" weight="medium" tabular>`, `<badge color="success">`, `<icon name="check" />`, inline `<svg>` with reactive attributes
- **Presets**:
  - `<Chart type="bar" | "line" | "area" | "donut" data={rows} x="key" y="val" | y={["a","b"]} height={200} legend aria-label="..." />`
  - `<Stat label="Revenue" value={42000} format="currency" delta={0.12} caption="vs last month" />`
  - `<Number value={val} format="currency" | "percent" | "compact" digits={1} />`
  - `<DataTable data={rows} columns={[{ key: "name", label: "Name" }]} />`
  - `<CodeBlock code={snippet} language="ts" />`
- **UI SDK Controls** (use `ui({ action: "docs", name })` for full list of 55 controls):
  - `<Button variant="solid" | "outline" | "ghost" on:click={...}>`
  - `<Slider min={0} max={100} step={5} bind:value={v}><SliderControl><SliderTrack><SliderIndicator /><SliderThumb aria-label="..." /></SliderTrack></SliderControl></Slider>`
  - `<SegmentedControl aria-label="..." bind:value={mode}><SegmentedControlIndicator /><SegmentedControlItem value="a">A</SegmentedControlItem></SegmentedControl>`
  - `<Tabs bind:value={tab}><TabsList><TabsTab value="a">A</TabsTab></TabsList><TabsPanel value="a">...</TabsPanel></Tabs>`

## Verified Examples

### 1. Interactive Calculator / Simulator

```iui
<state qps={5000} hitRate={85} />
<derive
  originQps={round(qps * (100 - hitRate) / 100)}
  cacheQps={round(qps * hitRate / 100)}
  p99Ms={round(4 + (100 - hitRate) * 0.8)}
  split={[
    { bucket: "Cache hit", qps: cacheQps },
    { bucket: "Origin DB", qps: originQps }
  ]}
/>

<card padding={4} gap={4}>
  <row align="end" gap={3} wrap>
    <box gap={0}>
      <text size="sm" color="muted">Estimated origin load</text>
      <text size="3xl" weight="bold" tabular>{num(originQps)} req/s</text>
    </box>
    <spacer />
    <badge color={p99Ms <= 20 ? "success" : "warning"}>P99 {p99Ms} ms</badge>
  </row>

  <grid columns={2} gap={4}>
    <Slider min={500} max={20000} step={500} bind:value={qps}>
      <row><text size="sm" color="muted">Peak QPS</text><spacer /><text size="sm" tabular weight="medium">{num(qps)}</text></row>
      <SliderControl><SliderTrack><SliderIndicator /><SliderThumb aria-label="Peak QPS" /></SliderTrack></SliderControl>
    </Slider>
    <Slider min={50} max={99} step={1} bind:value={hitRate}>
      <row><text size="sm" color="muted">Cache hit rate</text><spacer /><text size="sm" tabular weight="medium">{hitRate}%</text></row>
      <SliderControl><SliderTrack><SliderIndicator /><SliderThumb aria-label="Cache hit rate" /></SliderTrack></SliderControl>
    </Slider>
  </grid>

  <Chart type="bar" data={split} x="bucket" y="qps" height={170} aria-label="Cache hit vs origin DB QPS" />

  <row gap={2} wrap>
    <Button variant="solid" on:click={send("Generate Redis cluster sizing for " + qps + " QPS at " + hitRate + "% hit rate", { qps, hitRate, originQps })}>
      Generate sizing config
    </Button>
    <Button on:click={reset()}>Reset</Button>
  </row>
</card>
```

### 2. Trend & Metrics Comparison

```iui
<state series={[
  { sprint: "S1", latency: 142, errors: 12 },
  { sprint: "S2", latency: 118, errors: 8 },
  { sprint: "S3", latency: 96, errors: 5 },
  { sprint: "S4", latency: 74, errors: 2 }
]} />
<derive
  latest={last(series)}
  totalErrors={sumBy(series, "errors")}
/>

<card padding={4} gap={4}>
  <grid columns={3} gap={3}>
    <Stat label="Latest P95" value={latest.latency} unit="ms" delta={-0.23} caption="vs S3" />
    <Stat label="Sprint errors" value={latest.errors} delta={-0.6} caption="vs S3" />
    <Stat label="4-sprint total" value={totalErrors} caption="errors logged" />
  </grid>
  <Chart type="area" data={series} x="sprint" y="latency" unit="ms" height={190} aria-label="P95 latency across sprints" />
</card>
```

### 3. Decision / Option Picker with Handback

```iui
<state plan="hybrid" />
<derive
  summary={plan == "hybrid" ? "Native streaming UI with sandboxed HTML escape hatch" : "Sandboxed HTML widgets only"}
/>

<card padding={4} gap={3}>
  <title level={3}>Choose architecture direction</title>
  <SegmentedControl aria-label="Architecture direction" bind:value={plan}>
    <SegmentedControlIndicator />
    <SegmentedControlItem value="hybrid">Hybrid IUI</SegmentedControlItem>
    <SegmentedControlItem value="sandbox">HTML Sandbox</SegmentedControlItem>
  </SegmentedControl>
  <text size="sm" color="muted">{summary}</text>
  <row gap={2}>
    <Button variant="solid" on:click={send("Proceed with the " + plan + " architecture", { plan })}>
      Proceed with selection
    </Button>
  </row>
</card>
```
