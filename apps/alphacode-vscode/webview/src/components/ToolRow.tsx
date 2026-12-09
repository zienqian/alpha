import { useState } from "react";
import {
  Check,
  ChevronRight,
  FileEdit,
  FileText,
  FolderSearch,
  Loader2,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { ToolRecord } from "../../../src/shared/protocol";

interface ToolRowProps {
  readonly tool: ToolRecord;
  readonly onOpenFile: (path: string) => void;
  readonly onOpenDiff?: (path: string) => void;
}

function getToolIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.includes("bash") || lower.includes("shell") || lower.includes("command") || lower.includes("exec")) {
    return Terminal;
  }
  if (lower.includes("edit") || lower.includes("write") || lower.includes("create") || lower.includes("patch")) {
    return FileEdit;
  }
  if (lower.includes("read") || lower.includes("view")) {
    return FileText;
  }
  if (lower.includes("search") || lower.includes("grep") || lower.includes("find") || lower.includes("list")) {
    return FolderSearch;
  }
  return Wrench;
}

function renderStatusIcon(status: string, name: string) {
  if (status === "running" || status === "queued" || status === "awaiting_approval") {
    return <Loader2 size={12.5} className="ac-spinner" />;
  }
  if (status === "failed" || status === "denied") {
    return <X size={12.5} style={{ color: "var(--ac-danger)" }} />;
  }
  if (status === "succeeded") {
    const Icon = getToolIcon(name);
    return <Icon size={12.5} />;
  }
  return <Check size={12.5} />;
}

function isEditToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes("edit") || lower.includes("write") || lower.includes("create") || lower.includes("patch");
}

export function ToolRow({ tool, onOpenFile, onOpenDiff }: ToolRowProps) {
  const isRunning = tool.status === "running" || tool.status === "awaiting_approval";
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? isRunning;

  const filePath = tool.path || (tool.target && !tool.command ? tool.target : undefined);
  const canOpenDiff = Boolean(filePath && onOpenDiff && (tool.diff || isEditToolName(tool.name)));
  const outputText = tool.output || tool.outputLines?.join("\n") || tool.error;
  const hasDetails = Boolean(tool.command || outputText || tool.diff?.lines.length || filePath);

  return (
    <div className={`ac-tool-row${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="ac-tool-trigger"
        aria-expanded={hasDetails ? open : undefined}
        onClick={() => hasDetails && setManualOpen(prev => !(prev ?? isRunning))}
      >
        {renderStatusIcon(tool.status, tool.name)}
        <span className="ac-tool-label">
          <span>{tool.description || tool.name}</span>
          {tool.target && !tool.description.includes(tool.target) && (
            <>
              {" "}
              <span className="ac-tool-target">{tool.target}</span>
            </>
          )}
        </span>

        {tool.diff && (tool.diff.added > 0 || tool.diff.removed > 0) && (
          <span className="ac-tool-diff-stat">
            {tool.diff.added > 0 && <span className="ac-diff-add">+{tool.diff.added}</span>}
            {tool.diff.removed > 0 && <span className="ac-diff-rem">-{tool.diff.removed}</span>}
          </span>
        )}

        {hasDetails && (
          <ChevronRight
            size={12}
            style={{
              transform: open ? "rotate(90deg)" : "none",
              transition: "transform 110ms ease",
              flexShrink: 0,
            }}
          />
        )}
      </button>

      {open && hasDetails && (
        <div className="ac-tool-body">
          <div className="ac-tool-meta">
            <span>
              {tool.name}
              {tool.exitCode !== undefined ? ` · exit ${tool.exitCode}` : ""}
            </span>
            {filePath && (
              <div className="ac-tool-meta-actions">
                {canOpenDiff && onOpenDiff && (
                  <button
                    type="button"
                    className="ac-file-link"
                    onClick={() => onOpenDiff(filePath)}
                  >
                    View diff
                  </button>
                )}
                <button
                  type="button"
                  className="ac-file-link"
                  onClick={() => onOpenFile(filePath)}
                >
                  Open file
                </button>
              </div>
            )}
          </div>

          {tool.command && <div className="ac-tool-cmd">$ {tool.command}</div>}

          {tool.diff && tool.diff.lines.length > 0 && (
            <div className="ac-diff-box">
              {tool.diff.lines.map((line, index) => (
                <div
                  key={index}
                  className={`ac-diff-line ac-diff-line--${line.kind}`}
                >
                  {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}
                  {line.text}
                </div>
              ))}
            </div>
          )}

          {outputText && (
            <pre className="ac-tool-output">{outputText}</pre>
          )}
        </div>
      )}
    </div>
  );
}
