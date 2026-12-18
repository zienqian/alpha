import * as React from "react"

const loadHighlighter = (language: string) =>
  import("@/lib/highlighter").then((module) => module.loadHighlighter(language))

export function useHighlightedCode(value: string, language: string) {
  // A trailing newline would render as an extra empty line.
  const code = value.endsWith("\n") ? value.slice(0, -1) : value
  const [loaded, setLoaded] = React.useState<{
    language: string
    highlighter: Awaited<ReturnType<typeof loadHighlighter>>
  } | null>(null)
  const highlighter = loaded?.language === language ? loaded.highlighter : null

  React.useEffect(() => {
    let cancelled = false

    loadHighlighter(language)
      .then((next) => {
        if (!cancelled) {
          setLoaded({ language, highlighter: next })
        }
      })
      .catch(() => {
        // Preserve readable plain code if a lazy grammar chunk cannot load.
      })

    return () => {
      cancelled = true
    }
  }, [language])

  // The complete lines, highlighted. While the code streams, only the new
  // lines are tokenized, starting from the grammar state of the last one.
  const [done, setDone] = React.useState<{
    highlighter: typeof highlighter
    text: string
    lines: React.ReactNode[]
    state?: Parameters<NonNullable<typeof highlighter>["highlight"]>[1]
  }>({ highlighter: null, text: "", lines: [] })

  let next = done

  if (next.highlighter !== highlighter || !code.startsWith(next.text)) {
    next = { highlighter, text: "", lines: [] }
  }

  const end = code.lastIndexOf("\n") + 1

  let highlightFailed = false

  if (highlighter && end > next.text.length) {
    try {
      const result = highlighter.highlight(
        code.slice(next.text.length, end - 1),
        next.state
      )

      next = {
        highlighter,
        text: code.slice(0, end),
        lines: [...next.lines, ...result.lines],
        state: result.state,
      }
    } catch {
      highlightFailed = true
    }
  }

  if (next !== done) {
    setDone(next)
  }

  // The last line is still being written, so it is tokenized on every render.
  const tail = code.slice(end)

  return React.useMemo(() => {
    if (!highlighter || highlightFailed) {
      return code.split("\n")
    }

    try {
      return [...next.lines, highlighter.highlight(tail, next.state).lines[0]]
    } catch {
      return code.split("\n")
    }
  }, [code, highlightFailed, highlighter, next, tail])
}
