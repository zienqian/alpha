import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BootstrapPayload,
  IdeContextState,
  InteractionMode,
  PermissionMode,
  ProjectInfo,
  ProviderCatalog,
  ServerConnectionStatus,
  SessionInfo,
  SessionView,
  SnippetAttachment,
  StreamStatus,
} from "../../src/shared/protocol";
import { ApprovalCard } from "./components/ApprovalCard";
import { Composer } from "./components/Composer";
import { EmptyState } from "./components/EmptyState";
import { MessageList } from "./components/MessageList";
import { QueueBar } from "./components/QueueBar";
import { TopBar } from "./components/TopBar";
import { getPersistedState, onHostMessage, postToHost, rpc, setPersistedState } from "./vscode-api";

interface PersistedUiState {
  readonly activeSessionId?: string | null;
  readonly draft?: string;
  readonly draftPermission?: PermissionMode;
  readonly draftInteraction?: InteractionMode;
}

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatPromptWithContext(
  prompt: string,
  ideContext: IdeContextState,
  includeActiveEditor: boolean,
  snippets: readonly SnippetAttachment[],
): string {
  const blocks: string[] = [];

  if (includeActiveEditor && ideContext.activeEditor) {
    const ed = ideContext.activeEditor;
    if (ed.selectedText && ed.selectionStartLine && ed.selectionEndLine) {
      blocks.push(
        `Context from \`${ed.relativePath}:${ed.selectionStartLine}-${ed.selectionEndLine}\`:\n\`\`\`${ed.languageId || ""}\n${ed.selectedText}\n\`\`\``,
      );
    } else {
      blocks.push(`Active file: \`${ed.relativePath}\``);
    }
  }

  for (const snippet of snippets) {
    if (snippet.text && snippet.startLine && snippet.endLine) {
      blocks.push(
        `Context from \`${snippet.relativePath}:${snippet.startLine}-${snippet.endLine}\`:\n\`\`\`${snippet.languageId || ""}\n${snippet.text}\n\`\`\``,
      );
    } else {
      blocks.push(`Referenced file: \`${snippet.relativePath}\``);
    }
  }

  if (blocks.length === 0) return prompt;
  return `${blocks.join("\n\n")}\n\n${prompt}`;
}

export function App() {
  const initialPersisted = useMemo(() => getPersistedState<PersistedUiState>() ?? {}, []);
  const [surface, setSurface] = useState<"sidebar" | "panel">("sidebar");
  const [serverStatus, setServerStatus] = useState<ServerConnectionStatus>("connecting");
  const [serverError, setServerError] = useState<string | undefined>();
  const [workspaceProject, setWorkspaceProject] = useState<ProjectInfo | undefined>();
  const [sessions, setSessions] = useState<readonly SessionInfo[]>([]);
  const [providers, setProviders] = useState<ProviderCatalog | undefined>();
  const [ideContext, setIdeContext] = useState<IdeContextState>({});

  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialPersisted.activeSessionId ?? null);
  const [sessionView, setSessionView] = useState<SessionView | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("connected");
  const [actionError, setActionError] = useState<string | undefined>();

  const [draft, setDraft] = useState(initialPersisted.draft ?? "");
  const [snippets, setSnippets] = useState<readonly SnippetAttachment[]>([]);
  const [includeActiveEditor, setIncludeActiveEditor] = useState(false);
  const [draftPermission, setDraftPermission] = useState<PermissionMode>(initialPersisted.draftPermission ?? "ask");
  const [draftInteraction, setDraftInteraction] = useState<InteractionMode>(initialPersisted.draftInteraction ?? "default");
  const [draftModel, setDraftModel] = useState<{ modelId: string; providerId?: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [answeringApproval, setAnsweringApproval] = useState(false);

  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;

  useEffect(() => {
    setPersistedState<PersistedUiState>({
      activeSessionId,
      draft,
      draftPermission,
      draftInteraction,
    });
  }, [activeSessionId, draft, draftPermission, draftInteraction]);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await rpc<SessionInfo[]>("listSessions");
      setSessions(list);
    } catch {
      // Transient list refresh errors are recovered on next event.
    }
  }, []);

  const loadBootstrap = useCallback(async () => {
    setServerStatus("connecting");
    setServerError(undefined);
    try {
      const data = await rpc<BootstrapPayload>("bootstrap");
      setSurface(data.surface);
      setServerStatus(data.serverStatus);
      setServerError(data.serverError);
      setWorkspaceProject(data.workspaceProject);
      setSessions(data.sessions);
      setProviders(data.providers);
      setIdeContext(data.ideContext);

      if (data.initialSessionId) {
        setActiveSessionId(data.initialSessionId);
      } else if (
        activeSessionRef.current
        && !data.sessions.some(item => item.id === activeSessionRef.current)
      ) {
        setActiveSessionId(null);
      }
    } catch (error) {
      setServerStatus("error");
      setServerError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    postToHost({ type: "webview:ready" });
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    return onHostMessage(message => {
      switch (message.type) {
        case "server:status":
          setServerStatus(message.status);
          setServerError(message.message);
          if (message.workspaceProject) setWorkspaceProject(message.workspaceProject);
          if (message.status === "connected") {
            void refreshSessions();
          }
          break;

        case "sessions:invalidated":
          void refreshSessions();
          break;

        case "session:snapshot":
          if (message.sessionId !== activeSessionRef.current) return;
          setSessionView(prev => {
            if (prev && prev.instanceId === message.view.instanceId && message.view.sequence < prev.sequence) {
              return prev;
            }
            return message.view;
          });
          break;

        case "session:streamStatus":
          if (message.sessionId === activeSessionRef.current) {
            setStreamStatus(message.status);
          }
          break;

        case "ide:context":
          setIdeContext(message.context);
          break;

        case "ide:addSnippet":
          setSnippets(prev => [...prev, message.snippet]);
          break;

        case "ide:newChat":
          setActiveSessionId(null);
          setSessionView(null);
          setActionError(undefined);
          postToHost({ type: "session:subscribe", sessionId: null });
          break;

        case "ide:selectSession":
          setActiveSessionId(message.sessionId);
          break;
      }
    });
  }, [refreshSessions]);

  // Subscribe to SSE whenever activeSessionId changes
  useEffect(() => {
    postToHost({ type: "session:subscribe", sessionId: activeSessionId });
    if (!activeSessionId) {
      setSessionView(null);
      return;
    }
    let cancelled = false;
    void rpc<SessionView>("getSession", { sessionId: activeSessionId })
      .then(view => {
        if (!cancelled && activeSessionRef.current === activeSessionId) {
          setSessionView(prev =>
            prev && prev.instanceId === view.instanceId && view.sequence < prev.sequence ? prev : view,
          );
        }
      })
      .catch(error => {
        if (!cancelled) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId]);

  const currentSessionInfo = useMemo(() => {
    if (sessionView) return sessionView.session;
    if (!activeSessionId) return undefined;
    return sessions.find(item => item.id === activeSessionId);
  }, [sessionView, activeSessionId, sessions]);

  const effectiveModelId = sessionView?.modelId ?? draftModel?.modelId ?? providers?.defaultModelId ?? "";
  const effectiveProviderId = sessionView?.state.providerId ?? draftModel?.providerId ?? providers?.defaultProviderId;
  const effectivePermission: PermissionMode = sessionView?.state.permissionMode ?? draftPermission;
  const effectiveInteraction: InteractionMode = sessionView?.state.interactionMode ?? draftInteraction;
  const busy = Boolean(sessionView?.state.busy);

  const handleNewChat = () => {
    setActiveSessionId(null);
    setSessionView(null);
    setActionError(undefined);
    postToHost({ type: "session:subscribe", sessionId: null });
  };

  const handleSend = async () => {
    const rawText = draft.trim();
    if (!rawText || sending || serverStatus !== "connected") return;

    setSending(true);
    setActionError(undefined);
    const composedInput = formatPromptWithContext(rawText, ideContext, includeActiveEditor, snippets);

    try {
      let targetSessionId = activeSessionId;
      if (!targetSessionId) {
        const created = await rpc<SessionView>("createSession", {
          ...(workspaceProject ? { projectId: workspaceProject.projectId } : {}),
        });
        targetSessionId = created.session.id;
        setActiveSessionId(targetSessionId);
        activeSessionRef.current = targetSessionId;
        setSessionView(created);
        postToHost({ type: "session:subscribe", sessionId: targetSessionId });

        if (draftPermission !== created.state.permissionMode) {
          await rpc<SessionView>("setPermissionMode", { sessionId: targetSessionId, mode: draftPermission }).catch(() => undefined);
        }
        if (draftInteraction !== (created.state.interactionMode ?? "default")) {
          await rpc<SessionView>("setInteractionMode", { sessionId: targetSessionId, mode: draftInteraction }).catch(() => undefined);
        }
        if (draftModel && draftModel.modelId !== created.modelId) {
          await rpc<SessionView>("setModel", {
            sessionId: targetSessionId,
            modelId: draftModel.modelId,
            providerId: draftModel.providerId,
          }).catch(() => undefined);
        }
      }

      const requestId = makeRequestId();
      await rpc("sendMessage", {
        sessionId: targetSessionId,
        requestId,
        input: composedInput,
      });

      setDraft("");
      setSnippets([]);
      setIncludeActiveEditor(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  const handleStop = async () => {
    if (!activeSessionId || !sessionView?.requestId) return;
    try {
      await rpc("cancelRequest", { sessionId: activeSessionId, requestId: sessionView.requestId });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleApproval = async (allow: boolean) => {
    if (!activeSessionId || !sessionView?.requestId || !sessionView.approvalId) return;
    setAnsweringApproval(true);
    try {
      await rpc("answerApproval", {
        sessionId: activeSessionId,
        requestId: sessionView.requestId,
        approvalId: sessionView.approvalId,
        allow,
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setAnsweringApproval(false);
    }
  };

  const handleSelectModel = async (modelId: string, providerId?: string) => {
    setDraftModel({ modelId, providerId });
    if (!activeSessionId) return;
    try {
      const updated = await rpc<SessionView>("setModel", {
        sessionId: activeSessionId,
        modelId,
        ...(providerId !== undefined ? { providerId } : {}),
      });
      setSessionView(updated);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSelectPermission = async (mode: PermissionMode) => {
    setDraftPermission(mode);
    if (!activeSessionId) return;
    try {
      const updated = await rpc<SessionView>("setPermissionMode", {
        sessionId: activeSessionId,
        mode,
      });
      setSessionView(updated);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleToggleInteraction = async () => {
    const next: InteractionMode = effectiveInteraction === "plan" ? "default" : "plan";
    setDraftInteraction(next);
    if (!activeSessionId) return;
    try {
      const updated = await rpc<SessionView>("setInteractionMode", {
        sessionId: activeSessionId,
        mode: next,
      });
      setSessionView(updated);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      await rpc("renameSession", { sessionId, title });
      await refreshSessions();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await rpc("deleteSession", { sessionId });
      if (activeSessionId === sessionId) {
        handleNewChat();
      }
      await refreshSessions();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSteerQueue = async (requestId: string) => {
    if (!activeSessionId) return;
    try {
      const updated = await rpc<SessionView>("updateQueue", {
        sessionId: activeSessionId,
        action: { requestId, action: "steer" },
      });
      setSessionView(updated);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRemoveQueue = async (requestId: string) => {
    if (!activeSessionId) return;
    try {
      await rpc("cancelRequest", {
        sessionId: activeSessionId,
        requestId,
        queuedOnly: true,
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const workspaceSessions = useMemo(() => {
    if (!workspaceProject) return sessions;
    const scoped = sessions.filter(item => item.projectId === workspaceProject.projectId);
    return scoped.length > 0 ? scoped : sessions;
  }, [sessions, workspaceProject]);

  const hasMessages = (sessionView?.state.messages.length ?? 0) > 0;

  return (
    <div className="ac-shell">
      <TopBar
        surface={surface}
        serverStatus={serverStatus}
        currentSession={currentSessionInfo}
        sessions={sessions}
        workspaceProject={workspaceProject}
        onSelectSession={id => {
          setActionError(undefined);
          setActiveSessionId(id);
        }}
        onNewChat={handleNewChat}
        onRenameSession={handleRenameSession}
        onDeleteSession={handleDeleteSession}
        onOpenInEditorTab={() => postToHost({ type: "ide:openInEditorTab", sessionId: activeSessionId })}
        onReconnect={() => {
          postToHost({ type: "server:reconnect" });
          void loadBootstrap();
        }}
      />

      {serverStatus === "connecting" && (
        <div className="ac-banner ac-banner--info">
          <span>Connecting to local AlphaCode server…</span>
        </div>
      )}

      {serverStatus === "error" && (
        <div className="ac-banner">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {serverError || "Unable to connect to local AlphaCode App Server."}
          </span>
          <button
            type="button"
            className="ac-banner-action"
            onClick={() => {
              postToHost({ type: "server:reconnect" });
              void loadBootstrap();
            }}
          >
            Retry
          </button>
        </div>
      )}

      {serverStatus === "connected" && activeSessionId && streamStatus === "reconnecting" && (
        <div className="ac-banner ac-banner--info">
          <span>Reconnecting to session stream…</span>
        </div>
      )}

      {(actionError || sessionView?.state.error) && (
        <div className="ac-banner">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {actionError || sessionView?.state.error}
          </span>
          <button
            type="button"
            className="ac-banner-action"
            onClick={() => setActionError(undefined)}
          >
            Dismiss
          </button>
        </div>
      )}

      {hasMessages && sessionView ? (
        <MessageList
          messages={sessionView.state.messages}
          busy={busy}
          phase={sessionView.state.phase}
          modelActivity={sessionView.state.modelActivity}
          onOpenFile={(path, line) => postToHost({ type: "ide:openFile", path, line })}
          onOpenExternal={url => postToHost({ type: "ide:openExternal", url })}
          onCopyText={text => postToHost({ type: "ide:copyText", text })}
        />
      ) : (
        <EmptyState
          workspaceName={ideContext.workspaceName ?? workspaceProject?.name}
          recentSessions={workspaceSessions}
          onSelectSession={id => {
            setActionError(undefined);
            setActiveSessionId(id);
          }}
        />
      )}

      {sessionView?.state.approval && (
        <ApprovalCard
          approval={sessionView.state.approval}
          busy={answeringApproval}
          onDecision={allow => void handleApproval(allow)}
        />
      )}

      <div className="ac-dock">
        <QueueBar
          items={sessionView?.state.queuedRequests ?? []}
          canSteer={Boolean(sessionView?.state.canSteer)}
          onSteer={id => void handleSteerQueue(id)}
          onRemove={id => void handleRemoveQueue(id)}
        />

        <Composer
          draft={draft}
          onDraftChange={setDraft}
          onSend={() => void handleSend()}
          onStop={() => void handleStop()}
          disabled={serverStatus !== "connected" || sending}
          busy={busy}
          canQueue={Boolean(sessionView?.state.canQueue)}
          modelId={effectiveModelId}
          providerId={effectiveProviderId}
          providers={providers}
          permissionMode={effectivePermission}
          interactionMode={effectiveInteraction}
          contextUsage={sessionView?.state.contextUsage}
          settingsDisabled={busy || Boolean(sessionView?.state.settingsSaving) || serverStatus !== "connected"}
          activeEditor={ideContext.activeEditor}
          includeActiveEditor={includeActiveEditor}
          onToggleActiveEditor={() => setIncludeActiveEditor(prev => !prev)}
          snippets={snippets}
          onRemoveSnippet={id => setSnippets(prev => prev.filter(s => s.id !== id))}
          onSelectModel={(modelId, providerId) => void handleSelectModel(modelId, providerId)}
          onSelectPermission={mode => void handleSelectPermission(mode)}
          onToggleInteractionMode={() => void handleToggleInteraction()}
        />
      </div>
    </div>
  );
}
