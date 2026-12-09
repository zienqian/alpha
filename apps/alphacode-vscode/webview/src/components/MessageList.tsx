import { useEffect, useRef, useState } from "react";
import { ArrowDown, Check, Copy, Loader2 } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { HistoryMessage, ModelActivity } from "../../../src/shared/protocol";
import { ToolRow } from "./ToolRow";

interface MessageListProps {
  readonly messages: readonly HistoryMessage[];
  readonly busy: boolean;
  readonly phase: string;
  readonly modelActivity?: ModelActivity;
  readonly onOpenFile: (path: string, line?: number) => void;
  readonly onOpenExternal: (url: string) => void;
  readonly onCopyText: (text: string) => void;
}

function CopyButton({ text, onCopy }: { readonly text: string; readonly onCopy: (t: string) => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ac-icon-btn ac-icon-btn--sm"
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        onCopy(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
    >
      {copied ? <Check size={12} strokeWidth={1.8} /> : <Copy size={12} strokeWidth={1.6} />}
    </button>
  );
}

function parseLikelyFilePath(value: string): { path: string; line?: number } | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(" ") || trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return undefined;
  }
  const match = /^([\w./\\-]+\.[a-zA-Z0-9]{1,8})(?::(\d+))?$/.exec(trimmed);
  if (!match?.[1]) return undefined;
  return {
    path: match[1],
    line: match[2] ? Number(match[2]) : undefined,
  };
}

function activityLabel(phase: string, activity?: ModelActivity): string {
  if (phase === "stopping") return "Stopping…";
  if (phase === "saving") return "Saving…";
  if (activity?.kind === "reasoning") return "Thinking…";
  if (activity?.kind === "tool-input") {
    return activity.toolName ? `Preparing ${activity.toolName}…` : "Preparing tool…";
  }
  if (activity?.kind === "text") return "Writing…";
  if (activity?.retry) return `Retrying (${activity.retry.attempt}/${activity.retry.maxAttempts})…`;
  return "Thinking…";
}

type RenderEntry =
  | { readonly kind: "message"; readonly message: HistoryMessage }
  | { readonly kind: "tools"; readonly id: string; readonly items: readonly HistoryMessage[] };

function groupMessages(messages: readonly HistoryMessage[]): RenderEntry[] {
  const entries: RenderEntry[] = [];
  for (const message of messages) {
    if (message.role === "tool" && message.tool) {
      const last = entries[entries.length - 1];
      if (last?.kind === "tools") {
        (last.items as HistoryMessage[]).push(message);
      } else {
        entries.push({ kind: "tools", id: message.id, items: [message] });
      }
      continue;
    }
    if (message.role === "assistant" && !message.text.trim() && !message.note) {
      continue;
    }
    entries.push({ kind: "message", message });
  }
  return entries;
}

export function MessageList({
  messages,
  busy,
  phase,
  modelActivity,
  onOpenFile,
  onOpenExternal,
  onCopyText,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const entries = groupMessages(messages);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distance < 48;
    pinnedRef.current = isNearBottom;
    setShowJump(!isNearBottom);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, busy, phase, modelActivity?.bytes]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return (
    <div className="ac-messages-wrap">
      <div className="ac-messages" ref={scrollRef} onScroll={handleScroll}>
        {entries.map(entry => {
          if (entry.kind === "tools") {
            return (
              <div key={entry.id} className="ac-tool-group">
                {entry.items.map(item =>
                  item.tool ? (
                    <ToolRow
                      key={item.id}
                      tool={item.tool}
                      onOpenFile={path => onOpenFile(path)}
                    />
                  ) : null,
                )}
              </div>
            );
          }

          const { message } = entry;
          if (message.role === "user") {
            return (
              <div key={message.id} className="ac-msg-user">
                <div className="ac-msg-user-copy">
                  <CopyButton text={message.text} onCopy={onCopyText} />
                </div>
                {message.text}
              </div>
            );
          }

          return (
            <div key={message.id} className="ac-msg-assistant">
              {message.text && (
                <div className="ac-markdown">
                  <Markdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      pre({ children }) {
                        return <>{children}</>;
                      },
                      a({ href, children }) {
                        return (
                          <a
                            href={href}
                            onClick={e => {
                              e.preventDefault();
                              if (!href) return;
                              if (/^https?:\/\//i.test(href)) {
                                onOpenExternal(href);
                              } else {
                                onOpenFile(href.replace(/^file:\/\//i, ""));
                              }
                            }}
                          >
                            {children}
                          </a>
                        );
                      },
                      code({ className, children }) {
                        const raw = String(children).replace(/\n$/, "");
                        const match = /language-(\w+)/.exec(className || "");
                        const isBlock = Boolean(match) || raw.includes("\n");
                        if (!isBlock) {
                          const fileHit = parseLikelyFilePath(raw);
                          if (fileHit) {
                            return (
                              <button
                                type="button"
                                className="ac-file-link"
                                title={`Open ${fileHit.path}`}
                                onClick={() => onOpenFile(fileHit.path, fileHit.line)}
                              >
                                {raw}
                              </button>
                            );
                          }
                          return <code className="ac-inline-code">{children}</code>;
                        }
                        return (
                          <div className="ac-codeblock">
                            <div className="ac-codeblock-head">
                              <span>{match?.[1] || "code"}</span>
                              <CopyButton text={raw} onCopy={onCopyText} />
                            </div>
                            <pre>
                              <code>{raw}</code>
                            </pre>
                          </div>
                        );
                      },
                    }}
                  >
                    {message.text}
                  </Markdown>
                </div>
              )}

              {message.note && <div className="ac-msg-note">{message.note}</div>}

              {!message.streaming && message.text.trim() && (
                <div className="ac-msg-footer">
                  <CopyButton text={message.text} onCopy={onCopyText} />
                  {message.completion && (
                    <span>{(message.completion.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {busy && (
          <div className="ac-activity">
            <Loader2 size={13} className="ac-spinner" />
            <span>{activityLabel(phase, modelActivity)}</span>
          </div>
        )}
      </div>

      {showJump && (
        <button type="button" className="ac-scroll-bottom" onClick={scrollToBottom}>
          <ArrowDown size={12} />
          <span>Latest</span>
        </button>
      )}
    </div>
  );
}
