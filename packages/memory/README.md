# @alpha/memory

Minimal Claude Code style local-first persistent auto-memory for Alpha ADK.

- `@alpha/memory`: Pure core contracts, YAML frontmatter + 200-line `MEMORY.md` pointer index compaction, secret sanitizer, zero-tool ADK plugin (`createMemoryPlugin` injecting frozen `<auto_memory>` paths & index so agents read/edit memory with native file tools), background auto-extractor (`runAutoExtract`), and 4-phase Auto-Dream consolidator (`runAutoDream`).
- `@alpha/memory/fs`: Plain Markdown filesystem store under `~/.alphacode/memory/{user,projects/<id>,bots/<id>}/` (`MEMORY.md` + `<slug>.md` + `.dream.json` / `.dream.lock` state).
