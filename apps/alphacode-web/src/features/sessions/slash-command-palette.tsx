import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Brain,
  CalendarClock,
  Coins,
  Compass,
  Download,
  FileCode2,
  FileText,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Hammer,
  Minimize2,
  Plug,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { listSkills, type InstalledSkill } from "@/features/skills/api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

export function extractSlashQuery(text: string): string | null {
  if (!text.startsWith("/") || text.includes("\n")) return null;
  const match = /^\/([^\s/]*)$/.exec(text);
  return match ? (match[1] ?? "") : null;
}

export type SlashPaletteAction =
  | { kind: "plan" }
  | { kind: "build" }
  | { kind: "diff" }
  | { kind: "review" }
  | { kind: "init" }
  | { kind: "compact" }
  | { kind: "new" }
  | { kind: "worktree" }
  | { kind: "fork" }
  | { kind: "export" }
  | { kind: "memory" }
  | { kind: "hooks" }
  | { kind: "instructions" }
  | { kind: "mcp" }
  | { kind: "cost" }
  | { kind: "permissions" }
  | { kind: "insert"; text: string }
  | { kind: "navigate"; path: "/schedules" | "/settings" | "/skills" };

export interface SlashPaletteItem {
  id: string;
  group: "command" | "skill";
  name: string;
  aliases?: readonly string[];
  description: string;
  argumentHint?: string;
  scope?: InstalledSkill["source"];
  disabled?: boolean;
  disabledHint?: string;
  tabFill: string;
  action: SlashPaletteAction;
}

export interface UseSlashPaletteOptions {
  draftText: string;
  projectId?: string;
  isLocal: boolean;
  busy: boolean;
  canSendCommand: boolean;
  canChangeSettings: boolean;
  canMutateHistory: boolean;
  interactionMode: "default" | "plan";
  onExecute: (action: SlashPaletteAction) => void;
  onReplaceDraft: (text: string) => void;
}

export function useSlashCommandPalette(options: UseSlashPaletteOptions) {
  const { t } = useTranslation();
  const query = extractSlashQuery(options.draftText);
  const textStateRef = useRef({ text: options.draftText, revision: 0 });
  if (textStateRef.current.text !== options.draftText) {
    textStateRef.current = { text: options.draftText, revision: textStateRef.current.revision + 1 };
  }
  const textRevision = textStateRef.current.revision;
  const [dismissedRevision, setDismissedRevision] = useState<number | null>(null);
  const open = query !== null && dismissedRevision !== textRevision;

  const skillsQuery = useQuery({
    queryKey: ["skills", options.projectId],
    queryFn: ({ signal }) => listSkills(options.projectId, signal),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  const allItems = useMemo<SlashPaletteItem[]>(() => {
    const savedOnlyHint = t("sessions:slash.savedSessionOnly");
    const invocableSkills = (skillsQuery.data?.skills ?? []).filter(
      skill => skill.status === "available" && skill.userInvocable,
    );
    const seenSkillNames = new Set<string>();
    const uniqueSkills = invocableSkills.filter(skill => {
      const lower = skill.name.toLowerCase();
      if (seenSkillNames.has(lower)) return false;
      seenSkillNames.add(lower);
      return true;
    });

    const rawBuiltins: SlashPaletteItem[] = [
      {
        id: "cmd:plan",
        group: "command",
        name: "plan",
        description: t("sessions:slash.commands.plan"),
        disabled: !options.canChangeSettings,
        tabFill: "/plan",
        action: { kind: "plan" },
      },
      {
        id: "cmd:build",
        group: "command",
        name: "build",
        description: t("sessions:slash.commands.build"),
        disabled: !options.canChangeSettings,
        tabFill: "/build",
        action: { kind: "build" },
      },
      {
        id: "cmd:diff",
        group: "command",
        name: "diff",
        description: t("sessions:slash.commands.diff"),
        disabled: options.isLocal,
        tabFill: "/diff",
        action: { kind: "diff" },
      },
      {
        id: "cmd:review",
        group: "command",
        name: "review",
        description: t("sessions:slash.commands.review"),
        disabled: !options.canSendCommand,
        tabFill: "/review",
        action: { kind: "review" },
      },
      {
        id: "cmd:init",
        group: "command",
        name: "init",
        description: t("sessions:slash.commands.init"),
        disabled: !options.canSendCommand,
        tabFill: "/init",
        action: { kind: "init" },
      },
      {
        id: "cmd:compact",
        group: "command",
        name: "compact",
        description: t("sessions:slash.commands.compact"),
        argumentHint: t("sessions:slash.commands.compactHint"),
        disabled: options.isLocal || !options.canSendCommand,
        disabledHint: options.isLocal ? savedOnlyHint : undefined,
        tabFill: "/compact ",
        action: { kind: "compact" },
      },
      {
        id: "cmd:new",
        group: "command",
        name: "new",
        description: t("sessions:slash.commands.new"),
        tabFill: "/new",
        action: { kind: "new" },
      },
      {
        id: "cmd:fork",
        group: "command",
        name: "fork",
        description: t("sessions:slash.commands.fork"),
        disabled: options.isLocal || !options.canMutateHistory,
        disabledHint: options.isLocal ? savedOnlyHint : undefined,
        tabFill: "/fork",
        action: { kind: "fork" },
      },
      {
        id: "cmd:worktree",
        group: "command",
        name: "worktree",
        aliases: ["wt"],
        description: t("sessions:slash.commands.worktree"),
        disabled: !options.projectId,
        tabFill: "/worktree",
        action: { kind: "worktree" },
      },
      {
        id: "cmd:memory",
        group: "command",
        name: "memory",
        description: t("sessions:slash.commands.memory"),
        argumentHint: t("sessions:slash.commands.memoryHint"),
        disabled: !options.canSendCommand,
        tabFill: "/memory ",
        action: { kind: "memory" },
      },
      {
        id: "cmd:remember",
        group: "command",
        name: "remember",
        description: t("sessions:slash.commands.remember"),
        argumentHint: t("sessions:slash.commands.rememberHint"),
        tabFill: "/remember ",
        action: { kind: "insert", text: "/remember " },
      },
      {
        id: "cmd:models",
        group: "command",
        name: "models",
        aliases: ["model", "providers"],
        description: t("sessions:slash.commands.models"),
        tabFill: "/models",
        action: { kind: "navigate", path: "/settings" },
      },
      {
        id: "cmd:skills",
        group: "command",
        name: "skills",
        description: t("sessions:slash.commands.skills"),
        tabFill: "/skills",
        action: { kind: "navigate", path: "/skills" },
      },
      {
        id: "cmd:schedule",
        group: "command",
        name: "schedule",
        aliases: ["cron"],
        description: t("sessions:slash.commands.schedule"),
        argumentHint: t("sessions:slash.commands.scheduleHint"),
        tabFill: "/schedule ",
        action: { kind: "insert", text: "/schedule " },
      },
      {
        id: "cmd:schedules",
        group: "command",
        name: "schedules",
        aliases: ["automations"],
        description: t("sessions:slash.commands.schedules"),
        tabFill: "/schedules",
        action: { kind: "navigate", path: "/schedules" },
      },
      {
        id: "cmd:hooks",
        group: "command",
        name: "hooks",
        description: t("sessions:slash.commands.hooks"),
        disabled: !options.canSendCommand,
        tabFill: "/hooks",
        action: { kind: "hooks" },
      },
      {
        id: "cmd:instructions",
        group: "command",
        name: "instructions",
        description: t("sessions:slash.commands.instructions"),
        disabled: !options.canSendCommand,
        tabFill: "/instructions",
        action: { kind: "instructions" },
      },
      {
        id: "cmd:mcp",
        group: "command",
        name: "mcp",
        description: t("sessions:slash.commands.mcp"),
        argumentHint: t("sessions:slash.commands.mcpArg"),
        disabled: !options.canSendCommand,
        tabFill: "/mcp ",
        action: { kind: "mcp" },
      },
      {
        id: "cmd:cost",
        group: "command",
        name: "cost",
        description: t("sessions:slash.commands.cost"),
        disabled: !options.canSendCommand,
        tabFill: "/cost",
        action: { kind: "cost" },
      },
      {
        id: "cmd:export",
        group: "command",
        name: "export",
        description: t("sessions:slash.commands.export"),
        disabled: options.isLocal,
        disabledHint: options.isLocal ? savedOnlyHint : undefined,
        tabFill: "/export",
        action: { kind: "export" },
      },
      {
        id: "cmd:permissions",
        group: "command",
        name: "permissions",
        aliases: ["permission"],
        description: t("sessions:slash.commands.permissions"),
        argumentHint: t("sessions:slash.commands.permissionsHint"),
        disabled: !options.canSendCommand,
        tabFill: "/permissions ",
        action: { kind: "permissions" },
      },
      {
        id: "cmd:loop",
        group: "command",
        name: "loop",
        description: t("sessions:slash.commands.loop"),
        argumentHint: t("sessions:slash.commands.loopHint"),
        disabled: !options.canSendCommand,
        tabFill: "/loop ",
        action: { kind: "insert", text: "/loop " },
      },
      {
        id: "cmd:settings",
        group: "command",
        name: "settings",
        description: t("sessions:slash.commands.settings"),
        tabFill: "/settings",
        action: { kind: "navigate", path: "/settings" },
      },
    ];
    const builtins = rawBuiltins.filter(item => !seenSkillNames.has(item.name.toLowerCase()));

    // Prioritize /build over /plan when already in plan mode
    const orderedBuiltins = options.interactionMode === "plan"
      ? [
          ...builtins.filter(item => item.name === "build"),
          ...builtins.filter(item => item.name !== "build"),
        ]
      : builtins;

    const skillItems: SlashPaletteItem[] = uniqueSkills.map(skill => ({
      id: `skill:${skill.directoryId}:${skill.name}`,
      group: "skill",
      name: skill.name,
      description: skill.description,
      argumentHint: skill.argumentHint,
      scope: skill.source,
      tabFill: `/${skill.name} `,
      action: { kind: "insert", text: `/${skill.name} ` },
    }));

    return [...orderedBuiltins, ...skillItems];
  }, [
    t,
    skillsQuery.data?.skills,
    options.canChangeSettings,
    options.canMutateHistory,
    options.isLocal,
    options.projectId,
    options.canSendCommand,
    options.interactionMode,
  ]);

  const items = useMemo(() => {
    if (!open) return [];
    const normalized = (query ?? "").trim().toLowerCase();
    if (!normalized) return allItems;
    const prefix: SlashPaletteItem[] = [];
    const alias: SlashPaletteItem[] = [];
    const contains: SlashPaletteItem[] = [];
    for (const item of allItems) {
      const lowerName = item.name.toLowerCase();
      if (lowerName.startsWith(normalized)) {
        prefix.push(item);
      } else if (item.aliases?.some(entry => entry.toLowerCase().startsWith(normalized))) {
        alias.push(item);
      } else if (lowerName.includes(normalized) || item.description.toLowerCase().includes(normalized)) {
        contains.push(item);
      }
    }
    return [...prefix, ...alias, ...contains];
  }, [open, query, allItems]);

  const firstEnabledIndex = useMemo(() => {
    const idx = items.findIndex(item => !item.disabled);
    return idx >= 0 ? idx : 0;
  }, [items]);

  const activeIndexKey = `${open ? "1" : "0"}:${query ?? ""}:${firstEnabledIndex}`;
  const [activeIndexState, setActiveIndexState] = useState<{ key: string; index: number }>({
    key: activeIndexKey,
    index: firstEnabledIndex,
  });
  const activeIndex = activeIndexState.key === activeIndexKey ? activeIndexState.index : firstEnabledIndex;
  const setActiveIndex = useCallback((next: number | ((previous: number) => number)) => {
    setActiveIndexState(previous => {
      const current = previous.key === activeIndexKey ? previous.index : firstEnabledIndex;
      const resolved = typeof next === "function" ? next(current) : next;
      return { key: activeIndexKey, index: resolved };
    });
  }, [activeIndexKey, firstEnabledIndex]);

  const clampedIndex = items.length === 0
    ? 0
    : activeIndex < items.length && !items[activeIndex]?.disabled
      ? activeIndex
      : firstEnabledIndex;

  const moveSelection = useCallback((delta: 1 | -1) => {
    if (items.length === 0) return;
    setActiveIndex(previous => {
      const start = previous < items.length ? previous : firstEnabledIndex;
      for (let step = 1; step <= items.length; step++) {
        const candidate = (start + delta * step + items.length) % items.length;
        if (!items[candidate]?.disabled) return candidate;
      }
      return start;
    });
  }, [items, firstEnabledIndex, setActiveIndex]);

  const selectItem = useCallback((item: SlashPaletteItem) => {
    if (item.disabled) return;
    setDismissedRevision(null);
    options.onExecute(item.action);
  }, [options]);

  const completeItem = useCallback((item: SlashPaletteItem) => {
    if (item.disabled) return;
    if (item.tabFill.endsWith(" ")) {
      setDismissedRevision(null);
      options.onReplaceDraft(item.tabFill);
      return;
    }
    selectItem(item);
  }, [options, selectItem]);

  const handleKeyDown = useCallback((event: KeyboardEvent): boolean => {
    if (!open) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedRevision(textRevision);
      return true;
    }
    if (items.length === 0) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      const active = items[clampedIndex];
      if (!active) return false;
      event.preventDefault();
      selectItem(active);
      return true;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      const active = items[clampedIndex];
      if (!active) return false;
      event.preventDefault();
      completeItem(active);
      return true;
    }
    return false;
  }, [open, textRevision, items, clampedIndex, moveSelection, selectItem, completeItem]);

  const untrustedSkillCount = useMemo(
    () => (skillsQuery.data?.skills ?? []).filter(skill => skill.status === "untrusted" && skill.userInvocable).length,
    [skillsQuery.data?.skills],
  );

  const dismiss = useCallback(() => {
    setDismissedRevision(textRevision);
  }, [textRevision]);

  return {
    open,
    items,
    activeIndex: clampedIndex,
    setActiveIndex,
    loadingSkills: open && skillsQuery.isPending,
    untrustedSkillCount,
    dismiss,
    selectItem,
    handleKeyDown,
  };
}

function CommandIcon({ name, group }: { name: string; group: SlashPaletteItem["group"] }) {
  const iconClass = "size-4 shrink-0 text-muted-foreground";
  if (group === "skill") return <Wrench className={iconClass} aria-hidden="true" />;
  switch (name) {
    case "plan": return <Compass className={iconClass} aria-hidden="true" />;
    case "build": return <Hammer className={iconClass} aria-hidden="true" />;
    case "diff": return <GitBranch className={iconClass} aria-hidden="true" />;
    case "review": return <FileCode2 className={iconClass} aria-hidden="true" />;
    case "init":
    case "instructions": return <FileText className={iconClass} aria-hidden="true" />;
    case "mcp": return <Plug className={iconClass} aria-hidden="true" />;
    case "cost": return <Coins className={iconClass} aria-hidden="true" />;
    case "loop": return <CalendarClock className={iconClass} aria-hidden="true" />;
    case "compact": return <Minimize2 className={iconClass} aria-hidden="true" />;
    case "new": return <Plus className={iconClass} aria-hidden="true" />;
    case "worktree": return <GitBranchPlus className={iconClass} aria-hidden="true" />;
    case "fork": return <GitFork className={iconClass} aria-hidden="true" />;
    case "export": return <Download className={iconClass} aria-hidden="true" />;
    case "memory":
    case "remember": return <Brain className={iconClass} aria-hidden="true" />;
    case "models": return <SlidersHorizontal className={iconClass} aria-hidden="true" />;
    case "skills": return <Sparkles className={iconClass} aria-hidden="true" />;
    case "schedule":
    case "schedules": return <CalendarClock className={iconClass} aria-hidden="true" />;
    case "hooks":
    case "permissions": return <ShieldCheck className={iconClass} aria-hidden="true" />;
    case "settings": return <Settings className={iconClass} aria-hidden="true" />;
    default: return <Sparkles className={iconClass} aria-hidden="true" />;
  }
}

export function SlashCommandPalette({
  open,
  items,
  activeIndex,
  loadingSkills,
  untrustedSkillCount = 0,
  onDismiss,
  onManageSkills,
  onHover,
  onSelect,
}: {
  open: boolean;
  items: readonly SlashPaletteItem[];
  activeIndex: number;
  loadingSkills: boolean;
  untrustedSkillCount?: number;
  onDismiss?: () => void;
  onManageSkills?: () => void;
  onHover: (index: number) => void;
  onSelect: (item: SlashPaletteItem) => void;
}) {
  const { t } = useTranslation();
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open && activeRef.current && typeof activeRef.current.scrollIntoView === "function") {
      activeRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex]);

  const commandItems = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.group === "command");
  const skillItems = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.group === "skill");

  const renderRow = (item: SlashPaletteItem, index: number) => {
    const active = index === activeIndex;
    return (
      <button
        key={item.id}
        ref={active ? activeRef : undefined}
        type="button"
        role="option"
        aria-selected={active}
        aria-disabled={item.disabled || undefined}
        disabled={item.disabled}
        onMouseDown={event => event.preventDefault()}
        onMouseEnter={() => onHover(index)}
        onClick={() => onSelect(item)}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] leading-snug transition-colors",
          active && !item.disabled && "bg-accent text-accent-foreground",
          !active && !item.disabled && "text-foreground hover:bg-accent/60",
          item.disabled && "cursor-not-allowed opacity-45",
        )}
      >
        <CommandIcon name={item.name} group={item.group} />
        <span className="shrink-0 font-medium text-foreground">
          {`/${item.name}`}
        </span>
        {item.argumentHint && (
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {item.argumentHint}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {item.disabled && item.disabledHint ? item.disabledHint : item.description}
        </span>
        {item.scope && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            {t(item.scope === "project" ? "sessions:slash.scopeProject" : "sessions:slash.scopeUser")}
          </span>
        )}
      </button>
    );
  };

  const showSkillsSection = skillItems.length > 0 || loadingSkills || (untrustedSkillCount > 0 && Boolean(onManageSkills));

  return (
    <Popover open={open} onOpenChange={next => { if (!next) onDismiss?.(); }}>
      <PopoverAnchor asChild>
        <div className="pointer-events-none absolute inset-0" aria-hidden="true" />
      </PopoverAnchor>
      {open && (
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          onOpenAutoFocus={event => event.preventDefault()}
          onCloseAutoFocus={event => event.preventDefault()}
          onInteractOutside={event => event.preventDefault()}
          className="w-(--radix-popover-trigger-width) max-w-[calc(100vw-24px)] rounded-2xl p-1.5"
        >
        <div role="listbox" aria-label={t("sessions:slash.ariaLabel")}>
          <div className="max-h-72 overflow-y-auto overscroll-contain">
            {items.length === 0 && !loadingSkills && untrustedSkillCount === 0 ? (
              <p className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                {t("sessions:slash.empty")}
              </p>
            ) : (
              <div className="space-y-1.5">
                {commandItems.length > 0 && (
                  <div>
                    <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                      {t("sessions:slash.commandsHeading")}
                    </div>
                    <div className="space-y-0.5">
                      {commandItems.map(({ item, index }) => renderRow(item, index))}
                    </div>
                  </div>
                )}
                {showSkillsSection && (
                  <div className={cn(commandItems.length > 0 && "border-t border-separator/80 pt-1.5")}>
                    <div className="flex items-center justify-between px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                      <span>{t("sessions:slash.skillsHeading")}</span>
                      {loadingSkills && <span className="font-normal">{t("sessions:slash.loadingSkills")}</span>}
                    </div>
                    {skillItems.length > 0 && (
                      <div className="space-y-0.5">
                        {skillItems.map(({ item, index }) => renderRow(item, index))}
                      </div>
                    )}
                    {untrustedSkillCount > 0 && onManageSkills && (
                      <button
                        type="button"
                        onMouseDown={event => event.preventDefault()}
                        onClick={onManageSkills}
                        className="mt-0.5 flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                      >
                        <span className="truncate">{t("sessions:slash.untrustedSkills", { count: untrustedSkillCount })}</span>
                        <span className="shrink-0 font-medium text-foreground">{t("sessions:slash.manageSkills")}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        </PopoverContent>
      )}
    </Popover>
  );
}
