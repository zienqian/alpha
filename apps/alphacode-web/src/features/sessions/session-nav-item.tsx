import { useRef, useState, type ReactNode } from "react";
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel } from "@/components/ui/alert-dialog";
import { Check, Download, GitBranch, GitFork, PanelsTopLeft, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import { useExperimentalFeatures } from "@/features/settings/experimental-features";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SidebarMenuSubButton } from "@/components/ui/sidebar";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { SessionApiError } from "./api";
import { SessionTitle } from "./session-title";
import type { Session } from "./types";

export function SessionNavItem({ session, active, disabled, projectName, manualReorder, statusIndicator, onSelect, onRename, onDelete, onFork, onExport, onAddToCanvas }: {
  session: Session;
  active: boolean;
  disabled?: boolean;
  projectName?: string;
  manualReorder?: boolean;
  statusIndicator?: ReactNode;
  onSelect: () => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onFork?: (id: string) => Promise<void>;
  onExport?: (id: string) => void;
  onAddToCanvas?: () => void;
}) {
  const { t } = useTranslation();
  const experiments = useExperimentalFeatures();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const working = useRef(false);
  const menu = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const focusEditor = useRef(false);

  async function submit(action: "rename" | "delete") {
    if (working.current || disabled || (action === "rename" && !title.trim())) return;
    working.current = true;
    setPending(true);
    setError(undefined);
    try {
      if (action === "rename") await onRename(session.id, title.trim());
      else await onDelete(session.id);
      setEditing(false);
      setConfirming(false);
      if (action === "rename") requestAnimationFrame(() => menu.current?.focus());
    } catch (cause) {
      setError(cause instanceof SessionApiError && cause.code === "SESSION_BUSY" ? t("sessions:manageBusy")
        : cause instanceof SessionApiError && cause.code === "INVALID_TITLE" ? t("sessions:invalidTitle")
        : t(action === "rename" ? "sessions:renameFailed" : "sessions:deleteFailed"));
    } finally { working.current = false; setPending(false); }
  }

  return <>
    <div className="group/session-row relative">
      {editing ? <form className="flex min-h-9 items-center gap-1 md:min-h-8" onSubmit={event => { event.preventDefault(); void submit("rename"); }}>
        <Input ref={input} value={title} maxLength={200} disabled={pending} aria-label={t("sessions:titleLabel")}
          aria-invalid={Boolean(error)} className="h-8 min-w-0 px-2.5 md:text-[0.8125rem]"
          onChange={event => { setTitle(event.target.value); setError(undefined); }}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            if (event.key === "Escape" && !pending && !event.nativeEvent.isComposing) {
              event.preventDefault(); event.stopPropagation(); setEditing(false); setError(undefined);
              requestAnimationFrame(() => menu.current?.focus());
            }
          }} />
        <Button type="submit" variant="ghost" size="icon-sm" disabled={pending || !title.trim()} aria-label={t("sessions:saveEdit")}><Check aria-hidden="true" /></Button>
        <Button type="button" variant="ghost" size="icon-sm" disabled={pending} aria-label={t("sessions:cancelEdit")}
          onClick={() => { setEditing(false); setError(undefined); requestAnimationFrame(() => menu.current?.focus()); }}><X aria-hidden="true" /></Button>
      </form> : <>
        <SidebarMenuSubButton asChild isActive={active}
          className={cn(
            "session-nav-item relative h-9 w-full translate-x-0 rounded-lg ps-7 text-left text-[0.8125rem] leading-[1.4] text-sidebar-foreground transition-colors duration-100 ease-out hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground md:h-8",
            projectName ? "pe-8 md:pe-2.5 [@media(hover:none)]:pe-8" : "pe-8",
            manualReorder && "cursor-grab active:cursor-grabbing",
          )}>
          <button type="button" title={session.worktree ? `${session.title} (${session.worktree.branch})` : projectName ? `${session.title} · ${projectName}` : session.title} aria-label={session.title} aria-current={active ? "page" : undefined} onClick={onSelect}
            data-canvas-draggable={Boolean(onAddToCanvas) && !disabled && !manualReorder || undefined}
            onPointerDown={event => {
              // Keep touch scrolling and manual sidebar reordering free of canvas drag capture.
              if (onAddToCanvas && !disabled && !manualReorder && event.pointerType !== "touch") experiments.sessionDragHandler.current?.(event, session.id);
            }}>
            <SessionTitle title={session.title} pending={session.titleStatus === "pending"} />
            {projectName ? (
              <span className="min-w-6 max-w-[32%] shrink-0 truncate text-right text-[11px] font-normal text-(--sidebar-muted) transition-opacity md:group-hover/session-row:opacity-0 md:group-has-[:focus-visible]/session-row:opacity-0 md:group-has-[[data-state=open]]/session-row:opacity-0 [@media(hover:none)]:opacity-100">
                {projectName}
              </span>
            ) : null}
            {session.worktree && !session.worktree.cleanedUpAt ? (
              <GitBranch className="size-3 shrink-0 text-(--sidebar-muted)" aria-hidden="true" />
            ) : null}
          </button>
        </SidebarMenuSubButton>
        {statusIndicator}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={menu} variant="ghost" size="icon-sm" disabled={disabled}
              className="absolute top-1/2 end-0.5 -translate-y-1/2 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground md:opacity-0 md:group-hover/session-row:opacity-100 md:group-has-[:focus-visible]/session-row:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
              aria-label={t("sessions:sessionMenu", { title: session.title })}><MoreHorizontal aria-hidden="true" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={event => {
            if (focusEditor.current) { event.preventDefault(); focusEditor.current = false; input.current?.focus(); input.current?.select(); }
            if (confirming) event.preventDefault();
          }}>
            {onAddToCanvas && <DropdownMenuItem onSelect={onAddToCanvas}><PanelsTopLeft aria-hidden="true" />{t("sessions:canvas.add")}</DropdownMenuItem>}
            {onFork && !session.local && <DropdownMenuItem onSelect={() => { void onFork(session.id); }}><GitFork aria-hidden="true" />{t("sessions:fork")}</DropdownMenuItem>}
            {onExport && !session.local && <DropdownMenuItem onSelect={() => { onExport(session.id); }}><Download aria-hidden="true" />{t("sessions:export.menuAction")}</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => { setTitle(session.title); setError(undefined); focusEditor.current = true; setEditing(true); }}><Pencil aria-hidden="true" />{t("sessions:rename")}</DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => { setError(undefined); setConfirming(true); }}><Trash2 aria-hidden="true" />{t("sessions:delete")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>}
    </div>
    {editing && error && <p role="alert" className="px-2 py-1 text-xs leading-[1.45] text-status-danger">{error}</p>}
    <AlertDialog open={confirming} onOpenChange={open => { if (!pending) { setConfirming(open); setError(undefined); } }}>
      <AlertDialogContent size="sm" className="block space-y-4 p-5"
        onEscapeKeyDown={event => { if (pending) event.preventDefault(); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const target = menu.current ?? document.querySelector<HTMLButtonElement>('.session-nav-item[aria-current="page"]');
          target?.focus();
        }}>
        <AlertDialogTitle className="text-base leading-[1.35] font-semibold tracking-[-0.015em]">{t("sessions:deleteTitle")}</AlertDialogTitle>
        <AlertDialogDescription className="text-[0.8125rem] leading-[1.55] break-words text-muted-foreground">
          {session.worktree && !session.worktree.cleanedUpAt
            ? t("sessions:deleteWorktreeDescription", { title: session.title, branch: session.worktree.branch })
            : t("sessions:deleteDescription", { title: session.title })}
        </AlertDialogDescription>
        {error && <p role="alert" className="text-xs leading-[1.45] text-status-danger">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <AlertDialogCancel size="sm" disabled={pending}>{t("sessions:cancelEdit")}</AlertDialogCancel>
          <Button variant="destructive" size="sm" disabled={pending} onClick={() => void submit("delete")}>{t(pending ? "sessions:deleting" : "sessions:delete")}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
