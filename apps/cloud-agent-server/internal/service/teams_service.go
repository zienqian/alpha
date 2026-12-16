package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

type TeamsService interface {
	EnsureFoundingRoster(ctx context.Context, ownerID string) ([]model.TeamEmployee, error)
	GetTeamsState(ctx context.Context, ownerID string) (map[string]any, error)
	GetEmployeeProfile(ctx context.Context, ownerID, empID string) (map[string]any, error)
	HireEmployee(ctx context.Context, ownerID string, input map[string]any) (*model.TeamEmployee, error)

	CreateChannel(ctx context.Context, ownerID string, input map[string]any) (*model.TeamRoom, error)
	GetRoomView(ctx context.Context, ownerID, roomID string) (map[string]any, error)
	PostRoomMessage(ctx context.Context, ownerID, roomID, content, replyTo string) (map[string]any, error)
	CancelChannel(ctx context.Context, ownerID, roomID string) error
	ResumeChannel(ctx context.Context, ownerID, roomID, directive string) error
	RecoverChannel(ctx context.Context, ownerID, roomID string) error
	SettleChannel(ctx context.Context, ownerID, roomID, outcome, reason string) error
	DeleteChannel(ctx context.Context, ownerID, roomID string) error
	GetChannelArtifact(ctx context.Context, ownerID, roomID, artifactID string) (map[string]any, error)

	GetAutonomyConfig(ctx context.Context, ownerID string) (map[string]any, error)
	UpdateAutonomyConfig(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error)
	RunAutonomyPatrol(ctx context.Context, ownerID string, workspaceID string, force, preferIdea bool) (map[string]any, error)

	Subscribe(ownerID string) (<-chan string, func())
}

type teamsService struct {
	log             *slog.Logger
	repo            repository.TeamsRepository
	workspaces      repository.WorkspaceRepository
	nodes           repository.NodeRepository
	nodeChecker     NodeDisconnector
	settings        SettingsService
	personal        PersonalService
	brain           brainclient.Client
	handsGatewayURL string

	mu      sync.Mutex
	cancels map[string]context.CancelFunc
	subMu   sync.RWMutex
	subs    map[string]map[chan string]struct{}
}

func NewTeamsService(
	log *slog.Logger,
	repo repository.TeamsRepository,
	workspaces repository.WorkspaceRepository,
	nodes repository.NodeRepository,
	nodeChecker NodeDisconnector,
	settings SettingsService,
	personal PersonalService,
	brain brainclient.Client,
	handsGatewayURL string,
) TeamsService {
	return &teamsService{
		log:             log,
		repo:            repo,
		workspaces:      workspaces,
		nodes:           nodes,
		nodeChecker:     nodeChecker,
		settings:        settings,
		personal:        personal,
		brain:           brain,
		handsGatewayURL: handsGatewayURL,
		cancels:         make(map[string]context.CancelFunc),
		subs:            make(map[string]map[chan string]struct{}),
	}
}

func (s *teamsService) notify(ownerID, scope string) {
	s.subMu.RLock()
	for ch := range s.subs[ownerID] {
		select {
		case ch <- scope:
		default:
		}
	}
	s.subMu.RUnlock()
}

func (s *teamsService) Subscribe(ownerID string) (<-chan string, func()) {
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

func (s *teamsService) EnsureFoundingRoster(ctx context.Context, ownerID string) ([]model.TeamEmployee, error) {
	list, err := s.repo.ListEmployees(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	if len(list) > 0 {
		return list, nil
	}

	founders := []model.TeamEmployee{
		{
			ID: ownerID[:8] + "-hr", OwnerID: ownerID, Slug: "hr", Name: "人才官", Initial: "HR",
			Role: "HR & Team Architect", AvatarTone: "amber",
			Bio: "Manages team hiring, skill mounting, and engineering culture guidelines.",
			IsHR: true, IsCore: true, Status: "active", ModelTier: "reasoning", ToolPolicy: "hr_admin",
			MountedSkillsJSON: `["hr","team"]`,
		},
		{
			ID: ownerID[:8] + "-pm", OwnerID: ownerID, Slug: "pm", Name: "林策", Initial: "林",
			Role: "Product Manager", AvatarTone: "blue",
			Bio: "Clarifies requirements, decomposes specifications, and guards user experience quality.",
			IsCore: true, Status: "active", ModelTier: "reasoning", ToolPolicy: "readonly_doc",
			MountedSkillsJSON: `["plan","team"]`,
		},
		{
			ID: ownerID[:8] + "-coder", OwnerID: ownerID, Slug: "coder", Name: "陈墨", Initial: "陈",
			Role: "Principal Engineer", AvatarTone: "emerald",
			Bio: "Designs clean architectures, implements production code, and writes automated tests.",
			IsCore: true, Status: "active", ModelTier: "coding", ToolPolicy: "coding_worktree",
			MountedSkillsJSON: `["plan","team"]`,
		},
		{
			ID: ownerID[:8] + "-qa", OwnerID: ownerID, Slug: "qa", Name: "苏柠", Initial: "苏",
			Role: "QA & Verification Lead", AvatarTone: "violet",
			Bio: "Audits edge cases, reviews diffs critically, and verifies end-to-end reliability.",
			IsCore: true, Status: "active", ModelTier: "reasoning", ToolPolicy: "qa_verify",
			MountedSkillsJSON: `["team"]`,
		},
	}

	for i := range founders {
		dm := &model.TeamRoom{
			OwnerID:       ownerID,
			Kind:          "dm",
			Title:         founders[i].Name,
			Goal:          "Direct conversation with " + founders[i].Name,
			Status:        "active",
			MemberIDsJSON: fmt.Sprintf(`[%q]`, founders[i].ID),
		}
		if err := s.repo.CreateRoom(ctx, dm); err == nil {
			founders[i].DMRoomID = dm.ID
		}
		_ = s.repo.UpsertEmployee(ctx, &founders[i])
	}
	return s.repo.ListEmployees(ctx, ownerID)
}

func (s *teamsService) GetTeamsState(ctx context.Context, ownerID string) (map[string]any, error) {
	emps, err := s.EnsureFoundingRoster(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	rooms, err := s.repo.ListRooms(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	rules, _ := s.repo.ListCultureRules(ctx, ownerID, 80)
	autoCfg, _ := s.GetAutonomyConfig(ctx, ownerID)

	channels := make([]map[string]any, 0)
	for _, r := range rooms {
		if r.Kind == "channel" {
			channels = append(channels, formatTeamRoomSummary(r))
		}
	}
	empViews := make([]map[string]any, 0, len(emps))
	for _, e := range emps {
		empViews = append(empViews, formatEmployeeSummary(e))
	}
	cultureLines := make([]string, 0, len(rules))
	for _, cr := range rules {
		cultureLines = append(cultureLines, cr.Rule)
	}

	return map[string]any{
		"employees": empViews,
		"channels":  channels,
		"culture":   cultureLines,
		"autonomy":  autoCfg,
	}, nil
}

func formatEmployeeSummary(e model.TeamEmployee) map[string]any {
	var skills []string
	_ = json.Unmarshal([]byte(e.MountedSkillsJSON), &skills)
	if skills == nil {
		skills = []string{}
	}
	return map[string]any{
		"id":            e.ID,
		"slug":          e.Slug,
		"name":          e.Name,
		"initial":       e.Initial,
		"role":          e.Role,
		"avatarTone":    e.AvatarTone,
		"bio":           e.Bio,
		"isHr":          e.IsHR,
		"isCore":        e.IsCore,
		"status":        e.Status,
		"modelTier":     e.ModelTier,
		"toolPolicy":    e.ToolPolicy,
		"mountedSkills": skills,
		"dmRoomId":      e.DMRoomID,
		"lastActiveAt":  e.LastActiveAt,
	}
}

func formatTeamRoomSummary(r model.TeamRoom) map[string]any {
	var members []string
	var artifacts []any
	_ = json.Unmarshal([]byte(r.MemberIDsJSON), &members)
	_ = json.Unmarshal([]byte(r.ArtifactsJSON), &artifacts)
	if members == nil {
		members = []string{}
	}
	if artifacts == nil {
		artifacts = []any{}
	}
	return map[string]any{
		"id":            r.ID,
		"kind":          r.Kind,
		"title":         r.Title,
		"goal":          r.Goal,
		"mode":          r.Mode,
		"origin":        r.Origin,
		"projectId":     r.WorkspaceID,
		"workspaceId":   r.WorkspaceID,
		"projectName":   r.ProjectName,
		"status":        r.Status,
		"memberIds":     members,
		"artifacts":     artifacts,
		"ghRepo":        r.GHRepo,
		"ghIssueNumber": r.GHIssueNumber,
		"ghPrNumber":    r.GHPRNumber,
		"ghPrUrl":       r.GHPRURL,
		"ghPrState":     r.GHPRState,
		"turnsUsed":     r.TurnsUsed,
		"maxTurns":      r.MaxTurns,
		"createdAt":     r.CreatedAt,
		"updatedAt":     r.UpdatedAt,
	}
}

func (s *teamsService) GetEmployeeProfile(ctx context.Context, ownerID, empID string) (map[string]any, error) {
	_, _ = s.EnsureFoundingRoster(ctx, ownerID)
	e, err := s.repo.GetEmployee(ctx, ownerID, empID)
	if err != nil {
		return nil, err
	}
	var worklog []any
	_ = json.Unmarshal([]byte(e.WorklogJSON), &worklog)
	if worklog == nil {
		worklog = []any{}
	}
	prof := formatEmployeeSummary(*e)
	prof["worklog"] = worklog
	return prof, nil
}

func (s *teamsService) HireEmployee(ctx context.Context, ownerID string, input map[string]any) (*model.TeamEmployee, error) {
	name, _ := input["name"].(string)
	role, _ := input["role"].(string)
	if strings.TrimSpace(name) == "" {
		return nil, errors.New("employee name is required")
	}
	slug, _ := input["slug"].(string)
	if slug == "" {
		slug = slugifyMemory(name)
	}
	bio, _ := input["bio"].(string)
	tier, _ := input["modelTier"].(string)
	if tier == "" {
		tier = "coding"
	}
	policy, _ := input["toolPolicy"].(string)
	if policy == "" {
		policy = "coding_worktree"
	}
	emp := &model.TeamEmployee{
		ID:         uuid.NewString(),
		OwnerID:    ownerID,
		Slug:       slug,
		Name:       strings.TrimSpace(name),
		Initial:    string([]rune(strings.TrimSpace(name))[0]),
		Role:       strings.TrimSpace(role),
		AvatarTone: "indigo",
		Bio:        bio,
		Status:     "active",
		ModelTier:  tier,
		ToolPolicy: policy,
	}
	dm := &model.TeamRoom{
		OwnerID:       ownerID,
		Kind:          "dm",
		Title:         emp.Name,
		Goal:          "Direct conversation with " + emp.Name,
		Status:        "active",
		MemberIDsJSON: fmt.Sprintf(`[%q]`, emp.ID),
	}
	if err := s.repo.CreateRoom(ctx, dm); err == nil {
		emp.DMRoomID = dm.ID
	}
	if err := s.repo.UpsertEmployee(ctx, emp); err != nil {
		return nil, err
	}
	s.notify(ownerID, "teams")
	return emp, nil
}

func (s *teamsService) CreateChannel(ctx context.Context, ownerID string, input map[string]any) (*model.TeamRoom, error) {
	emps, err := s.EnsureFoundingRoster(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	title, _ := input["title"].(string)
	if strings.TrimSpace(title) == "" {
		return nil, errors.New("channel title is required")
	}
	goal, _ := input["goal"].(string)
	mode, _ := input["mode"].(string)
	if mode != "race" {
		mode = "standard"
	}
	var wsID *string
	var projectName string
	for _, key := range []string{"projectId", "workspaceId"} {
		if v, ok := input[key].(string); ok && strings.TrimSpace(v) != "" {
			id := strings.TrimSpace(v)
			wsID = &id
			if s.workspaces != nil {
				if ws, err := s.workspaces.GetByID(ctx, ownerID, id); err == nil {
					projectName = ws.Alias
				}
			}
			break
		}
	}
	var memberIDs []string
	if rawMembers, ok := input["memberIds"].([]any); ok {
		for _, m := range rawMembers {
			if str, ok := m.(string); ok && str != "" {
				memberIDs = append(memberIDs, str)
			}
		}
	}
	if len(memberIDs) == 0 {
		for _, e := range emps {
			if !e.IsHR && e.Status == "active" {
				memberIDs = append(memberIDs, e.ID)
			}
		}
	}
	membersJSON, _ := json.Marshal(memberIDs)

	room := &model.TeamRoom{
		OwnerID:       ownerID,
		Kind:          "channel",
		Title:         strings.TrimSpace(title),
		Goal:          strings.TrimSpace(goal),
		Mode:          mode,
		Origin:        "user",
		WorkspaceID:   wsID,
		ProjectName:   projectName,
		Status:        "active",
		MemberIDsJSON: string(membersJSON),
		MaxTurns:      24,
	}
	if err := s.repo.CreateRoom(ctx, room); err != nil {
		return nil, err
	}
	if goal != "" {
		_ = s.repo.AppendMessage(ctx, &model.TeamMessage{
			RoomID:     room.ID,
			OwnerID:    ownerID,
			AuthorKind: "user",
			AuthorID:   ownerID,
			Content:    goal,
			Kind:       "message",
		})
		go s.runChannelPipeline(ownerID, room.ID, goal)
	}
	s.notify(ownerID, "teams")
	return room, nil
}

func (s *teamsService) GetRoomView(ctx context.Context, ownerID, roomID string) (map[string]any, error) {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return nil, err
	}
	msgs, err := s.repo.ListMessages(ctx, roomID, 200)
	if err != nil {
		return nil, err
	}
	emps, _ := s.EnsureFoundingRoster(ctx, ownerID)
	empViews := make([]map[string]any, 0, len(emps))
	for _, e := range emps {
		empViews = append(empViews, formatEmployeeSummary(e))
	}
	msgViews := make([]map[string]any, 0, len(msgs))
	for _, m := range msgs {
		msgViews = append(msgViews, map[string]any{
			"id":               m.ID,
			"roomId":           m.RoomID,
			"authorKind":       m.AuthorKind,
			"authorId":         m.AuthorID,
			"content":          m.Content,
			"kind":             m.Kind,
			"replyToMessageId": m.ReplyToMessageID,
			"traceSummary":     m.TraceSummary,
			"createdAt":        m.CreatedAt,
		})
	}
	return map[string]any{
		"room":      formatTeamRoomSummary(*room),
		"messages":  msgViews,
		"employees": empViews,
	}, nil
}

func (s *teamsService) PostRoomMessage(ctx context.Context, ownerID, roomID, content, replyTo string) (map[string]any, error) {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return nil, err
	}
	content = strings.TrimSpace(content)
	if content == "" {
		return nil, errors.New("content is required")
	}
	msg := &model.TeamMessage{
		RoomID:           room.ID,
		OwnerID:          ownerID,
		AuthorKind:       "user",
		AuthorID:         ownerID,
		Content:          content,
		Kind:             "message",
		ReplyToMessageID: replyTo,
	}
	if err := s.repo.AppendMessage(ctx, msg); err != nil {
		return nil, err
	}
	s.notify(ownerID, "teams")
	go s.runChannelPipeline(ownerID, room.ID, content)
	return map[string]any{"ok": true, "message": msg}, nil
}

func (s *teamsService) runChannelPipeline(ownerID, roomID, directive string) {
	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	if prev := s.cancels[roomID]; prev != nil {
		prev()
	}
	s.cancels[roomID] = cancel
	s.mu.Unlock()
	defer func() {
		cancel()
		s.mu.Lock()
		delete(s.cancels, roomID)
		s.mu.Unlock()
		s.notify(ownerID, "teams")
	}()

	bg := context.Background()
	room, err := s.repo.GetRoom(bg, ownerID, roomID)
	if err != nil {
		return
	}
	room.Status = "running"
	_ = s.repo.UpdateRoom(bg, room)
	s.notify(ownerID, "teams")

	var memberIDs []string
	_ = json.Unmarshal([]byte(room.MemberIDsJSON), &memberIDs)
	emps, _ := s.EnsureFoundingRoster(bg, ownerID)
	empByID := make(map[string]model.TeamEmployee, len(emps))
	for _, e := range emps {
		empByID[e.ID] = e
	}

	var participants []model.TeamEmployee
	for _, id := range memberIDs {
		if e, ok := empByID[id]; ok {
			participants = append(participants, e)
		}
	}
	if len(participants) == 0 && len(emps) > 0 {
		participants = append(participants, emps[0])
	}

	var wsRef *brainclient.WorkspaceRef
	if room.WorkspaceID != nil && s.workspaces != nil && s.nodes != nil {
		if ws, err := s.workspaces.GetByID(bg, ownerID, *room.WorkspaceID); err == nil {
			if node, err := s.nodes.GetByID(bg, ownerID, ws.NodeID); err == nil {
				if s.nodeChecker == nil || s.nodeChecker.IsOnline(node.ID) {
					wsRef = &brainclient.WorkspaceRef{
						NodeID:         node.ID,
						WorkspaceID:    ws.RemoteID,
						Alias:          ws.Alias,
						ReadOnly:       ws.ReadOnly,
						PermissionMode: string(ws.PermissionMode),
						OS:             node.OS,
					}
				}
			}
		}
	}

	rules, _ := s.repo.ListCultureRules(bg, ownerID, 40)
	cultureList := make([]string, 0, len(rules))
	for _, r := range rules {
		cultureList = append(cultureList, r.Rule)
	}
	modelID, provCfg := s.settings.ResolveProviderConfig(bg, ownerID, "", "")

	for _, emp := range participants {
		if ctx.Err() != nil {
			break
		}
		msgs, _ := s.repo.ListMessages(bg, roomID, 40)
		history := make([]map[string]string, 0, len(msgs))
		for _, m := range msgs {
			author := m.AuthorID
			if m.AuthorKind == "user" {
				author = "User"
			} else if ae, ok := empByID[m.AuthorID]; ok {
				author = ae.Name
			}
			history = append(history, map[string]string{"author": author, "content": m.Content})
		}

		res, err := s.brain.RunTeamTurn(ctx, brainclient.TeamTurnRequest{
			Model:    modelID,
			Provider: provCfg,
			Employee: brainclient.TeamEmployeePrompt{
				Slug:       emp.Slug,
				Name:       emp.Name,
				Role:       emp.Role,
				Bio:        emp.Bio,
				ToolPolicy: emp.ToolPolicy,
			},
			RoomTitle:       room.Title,
			RoomGoal:        room.Goal,
			CultureRules:    cultureList,
			History:         history,
			Directive:       directive,
			Workspace:       wsRef,
			HandsGatewayURL: s.handsGatewayURL,
		})
		if err != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				break
			}
			_ = s.repo.AppendMessage(bg, &model.TeamMessage{
				RoomID:     roomID,
				OwnerID:    ownerID,
				AuthorKind: "employee",
				AuthorID:   emp.ID,
				Content:    fmt.Sprintf("(%s 执行遇到错误: %v)", emp.Name, err),
				Kind:       "error",
			})
			continue
		}

		_ = s.repo.AppendMessage(bg, &model.TeamMessage{
			RoomID:       roomID,
			OwnerID:      ownerID,
			AuthorKind:   "employee",
			AuthorID:     emp.ID,
			Content:      res.Content,
			Kind:         "message",
			TraceSummary: res.TraceSummary,
		})
		room.TurnsUsed++
		now := time.Now().UTC()
		emp.LastActiveAt = &now
		_ = s.repo.UpsertEmployee(bg, &emp)
		_ = s.repo.UpdateRoom(bg, room)
		s.notify(ownerID, "teams")
	}

	if ctx.Err() == nil {
		if room.Kind == "channel" {
			room.Status = "awaiting_review"
			if s.personal != nil {
				_ = s.personal.PushNotice(bg, ownerID, fmt.Sprintf("团队频道「%s」已完成本轮协作，等待你的评审。", room.Title), "teams:"+room.ID)
			}
		} else {
			room.Status = "active"
		}
		_ = s.repo.UpdateRoom(bg, room)
	}
}

func (s *teamsService) CancelChannel(ctx context.Context, ownerID, roomID string) error {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return err
	}
	s.mu.Lock()
	if cancel := s.cancels[roomID]; cancel != nil {
		cancel()
	}
	s.mu.Unlock()
	room.Status = "cancelled"
	_ = s.repo.UpdateRoom(ctx, room)
	s.notify(ownerID, "teams")
	return nil
}

func (s *teamsService) ResumeChannel(ctx context.Context, ownerID, roomID, directive string) error {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return err
	}
	if strings.TrimSpace(directive) == "" {
		directive = "Continue executing the channel goal."
	}
	go s.runChannelPipeline(ownerID, room.ID, directive)
	return nil
}

func (s *teamsService) RecoverChannel(ctx context.Context, ownerID, roomID string) error {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return err
	}
	if room.Status == "running" {
		room.Status = "active"
		_ = s.repo.UpdateRoom(ctx, room)
	}
	s.notify(ownerID, "teams")
	return nil
}

func (s *teamsService) SettleChannel(ctx context.Context, ownerID, roomID, outcome, reason string) error {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return err
	}
	if outcome != "merged" && outcome != "closed" {
		outcome = "closed"
	}
	room.Status = outcome
	if err := s.repo.UpdateRoom(ctx, room); err != nil {
		return err
	}
	if strings.TrimSpace(reason) != "" {
		_ = s.repo.AddCultureRule(ctx, &model.TeamCultureRule{
			OwnerID:      ownerID,
			Rule:         fmt.Sprintf("[%s] %s", outcome, strings.TrimSpace(reason)),
			SourceRoomID: roomID,
		})
	}
	s.notify(ownerID, "teams")
	return nil
}

func (s *teamsService) DeleteChannel(ctx context.Context, ownerID, roomID string) error {
	_ = s.CancelChannel(ctx, ownerID, roomID)
	err := s.repo.DeleteRoom(ctx, ownerID, roomID)
	if err == nil {
		s.notify(ownerID, "teams")
	}
	return err
}

func (s *teamsService) GetChannelArtifact(ctx context.Context, ownerID, roomID, artifactID string) (map[string]any, error) {
	room, err := s.repo.GetRoom(ctx, ownerID, roomID)
	if err != nil {
		return nil, err
	}
	var artifacts []map[string]any
	_ = json.Unmarshal([]byte(room.ArtifactsJSON), &artifacts)
	for _, a := range artifacts {
		if id, _ := a["id"].(string); id == artifactID {
			return a, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (s *teamsService) GetAutonomyConfig(ctx context.Context, ownerID string) (map[string]any, error) {
	cfg, err := s.repo.GetOrDefaultAutonomy(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	var wsIDs []string
	_ = json.Unmarshal([]byte(cfg.WorkspaceIDsJSON), &wsIDs)
	if wsIDs == nil {
		wsIDs = []string{}
	}
	return map[string]any{
		"enabled":           cfg.Enabled,
		"dailyMaxProposals": cfg.DailyMaxProposals,
		"quietHoursOnly":    cfg.QuietHoursOnly,
		"projectIds":        wsIDs,
		"proposalsToday":    cfg.ProposalsToday,
		"lastPatrolAt":      cfg.LastPatrolAt,
	}, nil
}

func (s *teamsService) UpdateAutonomyConfig(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error) {
	cfg, err := s.repo.GetOrDefaultAutonomy(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	if v, ok := patch["enabled"].(bool); ok {
		cfg.Enabled = v
	}
	if v, ok := patch["dailyMaxProposals"].(float64); ok && v >= 1 && v <= 5 {
		cfg.DailyMaxProposals = int(v)
	}
	if v, ok := patch["quietHoursOnly"].(bool); ok {
		cfg.QuietHoursOnly = v
	}
	if ids, ok := patch["projectIds"].([]any); ok {
		b, _ := json.Marshal(ids)
		cfg.WorkspaceIDsJSON = string(b)
	}
	if err := s.repo.UpsertAutonomy(ctx, cfg); err != nil {
		return nil, err
	}
	s.notify(ownerID, "teams")
	return s.GetAutonomyConfig(ctx, ownerID)
}

func (s *teamsService) RunAutonomyPatrol(ctx context.Context, ownerID string, workspaceID string, force, preferIdea bool) (map[string]any, error) {
	cfg, err := s.repo.GetOrDefaultAutonomy(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	today := time.Now().UTC().Format("2006-01-02")
	if cfg.ProposalsDateUTC != today {
		cfg.ProposalsDateUTC = today
		cfg.ProposalsToday = 0
	}
	if !force && cfg.ProposalsToday >= cfg.DailyMaxProposals {
		return map[string]any{"status": "budget_reached", "proposalsToday": cfg.ProposalsToday}, nil
	}
	title := "主动巡检优化建议"
	goal := "巡检当前云端工作区代码质量、潜在 Bug 与可改进点，并形成可执行方案。"
	if preferIdea {
		title = "产品体验改进提案"
		goal = "从用户视角审视当前项目，提出一个高价值的体验优化提案。"
	}
	room, err := s.CreateChannel(ctx, ownerID, map[string]any{
		"title":       title,
		"goal":        goal,
		"workspaceId": workspaceID,
	})
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	cfg.ProposalsToday++
	cfg.LastPatrolAt = &now
	_ = s.repo.UpsertAutonomy(ctx, cfg)
	return map[string]any{"status": "proposed", "room": formatTeamRoomSummary(*room)}, nil
}
