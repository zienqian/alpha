export const PASTE_FOLD_MIN_LINES = 12;
export const PASTE_FOLD_MIN_CHARS = 600;

export function normalizePastedText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function shouldFoldPaste(text: string): boolean {
  const normalized = normalizePastedText(text);
  if (normalized.length >= PASTE_FOLD_MIN_CHARS) return true;
  let lines = 1;
  for (let index = 0; index < normalized.length; index++) {
    if (normalized.charCodeAt(index) === 10) {
      lines++;
      if (lines >= PASTE_FOLD_MIN_LINES) return true;
    }
  }
  return false;
}

export interface PasteStore {
  fold(text: string, formatToken?: (info: { readonly id: number; readonly lines: number; readonly chars: number }) => string): string;
  expand(text: string): string;
  clear(): void;
  size(): number;
}

export function createPasteStore(): PasteStore {
  const entries = new Map<string, string>();
  let nextId = 1;

  return {
    fold(raw: string, formatToken): string {
      const normalized = normalizePastedText(raw);
      const lineCount = normalized.split("\n").length;
      const id = nextId++;
      const token = formatToken
        ? formatToken({ id, lines: lineCount, chars: normalized.length })
        : (lineCount > 1 ? `[#${id} · ${lineCount}L]` : `[#${id} · ${normalized.length}C]`);
      entries.set(token, normalized);
      return token;
    },
    expand(text: string): string {
      if (entries.size === 0) return text;
      let expanded = text;
      for (const [token, content] of entries) {
        if (expanded.includes(token)) {
          expanded = expanded.split(token).join(content);
        }
      }
      return expanded;
    },
    clear(): void {
      entries.clear();
      nextId = 1;
    },
    size(): number {
      return entries.size;
    },
  };
}
