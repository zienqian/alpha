import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface PromptHistoryStore {
  readonly entries: readonly string[];
  load(): Promise<readonly string[]>;
  push(text: string): void;
  flush(): Promise<void>;
}

export function createPromptHistory(filePath?: string, maxEntries = 500): PromptHistoryStore {
  let items: string[] = [];
  let loaded = false;
  let writeChain: Promise<void> = Promise.resolve();

  function enqueueWrite(task: () => Promise<void>): void {
    if (!filePath) return;
    writeChain = writeChain.then(task).catch(() => {
      // History persistence must never break interactive sessions.
    });
  }

  async function persistFull(snapshot: readonly string[]): Promise<void> {
    if (!filePath) return;
    await mkdir(dirname(filePath), { recursive: true });
    const content = snapshot.map(text => JSON.stringify({ text, ts: Date.now() })).join("\n") + (snapshot.length ? "\n" : "");
    await writeFile(filePath, content, "utf8");
  }

  return {
    get entries() { return items; },
    async load() {
      if (loaded || !filePath) {
        loaded = true;
        return items;
      }
      loaded = true;
      try {
        const raw = await readFile(filePath, "utf8");
        const parsed: string[] = [];
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const record = JSON.parse(trimmed) as { text?: unknown };
            if (typeof record.text === "string" && record.text.trim()) {
              if (parsed.at(-1) !== record.text) parsed.push(record.text);
            }
          } catch {
            // Skip malformed lines.
          }
        }
        items = parsed.slice(-maxEntries);
      } catch {
        // Missing history file on first run is normal.
      }
      return items;
    },
    push(text: string) {
      const value = text.trim();
      if (!value) return;
      if (items.at(-1) === value) return;
      items = [...items, value];
      if (items.length > maxEntries) {
        items = items.slice(-maxEntries);
        const snapshot = [...items];
        enqueueWrite(() => persistFull(snapshot));
        return;
      }
      if (!filePath) return;
      const line = `${JSON.stringify({ text: value, ts: Date.now() })}\n`;
      enqueueWrite(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await appendFile(filePath, line, "utf8");
      });
    },
    flush() {
      return writeChain;
    },
  };
}
