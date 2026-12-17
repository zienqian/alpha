import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { ArrowUp, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";
import {
  fetchEmployeeProfile,
  fetchTeamRoom,
  sendTeamRoomMessage,
  subscribeTeamRoom,
  type TeamEmployeeProfileView,
  type TeamRoomView,
} from "./api";
import { TeamAvatar } from "./team-avatar";

export function EmployeeDmPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { employeeId: rawId } = useParams<{ employeeId: string }>();
  const employeeId = rawId ? decodeURIComponent(rawId) : "";
  const roomId = employeeId ? `dm:${employeeId}` : "";

  const [view, setView] = useState<TeamRoomView | null>(null);
  const [profile, setProfile] = useState<TeamEmployeeProfileView | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!roomId || !employeeId) return;
    let active = true;
    setView(null);
    setProfile(null);
    setSendError(null);
    setProfileOpen(false);
    void fetchTeamRoom(roomId).then(data => { if (active) setView(data); }).catch(() => undefined);
    void fetchEmployeeProfile(employeeId).then(data => { if (active) setProfile(data); }).catch(() => undefined);
    const unsub = subscribeTeamRoom(roomId, snapshot => {
      if (active) setView(snapshot);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [roomId, employeeId]);

  useEffect(() => {
    if (profileOpen && employeeId) {
      void fetchEmployeeProfile(employeeId).then(setProfile).catch(() => undefined);
    }
  }, [profileOpen, employeeId, view?.sequence]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view?.messages.length]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !roomId || sending) return;
    setSending(true);
    setSendError(null);
    setDraft("");
    try {
      const res = await sendTeamRoomMessage(roomId, content);
      setView(res.room);
    } catch {
      setDraft(content);
      setSendError(t("workspace:teamsSendFailed"));
    } finally {
      setSending(false);
    }
  }

  const employee = profile?.employee ?? view?.members[0];

  if (!employee || !view) {
    return (
      <div id="dm-content" className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        {t("workspace:teamsChannelLoading")}
      </div>
    );
  }

  return (
    <div id="dm-content" tabIndex={-1} className="flex min-h-0 flex-1 overflow-hidden bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <TeamAvatar initial={employee.initial} tone={employee.avatarTone} size="md" />
            <span className="truncate text-[13.5px] font-semibold text-foreground">{employee.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">· {employee.role}</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setProfileOpen(prev => !prev)}
            className={cn("h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground", profileOpen && "bg-muted text-foreground")}
          >
            {t("workspace:teamsDmProfile")}
          </Button>
        </header>

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
          <div className="mx-auto flex w-full max-w-[580px] flex-col gap-2.5">
            {view.messages.map(msg => msg.authorKind === "system" ? (
              <div
                key={msg.id}
                className={cn(
                  "mx-auto max-w-[90%] rounded-full px-3 py-1 text-center text-[11.5px]",
                  /失败|错误|异常|failed|error/i.test(msg.content)
                    ? "bg-destructive/10 text-destructive"
                    : "bg-muted/70 text-muted-foreground",
                )}
              >
                {msg.content}
              </div>
            ) : msg.authorKind === "user" ? (
              <div key={msg.id} className="max-w-[78%] self-end rounded-[18px] rounded-br-[6px] bg-primary px-3.5 py-2 text-[13px] leading-[1.52] text-primary-foreground whitespace-pre-wrap break-words">
                {msg.content}
              </div>
            ) : (
              <div key={msg.id} className="max-w-[82%] self-start rounded-[18px] rounded-bl-[6px] bg-muted/75 px-3.5 py-2.5 text-[13px] leading-[1.55] text-foreground dark:bg-muted/60">
                <Markdown>{msg.content}</Markdown>
                {msg.deliverMeta?.channelId && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = msg.deliverMeta?.channelId;
                      if (targetId) void navigate(`/teams/channels/${encodeURIComponent(targetId)}`);
                    }}
                    className="mt-2 flex w-full items-center justify-between gap-2.5 rounded-[10px] border border-border/80 bg-background px-2.5 py-1.5 text-left text-xs transition-colors hover:border-input"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="size-1.5 shrink-0 rounded-full bg-status-success" />
                      <span className="truncate font-medium text-foreground">{msg.deliverMeta.title}</span>
                      <span className="truncate text-[11px] text-muted-foreground">{msg.deliverMeta.meta}</span>
                    </span>
                    <span className="shrink-0 rounded-md border border-border/80 bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-foreground">
                      {msg.deliverMeta.tag}
                    </span>
                  </button>
                )}
              </div>
            ))}
            {view.busy && (
              <div role="status" className="flex items-center gap-2 self-start rounded-[18px] rounded-bl-[6px] bg-muted/60 px-3.5 py-2 text-xs text-muted-foreground">
                <span className="size-1.5 rounded-full bg-foreground/70 motion-safe:animate-pulse" aria-hidden="true" />
                <span>{t("workspace:teamsDmThinking", { name: employee.name })}</span>
              </div>
            )}
          </div>
        </div>

        <div className="shrink-0 bg-background px-5 pb-4 pt-1.5">
          {sendError && (
            <p role="alert" className="mx-auto mb-1.5 w-full max-w-[580px] px-3 text-xs text-status-danger">{sendError}</p>
          )}
          <form
            onSubmit={e => void handleSubmit(e)}
            className="mx-auto flex h-10 w-full max-w-[580px] items-center gap-1.5 rounded-full border border-border bg-background ps-3.5 pe-1.5 shadow-(--shadow-composer) transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-input focus-within:shadow-(--shadow-composer-focus)"
          >
            <input
              type="text"
              value={draft}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
                  event.preventDefault();
                }
              }}
              placeholder={t("workspace:teamsDmPlaceholder", { name: employee.name })}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/80"
            />
            <button
              type="submit"
              disabled={!draft.trim() || sending}
              aria-label={t("workspace:alfiSend")}
              className={cn(
                "inline-flex size-7.5 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring enabled:active:scale-[0.96]",
                draft.trim() && !sending
                  ? "bg-primary text-primary-foreground hover:bg-primary-hover"
                  : "bg-muted text-muted-foreground",
              )}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
          </form>
        </div>
      </div>

      {profileOpen && profile && (
        <aside className="flex w-64 shrink-0 flex-col border-l border-border/70 bg-sidebar">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 bg-background px-3.5">
            <span className="truncate text-xs font-semibold text-foreground">
              {employee.name} · {t("workspace:teamsDmProfile")}
            </span>
            <Button variant="ghost" size="icon-sm" onClick={() => setProfileOpen(false)} aria-label={t("workspace:closeSidebar")}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3 text-xs text-muted-foreground">
            <div>
              <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmSkills")}</div>
              <div className="flex flex-wrap gap-1.5">
                {profile.skills.map(sk => (
                  <span
                    key={sk.name}
                    title={sk.description}
                    className={cn(
                      "rounded-md border px-2 py-0.5 font-mono text-[11px]",
                      sk.source === "learned"
                        ? "border-status-success-border bg-status-success-bg text-status-success"
                        : sk.source === "find_skills"
                          ? "border-border bg-muted text-foreground"
                          : "border-border bg-background text-foreground/80",
                    )}
                  >
                    {sk.name}
                  </span>
                ))}
              </div>
            </div>

            {employee.isHr ? (
              <>
                {profile.autonomy && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmAutonomy")}</div>
                    <p className="rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-[11.5px] tabular-nums text-foreground/90">
                      {profile.autonomy.enabled
                        ? t("workspace:teamsDmAutonomyOn", {
                          used: profile.autonomy.todayProposalCount,
                          max: profile.autonomy.dailyMaxProposals,
                        })
                        : t("workspace:teamsDmAutonomyOff", {
                          used: profile.autonomy.todayProposalCount,
                          max: profile.autonomy.dailyMaxProposals,
                        })}
                    </p>
                  </div>
                )}
                {profile.cultureMarkdown && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmCulture")}</div>
                    <pre className="whitespace-pre-wrap rounded-lg border border-border/80 bg-background p-2.5 font-mono text-[11px] leading-relaxed text-foreground/85">
                      {profile.cultureMarkdown}
                    </pre>
                  </div>
                )}
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmDormant")}</div>
                  {profile.dormantEmployees && profile.dormantEmployees.length > 0 ? (
                    <ul className="space-y-1">
                      {profile.dormantEmployees.map(d => (
                        <li key={d.id}>• {d.name} · {d.role}</li>
                      ))}
                    </ul>
                  ) : (
                    <p>{t("workspace:teamsDmDormantEmpty")}</p>
                  )}
                </div>
              </>
            ) : (
              <>
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmWorklog")}</div>
                  {profile.worklog.length > 0 ? (
                    <ul className="space-y-1.5">
                      {profile.worklog.map((entry, idx) => (
                        <li key={idx} className="rounded-lg border border-border/70 bg-background p-2">
                          <div className="font-medium text-foreground">{entry.title}</div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground">{entry.summary}</div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>{t("workspace:teamsDmWorklogEmpty")}</p>
                  )}
                </div>

                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsDmMemory")}</div>
                  {profile.memoryHighlights.length > 0 ? (
                    <ul className="space-y-1">
                      {profile.memoryHighlights.map((line, idx) => (
                        <li key={idx}>• {line}</li>
                      ))}
                    </ul>
                  ) : (
                    <p>{t("workspace:teamsDmMemoryEmpty")}</p>
                  )}
                </div>
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
