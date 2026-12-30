import { useEffect, useMemo, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import type { SessionManager, SessionSearchHit, SessionSummary } from "@alpha/alphacode-app-server/contracts";
import { useTranslation } from "../../i18n/react";
import type { Translate } from "../../i18n/instance";
import { colors } from "../theme";
import { formatWorkspacePath } from "../workspace-path";

const maxVisibleRows = 8;
const EMPTY_SESSIONS: readonly SessionSummary[] = [];

export function formatRelativeTime(iso: string, t: Translate, now = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 45) return t("chat:time.justNow");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("chat:time.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("chat:time.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  return t("chat:time.daysAgo", { count: days });
}

interface PickerItem {
  readonly session: SessionSummary;
  readonly snippet?: string;
}

export function ResumePanel(props: {
  manager: SessionManager;
  currentSessionId: string;
  initialQuery?: string;
  initialAll?: boolean;
  onSelect: (sessionId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const [sessionLoad, setSessionLoad] = useState<{
    readonly manager: SessionManager;
    readonly sessions: readonly SessionSummary[];
    readonly failed?: boolean;
  } | undefined>(undefined);
  const [searchState, setSearchState] = useState<{
    readonly manager: SessionManager;
    readonly query: string;
    readonly hits: readonly SessionSearchHit[] | undefined;
  } | undefined>(undefined);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [showAll, setShowAll] = useState(Boolean(props.initialAll));
  const [selected, setSelected] = useState(0);

  const currentLoad = sessionLoad?.manager === props.manager ? sessionLoad : undefined;
  const loading = currentLoad === undefined;
  const sessions = currentLoad?.sessions ?? EMPTY_SESSIONS;
  const error = currentLoad?.failed ? t("chat:resume.loadFailed") : undefined;
  const trimmedQuery = query.trim();
  const searchHits = trimmedQuery.length >= 2
    && searchState?.manager === props.manager
    && searchState.query === trimmedQuery
    ? searchState.hits
    : undefined;

  useEffect(() => {
    let active = true;
    const manager = props.manager;
    void manager.listSessions().then(
      list => {
        if (!active) return;
        setSessionLoad({ manager, sessions: list });
      },
      () => {
        if (!active) return;
        setSessionLoad({ manager, sessions: EMPTY_SESSIONS, failed: true });
      },
    );
    return () => { active = false; };
  }, [props.manager]);

  useEffect(() => {
    if (trimmedQuery.length < 2) return;
    let active = true;
    const manager = props.manager;
    const timer = setTimeout(() => {
      void manager.searchSessions(trimmedQuery).then(
        hits => { if (active) setSearchState({ manager, query: trimmedQuery, hits }); },
        () => { if (active) setSearchState({ manager, query: trimmedQuery, hits: undefined }); },
      );
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [props.manager, trimmedQuery]);

  const items = useMemo<readonly PickerItem[]>(() => {
    const scoped = showAll
      ? sessions
      : sessions.filter(item => item.projectId === props.manager.projectId || item.workspaceRoot === props.manager.workspaceRoot);
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return scoped.map(session => ({ session }));

    const matchedIds = new Set<string>();
    const results: PickerItem[] = [];
    for (const session of scoped) {
      const haystack = `${session.title} ${session.id} ${session.workspaceRoot}`.toLowerCase();
      if (haystack.includes(trimmed)) {
        matchedIds.add(session.id);
        results.push({ session });
      }
    }
    if (searchHits) {
      for (const hit of searchHits) {
        if (!showAll && hit.session.projectId !== props.manager.projectId && hit.session.workspaceRoot !== props.manager.workspaceRoot) continue;
        if (matchedIds.has(hit.session.id)) continue;
        matchedIds.add(hit.session.id);
        results.push({
          session: hit.session,
          snippet: hit.snippets[0]?.text.replace(/\s+/g, " ").trim(),
        });
      }
    }
    return results;
  }, [sessions, searchHits, showAll, query, props.manager.projectId, props.manager.workspaceRoot]);

  const clampedSelected = items.length ? Math.min(selected, items.length - 1) : 0;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const selectedRef = useRef(clampedSelected);
  selectedRef.current = clampedSelected;

  useKeyboard(key => {
    if (key.defaultPrevented) return;
    if (key.ctrl || key.meta || key.super) {
      if (key.ctrl && key.name === "u") {
        key.preventDefault();
        setQuery("");
        setSelected(0);
      }
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      setShowAll(prev => !prev);
      setSelected(0);
      return;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      const count = itemsRef.current.length;
      if (count > 0) {
        setSelected((selectedRef.current + (key.name === "up" ? -1 : 1) + count) % count);
      }
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      const item = itemsRef.current[selectedRef.current];
      if (item) props.onSelect(item.session.id);
      return;
    }
    if (key.name === "backspace") {
      key.preventDefault();
      setQuery(prev => Array.from(prev).slice(0, -1).join(""));
      setSelected(0);
      return;
    }
    if (key.sequence && !key.sequence.startsWith("\u001b")) {
      const printable = Array.from(key.sequence.replace(/[\r\n]+/g, " "))
        .filter(char => {
          const code = char.codePointAt(0) ?? 0;
          return code >= 32 && code !== 127;
        })
        .join("");
      if (printable) {
        key.preventDefault();
        setQuery(prev => prev + printable);
        setSelected(0);
      }
    }
  });

  const visibleCount = Math.min(maxVisibleRows, Math.max(3, dimensions.height - 14));
  const start = Math.max(0, Math.min(clampedSelected - Math.floor(visibleCount / 2), Math.max(0, items.length - visibleCount)));
  const visible = items.slice(start, start + visibleCount);
  const compact = dimensions.width < 72;

  return (
    <box id="resume-panel" border borderStyle="rounded" borderColor={colors.accent}
      flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
      <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
        <text fg={colors.accent} flexShrink={0} height={1}>
          {showAll ? t("chat:resume.headerAll") : t("chat:resume.headerWorkspace")}
        </text>
        <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
          {items.length > 0 ? `${clampedSelected + 1}/${items.length} · ` : ""}{t("chat:resume.hint")}
        </text>
      </box>
      <box flexDirection="row" height={1} gap={1}>
        <text fg={colors.muted} flexShrink={0}>{t("chat:resume.filterLabel")}</text>
        <text fg={query ? colors.foreground : colors.muted} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
          {query ? `${query}▏` : t("chat:resume.filterPlaceholder")}
        </text>
      </box>
      {loading && (
        <text fg={colors.muted} height={1}>{t("chat:resume.loading")}</text>
      )}
      {!loading && error && (
        <text fg={colors.error} height={1}>{error}</text>
      )}
      {!loading && !error && items.length === 0 && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">
          {query.trim()
            ? t("chat:resume.emptyQuery")
            : (!showAll && sessions.length > 0 ? t("chat:resume.emptyWorkspace") : t("chat:resume.empty"))}
        </text>
      )}
      {!loading && !error && visible.map((item, offset) => {
        const index = start + offset;
        const active = index === clampedSelected;
        const isCurrent = item.session.id === props.currentSessionId;
        const title = item.session.title.trim() || t("chat:newConversation");
        const relative = formatRelativeTime(item.session.updatedAt, t);
        const meta = [
          isCurrent ? t("chat:resume.current") : undefined,
          item.session.status === "running" ? t("chat:resume.running") : undefined,
          showAll ? formatWorkspacePath(item.session.workspaceRoot) : undefined,
          relative || undefined,
        ].filter(Boolean).join(" · ");
        return (
          <box key={item.session.id} flexDirection="column" flexShrink={0}
            backgroundColor={active ? colors.selection : colors.background}>
            <box flexDirection="row" height={1} gap={1}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text fg={isCurrent ? colors.success : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {title}
              </text>
              {!compact && meta && (
                <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{meta}</text>
              )}
            </box>
            {item.snippet && active && (
              <text fg={colors.muted} paddingLeft={2} height={1} truncate wrapMode="none">
                {item.snippet}
              </text>
            )}
          </box>
        );
      })}
    </box>
  );
}
