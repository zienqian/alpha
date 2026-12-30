import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { Check, CirclePause, CircleUser, Hash, Lock, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskStatus,
} from "../api";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABEL_KEY,
  TASK_STATUSES,
  TASK_STATUS_LABEL_KEY,
  formatChannelLabel,
} from "./task-config";
import { AgentAvatar, PriorityIcon, StatusIcon } from "./task-icons";

// ==================== CardControl (Multica drag/click isolation) ====================

const stopProp = (e: SyntheticEvent) => e.stopPropagation();

function blockEnclosingDrag(control: HTMLElement) {
  const doc = control.ownerDocument;
  const onDragStart = (event: DragEvent) => {
    if (event.target instanceof Node && event.target.contains(control)) {
      event.preventDefault();
    }
  };
  const release = () => {
    doc.removeEventListener("dragstart", onDragStart, true);
    doc.removeEventListener("pointerup", release, true);
    doc.removeEventListener("pointercancel", release, true);
  };
  doc.addEventListener("dragstart", onDragStart, true);
  doc.addEventListener("pointerup", release, true);
  doc.addEventListener("pointercancel", release, true);
}

/**
 * Wraps an inline control (picker/button) sitting inside a draggable/clickable card
 * so opening a popover never starts a card drag or triggers card selection.
 */
export function CardControl({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      data-no-board-pan=""
      className={className}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        event.stopPropagation();
        blockEnclosingDrag(event.currentTarget);
      }}
      onMouseDown={stopProp}
      onClick={event => {
        event.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

// ==================== PillButton ====================

const PILL_BASE = cn(
  "inline-flex h-7 items-center rounded-md border border-border bg-background text-xs text-foreground min-w-0 max-w-52 overflow-hidden transition-colors duration-150",
);

export function PillButton({
  children,
  className,
  ...props
}: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        PILL_BASE,
        "cursor-pointer gap-1.5 px-2 hover:bg-accent/70 data-[state=open]:bg-accent disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

// ==================== PropertyPicker (Multica searchable keyboard picker) ====================

const ITEM_SELECTOR = "button[data-picker-item]:not(:disabled)";
const EMPTY_ITEM_ATTR = "data-picker-empty";
const OPTION_ROW_CLASS = cn(
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus:bg-accent focus:outline-none data-[highlighted]:bg-accent",
);

function PropertyPickerPanel({
  open,
  searchable,
  searchPlaceholder,
  query,
  onQueryChange,
  ariaLabel,
  children,
}: {
  readonly open: boolean;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly query: string;
  readonly onQueryChange: (q: string) => void;
  readonly ariaLabel: string;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const highlightedRef = useRef<HTMLButtonElement | null>(null);
  const pendingSearchHighlight = useRef(false);

  const getItems = useCallback(() => {
    if (!listRef.current) return [];
    return Array.from(listRef.current.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR));
  }, []);

  const applyHighlight = useCallback((next: HTMLButtonElement | null) => {
    highlightedRef.current = next;
    for (const item of getItems()) {
      if (item === next) {
        item.setAttribute("data-highlighted", "");
      } else {
        item.removeAttribute("data-highlighted");
      }
    }
  }, [getItems]);

  useEffect(() => {
    if (!open) {
      highlightedRef.current = null;
      return;
    }
    if (searchable) {
      const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
      return () => window.clearTimeout(timer);
    }
  }, [open, searchable]);

  useEffect(() => {
    if (pendingSearchHighlight.current) {
      pendingSearchHighlight.current = false;
      const items = getItems();
      const firstReal = items.find(el => !el.hasAttribute(EMPTY_ITEM_ATTR)) ?? null;
      applyHighlight(firstReal);
      return;
    }
    applyHighlight(highlightedRef.current);
  }, [query, children, getItems, applyHighlight]);

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    const items = getItems();
    if (items.length === 0) return;

    const current = highlightedRef.current ? items.indexOf(highlightedRef.current) : -1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next =
        e.key === "ArrowDown"
          ? current < items.length - 1
            ? current + 1
            : 0
          : current > 0
            ? current - 1
            : items.length - 1;
      items[next]?.scrollIntoView?.({ block: "nearest" });
      applyHighlight(items[next] ?? null);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (current >= 0) {
        items[current]?.click();
      } else {
        const firstReal = items.find(el => !el.hasAttribute(EMPTY_ITEM_ATTR));
        if (firstReal && query.trim()) firstReal.click();
      }
    }
  }

  return (
    <div onKeyDown={handleKeyDown} className="flex flex-col">
      {searchable && (
        <div className="relative border-b border-separator px-2 py-1.5">
          <Search
            className="pointer-events-none absolute top-1/2 left-3.5 size-3 -translate-y-1/2 text-muted-foreground/70"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            value={query}
            onChange={e => {
              pendingSearchHighlight.current = true;
              onQueryChange(e.target.value);
            }}
            placeholder={searchPlaceholder ?? t("channels:tasks.pickers.filterPlaceholder")}
            aria-label={searchPlaceholder ?? t("channels:tasks.pickers.filterAria")}
            className="h-6 w-full bg-transparent pr-2 pl-5 text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
          />
        </div>
      )}
      <div
        ref={listRef}
        role="listbox"
        aria-label={ariaLabel}
        className="flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1"
      >
        {children}
      </div>
    </div>
  );
}

// ==================== StatusPicker ====================

export function StatusPicker({
  value,
  onChange,
  trigger,
  align = "start",
}: {
  readonly value: ChannelTaskStatus;
  readonly onChange: (status: ChannelTaskStatus) => void;
  readonly trigger?: ReactNode;
  readonly align?: "start" | "center" | "end";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  }, []);
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? TASK_STATUSES.filter(
            item => t(item.labelKey).toLowerCase().includes(q) || item.status.toLowerCase().includes(q),
          )
        : TASK_STATUSES,
    [q, t],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <PillButton aria-label={t("channels:tasks.pickers.selectStatusAria")}>
            <StatusIcon status={value} className="size-3.5" />
            <span className="truncate">{t(TASK_STATUS_LABEL_KEY[value])}</span>
          </PillButton>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-48 p-0">
        <PropertyPickerPanel
          open={open}
          searchable
          searchPlaceholder={t("channels:tasks.pickers.filterStatusPlaceholder")}
          query={query}
          onQueryChange={setQuery}
          ariaLabel={t("channels:tasks.pickers.statusListAria")}
        >
          {filtered.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">{t("channels:tasks.pickers.noMatchingStatus")}</div>
          ) : (
            filtered.map(item => (
              <button
                key={item.status}
                type="button"
                role="option"
                data-picker-item=""
                aria-selected={value === item.status}
                onClick={() => {
                  onChange(item.status);
                  handleOpenChange(false);
                }}
                className={OPTION_ROW_CLASS}
              >
                <StatusIcon status={item.status} className="size-3.5" />
                <span className="flex-1 truncate">{t(item.labelKey)}</span>
                {item.parked && (
                  <CirclePause
                    className="size-3 shrink-0 text-muted-foreground/70"
                    aria-label={t("channels:tasks.pickers.parkedStatusAria")}
                  />
                )}
                {value === item.status && (
                  <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
              </button>
            ))
          )}
        </PropertyPickerPanel>
      </PopoverContent>
    </Popover>
  );
}

// ==================== PriorityPicker ====================

export function PriorityPicker({
  value,
  onChange,
  trigger,
  align = "start",
}: {
  readonly value: ChannelTaskPriority;
  readonly onChange: (priority: ChannelTaskPriority) => void;
  readonly trigger?: ReactNode;
  readonly align?: "start" | "center" | "end";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  }, []);
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? TASK_PRIORITIES.filter(
            item =>
              t(item.labelKey).toLowerCase().includes(q)
              || item.shortLabel.toLowerCase().includes(q)
              || item.priority.toLowerCase().includes(q),
          )
        : TASK_PRIORITIES,
    [q, t],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <PillButton aria-label={t("channels:tasks.pickers.selectPriorityAria")}>
            <PriorityIcon priority={value} className="size-3.5" />
            <span className={cn("truncate", value === "none" && "text-muted-foreground")}>
              {value === "none" ? t("channels:tasks.priorityLabel") : t(TASK_PRIORITY_LABEL_KEY[value])}
            </span>
          </PillButton>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-48 p-0">
        <PropertyPickerPanel
          open={open}
          searchable
          searchPlaceholder={t("channels:tasks.pickers.filterPriorityPlaceholder")}
          query={query}
          onQueryChange={setQuery}
          ariaLabel={t("channels:tasks.pickers.priorityListAria")}
        >
          {filtered.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">{t("channels:tasks.pickers.noMatchingPriority")}</div>
          ) : (
            filtered.map(item => (
              <button
                key={item.priority}
                type="button"
                role="option"
                data-picker-item=""
                data-picker-empty={item.priority === "none" ? "" : undefined}
                aria-selected={value === item.priority}
                onClick={() => {
                  onChange(item.priority);
                  handleOpenChange(false);
                }}
                className={OPTION_ROW_CLASS}
              >
                <PriorityIcon priority={item.priority} className="size-3.5" />
                <span className={cn("flex-1 truncate", item.priority === "none" && "text-muted-foreground")}>
                  {t(item.labelKey)}
                </span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{item.shortLabel}</span>
                {value === item.priority && (
                  <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
              </button>
            ))
          )}
        </PropertyPickerPanel>
      </PopoverContent>
    </Popover>
  );
}

// ==================== AssigneePicker ====================

export function AssigneePicker({
  value,
  agents,
  onChange,
  trigger,
  align = "start",
  clearable = false,
}: {
  readonly value?: string | null;
  readonly agents: readonly ChannelAgentRecord[];
  readonly onChange: (agentId: string | null) => void;
  readonly trigger?: ReactNode;
  readonly align?: "start" | "center" | "end";
  readonly clearable?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  }, []);
  const current = value ? agents.find(a => a.id === value) : undefined;
  const q = query.trim().toLowerCase();
  const filteredAgents = useMemo(
    () =>
      q
        ? agents.filter(
            a =>
              a.handle.toLowerCase().includes(q)
              || a.displayName.toLowerCase().includes(q)
              || a.description.toLowerCase().includes(q),
          )
        : agents,
    [agents, q],
  );

  const listContent = (
    <PopoverContent align={align} className="w-56 p-0">
      <PropertyPickerPanel
        open={open}
        searchable
        searchPlaceholder={t("channels:tasks.pickers.searchAssigneePlaceholder")}
        query={query}
        onQueryChange={setQuery}
        ariaLabel={t("channels:tasks.pickers.assigneeListAria")}
      >
        <button
          type="button"
          role="option"
          data-picker-item=""
          data-picker-empty=""
          aria-selected={!current}
          onClick={() => {
            onChange(null);
            handleOpenChange(false);
          }}
          className={OPTION_ROW_CLASS}
        >
          <CircleUser className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="flex-1 truncate text-muted-foreground">{t("channels:tasks.unassigned")}</span>
          {!current && <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
        </button>
        {filteredAgents.map(agent => (
          <button
            key={agent.id}
            type="button"
            role="option"
            data-picker-item=""
            aria-selected={value === agent.id}
            onClick={() => {
              onChange(agent.id);
              handleOpenChange(false);
            }}
            className={OPTION_ROW_CLASS}
          >
            <AgentAvatar agent={agent} size="xs" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-xs">@{agent.handle}</div>
              {agent.description && (
                <div className="truncate text-[10.5px] text-muted-foreground">{agent.description}</div>
              )}
            </div>
            {value === agent.id && (
              <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
          </button>
        ))}
        {q && filteredAgents.length === 0 && (
          <div className="px-2 py-2.5 text-center text-xs text-muted-foreground">{t("channels:tasks.pickers.noMatchingMember")}</div>
        )}
      </PropertyPickerPanel>
    </PopoverContent>
  );

  if (clearable && !trigger) {
    return (
      <Popover open={open} onOpenChange={handleOpenChange}>
        <span className={cn(PILL_BASE, "hover:bg-accent/70 has-[[data-state=open]]:bg-accent")}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t("channels:tasks.pickers.selectAssigneeAria")}
              className={cn(
                "flex h-full min-w-0 cursor-pointer items-center gap-1.5 overflow-hidden pl-2",
                current ? "pr-1" : "pr-2",
              )}
            >
              {current ? (
                <>
                  <AgentAvatar agent={current} size="xs" showPresence={false} />
                  <span className="truncate font-mono">@{current.handle}</span>
                </>
              ) : (
                <>
                  <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate text-muted-foreground">{t("channels:tasks.assignee")}</span>
                </>
              )}
            </button>
          </PopoverTrigger>
          {current && (
            <button
              type="button"
              aria-label={t("channels:tasks.pickers.clearAssigneeAria")}
              onClick={e => {
                e.stopPropagation();
                onChange(null);
              }}
              className="flex h-full shrink-0 cursor-pointer items-center pr-1.5 pl-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          )}
        </span>
        {listContent}
      </Popover>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <PillButton aria-label={t("channels:tasks.pickers.selectAssigneeAria")}>
            {current ? (
              <>
                <AgentAvatar agent={current} size="xs" showPresence={false} />
                <span className="truncate font-mono">@{current.handle}</span>
              </>
            ) : (
              <>
                <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="truncate text-muted-foreground">{t("channels:tasks.unassigned")}</span>
              </>
            )}
          </PillButton>
        )}
      </PopoverTrigger>
      {listContent}
    </Popover>
  );
}

// ==================== ChannelPicker ====================

export function ChannelPicker({
  value,
  channels,
  onChange,
  align = "start",
}: {
  readonly value: string;
  readonly channels: readonly ChannelSummaryView[];
  readonly onChange: (channelId: string) => void;
  readonly align?: "start" | "center" | "end";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  }, []);
  const current = channels.find(c => c.id === value) ?? channels[0];
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? channels.filter(
            c => c.title.toLowerCase().includes(q) || c.slug.toLowerCase().includes(q),
          )
        : channels,
    [channels, q],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <PillButton aria-label={t("channels:tasks.pickers.selectChannelAria")}>
          {current?.kind === "private" ? (
            <Lock className="size-3 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Hash className="size-3 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="truncate">{current ? formatChannelLabel(current) : "#all"}</span>
        </PillButton>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-52 p-0">
        <PropertyPickerPanel
          open={open}
          searchable
          searchPlaceholder={t("channels:tasks.pickers.searchChannelPlaceholder")}
          query={query}
          onQueryChange={setQuery}
          ariaLabel={t("channels:tasks.pickers.channelListAria")}
        >
          {filtered.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">{t("channels:tasks.pickers.noMatchingChannel")}</div>
          ) : (
            filtered.map(ch => (
              <button
                key={ch.id}
                type="button"
                role="option"
                data-picker-item=""
                aria-selected={value === ch.id}
                onClick={() => {
                  onChange(ch.id);
                  handleOpenChange(false);
                }}
                className={OPTION_ROW_CLASS}
              >
                {ch.kind === "private" ? (
                  <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <Hash className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
                <span className="flex-1 truncate">{ch.kind === "private" ? ch.title : ch.slug}</span>
                {value === ch.id && (
                  <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
              </button>
            ))
          )}
        </PropertyPickerPanel>
      </PopoverContent>
    </Popover>
  );
}
