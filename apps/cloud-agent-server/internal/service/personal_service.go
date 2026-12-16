package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

var ConnectorCatalog = []map[string]any{
	{"type": "github", "name": "GitHub", "description": "Inspect PRs, issues, notifications, and repositories.", "secretLabel": "Personal Access Token"},
	{"type": "notion", "name": "Notion", "description": "Search, read, and create Notion pages.", "secretLabel": "Integration Token"},
	{"type": "linear", "name": "Linear", "description": "Inspect and search Linear issues.", "secretLabel": "API Key"},
	{"type": "webhook", "name": "Webhook (Feishu / Slack / DingTalk)", "description": "Send outbound messages to team chat webhooks.", "secretLabel": "Webhook URL / Signing Secret"},
	{"type": "mcp_http", "name": "Remote HTTP MCP", "description": "Call tools on a remote HTTP MCP server.", "secretLabel": "Bearer Token (optional)"},
}

type PersonalService interface {
	// Alfi
	GetAlfiState(ctx context.Context, ownerID string) (map[string]any, error)
	SendAlfiMessage(ctx context.Context, ownerID, input, requestID string, voiceMode bool) (string, error)
	ConfirmAlfiTask(ctx context.Context, ownerID, taskID, confirmID, choice string) (map[string]any, error)
	CancelAlfi(ctx context.Context, ownerID string) error
	PushNotice(ctx context.Context, ownerID, text, source string) error

	// Connectors
	GetConnectorsView(ctx context.Context, ownerID string) (map[string]any, error)
	CreateConnector(ctx context.Context, ownerID string, input map[string]any) (*model.PersonalConnector, error)
	UpdateConnector(ctx context.Context, ownerID, id string, patch map[string]any) (*model.PersonalConnector, error)
	DeleteConnector(ctx context.Context, ownerID, id string) error
	TestConnector(ctx context.Context, ownerID, id string) (map[string]any, error)

	// Schedules
	ListSchedulesView(ctx context.Context, ownerID string) (map[string]any, error)
	CreateSchedule(ctx context.Context, ownerID string, input map[string]any) (*model.PersonalSchedule, error)
	UpdateSchedule(ctx context.Context, ownerID, id string, patch map[string]any) (*model.PersonalSchedule, error)
	DeleteSchedule(ctx context.Context, ownerID, id string) error
	RunScheduleNow(ctx context.Context, ownerID, id string) (map[string]any, error)

	StartScheduler(ctx context.Context)
	Subscribe(ownerID string) (<-chan string, func())
}

type personalService struct {
	log        *slog.Logger
	repo       repository.PersonalRepository
	workspaces repository.WorkspaceRepository
	settings   SettingsService
	brain      brainclient.Client

	mu       sync.Mutex
	cancels  map[string]context.CancelFunc
	subMu    sync.RWMutex
	subs     map[string]map[chan string]struct{}
}

func NewPersonalService(
	log *slog.Logger,
	repo repository.PersonalRepository,
	workspaces repository.WorkspaceRepository,
	settings SettingsService,
	brain brainclient.Client,
) PersonalService {
	return &personalService{
		log:        log,
		repo:       repo,
		workspaces: workspaces,
		settings:   settings,
		brain:      brain,
		cancels:    make(map[string]context.CancelFunc),
		subs:       make(map[string]map[chan string]struct{}),
	}
}

func (s *personalService) notify(ownerID, scope string) {
	s.subMu.RLock()
	for ch := range s.subs[ownerID] {
		select {
		case ch <- scope:
		default:
		}
	}
	s.subMu.RUnlock()
}

func (s *personalService) Subscribe(ownerID string) (<-chan string, func()) {
	ch := make(chan string, 16)
	s.subMu.Lock()
	if s.subs[ownerID] == nil {
		s.subs[ownerID] = make(map[chan string]struct{})
	}
	s.subs[ownerID][ch] = struct{}{}
	s.subMu.Unlock()
	return ch, func() {
		s.subMu.Lock()
		if m := s.subs[ownerID]; m != nil {
			delete(m, ch)
			if len(m) == 0 {
				delete(s.subs, ownerID)
			}
		}
		s.subMu.Unlock()
	}
}

func (s *personalService) GetAlfiState(ctx context.Context, ownerID string) (map[string]any, error) {
	msgs, err := s.repo.ListMessages(ctx, ownerID, 200)
	if err != nil {
		return nil, err
	}
	tasks, err := s.repo.ListTasks(ctx, ownerID, 50)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	_, busy := s.cancels[ownerID]
	s.mu.Unlock()

	timeline := make([]map[string]any, 0, len(msgs))
	for _, m := range msgs {
		timeline = append(timeline, map[string]any{
			"id":        m.ID,
			"role":      m.Role,
			"content":   m.Content,
			"text":      m.Content,
			"kind":      m.Kind,
			"createdAt": m.CreatedAt.Format(time.RFC3339),
		})
	}
	taskViews := make([]map[string]any, 0, len(tasks))
	for _, t := range tasks {
		var pending any
		if t.PendingConfirmJSON != "" {
			_ = json.Unmarshal([]byte(t.PendingConfirmJSON), &pending)
		}
		taskViews = append(taskViews, map[string]any{
			"id":             t.ID,
			"shortId":        t.ShortID,
			"title":          t.Title,
			"goal":           t.Goal,
			"kind":           t.Kind,
			"status":         t.Status,
			"workspaceId":    t.WorkspaceID,
			"pendingConfirm": pending,
			"resultSummary":  t.ResultSummary,
			"lastActivityAt": t.LastActivityAt.Format(time.RFC3339),
			"createdAt":      t.CreatedAt.Format(time.RFC3339),
		})
	}

	return map[string]any{
		"busy":     busy,
		"status":   map[bool]string{true: "thinking", false: "idle"}[busy],
		"messages": timeline,
		"timeline": timeline,
		"tasks":    taskViews,
	}, nil
}

func (s *personalService) SendAlfiMessage(ctx context.Context, ownerID, input, requestID string, voiceMode bool) (string, error) {
	input = strings.TrimSpace(input)
	if input == "" {
		return "", errors.New("input is required")
	}
	if requestID == "" {
		requestID = uuid.NewString()
	}
	if err := s.repo.AppendMessage(ctx, &model.PersonalMessage{
		OwnerID: ownerID,
		Role:    "user",
		Content: input,
		Kind:    "text",
	}); err != nil {
		return "", err
	}
	s.notify(ownerID, "alfi")

	runCtx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	if prev := s.cancels[ownerID]; prev != nil {
		prev()
	}
	s.cancels[ownerID] = cancel
	s.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			s.mu.Lock()
			delete(s.cancels, ownerID)
			s.mu.Unlock()
			s.notify(ownerID, "alfi")
		}()

		bg := context.Background()
		msgs, _ := s.repo.ListMessages(bg, ownerID, 30)
		history := make([]map[string]string, 0, len(msgs))
		for _, m := range msgs {
			history = append(history, map[string]string{"role": m.Role, "content": m.Content})
		}

		// Gather user's cloud workspaces, schedules, connectors, and memory context.
		var wsLines, schedLines, connLines, memLines []string
		if s.workspaces != nil {
			if wsList, err := s.workspaces.ListByOwner(bg, ownerID); err == nil {
				for _, w := range wsList {
					wsLines = append(wsLines, fmt.Sprintf("- %s (id=%s, mode=%s)", w.Alias, w.ID, w.PermissionMode))
				}
			}
		}
		if scheds, err := s.repo.ListSchedules(bg, ownerID); err == nil {
			for _, sc := range scheds {
				schedLines = append(schedLines, fmt.Sprintf("- %s [%s] enabled=%v", sc.Name, sc.Expression, sc.Enabled))
			}
		}
		if conns, err := s.repo.ListConnectors(bg, ownerID); err == nil {
			for _, c := range conns {
				connLines = append(connLines, fmt.Sprintf("- %s (%s) enabled=%v", c.Name, c.Type, c.Enabled))
			}
		}
		if s.settings != nil {
			if enabled, mems, err := s.settings.LoadBrainMemory(bg, ownerID, nil); err == nil && enabled {
				for _, m := range mems {
					memLines = append(memLines, fmt.Sprintf("- %s: %s", m.Slug, m.Description))
				}
			}
		}

		modelID, provCfg := s.settings.ResolveProviderConfig(bg, ownerID, "", "")
		resp, err := s.brain.RunAlfiTurn(runCtx, brainclient.AlfiTurnRequest{
			Model:             modelID,
			Provider:          provCfg,
			Input:             input,
			History:           history,
			WorkspacesSummary: strings.Join(wsLines, "\n"),
			SchedulesSummary:  strings.Join(schedLines, "\n"),
			ConnectorsSummary: strings.Join(connLines, "\n"),
			MemorySummary:     strings.Join(memLines, "\n"),
			VoiceMode:         voiceMode,
		})
		if err != nil {
			if errors.Is(runCtx.Err(), context.Canceled) {
				return
			}
			_ = s.repo.AppendMessage(bg, &model.PersonalMessage{
				OwnerID: ownerID,
				Role:    "assistant",
				Content: fmt.Sprintf("抱歉，暂时无法连接云端模型（%v）。请先在设置中检查 Provider 配置。", err),
				Kind:    "error",
			})
			return
		}
		for _, bubble := range resp.Bubbles {
			_ = s.repo.AppendMessage(bg, &model.PersonalMessage{
				OwnerID: ownerID,
				Role:    "assistant",
				Content: bubble,
				Kind:    "text",
			})
		}
	}()

	return requestID, nil
}

func (s *personalService) ConfirmAlfiTask(ctx context.Context, ownerID, taskID, confirmID, choice string) (map[string]any, error) {
	task, err := s.repo.GetTask(ctx, ownerID, taskID)
	if err != nil {
		return nil, err
	}
	task.PendingConfirmJSON = ""
	if choice == "approve" || choice == "allow" || choice == "yes" {
		task.Status = "completed"
		task.ResultSummary = "Confirmed by user."
	} else {
		task.Status = "cancelled"
		task.ResultSummary = "Denied by user."
	}
	if err := s.repo.UpdateTask(ctx, task); err != nil {
		return nil, err
	}
	s.notify(ownerID, "alfi")
	return s.GetAlfiState(ctx, ownerID)
}

func (s *personalService) CancelAlfi(ctx context.Context, ownerID string) error {
	s.mu.Lock()
	cancel := s.cancels[ownerID]
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.notify(ownerID, "alfi")
	return nil
}

func (s *personalService) PushNotice(ctx context.Context, ownerID, text, source string) error {
	meta, _ := json.Marshal(map[string]string{"source": source})
	err := s.repo.AppendMessage(ctx, &model.PersonalMessage{
		OwnerID:      ownerID,
		Role:         "notice",
		Content:      text,
		Kind:         "notice",
		MetadataJSON: string(meta),
	})
	if err == nil {
		s.notify(ownerID, "alfi")
	}
	return err
}

// --- Connectors ---

func (s *personalService) GetConnectorsView(ctx context.Context, ownerID string) (map[string]any, error) {
	rows, err := s.repo.ListConnectors(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	views := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		var cfg map[string]any
		_ = json.Unmarshal([]byte(r.ConfigJSON), &cfg)
		views = append(views, map[string]any{
			"id":            r.ID,
			"type":          r.Type,
			"name":          r.Name,
			"enabled":       r.Enabled,
			"config":        cfg,
			"hasSecret":     r.SecretValue != "",
			"maskedSecret":  maskSecret(r.SecretValue),
			"status":        r.Status,
			"statusMessage": r.StatusMessage,
			"lastCheckedAt": r.LastCheckedAt,
			"createdAt":     r.CreatedAt,
		})
	}
	return map[string]any{
		"catalog":    ConnectorCatalog,
		"connectors": views,
	}, nil
}

func (s *personalService) CreateConnector(ctx context.Context, ownerID string, input map[string]any) (*model.PersonalConnector, error) {
	connType, _ := input["type"].(string)
	if strings.TrimSpace(connType) == "" {
		return nil, errors.New("connector type is required")
	}
	name, _ := input["name"].(string)
	if strings.TrimSpace(name) == "" {
		name = connType
	}
	enabled := true
	if v, ok := input["enabled"].(bool); ok {
		enabled = v
	}
	cfgBytes, _ := json.Marshal(input["config"])
	if len(cfgBytes) == 0 || string(cfgBytes) == "null" {
		cfgBytes = []byte("{}")
	}
	secret, _ := input["secret"].(string)
	c := &model.PersonalConnector{
		OwnerID:     ownerID,
		Type:        strings.TrimSpace(connType),
		Name:        strings.TrimSpace(name),
		Enabled:     enabled,
		ConfigJSON:  string(cfgBytes),
		SecretValue: strings.TrimSpace(secret),
		Status:      "configured",
	}
	if err := s.repo.CreateConnector(ctx, c); err != nil {
		return nil, err
	}
	return c, nil
}

func (s *personalService) UpdateConnector(ctx context.Context, ownerID, id string, patch map[string]any) (*model.PersonalConnector, error) {
	c, err := s.repo.GetConnector(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}
	if v, ok := patch["name"].(string); ok && strings.TrimSpace(v) != "" {
		c.Name = strings.TrimSpace(v)
	}
	if v, ok := patch["enabled"].(bool); ok {
		c.Enabled = v
	}
	if cfg, ok := patch["config"]; ok {
		b, _ := json.Marshal(cfg)
		c.ConfigJSON = string(b)
	}
	if rawSecret, exists := patch["secret"]; exists {
		if rawSecret == nil {
			c.SecretValue = ""
		} else if sv, ok := rawSecret.(string); ok {
			c.SecretValue = strings.TrimSpace(sv)
		}
	}
	if err := s.repo.UpdateConnector(ctx, c); err != nil {
		return nil, err
	}
	return c, nil
}

func (s *personalService) DeleteConnector(ctx context.Context, ownerID, id string) error {
	return s.repo.DeleteConnector(ctx, ownerID, id)
}

func (s *personalService) TestConnector(ctx context.Context, ownerID, id string) (map[string]any, error) {
	c, err := s.repo.GetConnector(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}
	var cfg map[string]any
	_ = json.Unmarshal([]byte(c.ConfigJSON), &cfg)
	ok := true
	msg := "Connector verified"
	client := &http.Client{Timeout: 10 * time.Second}

	switch c.Type {
	case "github":
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/user", nil)
		if c.SecretValue != "" {
			req.Header.Set("Authorization", "Bearer "+c.SecretValue)
		}
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode >= 400 {
			ok = false
			msg = "GitHub authentication failed"
		} else {
			msg = "GitHub token valid"
		}
		if resp != nil {
			_ = resp.Body.Close()
		}
	case "notion":
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.notion.com/v1/users/me", nil)
		req.Header.Set("Notion-Version", "2022-06-28")
		if c.SecretValue != "" {
			req.Header.Set("Authorization", "Bearer "+c.SecretValue)
		}
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode >= 400 {
			ok = false
			msg = "Notion API check failed"
		}
		if resp != nil {
			_ = resp.Body.Close()
		}
	case "linear":
		body := bytes.NewBufferString(`{"query":"{ viewer { id name } }"}`)
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.linear.app/graphql", body)
		req.Header.Set("Content-Type", "application/json")
		if c.SecretValue != "" {
			req.Header.Set("Authorization", c.SecretValue)
		}
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode >= 400 {
			ok = false
			msg = "Linear API check failed"
		}
		if resp != nil {
			_ = resp.Body.Close()
		}
	case "mcp_http":
		urlStr, _ := cfg["url"].(string)
		if urlStr == "" {
			ok = false
			msg = "MCP URL is missing"
		} else if s.brain != nil {
			headers := map[string]string{}
			if c.SecretValue != "" {
				headers["Authorization"] = "Bearer " + c.SecretValue
			}
			_, err := s.brain.TestMCP(ctx, brainclient.TestMCPRequest{Name: c.Name, URL: urlStr, Headers: headers})
			if err != nil {
				ok = false
				msg = err.Error()
			}
		}
	case "webhook":
		urlStr, _ := cfg["url"].(string)
		if urlStr == "" && strings.HasPrefix(c.SecretValue, "http") {
			urlStr = c.SecretValue
		}
		if urlStr == "" {
			ok = false
			msg = "Webhook URL is missing"
		}
	}

	now := time.Now().UTC()
	c.LastCheckedAt = &now
	if ok {
		c.Status = "connected"
	} else {
		c.Status = "error"
	}
	c.StatusMessage = msg
	_ = s.repo.UpdateConnector(ctx, c)
	return map[string]any{"ok": ok, "status": c.Status, "message": msg}, nil
}

// --- Schedules & Background Cron Loop ---

func computeNextScheduleTime(expr string, from time.Time) *time.Time {
	trimmed := strings.TrimSpace(strings.ToLower(expr))
	var next time.Time
	switch {
	case trimmed == "@hourly":
		next = from.Add(time.Hour)
	case trimmed == "@daily":
		next = from.Add(24 * time.Hour)
	case strings.HasPrefix(trimmed, "every "):
		durStr := strings.TrimSpace(strings.TrimPrefix(trimmed, "every "))
		if d, err := time.ParseDuration(durStr); err == nil && d >= time.Minute {
			next = from.Add(d)
		} else {
			next = from.Add(time.Hour)
		}
	case strings.HasPrefix(trimmed, "*/"):
		// Simple cron "*/N * * * *"
		parts := strings.Fields(trimmed)
		if len(parts) >= 1 {
			if mins, err := strconv.Atoi(strings.TrimPrefix(parts[0], "*/")); err == nil && mins > 0 {
				next = from.Add(time.Duration(mins) * time.Minute)
			}
		}
		if next.IsZero() {
			next = from.Add(time.Hour)
		}
	default:
		next = from.Add(time.Hour)
	}
	return &next
}

func (s *personalService) ListSchedulesView(ctx context.Context, ownerID string) (map[string]any, error) {
	list, err := s.repo.ListSchedules(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	views := make([]map[string]any, 0, len(list))
	for _, sc := range list {
		runs, _ := s.repo.ListScheduleRuns(ctx, sc.ID, 5)
		views = append(views, map[string]any{
			"id":                 sc.ID,
			"name":               sc.Name,
			"prompt":             sc.Prompt,
			"projectId":          sc.WorkspaceID,
			"workspaceId":        sc.WorkspaceID,
			"expression":         sc.Expression,
			"autoArchiveNoop":    sc.AutoArchiveNoop,
			"enabled":            sc.Enabled,
			"sourceSessionId":    sc.SourceSessionID,
			"sourceSessionTitle": sc.SourceSessionTitle,
			"lastRunAt":          sc.LastRunAt,
			"lastRunStatus":      sc.LastRunStatus,
			"nextRunAt":          sc.NextRunAt,
			"recentRuns":         runs,
			"createdAt":          sc.CreatedAt,
		})
	}
	var projects []map[string]any
	if s.workspaces != nil {
		if wsList, err := s.workspaces.ListByOwner(ctx, ownerID); err == nil {
			for _, w := range wsList {
				projects = append(projects, map[string]any{"projectId": w.ID, "name": w.Alias, "workspaceRoot": w.Alias})
			}
		}
	}
	if projects == nil {
		projects = []map[string]any{}
	}
	return map[string]any{
		"schedules": views,
		"projects":  projects,
	}, nil
}

func (s *personalService) CreateSchedule(ctx context.Context, ownerID string, input map[string]any) (*model.PersonalSchedule, error) {
	name, _ := input["name"].(string)
	prompt, _ := input["prompt"].(string)
	expr, _ := input["expression"].(string)
	if strings.TrimSpace(name) == "" || strings.TrimSpace(prompt) == "" || strings.TrimSpace(expr) == "" {
		return nil, errors.New("name, prompt, and expression are required")
	}
	enabled := true
	if v, ok := input["enabled"].(bool); ok {
		enabled = v
	}
	autoNoop, _ := input["autoArchiveNoop"].(bool)
	var wsID *string
	if pid, ok := input["projectId"].(string); ok && strings.TrimSpace(pid) != "" {
		p := strings.TrimSpace(pid)
		wsID = &p
	} else if wid, ok := input["workspaceId"].(string); ok && strings.TrimSpace(wid) != "" {
		w := strings.TrimSpace(wid)
		wsID = &w
	}
	srcSess, _ := input["sourceSessionId"].(string)
	srcTitle, _ := input["sourceSessionTitle"].(string)

	sc := &model.PersonalSchedule{
		OwnerID:            ownerID,
		Name:               strings.TrimSpace(name),
		Prompt:             strings.TrimSpace(prompt),
		WorkspaceID:        wsID,
		Expression:         strings.TrimSpace(expr),
		AutoArchiveNoop:    autoNoop,
		Enabled:            enabled,
		SourceSessionID:    srcSess,
		SourceSessionTitle: srcTitle,
		NextRunAt:          computeNextScheduleTime(expr, time.Now().UTC()),
	}
	if err := s.repo.CreateSchedule(ctx, sc); err != nil {
		return nil, err
	}
	s.notify(ownerID, "schedules")
	return sc, nil
}

func (s *personalService) UpdateSchedule(ctx context.Context, ownerID, id string, patch map[string]any) (*model.PersonalSchedule, error) {
	sc, err := s.repo.GetSchedule(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}
	if v, ok := patch["name"].(string); ok && strings.TrimSpace(v) != "" {
		sc.Name = strings.TrimSpace(v)
	}
	if v, ok := patch["prompt"].(string); ok && strings.TrimSpace(v) != "" {
		sc.Prompt = strings.TrimSpace(v)
	}
	if v, ok := patch["expression"].(string); ok && strings.TrimSpace(v) != "" {
		sc.Expression = strings.TrimSpace(v)
		sc.NextRunAt = computeNextScheduleTime(sc.Expression, time.Now().UTC())
	}
	if v, ok := patch["autoArchiveNoop"].(bool); ok {
		sc.AutoArchiveNoop = v
	}
	if v, ok := patch["enabled"].(bool); ok {
		sc.Enabled = v
	}
	if err := s.repo.UpdateSchedule(ctx, sc); err != nil {
		return nil, err
	}
	s.notify(ownerID, "schedules")
	return sc, nil
}

func (s *personalService) DeleteSchedule(ctx context.Context, ownerID, id string) error {
	err := s.repo.DeleteSchedule(ctx, ownerID, id)
	if err == nil {
		s.notify(ownerID, "schedules")
	}
	return err
}

func (s *personalService) RunScheduleNow(ctx context.Context, ownerID, id string) (map[string]any, error) {
	sc, err := s.repo.GetSchedule(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}
	task := s.executeSchedule(ctx, sc)
	return map[string]any{"ok": true, "task": task, "schedule": sc}, nil
}

func (s *personalService) executeSchedule(ctx context.Context, sc *model.PersonalSchedule) *model.PersonalTask {
	now := time.Now().UTC()
	task := &model.PersonalTask{
		OwnerID:        sc.OwnerID,
		Title:          "[Schedule] " + sc.Name,
		Goal:           sc.Prompt,
		Kind:           "research",
		WorkspaceID:    sc.WorkspaceID,
		Status:         "running",
		LastActivityAt: now,
	}
	_ = s.repo.CreateTask(ctx, task)

	runRec := &model.PersonalScheduleRun{
		ScheduleID: sc.ID,
		OwnerID:    sc.OwnerID,
		TaskID:     task.ID,
		Status:     "running",
		StartedAt:  now,
	}
	_ = s.repo.CreateScheduleRun(ctx, runRec)

	sc.LastRunAt = &now
	sc.LastRunStatus = "running"
	sc.NextRunAt = computeNextScheduleTime(sc.Expression, now)
	_ = s.repo.UpdateSchedule(ctx, sc)
	s.notify(sc.OwnerID, "schedules")

	go func() {
		bg := context.Background()
		modelID, provCfg := s.settings.ResolveProviderConfig(bg, sc.OwnerID, "", "")
		resp, err := s.brain.RunAlfiTurn(bg, brainclient.AlfiTurnRequest{
			Model:    modelID,
			Provider: provCfg,
			Input:    fmt.Sprintf("Scheduled task '%s':\n%s", sc.Name, sc.Prompt),
		})
		fin := time.Now().UTC()
		if err != nil {
			task.Status = "failed"
			task.ResultSummary = err.Error()
			runRec.Status = "failed"
			runRec.Summary = err.Error()
			sc.LastRunStatus = "failed"
		} else {
			summary := strings.Join(resp.Bubbles, "\n\n")
			task.Status = "completed"
			task.ResultSummary = summary
			runRec.Status = "completed"
			runRec.Summary = summary
			sc.LastRunStatus = "completed"
			if !sc.AutoArchiveNoop || !strings.Contains(strings.ToLower(summary), "noop") {
				_ = s.PushNotice(bg, sc.OwnerID, fmt.Sprintf("定时任务「%s」已完成：\n%s", sc.Name, summary), "schedule:"+sc.ID)
			}
		}
		runRec.FinishedAt = &fin
		_ = s.repo.UpdateTask(bg, task)
		_ = s.repo.UpdateScheduleRun(bg, runRec)
		_ = s.repo.UpdateSchedule(bg, sc)
		s.notify(sc.OwnerID, "schedules")
		s.notify(sc.OwnerID, "alfi")
	}()

	return task
}

func (s *personalService) StartScheduler(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				due, err := s.repo.ListDueSchedules(ctx, now.UTC())
				if err != nil {
					continue
				}
				for i := range due {
					s.executeSchedule(ctx, &due[i])
				}
			}
		}
	}()
}
