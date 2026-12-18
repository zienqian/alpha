import { useEffect, useState, type FormEvent } from "react";
import { Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { launchTeamChannel, type TeamEmployeeRecord, type TeamRoomRecord } from "./api";
import { TeamAvatar } from "./team-avatar";

export function NewChannelDialog({
  projects,
  employees,
  onCreated,
  onClose,
}: {
  readonly projects: readonly { readonly id: string; readonly name: string }[];
  readonly employees: readonly TeamEmployeeRecord[];
  readonly onCreated: (room: TeamRoomRecord) => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const eligible = employees.filter(e => !e.isHr && e.status === "active");
  const defaultSelected = eligible.filter(e => e.isCore).map(e => e.id);

  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [projectId, setProjectId] = useState<string>(projects[0]?.id ?? "");
  const [mode, setMode] = useState<"standard" | "race">("standard");
  const [selectedMembers, setSelectedMembers] = useState<string[]>(
    defaultSelected.length > 0 ? defaultSelected : eligible.slice(0, 3).map(e => e.id),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  function toggleMember(id: string) {
    setSelectedMembers(prev =>
      prev.includes(id)
        ? (prev.length > 1 ? prev.filter(item => item !== id) : prev)
        : [...prev, id],
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await launchTeamChannel({
        title: trimmedTitle,
        goal: goal.trim() || trimmedTitle,
        ...(projectId ? { projectId } : {}),
        mode,
        ...(selectedMembers.length > 0 ? { memberIds: selectedMembers } : {}),
      });
      onCreated(res.room);
    } catch {
      setError(t("workspace:teamsNewChannelFailed"));
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("workspace:teamsNewChannelTitle")}
      data-slot="dialog-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 dark:bg-black/55"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-border bg-background p-5 shadow-xl"
        onClick={event => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="size-4 text-foreground/80" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">{t("workspace:teamsNewChannelTitle")}</h2>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("workspace:teamsChannelDeleteCancel")}>
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>

        <form onSubmit={e => void handleSubmit(e)} className="space-y-3.5 text-xs">
          <div className="space-y-1">
            <label htmlFor="new-channel-title" className="font-medium text-foreground">
              {t("workspace:teamsNewChannelNameLabel")}
            </label>
            <Input
              id="new-channel-title"
              autoFocus
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t("workspace:teamsNewChannelNamePlaceholder")}
              className="h-9 text-xs"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="new-channel-goal" className="font-medium text-foreground">
              {t("workspace:teamsNewChannelGoalLabel")}
            </label>
            <Textarea
              id="new-channel-goal"
              rows={3}
              value={goal}
              onChange={e => setGoal(e.target.value)}
              placeholder={t("workspace:teamsNewChannelGoalPlaceholder")}
              className="resize-none text-xs"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="new-channel-project" className="font-medium text-foreground">
                {t("workspace:teamsNewChannelProjectLabel")}
              </label>
              <select
                id="new-channel-project"
                value={projectId}
                onChange={e => setProjectId(e.target.value)}
                className="h-8.5 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="">{t("workspace:teamsNewChannelProjectGeneral")}</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <span className="block font-medium text-foreground">{t("workspace:teamsNewChannelModeLabel")}</span>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5">
                <button
                  type="button"
                  onClick={() => setMode("standard")}
                  className={cn(
                    "h-7.5 rounded-md text-[11.5px] font-medium transition-colors",
                    mode === "standard" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("workspace:teamsNewChannelModeStandard")}
                </button>
                <button
                  type="button"
                  onClick={() => setMode("race")}
                  className={cn(
                    "h-7.5 rounded-md text-[11.5px] font-medium transition-colors",
                    mode === "race" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("workspace:teamsNewChannelModeRace")}
                </button>
              </div>
            </div>
          </div>

          {eligible.length > 0 && (
            <div className="space-y-1.5">
              <span className="block font-medium text-foreground">{t("workspace:teamsChannelMembers")}</span>
              <div className="flex flex-wrap gap-1.5">
                {eligible.map(emp => {
                  const active = selectedMembers.includes(emp.id);
                  return (
                    <button
                      key={emp.id}
                      type="button"
                      onClick={() => toggleMember(emp.id)}
                      aria-pressed={active}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-[11.5px] transition-colors",
                        active
                          ? "border-foreground/30 bg-muted font-medium text-foreground"
                          : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <TeamAvatar initial={emp.initial} tone={emp.avatarTone} size="xs" />
                      <span>{emp.name}</span>
                      <span className="text-[10.5px] opacity-70">{emp.role}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {error && <p role="alert" className="text-xs text-status-danger">{error}</p>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("workspace:teamsChannelDeleteCancel")}
            </Button>
            <Button type="submit" size="sm" disabled={!title.trim() || submitting}>
              {submitting ? t("workspace:teamsNewChannelCreating") : t("workspace:teamsNewChannelSubmit")}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
