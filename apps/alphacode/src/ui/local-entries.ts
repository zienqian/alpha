export type LocalTone = "default" | "muted" | "accent" | "success" | "warning" | "error";

export interface LocalCardRow {
  readonly label: string;
  readonly value: string;
  readonly tone?: LocalTone;
}

export interface LocalCardLine {
  readonly text: string;
  readonly tone?: LocalTone;
}

export interface LocalEntry {
  readonly id: string;
  readonly kind: "notice" | "card";
  readonly title?: string;
  readonly text?: string;
  readonly tone?: LocalTone;
  readonly rows?: readonly LocalCardRow[];
  readonly lines?: readonly LocalCardLine[];
  readonly footer?: string;
}
