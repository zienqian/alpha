package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/pkg/handsproto"
)

var (
	ErrSessionBusy         = errors.New("session already has an active run")
	ErrApprovalStale       = errors.New("approval is no longer pending")
	ErrRunNotActive        = errors.New("run is not active")
	ErrWorkspaceNodeNA     = errors.New("workspace node not found")
	ErrNodeOffline         = errors.New("workspace node is currently offline")
	ErrTokenBudgetExceeded = errors.New("daily token budget exceeded")
)

// HandsRPC is satisfied by *nodehub.Hub to invoke remote workspace methods without circular imports.
type HandsRPC interface {
	Invoke(ctx context.Context, nodeID, workspaceID, method string, params any) (*handsproto.RPCResponsePayload, error)
}

type CreateSessionInput struct {
	AgentID         string
	WorkspaceID     *string
	Title           string
	PermissionMode  string
	InteractionMode string
	ReasoningEffort string
	ModelID         string
	ProviderID      string
	WorktreeName    string
	CreateWorktree  bool
}

type UpdateSessionInput struct {
	Title           *string
	PermissionMode  *string
	InteractionMode *string
	ReasoningEffort *string
	ModelID         *string
	ProviderID      *string
	Status          *model.SessionStatus
}

type ListSessionsResult struct {
	Items  []model.Session `json:"items"`
	Total  int64           `json:"total"`
	Limit  int             `json:"limit"`
	Offset int             `json:"offset"`
}

type StartRunInput struct {
	RequestID     string
	Input         string
	AttachmentIDs []string
	MaxBudgetUSD  float64
	QueueIfBusy   bool
}

type UsageSummary struct {
	DateUTC          string `json:"date_utc"`
	InputTokens      int64  `json:"input_tokens"`
	OutputTokens     int64  `json:"output_tokens"`
	TotalTokens      int64  `json:"total_tokens"`
	DailyTokenBudget int64  `json:"daily_token_budget"`
	RemainingTokens  *int64 `json:"remaining_tokens,omitempty"`
}

type SessionSearchHit struct {
	Session    model.Session `json:"session"`
	MatchCount int           `json:"matchCount"`
	Snippets   []any         `json:"snippets"`
}

type SessionService interface {
	CreateSession(ctx context.Context, ownerID string, input CreateSessionInput) (*model.Session, error)
	GetSession(ctx context.Context, ownerID, sessionID string) (*model.Session, error)
	ListSessions(ctx context.Context, ownerID string, limit, offset int) (*ListSessionsResult, error)
	UpdateSession(ctx context.Context, ownerID, sessionID string, patch UpdateSessionInput) (*model.Session, error)
	DeleteSession(ctx context.Context, ownerID, sessionID string) error
	SearchSessions(ctx context.Context, ownerID, query string) ([]SessionSearchHit, error)
	ListMessages(ctx context.Context, ownerID, sessionID string) ([]model.Message, error)
	ListRuns(ctx context.Context, ownerID, sessionID string, limit int) ([]model.Run, error)

	StartRun(ctx context.Context, ownerID, sessionID string, input StartRunInput) (*model.Run, bool, error)
	GetRun(ctx context.Context, ownerID, runID string) (*model.Run, error)
	GetActiveRun(ctx context.Context, ownerID, sessionID string) (*model.Run, error)
	CancelRun(ctx context.Context, ownerID, runID string) error
	SteerRun(ctx context.Context, ownerID, runID, input string) (bool, error)
	ListPendingApprovals(ctx context.Context, ownerID, runID string) ([]model.ToolApproval, error)
	DecideApproval(ctx context.Context, ownerID, runID, callID string, allow bool) error
	DecideApprovalWithScope(ctx context.Context, ownerID, runID, callID string, allow bool, scope, rule string) error
	StreamRunEvents(ctx context.Context, ownerID, runID string, afterEventID int64, send func(model.RunEvent) error) error
	GetUsageSummary(ctx context.Context, ownerID string) (*UsageSummary, error)

	// Queue management
	ListQueue(ctx context.Context, ownerID, sessionID string) ([]model.SessionQueueItem, error)
	ManageQueue(ctx context.Context, ownerID, sessionID, requestID, action, input, expectedInput, beforeRequestID string) error
	CancelQueued(ctx context.Context, ownerID, sessionID, requestID string) error

	// Fork, Export, Checkpoints & Rewind
	ForkSession(ctx context.Context, ownerID, sessionID string, turnCount int, title string) (*model.Session, error)
	ExportSession(ctx context.Context, ownerID, sessionID, format string, includeTools, includeOutputs, redactSecrets bool) (string, string, int, error)
	GetCheckpoints(ctx context.Context, ownerID, sessionID string, targetTurn int) (map[string]any, error)
	RewindSession(ctx context.Context, ownerID, sessionID string, turnIndex int, mode string) (map[string]any, error)

	// Uploads & Artifacts
	UploadFile(ctx context.Context, ownerID, sessionID, name, mediaType string, data []byte) (*model.SessionUpload, error)
	GetUpload(ctx context.Context, ownerID, sessionID, uploadID string) (*model.SessionUpload, error)
	ListUploads(ctx context.Context, ownerID, sessionID string) ([]model.SessionUpload, error)
	DeleteUpload(ctx context.Context, ownerID, sessionID, uploadID string) error
	GetArtifact(ctx context.Context, ownerID, sessionID, artifactID string) (*model.SessionArtifact, error)

	// Traces
	ListTraces(ctx context.Context, ownerID, sessionID string, limit int) ([]model.TraceRun, error)
	GetTrace(ctx context.Context, ownerID, sessionID, traceID string) (*model.TraceRun, error)
	FindTraceByReply(ctx context.Context, ownerID, sessionID, replyID string) (*model.TraceRun, error)

	// Remote Workspace Operations (Git, Files, Worktree via NodeHub)
	GetWorkspaceGitSnapshot(ctx context.Context, ownerID, workspaceID, subpath string) (*handsproto.GitSnapshotResponse, error)
	ApplyWorkspaceGitAction(ctx context.Context, ownerID, workspaceID, action, path, subpath string) (*handsproto.GitSnapshotResponse, error)
	SearchWorkspaceFiles(ctx context.Context, ownerID, workspaceID, query string, limit int) ([]map[string]any, error)
	ReadWorkspaceFile(ctx context.Context, ownerID, workspaceID, path string) (*handsproto.FSReadResponse, error)
	GetSessionWorktreeStatus(ctx context.Context, ownerID, sessionID string) (map[string]any, error)
	MergeSessionWorktree(ctx context.Context, ownerID, sessionID, commitMsg string, cleanup bool) (map[string]any, error)
	CleanupSessionWorktree(ctx context.Context, ownerID, sessionID string, deleteBranch bool) (map[string]any, error)

	// Broadcast global session update subscription
	SubscribeSessionUpdates(ownerID string) (<-chan string, func())
	Close()
}

type sessionService struct {
	log              *slog.Logger
	sessions         repository.SessionRepository
	runs             repository.RunRepository
	messages         repository.MessageRepository
	approvals        repository.ApprovalRepository
	events           repository.RunEventRepository
	agents           repository.AgentRepository
	workspaces       repository.WorkspaceRepository
	nodes            repository.NodeRepository
	queue            repository.SessionQueueRepository
	uploads          repository.SessionUploadRepository
	checkpoints      repository.FileCheckpointRepository
	contextCP        repository.ContextCheckpointRepository
	artifacts        repository.SessionArtifactRepository
	traces           repository.TraceRepository
	settings         SettingsService
	userSettings     repository.UserSettingsRepository
	nodeChecker      NodeDisconnector
	handsRPC         HandsRPC
	bus              *eventbus.Bus
	brain            brainclient.Client
	metrics          *metrics.Registry
	handsGatewayURL  string
	dailyTokenBudget int64

	mu         sync.Mutex
	activeRuns map[string]context.CancelFunc
	subMu      sync.RWMutex
	ownerSubs  map[string]map[chan string]struct{}
}

type SessionServiceDeps struct {
	Log              *slog.Logger
	Sessions         repository.SessionRepository
	Runs             repository.RunRepository
	Messages         repository.MessageRepository
	Approvals        repository.ApprovalRepository
	Events           repository.RunEventRepository
	Agents           repository.AgentRepository
	Workspaces       repository.WorkspaceRepository
	Nodes            repository.NodeRepository
	Queue            repository.SessionQueueRepository
	Uploads          repository.SessionUploadRepository
	Checkpoints      repository.FileCheckpointRepository
	ContextCP        repository.ContextCheckpointRepository
	Artifacts        repository.SessionArtifactRepository
	Traces           repository.TraceRepository
	Settings         SettingsService
	UserSettings     repository.UserSettingsRepository
	NodeChecker      NodeDisconnector
	HandsRPC         HandsRPC
	Bus              *eventbus.Bus
	Brain            brainclient.Client
	Metrics          *metrics.Registry
	HandsGatewayURL  string
	DailyTokenBudget int64
}

func NewSessionService(deps SessionServiceDeps) SessionService {
	return &sessionService{
		log:              deps.Log,
		sessions:         deps.Sessions,
		runs:             deps.Runs,
		messages:         deps.Messages,
		approvals:        deps.Approvals,
		events:           deps.Events,
		agents:           deps.Agents,
		workspaces:       deps.Workspaces,
		nodes:            deps.Nodes,
		queue:            deps.Queue,
		uploads:          deps.Uploads,
		checkpoints:      deps.Checkpoints,
		contextCP:        deps.ContextCP,
		artifacts:        deps.Artifacts,
		traces:           deps.Traces,
		settings:         deps.Settings,
		userSettings:     deps.UserSettings,
		nodeChecker:      deps.NodeChecker,
		handsRPC:         deps.HandsRPC,
		bus:              deps.Bus,
		brain:            deps.Brain,
		metrics:          deps.Metrics,
		handsGatewayURL:  deps.HandsGatewayURL,
		dailyTokenBudget: deps.DailyTokenBudget,
		activeRuns:       make(map[string]context.CancelFunc),
		ownerSubs:        make(map[string]map[chan string]struct{}),
	}
}

func (s *sessionService) notifyOwner(ownerID, scope string) {
	s.subMu.RLock()
	subs := s.ownerSubs[ownerID]
	for ch := range subs {
		select {
		case ch <- scope:
		default:
		}
	}
	s.subMu.RUnlock()
}

func (s *sessionService) SubscribeSessionUpdates(ownerID string) (<-chan string, func()) {
	ch := make(chan string, 16)
	s.subMu.Lock()
	if s.ownerSubs[ownerID] == nil {
		s.ownerSubs[ownerID] = make(map[chan string]struct{})
	}
	s.ownerSubs[ownerID][ch] = struct{}{}
	s.subMu.Unlock()
	return ch, func() {
		s.subMu.Lock()
		if subs := s.ownerSubs[ownerID]; subs != nil {
			delete(subs, ch)
			if len(subs) == 0 {
				delete(s.ownerSubs, ownerID)
			}
		}
		s.subMu.Unlock()
	}
}

func (s *sessionService) Close() {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.activeRuns))
	for id, fn := range s.activeRuns {
		cancels = append(cancels, fn)
		delete(s.activeRuns, id)
	}
	s.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

func (s *sessionService) CreateSession(ctx context.Context, ownerID string, input CreateSessionInput) (*model.Session, error) {
	agentID := strings.TrimSpace(input.AgentID)
	if agentID == "" {
		// Ensure a default cloud agent exists for Web/API convenience.
		agents, _, err := s.agents.List(ctx, ownerID, 1, 0)
		if err == nil && len(agents) > 0 {
			agentID = agents[0].ID
		} else {
			defaultModel := "gpt-4o"
			if s.settings != nil {
				m, _ := s.settings.ResolveProviderConfig(ctx, ownerID, input.ProviderID, input.ModelID)
				if m != "" {
					defaultModel = m
				}
			}
			ag := &model.Agent{
				OwnerID:      ownerID,
				Name:         "AlphaCode Cloud Agent",
				Description:  "Default cloud coding agent",
				Model:        defaultModel,
				SystemPrompt: "You are AlphaCode, an expert software engineering assistant.",
				MaxSteps:     32,
				Status:       model.AgentStatusIdle,
			}
			if err := s.agents.Create(ctx, ag); err != nil {
				return nil, err
			}
			agentID = ag.ID
		}
	} else {
		if _, err := s.agents.GetByID(ctx, ownerID, agentID); err != nil {
			return nil, err
		}
	}

	var ws *model.Workspace
	if input.WorkspaceID != nil && strings.TrimSpace(*input.WorkspaceID) != "" {
		var err error
		ws, err = s.workspaces.GetByID(ctx, ownerID, *input.WorkspaceID)
		if err != nil {
			return nil, err
		}
	} else {
		input.WorkspaceID = nil
	}

	permMode := strings.TrimSpace(input.PermissionMode)
	if permMode == "" {
		if ws != nil {
			permMode = string(ws.PermissionMode)
		} else {
			permMode = "ask"
		}
	}
	interMode := strings.TrimSpace(input.InteractionMode)
	if interMode == "" {
		interMode = "default"
	}
	reasoning := strings.TrimSpace(input.ReasoningEffort)
	if reasoning == "" {
		reasoning = "off"
	}

	var worktreeJSON string
	if input.CreateWorktree && ws != nil && s.handsRPC != nil {
		if node, nErr := s.nodes.GetByID(ctx, ownerID, ws.NodeID); nErr == nil {
			resp, rErr := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitWorktree, handsproto.GitWorktreeRequest{
				Op:   "create",
				Name: input.WorktreeName,
			})
			if rErr == nil && resp != nil && resp.OK {
				var wt handsproto.GitWorktreeResponse
				if json.Unmarshal(resp.Result, &wt) == nil && wt.Path != "" {
					b, _ := json.Marshal(map[string]any{
						"path":       wt.Path,
						"branch":     wt.Branch,
						"baseBranch": wt.BaseBranch,
						"baseCommit": wt.BaseCommit,
						"repoRoot":   ws.Alias,
						"createdAt":  time.Now().UTC().Format(time.RFC3339),
					})
					worktreeJSON = string(b)
				}
			}
		}
	}

	session := &model.Session{
		OwnerID:         ownerID,
		AgentID:         agentID,
		WorkspaceID:     input.WorkspaceID,
		Title:           strings.TrimSpace(input.Title),
		TitleStatus:     "ready",
		Status:          model.SessionStatusActive,
		PermissionMode:  permMode,
		InteractionMode: interMode,
		ReasoningEffort: reasoning,
		ProviderID:      strings.TrimSpace(input.ProviderID),
		ModelID:         strings.TrimSpace(input.ModelID),
		WorktreeJSON:    worktreeJSON,
	}
	if err := s.sessions.Create(ctx, session); err != nil {
		return nil, err
	}
	s.notifyOwner(ownerID, "sessions")
	return session, nil
}

func (s *sessionService) GetSession(ctx context.Context, ownerID, sessionID string) (*model.Session, error) {
	return s.sessions.GetByID(ctx, ownerID, sessionID)
}

func (s *sessionService) ListSessions(ctx context.Context, ownerID string, limit, offset int) (*ListSessionsResult, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	items, total, err := s.sessions.ListByOwner(ctx, ownerID, limit, offset)
	if err != nil {
		return nil, err
	}
	return &ListSessionsResult{
		Items:  items,
		Total:  total,
		Limit:  limit,
		Offset: offset,
	}, nil
}

func (s *sessionService) UpdateSession(ctx context.Context, ownerID, sessionID string, patch UpdateSessionInput) (*model.Session, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	if patch.Title != nil {
		sess.Title = strings.TrimSpace(*patch.Title)
		sess.TitleStatus = "ready"
	}
	if patch.PermissionMode != nil {
		sess.PermissionMode = strings.TrimSpace(*patch.PermissionMode)
	}
	if patch.InteractionMode != nil {
		sess.InteractionMode = strings.TrimSpace(*patch.InteractionMode)
	}
	if patch.ReasoningEffort != nil {
		sess.ReasoningEffort = strings.TrimSpace(*patch.ReasoningEffort)
	}
	if patch.ModelID != nil {
		sess.ModelID = strings.TrimSpace(*patch.ModelID)
	}
	if patch.ProviderID != nil {
		sess.ProviderID = strings.TrimSpace(*patch.ProviderID)
	}
	if patch.Status != nil {
		sess.Status = *patch.Status
	}
	if err := s.sessions.Update(ctx, sess); err != nil {
		return nil, err
	}
	s.notifyOwner(ownerID, "session:"+sessionID)
	return sess, nil
}

func (s *sessionService) DeleteSession(ctx context.Context, ownerID, sessionID string) error {
	if err := s.sessions.Delete(ctx, ownerID, sessionID); err != nil {
		return err
	}
	s.notifyOwner(ownerID, "sessions")
	return nil
}

func (s *sessionService) ListMessages(ctx context.Context, ownerID, sessionID string) ([]model.Message, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	return s.messages.ListBySession(ctx, sessionID)
}

func (s *sessionService) ListRuns(ctx context.Context, ownerID, sessionID string, limit int) ([]model.Run, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	return s.runs.ListBySession(ctx, sessionID, limit)
}

func (s *sessionService) GetActiveRun(ctx context.Context, ownerID, sessionID string) (*model.Run, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	return s.runs.GetActiveRun(ctx, sessionID)
}

func (s *sessionService) GetUsageSummary(ctx context.Context, ownerID string) (*UsageSummary, error) {
	now := time.Now().UTC()
	dayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	totals, err := s.runs.SumUserTokensSince(ctx, ownerID, dayStart)
	if err != nil {
		return nil, err
	}
	total := totals.InputTokens + totals.OutputTokens
	summary := &UsageSummary{
		DateUTC:          dayStart.Format("2006-01-02"),
		InputTokens:      totals.InputTokens,
		OutputTokens:     totals.OutputTokens,
		TotalTokens:      total,
		DailyTokenBudget: s.dailyTokenBudget,
	}
	if s.dailyTokenBudget > 0 {
		rem := s.dailyTokenBudget - total
		if rem < 0 {
			rem = 0
		}
		summary.RemainingTokens = &rem
	}
	return summary, nil
}

func (s *sessionService) StartRun(ctx context.Context, ownerID, sessionID string, input StartRunInput) (*model.Run, bool, error) {
	session, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, false, err
	}

	reqID := strings.TrimSpace(input.RequestID)
	if reqID == "" {
		reqID = uuid.NewString()
	}

	if existing, err := s.runs.GetByRequestID(ctx, sessionID, reqID); err == nil {
		return existing, true, nil
	}

	if s.dailyTokenBudget > 0 {
		summary, err := s.GetUsageSummary(ctx, ownerID)
		if err != nil {
			return nil, false, err
		}
		if summary.TotalTokens >= s.dailyTokenBudget {
			return nil, false, ErrTokenBudgetExceeded
		}
	}

	busy, err := s.runs.HasActiveRun(ctx, sessionID)
	if err != nil {
		return nil, false, err
	}
	if busy {
		if input.QueueIfBusy && s.queue != nil {
			attJSON, _ := json.Marshal(input.AttachmentIDs)
			_ = s.queue.Enqueue(ctx, &model.SessionQueueItem{
				SessionID:         sessionID,
				OwnerID:           ownerID,
				RequestID:         reqID,
				InputText:         input.Input,
				AttachmentIDsJSON: string(attJSON),
			})
			s.notifyOwner(ownerID, "session:"+sessionID)
			return &model.Run{
				ID:        reqID,
				SessionID: sessionID,
				OwnerID:   ownerID,
				RequestID: reqID,
				Status:    model.RunStatusQueued,
				InputText: input.Input,
			}, false, nil
		}
		return nil, false, ErrSessionBusy
	}

	agent, err := s.agents.GetByID(ctx, ownerID, session.AgentID)
	if err != nil {
		return nil, false, err
	}

	var wsRef *brainclient.WorkspaceRef
	if session.WorkspaceID != nil {
		ws, err := s.workspaces.GetByID(ctx, ownerID, *session.WorkspaceID)
		if err != nil {
			return nil, false, err
		}
		node, err := s.nodes.GetByID(ctx, ownerID, ws.NodeID)
		if err != nil {
			return nil, false, ErrWorkspaceNodeNA
		}
		if s.nodeChecker != nil && !s.nodeChecker.IsOnline(node.ID) {
			return nil, false, ErrNodeOffline
		}
		permMode := session.PermissionMode
		if permMode == "" {
			permMode = string(ws.PermissionMode)
		}
		wsRef = &brainclient.WorkspaceRef{
			NodeID:         node.ID,
			WorkspaceID:    ws.RemoteID,
			Alias:          ws.Alias,
			ReadOnly:       ws.ReadOnly,
			PermissionMode: permMode,
			OS:             node.OS,
		}
	}

	historyRows, err := s.messages.ListBySession(ctx, sessionID)
	if err != nil {
		return nil, false, err
	}
	historyRaw := make([]json.RawMessage, 0, len(historyRows))
	userTurns := 0
	for _, row := range historyRows {
		if row.Role == "user" {
			userTurns++
		}
		if strings.TrimSpace(row.ContentJSON) != "" {
			historyRaw = append(historyRaw, json.RawMessage(row.ContentJSON))
		}
	}

	now := time.Now().UTC()
	run := &model.Run{
		SessionID: sessionID,
		OwnerID:   ownerID,
		RequestID: reqID,
		Status:    model.RunStatusRunning,
		InputText: input.Input,
		StartedAt: &now,
	}
	if err := s.runs.Create(ctx, run); err != nil {
		if errors.Is(err, repository.ErrConflict) {
			if existing, gErr := s.runs.GetByRequestID(ctx, sessionID, reqID); gErr == nil {
				return existing, true, nil
			}
		}
		return nil, false, err
	}

	// Resolve effective model & dynamic provider configuration from PostgreSQL.
	targetModel := session.ModelID
	if targetModel == "" {
		targetModel = agent.Model
	}
	var provCfg *brainclient.ProviderConfig
	if s.settings != nil {
		resolvedModel, cfg := s.settings.ResolveProviderConfig(ctx, ownerID, session.ProviderID, targetModel)
		if resolvedModel != "" {
			targetModel = resolvedModel
		}
		provCfg = cfg
	}

	// Assemble full local-parity runtime context from PostgreSQL.
	var (
		globalInstr string
		permRules   *brainclient.PermissionRules
		skills      []brainclient.SkillSpec
		hooks       []brainclient.HookSpec
		mcpServers  []brainclient.MCPServerSpec
		memEnabled  bool
		memEntries  []brainclient.MemoryEntrySpec
		attachments []brainclient.AttachmentSpec
		ctxCPJson   string
	)
	if s.userSettings != nil {
		if us, err := s.userSettings.GetOrDefault(ctx, ownerID); err == nil {
			globalInstr = us.GlobalInstructions
		}
	}
	if s.settings != nil {
		permRules, _ = s.settings.LoadBrainPermissionRules(ctx, ownerID, session.WorkspaceID)
		skills, _ = s.settings.LoadBrainSkills(ctx, ownerID, session.WorkspaceID)
		hooks, _ = s.settings.LoadBrainHooks(ctx, ownerID, session.WorkspaceID)
		mcpServers, _ = s.settings.LoadBrainMCPServers(ctx, ownerID, session.WorkspaceID)
		memEnabled, memEntries, _ = s.settings.LoadBrainMemory(ctx, ownerID, session.WorkspaceID)
	}
	if s.uploads != nil && len(input.AttachmentIDs) > 0 {
		if ups, err := s.uploads.ListByIDs(ctx, ownerID, sessionID, input.AttachmentIDs); err == nil {
			for _, u := range ups {
				spec := brainclient.AttachmentSpec{
					ID:        u.ID,
					Name:      u.Name,
					MediaType: u.MediaType,
					Size:      u.Size,
				}
				if strings.HasPrefix(u.MediaType, "image/") {
					spec.DataBase64 = base64.StdEncoding.EncodeToString(u.Data)
				} else if utf8.Valid(u.Data) && len(u.Data) <= 128*1024 {
					spec.TextContent = string(u.Data)
				}
				attachments = append(attachments, spec)
			}
		}
	}
	if s.contextCP != nil {
		if cp, err := s.contextCP.LatestBySession(ctx, sessionID); err == nil {
			ctxCPJson = cp.PayloadJSON
		}
	}
	var initialPlan json.RawMessage
	if trimmedPlan := strings.TrimSpace(session.PlanJSON); trimmedPlan != "" {
		if planHasOpenSteps([]byte(trimmedPlan)) {
			initialPlan = json.RawMessage(trimmedPlan)
		} else {
			session.PlanJSON = ""
			_ = s.sessions.Update(ctx, session)
		}
	}
	var prevUsage *brainclient.PreviousUsage
	if strings.TrimSpace(session.SessionUsageJSON) != "" {
		var pu brainclient.PreviousUsage
		if json.Unmarshal([]byte(session.SessionUsageJSON), &pu) == nil {
			prevUsage = &pu
		}
	}

	subagentsEnabled := true
	brainReq := brainclient.RunRequest{
		RunID:                 run.ID,
		SessionID:             sessionID,
		RequestID:             reqID,
		Model:                 targetModel,
		Provider:              provCfg,
		SystemPrompt:          agent.SystemPrompt,
		GlobalInstructions:    globalInstr,
		MaxSteps:              agent.MaxSteps,
		MaxBudgetUSD:          input.MaxBudgetUSD,
		Input:                 input.Input,
		HistoryMessages:       historyRaw,
		Workspace:             wsRef,
		HandsGatewayURL:       s.handsGatewayURL,
		PermissionMode:        session.PermissionMode,
		InteractionMode:       session.InteractionMode,
		ReasoningEffort:       session.ReasoningEffort,
		PermissionRules:       permRules,
		Skills:                skills,
		Hooks:                 hooks,
		MCPServers:            mcpServers,
		InitialPlan:           initialPlan,
		Attachments:           attachments,
		MemoryEntries:         memEntries,
		MemoryEnabled:         memEnabled,
		ContextCheckpointJSON: ctxCPJson,
		TurnIndex:             userTurns + 1,
		Subagents:             &subagentsEnabled,
		PreviousUsage:         prevUsage,
	}

	// Auto-generate title asynchronously on first turn if session has no title yet.
	if strings.TrimSpace(session.Title) == "" && userTurns == 0 {
		go s.autoGenerateTitle(ownerID, sessionID, targetModel, provCfg, input.Input)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.activeRuns[run.ID] = cancel
	s.mu.Unlock()

	s.metrics.IncRunsActive(1)
	s.notifyOwner(ownerID, "session:"+sessionID)
	go s.executeRunBackground(runCtx, cancel, session, run, brainReq)
	return run, false, nil
}

func (s *sessionService) autoGenerateTitle(ownerID, sessionID, modelID string, provCfg *brainclient.ProviderConfig, input string) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	title, err := s.brain.GenerateTitle(ctx, modelID, provCfg, input)
	if err != nil || strings.TrimSpace(title) == "" {
		trimmed := strings.TrimSpace(input)
		if len(trimmed) > 48 {
			trimmed = trimmed[:48]
		}
		title = trimmed
	}
	if title == "" {
		return
	}
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil || strings.TrimSpace(sess.Title) != "" {
		return
	}
	sess.Title = title
	sess.TitleStatus = "ready"
	_ = s.sessions.Update(ctx, sess)
	s.notifyOwner(ownerID, "session:"+sessionID)
}

func (s *sessionService) executeRunBackground(
	ctx context.Context,
	cancel context.CancelFunc,
	session *model.Session,
	run *model.Run,
	brainReq brainclient.RunRequest,
) {
	defer func() {
		s.metrics.IncRunsActive(-1)
		cancel()
		s.mu.Lock()
		delete(s.activeRuns, run.ID)
		s.mu.Unlock()
		s.bus.CloseRun(run.ID)
		s.notifyOwner(run.OwnerID, "session:"+run.SessionID)
		// Drain next queued request if any.
		s.drainQueue(run.OwnerID, run.SessionID)
	}()

	terminalHandled := false

	emitPersisted := func(eventType string, payloadJSON string) {
		evt := model.RunEvent{
			RunID:       run.ID,
			SessionID:   run.SessionID,
			Type:        eventType,
			PayloadJSON: payloadJSON,
			CreatedAt:   time.Now().UTC(),
		}
		if err := s.events.Append(context.Background(), &evt); err != nil {
			s.log.Error("failed to persist run event", slog.String("run_id", run.ID), slog.Any("error", err))
			return
		}
		s.bus.Publish(evt)
		s.notifyOwner(run.OwnerID, "session:"+run.SessionID)
	}

	err := s.brain.ExecuteRun(ctx, brainReq, func(evt brainclient.BrainEvent) {
		switch evt.Type {
		case "approval.required":
			approval := &model.ToolApproval{
				RunID:       run.ID,
				CallID:      evt.CallID,
				ToolName:    evt.Name,
				Digest:      evt.Digest,
				PreviewJSON: string(evt.Preview),
				Status:      model.ApprovalStatusPending,
			}
			_ = s.approvals.Create(context.Background(), approval)
			_ = s.runs.UpdateStatus(context.Background(), run.ID, model.RunStatusAwaitingApproval)
			emitPersisted(evt.Type, string(evt.Raw))

		case "approval.resolved":
			_ = s.runs.UpdateStatus(context.Background(), run.ID, model.RunStatusRunning)
			emitPersisted(evt.Type, string(evt.Raw))

		case "file.changed":
			s.handleFileChangedEvent(run.OwnerID, run.SessionID, run.ID, evt)
			emitPersisted(evt.Type, string(evt.Raw))

		case "plan.updated":
			if len(evt.Plan) > 0 {
				if cur, gErr := s.sessions.GetByID(context.Background(), run.OwnerID, run.SessionID); gErr == nil {
					if planHasItems(evt.Plan) {
						cur.PlanJSON = string(evt.Plan)
					} else {
						cur.PlanJSON = ""
					}
					_ = s.sessions.Update(context.Background(), cur)
				}
			}
			emitPersisted(evt.Type, string(evt.Raw))

		case "context.usage":
			if cur, gErr := s.sessions.GetByID(context.Background(), run.OwnerID, run.SessionID); gErr == nil {
				cur.ContextUsageJSON = string(evt.Raw)
				_ = s.sessions.Update(context.Background(), cur)
			}
			emitPersisted(evt.Type, string(evt.Raw))

		case "context.checkpoint":
			if s.contextCP != nil && evt.PayloadJSON != "" {
				_ = s.contextCP.Save(context.Background(), &model.ContextCheckpoint{
					SessionID:   run.SessionID,
					OwnerID:     run.OwnerID,
					PayloadJSON: evt.PayloadJSON,
				})
			}

		case "trace.snapshot":
			if s.traces != nil && evt.TraceID != "" {
				_ = s.traces.Upsert(context.Background(), &model.TraceRun{
					TraceID:     evt.TraceID,
					OwnerID:     run.OwnerID,
					SessionID:   run.SessionID,
					RunID:       run.ID,
					ReplyID:     run.ID,
					Status:      evt.Status,
					StartedAt:   run.CreatedAt,
					SummaryJSON: string(evt.Summary),
					BodyJSON:    string(evt.Body),
					SpansJSON:   string(evt.Spans),
					Bytes:       int64(len(evt.Body)),
				})
			}

		case "memory.action":
			s.handleMemoryActionEvent(run.OwnerID, session, run.ID, evt)

		case "run.completed", "run.cancelled", "run.failed":
			terminalHandled = true
			s.persistNewMessages(run.SessionID, run.ID, evt.NewMessages)

			inTok, outTok := 0, 0
			if evt.Usage != nil {
				inTok = evt.Usage.InputTokens
				outTok = evt.Usage.OutputTokens
				s.accumulateSessionUsage(run.OwnerID, run.SessionID, evt.Usage)
			}
			status := model.RunStatusCompleted
			if evt.Type == "run.cancelled" {
				status = model.RunStatusCancelled
			} else if evt.Type == "run.failed" {
				status = model.RunStatusFailed
			}
			_ = s.runs.FinishRun(context.Background(), run.ID, status, inTok, outTok, evt.ErrorCode, evt.Message)
			s.metrics.RecordRunFinished(string(status), inTok, outTok)
			emitPersisted(evt.Type, string(evt.Raw))

		default:
			emitPersisted(evt.Type, string(evt.Raw))
		}
	})

	if !terminalHandled {
		status := model.RunStatusFailed
		errCode := "BRAIN_DISCONNECTED"
		errMsg := "cloud-brain stream ended unexpectedly"
		if err != nil {
			errMsg = err.Error()
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			status = model.RunStatusCancelled
			errCode = "CANCELLED"
			errMsg = "run cancelled"
		}

		_ = s.runs.FinishRun(context.Background(), run.ID, status, 0, 0, errCode, errMsg)
		s.metrics.RecordRunFinished(string(status), 0, 0)
		evtType := "run.failed"
		if status == model.RunStatusCancelled {
			evtType = "run.cancelled"
		}
		payload, _ := json.Marshal(map[string]any{
			"type":       evtType,
			"run_id":     run.ID,
			"error_code": errCode,
			"message":    errMsg,
		})
		emitPersisted(evtType, string(payload))
	}
}

func (s *sessionService) drainQueue(ownerID, sessionID string) {
	if s.queue == nil {
		return
	}
	next, err := s.queue.PopNext(context.Background(), sessionID)
	if err != nil || next == nil {
		return
	}
	var attIDs []string
	_ = json.Unmarshal([]byte(next.AttachmentIDsJSON), &attIDs)
	_, _, _ = s.StartRun(context.Background(), ownerID, sessionID, StartRunInput{
		RequestID:     next.RequestID,
		Input:         next.InputText,
		AttachmentIDs: attIDs,
	})
}

func (s *sessionService) accumulateSessionUsage(ownerID, sessionID string, u *brainclient.Usage) {
	cur, err := s.sessions.GetByID(context.Background(), ownerID, sessionID)
	if err != nil {
		return
	}
	var acc struct {
		InputTokens      int     `json:"inputTokens"`
		OutputTokens     int     `json:"outputTokens"`
		TotalTokens      int     `json:"totalTokens"`
		Turns            int     `json:"turns"`
		CacheReadTokens  int     `json:"cacheReadTokens,omitempty"`
		CacheWriteTokens int     `json:"cacheWriteTokens,omitempty"`
		CostUSD          float64 `json:"costUsd,omitempty"`
		CacheSavingsUSD  float64 `json:"cacheSavingsUsd,omitempty"`
	}
	if cur.SessionUsageJSON != "" {
		_ = json.Unmarshal([]byte(cur.SessionUsageJSON), &acc)
	}
	acc.InputTokens += u.InputTokens
	acc.OutputTokens += u.OutputTokens
	acc.TotalTokens = acc.InputTokens + acc.OutputTokens
	acc.CacheReadTokens += u.CacheReadTokens
	acc.CacheWriteTokens += u.CacheWriteTokens
	acc.CostUSD += u.CostUSD
	acc.CacheSavingsUSD += u.CacheSavingsUSD
	acc.Turns++
	b, _ := json.Marshal(acc)
	cur.SessionUsageJSON = string(b)
	_ = s.sessions.Update(context.Background(), cur)
}

func (s *sessionService) persistNewMessages(sessionID, runID string, rawMsgs []json.RawMessage) {
	if len(rawMsgs) == 0 {
		return
	}
	rows := make([]model.Message, 0, len(rawMsgs))
	for _, raw := range rawMsgs {
		var meta struct {
			Role string `json:"role"`
		}
		_ = json.Unmarshal(raw, &meta)
		role := meta.Role
		if role == "" {
			role = "assistant"
		}
		rows = append(rows, model.Message{
			Role:        role,
			ContentJSON: string(raw),
		})
	}
	if err := s.messages.AppendBatch(context.Background(), sessionID, runID, rows); err != nil {
		s.log.Error("failed to persist new messages", slog.String("run_id", runID), slog.Any("error", err))
	}
}

func (s *sessionService) GetRun(ctx context.Context, ownerID, runID string) (*model.Run, error) {
	return s.runs.GetByID(ctx, ownerID, runID)
}

func (s *sessionService) CancelRun(ctx context.Context, ownerID, runID string) error {
	if _, err := s.runs.GetByID(ctx, ownerID, runID); err != nil {
		return err
	}

	s.mu.Lock()
	cancelFn := s.activeRuns[runID]
	s.mu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	_ = s.brain.CancelRun(ctx, runID)
	return nil
}

func (s *sessionService) SteerRun(ctx context.Context, ownerID, runID, input string) (bool, error) {
	if _, err := s.runs.GetByID(ctx, ownerID, runID); err != nil {
		return false, err
	}
	return s.brain.SteerRun(ctx, runID, input)
}

func (s *sessionService) ListPendingApprovals(ctx context.Context, ownerID, runID string) ([]model.ToolApproval, error) {
	if _, err := s.runs.GetByID(ctx, ownerID, runID); err != nil {
		return nil, err
	}
	return s.approvals.ListPendingByRun(ctx, runID)
}

func (s *sessionService) DecideApproval(ctx context.Context, ownerID, runID, callID string, allow bool) error {
	return s.DecideApprovalWithScope(ctx, ownerID, runID, callID, allow, "once", "")
}

func (s *sessionService) DecideApprovalWithScope(ctx context.Context, ownerID, runID, callID string, allow bool, scope, rule string) error {
	if _, err := s.runs.GetByID(ctx, ownerID, runID); err != nil {
		return err
	}
	decision := model.ApprovalStatusDenied
	if allow {
		decision = model.ApprovalStatusApproved
	}
	if err := s.approvals.DecideCAS(ctx, runID, callID, decision); err != nil {
		if errors.Is(err, repository.ErrConflict) {
			return ErrApprovalStale
		}
		return err
	}
	if allow && scope == "always" && strings.TrimSpace(rule) != "" && s.settings != nil {
		_, _ = s.settings.AddPermissionRule(ctx, ownerID, nil, "allow", strings.TrimSpace(rule))
	}
	return s.brain.ResolveApprovalWithScope(ctx, runID, callID, allow, scope, rule)
}

func (s *sessionService) StreamRunEvents(
	ctx context.Context,
	ownerID, runID string,
	afterEventID int64,
	send func(model.RunEvent) error,
) error {
	run, err := s.runs.GetByID(ctx, ownerID, runID)
	if err != nil {
		return err
	}

	liveCh, unsub := s.bus.Subscribe(runID)
	defer unsub()

	backlog, err := s.events.ListAfter(ctx, runID, afterEventID)
	if err != nil {
		return err
	}

	lastSentID := afterEventID
	for _, evt := range backlog {
		if evt.ID <= lastSentID {
			continue
		}
		if err := send(evt); err != nil {
			return err
		}
		lastSentID = evt.ID
		if isTerminalEventType(evt.Type) {
			return nil
		}
	}

	if isTerminalRunStatus(run.Status) {
		return nil
	}

	for {
		select {
		case <-ctx.Done():
			return nil
		case evt, ok := <-liveCh:
			if !ok {
				tail, err := s.events.ListAfter(context.Background(), runID, lastSentID)
				if err == nil {
					for _, tEvt := range tail {
						if tEvt.ID > lastSentID {
							_ = send(tEvt)
							lastSentID = tEvt.ID
						}
					}
				}
				return nil
			}
			if evt.ID <= lastSentID {
				continue
			}
			if err := send(evt); err != nil {
				return err
			}
			lastSentID = evt.ID
			if isTerminalEventType(evt.Type) {
				return nil
			}
		}
	}
}

func isTerminalEventType(t string) bool {
	return t == "run.completed" || t == "run.cancelled" || t == "run.failed"
}

func isTerminalRunStatus(s model.RunStatus) bool {
	return s == model.RunStatusCompleted || s == model.RunStatusCancelled || s == model.RunStatusFailed
}

type sessionPlanSnapshot struct {
	Items []struct {
		Status string `json:"status"`
	} `json:"items"`
}

func planHasItems(raw []byte) bool {
	var parsed sessionPlanSnapshot
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return false
	}
	return len(parsed.Items) > 0
}

func planHasOpenSteps(raw []byte) bool {
	var parsed sessionPlanSnapshot
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return false
	}
	for _, item := range parsed.Items {
		if item.Status == "pending" || item.Status == "in_progress" {
			return true
		}
	}
	return false
}
