package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

var (
	ErrSessionBusy         = errors.New("session already has an active run")
	ErrApprovalStale       = errors.New("approval is no longer pending")
	ErrRunNotActive        = errors.New("run is not active")
	ErrWorkspaceNodeNA     = errors.New("workspace node not found")
	ErrNodeOffline         = errors.New("workspace node is currently offline")
	ErrTokenBudgetExceeded = errors.New("daily token budget exceeded")
)

type CreateSessionInput struct {
	AgentID     string
	WorkspaceID *string
	Title       string
}

type ListSessionsResult struct {
	Items  []model.Session `json:"items"`
	Total  int64           `json:"total"`
	Limit  int             `json:"limit"`
	Offset int             `json:"offset"`
}

type StartRunInput struct {
	RequestID string
	Input     string
}

type UsageSummary struct {
	DateUTC          string `json:"date_utc"`
	InputTokens      int64  `json:"input_tokens"`
	OutputTokens     int64  `json:"output_tokens"`
	TotalTokens      int64  `json:"total_tokens"`
	DailyTokenBudget int64  `json:"daily_token_budget"` // 0 means unlimited
	RemainingTokens  *int64 `json:"remaining_tokens,omitempty"`
}

type SessionService interface {
	CreateSession(ctx context.Context, ownerID string, input CreateSessionInput) (*model.Session, error)
	GetSession(ctx context.Context, ownerID, sessionID string) (*model.Session, error)
	ListSessions(ctx context.Context, ownerID string, limit, offset int) (*ListSessionsResult, error)
	ListMessages(ctx context.Context, ownerID, sessionID string) ([]model.Message, error)

	StartRun(ctx context.Context, ownerID, sessionID string, input StartRunInput) (*model.Run, bool, error)
	GetRun(ctx context.Context, ownerID, runID string) (*model.Run, error)
	CancelRun(ctx context.Context, ownerID, runID string) error
	ListPendingApprovals(ctx context.Context, ownerID, runID string) ([]model.ToolApproval, error)
	DecideApproval(ctx context.Context, ownerID, runID, callID string, allow bool) error
	StreamRunEvents(ctx context.Context, ownerID, runID string, afterEventID int64, send func(model.RunEvent) error) error
	GetUsageSummary(ctx context.Context, ownerID string) (*UsageSummary, error)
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
	nodeChecker      NodeDisconnector
	bus              *eventbus.Bus
	brain            brainclient.Client
	metrics          *metrics.Registry
	handsGatewayURL  string
	dailyTokenBudget int64

	mu         sync.Mutex
	activeRuns map[string]context.CancelFunc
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
	NodeChecker      NodeDisconnector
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
		nodeChecker:      deps.NodeChecker,
		bus:              deps.Bus,
		brain:            deps.Brain,
		metrics:          deps.Metrics,
		handsGatewayURL:  deps.HandsGatewayURL,
		dailyTokenBudget: deps.DailyTokenBudget,
		activeRuns:       make(map[string]context.CancelFunc),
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
	if _, err := s.agents.GetByID(ctx, ownerID, input.AgentID); err != nil {
		return nil, err
	}
	if input.WorkspaceID != nil && strings.TrimSpace(*input.WorkspaceID) != "" {
		if _, err := s.workspaces.GetByID(ctx, ownerID, *input.WorkspaceID); err != nil {
			return nil, err
		}
	} else {
		input.WorkspaceID = nil
	}

	session := &model.Session{
		OwnerID:     ownerID,
		AgentID:     input.AgentID,
		WorkspaceID: input.WorkspaceID,
		Title:       strings.TrimSpace(input.Title),
		Status:      model.SessionStatusActive,
	}
	if err := s.sessions.Create(ctx, session); err != nil {
		return nil, err
	}
	return session, nil
}

func (s *sessionService) GetSession(ctx context.Context, ownerID, sessionID string) (*model.Session, error) {
	return s.sessions.GetByID(ctx, ownerID, sessionID)
}

func (s *sessionService) ListSessions(ctx context.Context, ownerID string, limit, offset int) (*ListSessionsResult, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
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

func (s *sessionService) ListMessages(ctx context.Context, ownerID, sessionID string) ([]model.Message, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	return s.messages.ListBySession(ctx, sessionID)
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

	// Idempotency check: duplicate (session_id, request_id) returns the original Run without re-executing.
	if existing, err := s.runs.GetByRequestID(ctx, sessionID, reqID); err == nil {
		return existing, true, nil
	}

	// Enforce daily per-tenant token budget if configured.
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
		wsRef = &brainclient.WorkspaceRef{
			NodeID:         node.ID,
			WorkspaceID:    ws.RemoteID,
			Alias:          ws.Alias,
			ReadOnly:       ws.ReadOnly,
			PermissionMode: string(ws.PermissionMode),
			OS:             node.OS,
		}
	}

	historyRows, err := s.messages.ListBySession(ctx, sessionID)
	if err != nil {
		return nil, false, err
	}
	historyRaw := make([]json.RawMessage, 0, len(historyRows))
	for _, row := range historyRows {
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

	brainReq := brainclient.RunRequest{
		RunID:           run.ID,
		SessionID:       sessionID,
		RequestID:       reqID,
		Model:           agent.Model,
		SystemPrompt:    agent.SystemPrompt,
		MaxSteps:        agent.MaxSteps,
		Input:           input.Input,
		HistoryMessages: historyRaw,
		Workspace:       wsRef,
		HandsGatewayURL: s.handsGatewayURL,
	}

	runCtx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.activeRuns[run.ID] = cancel
	s.mu.Unlock()

	s.metrics.IncRunsActive(1)
	go s.executeRunBackground(runCtx, cancel, run, brainReq)
	return run, false, nil
}

func (s *sessionService) executeRunBackground(
	ctx context.Context,
	cancel context.CancelFunc,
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

		case "run.completed", "run.cancelled", "run.failed":
			terminalHandled = true
			s.persistNewMessages(run.SessionID, run.ID, evt.NewMessages)

			inTok, outTok := 0, 0
			if evt.Usage != nil {
				inTok = evt.Usage.InputTokens
				outTok = evt.Usage.OutputTokens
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

func (s *sessionService) ListPendingApprovals(ctx context.Context, ownerID, runID string) ([]model.ToolApproval, error) {
	if _, err := s.runs.GetByID(ctx, ownerID, runID); err != nil {
		return nil, err
	}
	return s.approvals.ListPendingByRun(ctx, runID)
}

func (s *sessionService) DecideApproval(ctx context.Context, ownerID, runID, callID string, allow bool) error {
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
	return s.brain.ResolveApproval(ctx, runID, callID, allow)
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

	// Subscribe BEFORE loading persisted backlog so zero events can slip through the gap.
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
