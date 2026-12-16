package service

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

// ProviderModelSummary mirrors alphacode-web's ProviderModelSummary contract.
type ProviderModelSummary struct {
	ID              string         `json:"id"`
	Label           string         `json:"label,omitempty"`
	ReasoningEffort string         `json:"reasoningEffort,omitempty"`
	ContextWindow   int            `json:"contextWindow,omitempty"`
	MaxOutputTokens int            `json:"maxOutputTokens,omitempty"`
	Cost            map[string]any `json:"cost,omitempty"`
}

type CustomProviderSummary struct {
	ID             string                 `json:"id"`
	Name           string                 `json:"name"`
	Adapter        string                 `json:"adapter"`
	BaseURL        string                 `json:"baseURL"`
	AuthKind       string                 `json:"authKind"`
	APIKeyEnv      string                 `json:"apiKeyEnv,omitempty"`
	AuthConfigured bool                   `json:"authConfigured"`
	MaskedKey      string                 `json:"maskedKey,omitempty"`
	Models         []ProviderModelSummary `json:"models"`
}

type ProviderCatalog struct {
	DefaultModelID        string                  `json:"defaultModelId,omitempty"`
	DefaultProviderID     string                  `json:"defaultProviderId,omitempty"`
	PresetModels          []ProviderModelSummary  `json:"presetModels"`
	Providers             []CustomProviderSummary `json:"providers"`
	HasConfiguredProvider bool                    `json:"hasConfiguredProvider"`
	OnboardingDismissed   bool                    `json:"onboardingDismissed"`
	NeedsOnboarding       bool                    `json:"needsOnboarding"`
}

type SaveProviderInput struct {
	ID                string                 `json:"id"`
	Name              string                 `json:"name"`
	Adapter           string                 `json:"adapter"`
	BaseURL           string                 `json:"baseURL"`
	AuthKind          string                 `json:"authKind"`
	APIKeyEnv         string                 `json:"apiKeyEnv"`
	APIKey            string                 `json:"apiKey"`
	Models            []ProviderModelSummary `json:"models"`
	SetDefaultModelID string                 `json:"setDefaultModelId"`
}

type MemorySettingsView struct {
	Enabled             bool   `json:"enabled"`
	AutoExtract         bool   `json:"autoExtract"`
	AutoDream           bool   `json:"autoDream"`
	MaxIndexLines       int    `json:"maxIndexLines,omitempty"`
	MaxIndexBytes       int    `json:"maxIndexBytes,omitempty"`
	DreamMinIntervalHrs int    `json:"dreamMinIntervalHours,omitempty"`
	DreamMinNewRollouts int    `json:"dreamMinNewRollouts,omitempty"`
	Model               string `json:"model,omitempty"`
	MemoryDir           string `json:"memoryDir"`
}

type VoiceSettingsView struct {
	TTSModelID       string  `json:"ttsModelId"`
	ASRModelID       string  `json:"asrModelId"`
	SpeakerID        string  `json:"speakerId"`
	Speed            float64 `json:"speed"`
	Instruct         string  `json:"instruct,omitempty"`
	AutoSpeakNotices bool    `json:"autoSpeakNotices"`
}

type SkillsSettingsView struct {
	SharedDirectories bool     `json:"sharedDirectories"`
	ClaudeDirectories bool     `json:"claudeDirectories"`
	DisabledNames     []string `json:"disabledNames"`
	TrustedProjects   []string `json:"trustedProjects"`
}

type PermissionSimulationResult struct {
	Decision string `json:"decision"` // allow | ask | deny
	Origin   string `json:"origin"`   // rule | plan_mode | mode | default
	Rule     string `json:"rule,omitempty"`
	Reason   string `json:"reason"`
}

// BuiltinSkillCatalog mirrors local AlphaCode's 8 builtin skills.
var BuiltinSkills = []brainclient.SkillSpec{
	{Name: "plan", Description: "Maintain a structured step-by-step checklist for complex tasks.", UserInvocable: true, Content: "Use update_plan to maintain a clear, concise checklist of steps. Mark exactly one step in_progress at a time."},
	{Name: "memory", Description: "Search, read, and manage persistent cloud memory across sessions.", UserInvocable: true, Content: "Use /remember or /memory commands to persist user preferences, project conventions, and architectural decisions in PostgreSQL."},
	{Name: "schedule", Description: "Create and manage recurring scheduled agent tasks.", UserInvocable: true, Content: "Manage recurring schedules in AlphaCode Cloud Schedules."},
	{Name: "task", Description: "Orchestrate background tasks via Alfi personal assistant.", UserInvocable: true, Content: "Break down goals into clear background tasks with concise status updates."},
	{Name: "team", Description: "Collaborate with virtual engineering teammates (HR, PM, Coder, QA).", UserInvocable: true, Content: "Coordinate with the Agent Team roles to plan, implement, and QA changes."},
	{Name: "connector", Description: "Interact with configured GitHub, Notion, Linear, Webhook, and MCP connectors.", UserInvocable: true, Content: "Use configured connectors to inspect issues, PRs, docs, or send notifications after confirmation."},
	{Name: "hr", Description: "Hire, configure, and equip skills for virtual team employees.", UserInvocable: true, Content: "Manage team roster, skill mounting, and culture guidelines."},
	{Name: "browser-use", Description: "Drive web pages and capture live visual snapshots.", UserInvocable: true, Content: "Inspect and interact with web applications step-by-step."},
}

type SettingsService interface {
	// Providers
	GetProviderCatalog(ctx context.Context, ownerID string) (*ProviderCatalog, error)
	SaveProvider(ctx context.Context, ownerID string, input SaveProviderInput) (*ProviderCatalog, error)
	DeleteProvider(ctx context.Context, ownerID, providerID string) (*ProviderCatalog, error)
	AddProviderModel(ctx context.Context, ownerID, providerID string, m ProviderModelSummary) (*ProviderCatalog, error)
	RemoveProviderModel(ctx context.Context, ownerID, providerID, modelID string) (*ProviderCatalog, error)
	SetDefaultModel(ctx context.Context, ownerID, modelID, providerID string) (*ProviderCatalog, error)
	DismissOnboarding(ctx context.Context, ownerID string) (*ProviderCatalog, error)
	DiscoverModels(ctx context.Context, ownerID string, providerID string, req brainclient.DiscoverModelsRequest) ([]string, error)
	ResolveProviderConfig(ctx context.Context, ownerID, providerID, modelID string) (string, *brainclient.ProviderConfig)

	// Governance: Permissions, Hooks, Instructions, MCP
	GetPermissionsView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error)
	AddPermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (map[string]any, error)
	RemovePermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (map[string]any, error)
	SimulatePermission(ctx context.Context, ownerID string, workspaceID *string, tool, target, mode, interactionMode string) (*PermissionSimulationResult, error)
	LoadBrainPermissionRules(ctx context.Context, ownerID string, workspaceID *string) (*brainclient.PermissionRules, error)

	GetHooksView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error)
	CreateHook(ctx context.Context, ownerID string, hook *model.LifecycleHook) (*model.LifecycleHook, error)
	DeleteHook(ctx context.Context, ownerID, hookID string) error
	LoadBrainHooks(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.HookSpec, error)

	GetInstructionsView(ctx context.Context, ownerID string) (map[string]any, error)
	UpdateGlobalInstructions(ctx context.Context, ownerID, content string) (map[string]any, error)

	GetMCPView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error)
	UpsertMCPServer(ctx context.Context, ownerID string, srv *model.MCPServer) (*model.MCPServer, error)
	DeleteMCPServer(ctx context.Context, ownerID, idOrName string) error
	TestMCPServer(ctx context.Context, ownerID string, workspaceID *string, serverName string) (json.RawMessage, error)
	LoadBrainMCPServers(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.MCPServerSpec, error)

	// Skills
	ListSkillsView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error)
	GetSkillContent(ctx context.Context, ownerID string, workspaceID *string, name string) (map[string]any, error)
	UpdateSkillsSettings(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error)
	InstallSkillFromContent(ctx context.Context, ownerID string, workspaceID *string, name, content string, files map[string]string) (*model.UserSkill, error)
	InstallSkillFromZip(ctx context.Context, ownerID string, workspaceID *string, zipBytes []byte) ([]string, error)
	InstallSkillFromURL(ctx context.Context, ownerID string, workspaceID *string, rawURL string) ([]string, error)
	DeleteSkill(ctx context.Context, ownerID string, workspaceID *string, name string) error
	LoadBrainSkills(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.SkillSpec, error)

	// Memory
	GetMemorySettings(ctx context.Context, ownerID string) (*MemorySettingsView, error)
	UpdateMemorySettings(ctx context.Context, ownerID string, patch map[string]any) (*MemorySettingsView, error)
	ListMemoryEntries(ctx context.Context, ownerID, scopeType, scopeID, status string) ([]model.MemoryEntry, error)
	SearchMemoryEntries(ctx context.Context, ownerID, scopeType, scopeID, query string) ([]model.MemoryEntry, error)
	Remember(ctx context.Context, ownerID, scopeType, scopeID, content string, locked bool) (*model.MemoryEntry, error)
	DecideMemoryProposal(ctx context.Context, ownerID, scopeType, scopeID, slug string, approve bool) error
	DeleteMemoryEntry(ctx context.Context, ownerID, scopeType, scopeID, slug string) error
	RecordMemoryRollout(ctx context.Context, ownerID, scopeKey, sessionID, takeaways string) error
	RunMemoryDream(ctx context.Context, ownerID, scopeType, scopeID string) ([]model.MemoryEntry, error)
	LoadBrainMemory(ctx context.Context, ownerID string, workspaceID *string) (bool, []brainclient.MemoryEntrySpec, error)

	// Voice
	GetVoiceState(ctx context.Context, ownerID string) (map[string]any, error)
	UpdateVoiceSettings(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error)
	SynthesizeSpeech(ctx context.Context, ownerID, text, speakerID string, speed float64) ([]byte, string, error)
	TranscribeSpeech(ctx context.Context, ownerID string, audio []byte, contentType string) (string, error)
}

type settingsService struct {
	settings   repository.UserSettingsRepository
	providers  repository.UserProviderRepository
	governance repository.GovernanceRepository
	skills     repository.SkillRepository
	memory     repository.MemoryRepository
	brain      brainclient.Client
}

func NewSettingsService(
	settings repository.UserSettingsRepository,
	providers repository.UserProviderRepository,
	governance repository.GovernanceRepository,
	skills repository.SkillRepository,
	memory repository.MemoryRepository,
	brain brainclient.Client,
) SettingsService {
	return &settingsService{
		settings:   settings,
		providers:  providers,
		governance: governance,
		skills:     skills,
		memory:     memory,
		brain:      brain,
	}
}

func maskSecret(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 6 {
		if s == "" {
			return ""
		}
		return "****"
	}
	return s[:3] + "..." + s[len(s)-4:]
}

func (s *settingsService) GetProviderCatalog(ctx context.Context, ownerID string) (*ProviderCatalog, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	rows, err := s.providers.List(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	providers := make([]CustomProviderSummary, 0, len(rows))
	var presets []ProviderModelSummary
	for _, r := range rows {
		var models []ProviderModelSummary
		_ = json.Unmarshal([]byte(r.ModelsJSON), &models)
		if models == nil {
			models = []ProviderModelSummary{}
		}
		authConfigured := r.AuthKind == "none" || (r.AuthKind == "stored" && r.StoredAPIKey != "") || (r.AuthKind == "env" && r.APIKeyEnv != "")
		providers = append(providers, CustomProviderSummary{
			ID:             r.ID,
			Name:           r.Name,
			Adapter:        r.Adapter,
			BaseURL:        r.BaseURL,
			AuthKind:       r.AuthKind,
			APIKeyEnv:      r.APIKeyEnv,
			AuthConfigured: authConfigured,
			MaskedKey:      maskSecret(r.StoredAPIKey),
			Models:         models,
		})
		presets = append(presets, models...)
	}
	if presets == nil {
		presets = []ProviderModelSummary{}
	}
	hasConfigured := len(providers) > 0
	return &ProviderCatalog{
		DefaultModelID:        us.DefaultModelID,
		DefaultProviderID:     us.DefaultProviderID,
		PresetModels:          presets,
		Providers:             providers,
		HasConfiguredProvider: hasConfigured,
		OnboardingDismissed:   us.OnboardingDismissed,
		NeedsOnboarding:       !hasConfigured && !us.OnboardingDismissed,
	}, nil
}

func (s *settingsService) SaveProvider(ctx context.Context, ownerID string, input SaveProviderInput) (*ProviderCatalog, error) {
	id := strings.TrimSpace(input.ID)
	if id == "" {
		return nil, errors.New("provider id is required")
	}
	baseURL := strings.TrimSpace(input.BaseURL)
	if baseURL == "" {
		return nil, errors.New("baseURL is required")
	}
	adapter := strings.TrimSpace(input.Adapter)
	if adapter == "" {
		adapter = "openai-completions"
	}
	authKind := strings.TrimSpace(input.AuthKind)
	if authKind == "" {
		authKind = "stored"
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		name = id
	}

	existing, _ := s.providers.Get(ctx, ownerID, id)
	storedKey := strings.TrimSpace(input.APIKey)
	if storedKey == "" && existing != nil {
		storedKey = existing.StoredAPIKey
	}
	models := input.Models
	if models == nil && existing != nil {
		_ = json.Unmarshal([]byte(existing.ModelsJSON), &models)
	}
	if models == nil {
		models = []ProviderModelSummary{}
	}
	modelsBytes, _ := json.Marshal(models)

	row := &model.UserProvider{
		ID:           id,
		OwnerID:      ownerID,
		Name:         name,
		Adapter:      adapter,
		BaseURL:      baseURL,
		AuthKind:     authKind,
		APIKeyEnv:    strings.TrimSpace(input.APIKeyEnv),
		StoredAPIKey: storedKey,
		ModelsJSON:   string(modelsBytes),
	}
	if err := s.providers.Upsert(ctx, row); err != nil {
		return nil, err
	}

	if input.SetDefaultModelID != "" {
		us, err := s.settings.GetOrDefault(ctx, ownerID)
		if err == nil {
			us.DefaultModelID = strings.TrimSpace(input.SetDefaultModelID)
			us.DefaultProviderID = id
			us.OnboardingDismissed = true
			_ = s.settings.Upsert(ctx, us)
		}
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) DeleteProvider(ctx context.Context, ownerID, providerID string) (*ProviderCatalog, error) {
	if err := s.providers.Delete(ctx, ownerID, providerID); err != nil {
		return nil, err
	}
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err == nil && us.DefaultProviderID == providerID {
		us.DefaultProviderID = ""
		_ = s.settings.Upsert(ctx, us)
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) AddProviderModel(ctx context.Context, ownerID, providerID string, m ProviderModelSummary) (*ProviderCatalog, error) {
	p, err := s.providers.Get(ctx, ownerID, providerID)
	if err != nil {
		return nil, err
	}
	var models []ProviderModelSummary
	_ = json.Unmarshal([]byte(p.ModelsJSON), &models)
	replaced := false
	for i := range models {
		if models[i].ID == m.ID {
			models[i] = m
			replaced = true
			break
		}
	}
	if !replaced {
		models = append(models, m)
	}
	b, _ := json.Marshal(models)
	p.ModelsJSON = string(b)
	if err := s.providers.Upsert(ctx, p); err != nil {
		return nil, err
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) RemoveProviderModel(ctx context.Context, ownerID, providerID, modelID string) (*ProviderCatalog, error) {
	p, err := s.providers.Get(ctx, ownerID, providerID)
	if err != nil {
		return nil, err
	}
	var models []ProviderModelSummary
	_ = json.Unmarshal([]byte(p.ModelsJSON), &models)
	filtered := make([]ProviderModelSummary, 0, len(models))
	for _, m := range models {
		if m.ID != modelID {
			filtered = append(filtered, m)
		}
	}
	b, _ := json.Marshal(filtered)
	p.ModelsJSON = string(b)
	if err := s.providers.Upsert(ctx, p); err != nil {
		return nil, err
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) SetDefaultModel(ctx context.Context, ownerID, modelID, providerID string) (*ProviderCatalog, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	us.DefaultModelID = strings.TrimSpace(modelID)
	us.DefaultProviderID = strings.TrimSpace(providerID)
	us.OnboardingDismissed = true
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) DismissOnboarding(ctx context.Context, ownerID string) (*ProviderCatalog, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	us.OnboardingDismissed = true
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	return s.GetProviderCatalog(ctx, ownerID)
}

func (s *settingsService) DiscoverModels(ctx context.Context, ownerID string, providerID string, req brainclient.DiscoverModelsRequest) ([]string, error) {
	if providerID != "" && req.BaseURL == "" {
		p, err := s.providers.Get(ctx, ownerID, providerID)
		if err != nil {
			return nil, err
		}
		req.BaseURL = p.BaseURL
		req.AuthKind = p.AuthKind
		req.APIKey = p.StoredAPIKey
		req.APIKeyEnv = p.APIKeyEnv
	}
	if s.brain == nil {
		return []string{}, nil
	}
	return s.brain.DiscoverModels(ctx, req)
}

func (s *settingsService) ResolveProviderConfig(ctx context.Context, ownerID, providerID, modelID string) (string, *brainclient.ProviderConfig) {
	us, _ := s.settings.GetOrDefault(ctx, ownerID)
	resolvedModel := strings.TrimSpace(modelID)
	resolvedProviderID := strings.TrimSpace(providerID)
	if us != nil {
		if resolvedModel == "" {
			resolvedModel = us.DefaultModelID
		}
		if resolvedProviderID == "" {
			resolvedProviderID = us.DefaultProviderID
		}
	}
	if resolvedModel == "" {
		resolvedModel = "gpt-4o"
	}

	var prov *model.UserProvider
	if resolvedProviderID != "" {
		prov, _ = s.providers.Get(ctx, ownerID, resolvedProviderID)
	}
	if prov == nil {
		list, _ := s.providers.List(ctx, ownerID)
		if len(list) > 0 {
			prov = &list[0]
		}
	}
	if prov == nil {
		return resolvedModel, nil
	}
	var models []ProviderModelSummary
	_ = json.Unmarshal([]byte(prov.ModelsJSON), &models)
	var maxOut, ctxWin int
	for _, m := range models {
		if m.ID == resolvedModel {
			maxOut = m.MaxOutputTokens
			ctxWin = m.ContextWindow
			break
		}
	}
	return resolvedModel, &brainclient.ProviderConfig{
		Adapter:         prov.Adapter,
		BaseURL:         prov.BaseURL,
		AuthKind:        prov.AuthKind,
		APIKey:          prov.StoredAPIKey,
		APIKeyEnv:       prov.APIKeyEnv,
		MaxOutputTokens: maxOut,
		ContextWindow:   ctxWin,
	}
}

// --- Governance ---

func (s *settingsService) GetPermissionsView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error) {
	rules, err := s.governance.ListPermissionRules(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	user := map[string][]string{"allow": {}, "ask": {}, "deny": {}}
	project := map[string][]string{"allow": {}, "ask": {}, "deny": {}}
	for _, r := range rules {
		if r.WorkspaceID != nil && *r.WorkspaceID != "" {
			project[r.Bucket] = append(project[r.Bucket], r.Rule)
		} else {
			user[r.Bucket] = append(user[r.Bucket], r.Rule)
		}
	}
	return map[string]any{
		"user":           user,
		"project":        project,
		"projectExists":  workspaceID != nil && *workspaceID != "",
		"projectTrusted": true,
		"diagnostics":    []any{},
		"rules":          rules,
	}, nil
}

func (s *settingsService) AddPermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (map[string]any, error) {
	bucket = strings.ToLower(strings.TrimSpace(bucket))
	if bucket != "allow" && bucket != "ask" && bucket != "deny" {
		return nil, errors.New("bucket must be allow, ask, or deny")
	}
	canonical := strings.TrimSpace(rule)
	if canonical == "" {
		return nil, errors.New("rule is required")
	}
	changed, err := s.governance.AddPermissionRule(ctx, &model.PermissionRule{
		OwnerID:     ownerID,
		WorkspaceID: workspaceID,
		Bucket:      bucket,
		Rule:        canonical,
	})
	if err != nil {
		return nil, err
	}
	view, err := s.GetPermissionsView(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	view["canonical"] = canonical
	view["changed"] = changed
	return view, nil
}

func (s *settingsService) RemovePermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (map[string]any, error) {
	canonical := strings.TrimSpace(rule)
	changed, err := s.governance.RemovePermissionRule(ctx, ownerID, workspaceID, strings.ToLower(strings.TrimSpace(bucket)), canonical)
	if err != nil {
		return nil, err
	}
	view, err := s.GetPermissionsView(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	view["canonical"] = canonical
	view["changed"] = changed
	return view, nil
}

func wildcardMatch(pattern, text string) bool {
	if pattern == "*" || pattern == "" {
		return true
	}
	escaped := regexp.QuoteMeta(pattern)
	escaped = strings.ReplaceAll(escaped, `\*`, `.*`)
	escaped = strings.ReplaceAll(escaped, `\?`, `.`)
	rx, err := regexp.Compile("(?i)^" + escaped + "$")
	if err != nil {
		return strings.EqualFold(pattern, text)
	}
	return rx.MatchString(text)
}

func ruleMatchesTool(rule, tool, target string) bool {
	trimmed := strings.TrimSpace(rule)
	if trimmed == "" {
		return false
	}
	if idx := strings.Index(trimmed, "("); idx > 0 && strings.HasSuffix(trimmed, ")") {
		rTool := strings.TrimSpace(trimmed[:idx])
		spec := strings.TrimSpace(trimmed[idx+1 : len(trimmed)-1])
		if !wildcardMatch(rTool, tool) {
			return false
		}
		return wildcardMatch(spec, target)
	}
	return wildcardMatch(trimmed, tool)
}

func (s *settingsService) SimulatePermission(ctx context.Context, ownerID string, workspaceID *string, tool, target, mode, interactionMode string) (*PermissionSimulationResult, error) {
	rules, err := s.governance.ListPermissionRules(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	for _, r := range rules {
		if r.Bucket == "deny" && ruleMatchesTool(r.Rule, tool, target) {
			return &PermissionSimulationResult{Decision: "deny", Origin: "rule", Rule: r.Rule, Reason: "Matched deny rule"}, nil
		}
	}
	if interactionMode == "plan" && (tool == "edit_file" || tool == "create_file" || tool == "run_command") {
		return &PermissionSimulationResult{Decision: "deny", Origin: "plan_mode", Reason: "Plan mode blocks mutating tools"}, nil
	}
	for _, r := range rules {
		if r.Bucket == "ask" && ruleMatchesTool(r.Rule, tool, target) {
			return &PermissionSimulationResult{Decision: "ask", Origin: "rule", Rule: r.Rule, Reason: "Matched ask rule"}, nil
		}
	}
	for _, r := range rules {
		if r.Bucket == "allow" && ruleMatchesTool(r.Rule, tool, target) {
			return &PermissionSimulationResult{Decision: "allow", Origin: "rule", Rule: r.Rule, Reason: "Matched allow rule"}, nil
		}
	}
	if tool == "read_file" || tool == "search" || tool == "list_files" {
		return &PermissionSimulationResult{Decision: "allow", Origin: "default", Reason: "Read-only tool"}, nil
	}
	switch mode {
	case "full":
		return &PermissionSimulationResult{Decision: "allow", Origin: "mode", Reason: "Full permission mode"}, nil
	case "auto":
		if tool == "edit_file" || tool == "create_file" {
			return &PermissionSimulationResult{Decision: "allow", Origin: "mode", Reason: "Auto mode allows file edits"}, nil
		}
		return &PermissionSimulationResult{Decision: "ask", Origin: "mode", Reason: "Auto mode asks before commands"}, nil
	default:
		return &PermissionSimulationResult{Decision: "ask", Origin: "mode", Reason: "Ask mode requires confirmation"}, nil
	}
}

func (s *settingsService) LoadBrainPermissionRules(ctx context.Context, ownerID string, workspaceID *string) (*brainclient.PermissionRules, error) {
	rows, err := s.governance.ListPermissionRules(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	out := &brainclient.PermissionRules{}
	for _, r := range rows {
		switch r.Bucket {
		case "allow":
			out.Allow = append(out.Allow, r.Rule)
		case "ask":
			out.Ask = append(out.Ask, r.Rule)
		case "deny":
			out.Deny = append(out.Deny, r.Rule)
		}
	}
	return out, nil
}

func (s *settingsService) GetHooksView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error) {
	hooks, err := s.governance.ListHooks(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"hooks":       hooks,
		"sources":     []map[string]any{{"scope": "user", "path": "postgresql://lifecycle_hooks", "exists": true, "trusted": true, "hookCount": len(hooks)}},
		"diagnostics": []any{},
	}, nil
}

func (s *settingsService) CreateHook(ctx context.Context, ownerID string, hook *model.LifecycleHook) (*model.LifecycleHook, error) {
	hook.OwnerID = ownerID
	if err := s.governance.CreateHook(ctx, hook); err != nil {
		return nil, err
	}
	return hook, nil
}

func (s *settingsService) DeleteHook(ctx context.Context, ownerID, hookID string) error {
	return s.governance.DeleteHook(ctx, ownerID, hookID)
}

func (s *settingsService) LoadBrainHooks(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.HookSpec, error) {
	rows, err := s.governance.ListHooks(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]brainclient.HookSpec, 0, len(rows))
	for _, h := range rows {
		if !h.Enabled {
			continue
		}
		out = append(out, brainclient.HookSpec{
			ID:         h.ID,
			Event:      h.Event,
			Matcher:    h.Matcher,
			Command:    h.Command,
			TimeoutMs:  h.TimeoutMs,
			FailClosed: h.FailClosed,
		})
	}
	return out, nil
}

func (s *settingsService) GetInstructionsView(ctx context.Context, ownerID string) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	bytesLen := len([]byte(us.GlobalInstructions))
	return map[string]any{
		"global": map[string]any{
			"path":    "postgresql://user_settings/global_instructions",
			"exists":  bytesLen > 0,
			"bytes":   bytesLen,
			"content": us.GlobalInstructions,
		},
		"project": map[string]any{
			"sources":          []any{},
			"diagnostics":      []any{},
			"totalActiveBytes": bytesLen,
			"maxBytes":         32768,
			"maxDynamicBytes":  24576,
		},
	}, nil
}

func (s *settingsService) UpdateGlobalInstructions(ctx context.Context, ownerID, content string) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	us.GlobalInstructions = content
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	return s.GetInstructionsView(ctx, ownerID)
}

func (s *settingsService) GetMCPView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error) {
	rows, err := s.governance.ListMCPServers(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	servers := make([]map[string]any, 0, len(rows))
	for _, srv := range rows {
		var args []string
		var headers map[string]string
		var env map[string]string
		_ = json.Unmarshal([]byte(srv.ArgsJSON), &args)
		_ = json.Unmarshal([]byte(srv.HeadersJSON), &headers)
		_ = json.Unmarshal([]byte(srv.EnvJSON), &env)
		headerKeys := make([]string, 0, len(headers))
		for k := range headers {
			headerKeys = append(headerKeys, k)
		}
		envKeys := make([]string, 0, len(env))
		for k := range env {
			envKeys = append(envKeys, k)
		}
		servers = append(servers, map[string]any{
			"id":         srv.ID,
			"name":       srv.Name,
			"transport":  srv.Transport,
			"url":        srv.URL,
			"command":    srv.Command,
			"args":       args,
			"headerKeys": headerKeys,
			"envKeys":    envKeys,
			"enabled":    srv.Enabled,
			"scope":      "user",
			"trusted":    true,
		})
	}
	return map[string]any{
		"servers":          servers,
		"untrustedServers": []any{},
		"sources":          []map[string]any{{"scope": "user", "path": "postgresql://mcp_servers", "exists": true, "trusted": true}},
		"diagnostics":      []any{},
	}, nil
}

func (s *settingsService) UpsertMCPServer(ctx context.Context, ownerID string, srv *model.MCPServer) (*model.MCPServer, error) {
	srv.OwnerID = ownerID
	if err := s.governance.UpsertMCPServer(ctx, srv); err != nil {
		return nil, err
	}
	return srv, nil
}

func (s *settingsService) DeleteMCPServer(ctx context.Context, ownerID, idOrName string) error {
	return s.governance.DeleteMCPServer(ctx, ownerID, idOrName)
}

func (s *settingsService) TestMCPServer(ctx context.Context, ownerID string, workspaceID *string, serverName string) (json.RawMessage, error) {
	srv, err := s.governance.GetMCPServerByName(ctx, ownerID, workspaceID, serverName)
	if err != nil {
		return nil, err
	}
	if srv.Transport != "http" || srv.URL == "" {
		return json.RawMessage(`{"name":"` + srv.Name + `","transport":"` + srv.Transport + `","state":"ready","tools":[]}`), nil
	}
	var headers map[string]string
	_ = json.Unmarshal([]byte(srv.HeadersJSON), &headers)
	return s.brain.TestMCP(ctx, brainclient.TestMCPRequest{
		Name:    srv.Name,
		URL:     srv.URL,
		Headers: headers,
	})
}

func (s *settingsService) LoadBrainMCPServers(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.MCPServerSpec, error) {
	rows, err := s.governance.ListMCPServers(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]brainclient.MCPServerSpec, 0, len(rows))
	for _, srv := range rows {
		if !srv.Enabled || srv.Transport != "http" || srv.URL == "" {
			continue
		}
		var headers map[string]string
		_ = json.Unmarshal([]byte(srv.HeadersJSON), &headers)
		out = append(out, brainclient.MCPServerSpec{
			Name:      srv.Name,
			Transport: srv.Transport,
			URL:       srv.URL,
			Headers:   headers,
		})
	}
	return out, nil
}

// --- Skills ---

func (s *settingsService) ListSkillsView(ctx context.Context, ownerID string, workspaceID *string) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	var skCfg SkillsSettingsView
	_ = json.Unmarshal([]byte(us.SkillsSettingsJSON), &skCfg)
	disabled := make(map[string]bool, len(skCfg.DisabledNames))
	for _, n := range skCfg.DisabledNames {
		disabled[n] = true
	}

	userRows, err := s.skills.List(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}

	skills := make([]map[string]any, 0, len(BuiltinSkills)+len(userRows))
	seen := make(map[string]bool)

	for _, u := range userRows {
		seen[u.Name] = true
		status := "available"
		if !u.Enabled || disabled[u.Name] {
			status = "disabled"
		}
		skills = append(skills, map[string]any{
			"name":                   u.Name,
			"description":            u.Description,
			"argumentHint":           u.ArgumentHint,
			"userInvocable":          u.UserInvocable,
			"disableModelInvocation": u.DisableModelInvocation,
			"source":                 u.Source,
			"directoryId":            "user-cloud",
			"status":                 status,
			"enabled":                status == "available",
			"builtin":                false,
		})
	}
	for _, b := range BuiltinSkills {
		if seen[b.Name] {
			continue
		}
		status := "available"
		if disabled[b.Name] {
			status = "disabled"
		}
		skills = append(skills, map[string]any{
			"name":                   b.Name,
			"description":            b.Description,
			"argumentHint":           b.ArgumentHint,
			"userInvocable":          b.UserInvocable,
			"disableModelInvocation": b.DisableModelInvocation,
			"source":                 "builtin",
			"directoryId":            "builtin",
			"status":                 status,
			"enabled":                status == "available",
			"builtin":                true,
		})
	}
	sort.Slice(skills, func(i, j int) bool {
		return skills[i]["name"].(string) < skills[j]["name"].(string)
	})

	return map[string]any{
		"directories": []map[string]any{
			{"id": "user-cloud", "label": "Cloud Skills (PostgreSQL)", "scope": "user", "writable": true},
			{"id": "builtin", "label": "Built-in Skills", "scope": "builtin", "writable": false},
		},
		"skills":      skills,
		"diagnostics": []any{},
		"settings":    skCfg,
	}, nil
}

func (s *settingsService) GetSkillContent(ctx context.Context, ownerID string, workspaceID *string, name string) (map[string]any, error) {
	if u, err := s.skills.GetByName(ctx, ownerID, workspaceID, name); err == nil {
		var filesMap map[string]string
		_ = json.Unmarshal([]byte(u.FilesJSON), &filesMap)
		fileList := make([]string, 0, len(filesMap)+1)
		fileList = append(fileList, "SKILL.md")
		for k := range filesMap {
			fileList = append(fileList, k)
		}
		return map[string]any{
			"name":        u.Name,
			"description": u.Description,
			"content":     u.Content,
			"files":       fileList,
		}, nil
	}
	for _, b := range BuiltinSkills {
		if b.Name == name {
			return map[string]any{
				"name":        b.Name,
				"description": b.Description,
				"content":     b.Content,
				"files":       []string{"SKILL.md"},
			}, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (s *settingsService) UpdateSkillsSettings(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	var cfg SkillsSettingsView
	_ = json.Unmarshal([]byte(us.SkillsSettingsJSON), &cfg)
	if v, ok := patch["sharedDirectories"].(bool); ok {
		cfg.SharedDirectories = v
	}
	if v, ok := patch["claudeDirectories"].(bool); ok {
		cfg.ClaudeDirectories = v
	}
	if toggle, ok := patch["toggleSkill"].(map[string]any); ok {
		name, _ := toggle["name"].(string)
		enabled, _ := toggle["enabled"].(bool)
		if name != "" {
			next := make([]string, 0, len(cfg.DisabledNames)+1)
			for _, d := range cfg.DisabledNames {
				if d != name {
					next = append(next, d)
				}
			}
			if !enabled {
				next = append(next, name)
			}
			cfg.DisabledNames = next
		}
	}
	b, _ := json.Marshal(cfg)
	us.SkillsSettingsJSON = string(b)
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	return map[string]any{"settings": cfg, "requiresNewSession": false}, nil
}

func parseSkillFrontmatter(content string) (name, description string) {
	if !strings.HasPrefix(strings.TrimSpace(content), "---") {
		return "", ""
	}
	lines := strings.Split(content, "\n")
	for i := 1; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if line == "---" {
			break
		}
		if strings.HasPrefix(line, "name:") {
			name = strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "name:")), `"'`)
		}
		if strings.HasPrefix(line, "description:") {
			description = strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "description:")), `"'`)
		}
	}
	return name, description
}

func (s *settingsService) InstallSkillFromContent(ctx context.Context, ownerID string, workspaceID *string, name, content string, files map[string]string) (*model.UserSkill, error) {
	fmName, fmDesc := parseSkillFrontmatter(content)
	if name == "" {
		name = fmName
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("skill name is required")
	}
	filesBytes, _ := json.Marshal(files)
	sk := &model.UserSkill{
		OwnerID:       ownerID,
		WorkspaceID:   workspaceID,
		Name:          name,
		Description:   fmDesc,
		UserInvocable: true,
		Content:       content,
		FilesJSON:     string(filesBytes),
		Source:        "user-cloud",
		Enabled:       true,
	}
	if err := s.skills.Upsert(ctx, sk); err != nil {
		return nil, err
	}
	return sk, nil
}

func (s *settingsService) InstallSkillFromZip(ctx context.Context, ownerID string, workspaceID *string, zipBytes []byte) ([]string, error) {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, fmt.Errorf("invalid zip archive: %w", err)
	}
	type pendingSkill struct {
		content string
		files   map[string]string
	}
	grouped := make(map[string]*pendingSkill)
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || strings.Contains(f.Name, "..") {
			continue
		}
		clean := strings.TrimPrefix(path.Clean(strings.ReplaceAll(f.Name, `\`, "/")), "/")
		if strings.EqualFold(path.Base(clean), "SKILL.md") {
			rc, err := f.Open()
			if err != nil {
				continue
			}
			raw, _ := io.ReadAll(io.LimitReader(rc, 512*1024))
			_ = rc.Close()
			dir := path.Dir(clean)
			name := path.Base(dir)
			if name == "." || name == "/" {
				name = ""
			}
			fmName, _ := parseSkillFrontmatter(string(raw))
			if fmName != "" {
				name = fmName
			}
			if name == "" {
				name = "imported-skill"
			}
			grouped[name] = &pendingSkill{content: string(raw), files: map[string]string{}}
		}
	}
	installed := make([]string, 0, len(grouped))
	for name, ps := range grouped {
		if _, err := s.InstallSkillFromContent(ctx, ownerID, workspaceID, name, ps.content, ps.files); err != nil {
			return nil, err
		}
		installed = append(installed, name)
	}
	if len(installed) == 0 {
		return nil, errors.New("no SKILL.md found in archive")
	}
	return installed, nil
}

func (s *settingsService) InstallSkillFromURL(ctx context.Context, ownerID string, workspaceID *string, rawURL string) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSpace(rawURL), nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("download failed with status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 10*1024*1024))
	if err != nil {
		return nil, err
	}
	if len(data) >= 4 && data[0] == 'P' && data[1] == 'K' {
		return s.InstallSkillFromZip(ctx, ownerID, workspaceID, data)
	}
	name, _ := parseSkillFrontmatter(string(data))
	if name == "" {
		name = strings.TrimSuffix(path.Base(req.URL.Path), ".md")
	}
	sk, err := s.InstallSkillFromContent(ctx, ownerID, workspaceID, name, string(data), nil)
	if err != nil {
		return nil, err
	}
	return []string{sk.Name}, nil
}

func (s *settingsService) DeleteSkill(ctx context.Context, ownerID string, workspaceID *string, name string) error {
	return s.skills.DeleteByName(ctx, ownerID, workspaceID, name)
}

func (s *settingsService) LoadBrainSkills(ctx context.Context, ownerID string, workspaceID *string) ([]brainclient.SkillSpec, error) {
	us, _ := s.settings.GetOrDefault(ctx, ownerID)
	var cfg SkillsSettingsView
	if us != nil {
		_ = json.Unmarshal([]byte(us.SkillsSettingsJSON), &cfg)
	}
	disabled := make(map[string]bool)
	for _, n := range cfg.DisabledNames {
		disabled[n] = true
	}
	rows, err := s.skills.List(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]brainclient.SkillSpec, 0, len(BuiltinSkills)+len(rows))
	seen := make(map[string]bool)
	for _, u := range rows {
		if !u.Enabled || disabled[u.Name] {
			continue
		}
		seen[u.Name] = true
		out = append(out, brainclient.SkillSpec{
			Name:                   u.Name,
			Description:            u.Description,
			ArgumentHint:           u.ArgumentHint,
			UserInvocable:          u.UserInvocable,
			DisableModelInvocation: u.DisableModelInvocation,
			Content:                u.Content,
		})
	}
	for _, b := range BuiltinSkills {
		if !seen[b.Name] && !disabled[b.Name] {
			out = append(out, b)
		}
	}
	return out, nil
}

// --- Memory ---

func (s *settingsService) GetMemorySettings(ctx context.Context, ownerID string) (*MemorySettingsView, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	view := &MemorySettingsView{Enabled: true, AutoExtract: true, AutoDream: true, MemoryDir: "postgresql://memory_entries"}
	_ = json.Unmarshal([]byte(us.MemorySettingsJSON), view)
	view.MemoryDir = "postgresql://memory_entries"
	return view, nil
}

func (s *settingsService) UpdateMemorySettings(ctx context.Context, ownerID string, patch map[string]any) (*MemorySettingsView, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	view := &MemorySettingsView{Enabled: true, AutoExtract: true, AutoDream: true}
	_ = json.Unmarshal([]byte(us.MemorySettingsJSON), view)
	if v, ok := patch["enabled"].(bool); ok {
		view.Enabled = v
	}
	if v, ok := patch["autoExtract"].(bool); ok {
		view.AutoExtract = v
	}
	if v, ok := patch["autoDream"].(bool); ok {
		view.AutoDream = v
	}
	b, _ := json.Marshal(view)
	us.MemorySettingsJSON = string(b)
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	view.MemoryDir = "postgresql://memory_entries"
	return view, nil
}

func (s *settingsService) ListMemoryEntries(ctx context.Context, ownerID, scopeType, scopeID, status string) ([]model.MemoryEntry, error) {
	return s.memory.List(ctx, ownerID, scopeType, scopeID, status)
}

func (s *settingsService) SearchMemoryEntries(ctx context.Context, ownerID, scopeType, scopeID, query string) ([]model.MemoryEntry, error) {
	return s.memory.Search(ctx, ownerID, scopeType, scopeID, query, 20)
}

func slugifyMemory(text string) string {
	lower := strings.ToLower(strings.TrimSpace(text))
	var b strings.Builder
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if r == ' ' || r == '-' || r == '_' {
			if b.Len() > 0 && b.String()[b.Len()-1] != '-' {
				b.WriteByte('-')
			}
		}
		if b.Len() >= 36 {
			break
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		sum := sha256.Sum256([]byte(text + time.Now().String()))
		res = "note-" + hex.EncodeToString(sum[:4])
	}
	return res
}

func (s *settingsService) Remember(ctx context.Context, ownerID, scopeType, scopeID, content string, locked bool) (*model.MemoryEntry, error) {
	if scopeType == "" {
		scopeType = "user"
	}
	if scopeID == "" {
		scopeID = "default"
	}
	content = strings.TrimSpace(content)
	if content == "" {
		return nil, errors.New("memory content is required")
	}
	sum := sha256.Sum256([]byte(content))
	desc := content
	if len(desc) > 140 {
		desc = desc[:140] + "..."
	}
	entry := &model.MemoryEntry{
		OwnerID:       ownerID,
		ScopeType:     scopeType,
		ScopeID:       scopeID,
		Slug:          slugifyMemory(content),
		Kind:          "topic",
		MemType:       "preference",
		Name:          desc,
		Description:   desc,
		Body:          content,
		LockedByUser:  locked,
		Status:        "active",
		ContentSHA256: hex.EncodeToString(sum[:]),
	}
	if err := s.memory.Upsert(ctx, entry); err != nil {
		return nil, err
	}
	return entry, nil
}

func (s *settingsService) DecideMemoryProposal(ctx context.Context, ownerID, scopeType, scopeID, slug string, approve bool) error {
	status := "rejected"
	if approve {
		status = "active"
	}
	if scopeType == "" {
		scopeType = "user"
	}
	if scopeID == "" {
		scopeID = "default"
	}
	return s.memory.UpdateStatus(ctx, ownerID, scopeType, scopeID, slug, status)
}

func (s *settingsService) DeleteMemoryEntry(ctx context.Context, ownerID, scopeType, scopeID, slug string) error {
	return s.memory.DeleteBySlug(ctx, ownerID, scopeType, scopeID, slug)
}

func (s *settingsService) RecordMemoryRollout(ctx context.Context, ownerID, scopeKey, sessionID, takeaways string) error {
	return s.memory.AppendRollout(ctx, &model.MemoryRollout{
		OwnerID:      ownerID,
		ScopeKey:     scopeKey,
		SessionID:    sessionID,
		RawTakeaways: takeaways,
	})
}

func (s *settingsService) RunMemoryDream(ctx context.Context, ownerID, scopeType, scopeID string) ([]model.MemoryEntry, error) {
	if scopeType == "" {
		scopeType = "user"
	}
	if scopeID == "" {
		scopeID = "default"
	}
	scopeKey := scopeType + ":" + scopeID
	rollouts, err := s.memory.ListUnconsumedRollouts(ctx, ownerID, scopeKey)
	if err != nil || len(rollouts) == 0 {
		return nil, err
	}
	existing, _ := s.memory.List(ctx, ownerID, scopeType, scopeID, "active")
	existingBrief := make([]map[string]string, 0, len(existing))
	for _, e := range existing {
		existingBrief = append(existingBrief, map[string]string{"slug": e.Slug, "name": e.Name, "description": e.Description})
	}
	rawRollouts := make([]string, 0, len(rollouts))
	ids := make([]string, 0, len(rollouts))
	for _, r := range rollouts {
		rawRollouts = append(rawRollouts, r.RawTakeaways)
		ids = append(ids, r.ID)
	}
	modelID, provCfg := s.ResolveProviderConfig(ctx, ownerID, "", "")
	topics, err := s.brain.ConsolidateMemoryDream(ctx, brainclient.MemoryDreamRequest{
		Model:          modelID,
		Provider:       provCfg,
		Rollouts:       rawRollouts,
		ExistingTopics: existingBrief,
	})
	if err != nil {
		return nil, err
	}
	saved := make([]model.MemoryEntry, 0, len(topics))
	for _, t := range topics {
		sum := sha256.Sum256([]byte(t.Body))
		entry := &model.MemoryEntry{
			OwnerID:       ownerID,
			ScopeType:     scopeType,
			ScopeID:       scopeID,
			Slug:          t.Slug,
			Kind:          "topic",
			MemType:       t.MemType,
			Name:          t.Name,
			Description:   t.Description,
			Body:          t.Body,
			Status:        "active",
			ProposedBy:    "auto-dream",
			ContentSHA256: hex.EncodeToString(sum[:]),
		}
		if err := s.memory.Upsert(ctx, entry); err == nil {
			saved = append(saved, *entry)
		}
	}
	_ = s.memory.MarkRolloutsConsumed(ctx, ids)
	return saved, nil
}

func (s *settingsService) LoadBrainMemory(ctx context.Context, ownerID string, workspaceID *string) (bool, []brainclient.MemoryEntrySpec, error) {
	cfg, err := s.GetMemorySettings(ctx, ownerID)
	if err != nil || !cfg.Enabled {
		return false, nil, err
	}
	userEntries, err := s.memory.List(ctx, ownerID, "user", "default", "active")
	if err != nil {
		return true, nil, err
	}
	out := make([]brainclient.MemoryEntrySpec, 0, len(userEntries)+10)
	for _, e := range userEntries {
		out = append(out, brainclient.MemoryEntrySpec{
			ScopeType: e.ScopeType, ScopeID: e.ScopeID, Slug: e.Slug,
			Name: e.Name, Description: e.Description, Body: e.Body,
		})
	}
	if workspaceID != nil && *workspaceID != "" {
		projEntries, _ := s.memory.List(ctx, ownerID, "project", *workspaceID, "active")
		for _, e := range projEntries {
			out = append(out, brainclient.MemoryEntrySpec{
				ScopeType: e.ScopeType, ScopeID: e.ScopeID, Slug: e.Slug,
				Name: e.Name, Description: e.Description, Body: e.Body,
			})
		}
	}
	return true, out, nil
}

// --- Voice ---

func (s *settingsService) GetVoiceState(ctx context.Context, ownerID string) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	var cfg VoiceSettingsView
	_ = json.Unmarshal([]byte(us.VoiceSettingsJSON), &cfg)
	if cfg.TTSModelID == "" {
		cfg.TTSModelID = "cloud-tts"
	}
	if cfg.ASRModelID == "" {
		cfg.ASRModelID = "cloud-asr"
	}
	if cfg.Speed <= 0 {
		cfg.Speed = 1.0
	}
	return map[string]any{
		"ready":     true,
		"cloudMode": true,
		"settings":  cfg,
		"models": []map[string]any{
			{"id": "cloud-tts", "kind": "tts", "name": "Cloud TTS (OpenAI-compatible / Browser)", "installed": true, "downloading": false},
			{"id": "cloud-asr", "kind": "asr", "name": "Cloud ASR (Whisper-compatible / Browser)", "installed": true, "downloading": false},
		},
	}, nil
}

func (s *settingsService) UpdateVoiceSettings(ctx context.Context, ownerID string, patch map[string]any) (map[string]any, error) {
	us, err := s.settings.GetOrDefault(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	var cfg VoiceSettingsView
	_ = json.Unmarshal([]byte(us.VoiceSettingsJSON), &cfg)
	if v, ok := patch["ttsModelId"].(string); ok {
		cfg.TTSModelID = v
	}
	if v, ok := patch["asrModelId"].(string); ok {
		cfg.ASRModelID = v
	}
	if v, ok := patch["speakerId"].(string); ok {
		cfg.SpeakerID = v
	}
	if v, ok := patch["speed"].(float64); ok && v > 0 {
		cfg.Speed = v
	}
	if v, ok := patch["instruct"].(string); ok {
		cfg.Instruct = v
	}
	if v, ok := patch["autoSpeakNotices"].(bool); ok {
		cfg.AutoSpeakNotices = v
	}
	b, _ := json.Marshal(cfg)
	us.VoiceSettingsJSON = string(b)
	if err := s.settings.Upsert(ctx, us); err != nil {
		return nil, err
	}
	return s.GetVoiceState(ctx, ownerID)
}

func (s *settingsService) SynthesizeSpeech(ctx context.Context, ownerID, text, speakerID string, speed float64) ([]byte, string, error) {
	_, prov := s.ResolveProviderConfig(ctx, ownerID, "", "")
	if prov == nil || prov.BaseURL == "" {
		return nil, "", errors.New("no provider configured for cloud TTS")
	}
	if speakerID == "" {
		speakerID = "alloy"
	}
	if speed <= 0 {
		speed = 1.0
	}
	payload, _ := json.Marshal(map[string]any{
		"model":           "tts-1",
		"input":           text,
		"voice":           speakerID,
		"speed":           speed,
		"response_format": "wav",
	})
	url := strings.TrimRight(prov.BaseURL, "/") + "/audio/speech"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if prov.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+prov.APIKey)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		return nil, "", fmt.Errorf("upstream TTS returned %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	return data, resp.Header.Get("Content-Type"), err
}

func (s *settingsService) TranscribeSpeech(ctx context.Context, ownerID string, audio []byte, contentType string) (string, error) {
	_, prov := s.ResolveProviderConfig(ctx, ownerID, "", "")
	if prov == nil || prov.BaseURL == "" {
		return "", errors.New("no provider configured for cloud ASR")
	}
	// Forward raw audio to OpenAI-compatible transcription if available.
	url := strings.TrimRight(prov.BaseURL, "/") + "/audio/transcriptions"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(audio))
	if err != nil {
		return "", err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if prov.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+prov.APIKey)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("upstream ASR returned %d", resp.StatusCode)
	}
	var out struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", err
	}
	return out.Text, nil
}
