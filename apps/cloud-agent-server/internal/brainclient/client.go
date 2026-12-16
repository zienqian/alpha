package brainclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type ProviderConfig struct {
	Adapter         string `json:"adapter"`
	BaseURL         string `json:"baseURL"`
	AuthKind        string `json:"authKind"`
	APIKey          string `json:"apiKey,omitempty"`
	APIKeyEnv       string `json:"apiKeyEnv,omitempty"`
	MaxOutputTokens int    `json:"maxOutputTokens,omitempty"`
	ContextWindow   int    `json:"contextWindow,omitempty"`
}

type WorkspaceRef struct {
	NodeID         string `json:"nodeId"`
	WorkspaceID    string `json:"workspaceId"`
	Alias          string `json:"alias"`
	ReadOnly       bool   `json:"readOnly"`
	PermissionMode string `json:"permissionMode"`
	OS             string `json:"os,omitempty"`
}

type PermissionRules struct {
	Allow []string `json:"allow,omitempty"`
	Ask   []string `json:"ask,omitempty"`
	Deny  []string `json:"deny,omitempty"`
}

type SkillSpec struct {
	Name                   string `json:"name"`
	Description            string `json:"description"`
	ArgumentHint           string `json:"argumentHint,omitempty"`
	UserInvocable          bool   `json:"userInvocable"`
	DisableModelInvocation bool   `json:"disableModelInvocation,omitempty"`
	Content                string `json:"content"`
}

type HookSpec struct {
	ID         string `json:"id,omitempty"`
	Event      string `json:"event"`
	Matcher    string `json:"matcher,omitempty"`
	Command    string `json:"command"`
	TimeoutMs  int    `json:"timeoutMs,omitempty"`
	FailClosed bool   `json:"failClosed,omitempty"`
}

type MCPServerSpec struct {
	Name      string            `json:"name"`
	Transport string            `json:"transport"`
	URL       string            `json:"url,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
}

type AttachmentSpec struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	MediaType   string `json:"mediaType"`
	Size        int64  `json:"size"`
	DataBase64  string `json:"dataBase64,omitempty"`
	TextContent string `json:"textContent,omitempty"`
}

type MemoryEntrySpec struct {
	ScopeType   string `json:"scopeType"`
	ScopeID     string `json:"scopeId"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Body        string `json:"body"`
}

type PreviousUsage struct {
	InputTokens      int `json:"inputTokens"`
	OutputTokens     int `json:"outputTokens"`
	CacheReadTokens  int `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int `json:"cacheWriteTokens,omitempty"`
	Turns            int `json:"turns"`
}

type RunRequest struct {
	RunID                 string            `json:"runId"`
	SessionID             string            `json:"sessionId"`
	RequestID             string            `json:"requestId"`
	Model                 string            `json:"model"`
	Provider              *ProviderConfig   `json:"provider,omitempty"`
	SystemPrompt          string            `json:"systemPrompt,omitempty"`
	GlobalInstructions    string            `json:"globalInstructions,omitempty"`
	MaxSteps              int               `json:"maxSteps,omitempty"`
	MaxBudgetUSD          float64           `json:"maxBudgetUsd,omitempty"`
	Input                 string            `json:"input"`
	HistoryMessages       []json.RawMessage `json:"historyMessages,omitempty"`
	Workspace             *WorkspaceRef     `json:"workspace,omitempty"`
	HandsGatewayURL       string            `json:"handsGatewayUrl,omitempty"`
	PermissionMode        string            `json:"permissionMode,omitempty"`
	InteractionMode       string            `json:"interactionMode,omitempty"`
	ReasoningEffort       string            `json:"reasoningEffort,omitempty"`
	PermissionRules       *PermissionRules  `json:"permissionRules,omitempty"`
	Skills                []SkillSpec       `json:"skills,omitempty"`
	Hooks                 []HookSpec        `json:"hooks,omitempty"`
	MCPServers            []MCPServerSpec   `json:"mcpServers,omitempty"`
	InitialPlan           json.RawMessage   `json:"initialPlan,omitempty"`
	Attachments           []AttachmentSpec  `json:"attachments,omitempty"`
	MemoryEntries         []MemoryEntrySpec `json:"memoryEntries,omitempty"`
	MemoryEnabled         bool              `json:"memoryEnabled,omitempty"`
	ContextCheckpointJSON string            `json:"contextCheckpointJson,omitempty"`
	TurnIndex             int               `json:"turnIndex,omitempty"`
	Subagents             *bool             `json:"subagents,omitempty"`
	PreviousUsage         *PreviousUsage    `json:"previousUsage,omitempty"`
}

type Usage struct {
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	TotalTokens      int     `json:"totalTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int     `json:"cacheWriteTokens,omitempty"`
	CostUSD          float64 `json:"costUsd,omitempty"`
	CacheSavingsUSD  float64 `json:"cacheSavingsUsd,omitempty"`
}

type BrainEvent struct {
	Type           string            `json:"type"`
	RunID          string            `json:"run_id"`
	SessionID      string            `json:"session_id,omitempty"`
	Model          string            `json:"model,omitempty"`
	Text           string            `json:"text,omitempty"`
	CallID         string            `json:"call_id,omitempty"`
	Name           string            `json:"name,omitempty"`
	Preview        json.RawMessage   `json:"preview,omitempty"`
	Digest         string            `json:"digest,omitempty"`
	SuggestedRule  string            `json:"suggested_rule,omitempty"`
	Allow          *bool             `json:"allow,omitempty"`
	Scope          string            `json:"scope,omitempty"`
	Rule           string            `json:"rule,omitempty"`
	Channel        string            `json:"channel,omitempty"`
	Status         string            `json:"status,omitempty"`
	ErrorCode      string            `json:"error_code,omitempty"`
	Message        string            `json:"message,omitempty"`
	NewMessages    []json.RawMessage `json:"new_messages,omitempty"`
	Usage          *Usage            `json:"usage,omitempty"`
	TurnIndex      int               `json:"turn_index,omitempty"`
	Path           string            `json:"path,omitempty"`
	BeforeRevision *string           `json:"before_revision,omitempty"`
	AfterRevision  string            `json:"after_revision,omitempty"`
	BeforeContent  *string           `json:"before_content,omitempty"`
	AfterContent   *string           `json:"after_content,omitempty"`
	Plan           json.RawMessage   `json:"plan,omitempty"`
	ContextUsage   json.RawMessage   `json:"usage_detail,omitempty"`
	PayloadJSON    string            `json:"payload_json,omitempty"`
	TraceID        string            `json:"trace_id,omitempty"`
	Summary        json.RawMessage   `json:"summary,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	Spans          json.RawMessage   `json:"spans,omitempty"`
	Action         string            `json:"action,omitempty"`
	ScopeType      string            `json:"scope_type,omitempty"`
	Slug           string            `json:"slug,omitempty"`
	Content        string            `json:"content,omitempty"`
	Kind           string            `json:"kind,omitempty"`
	Raw            json.RawMessage   `json:"-"`
}

type DiscoverModelsRequest struct {
	BaseURL   string `json:"baseURL"`
	AuthKind  string `json:"authKind,omitempty"`
	APIKey    string `json:"apiKey,omitempty"`
	APIKeyEnv string `json:"apiKeyEnv,omitempty"`
}

type TestMCPRequest struct {
	Name    string            `json:"name"`
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers,omitempty"`
}

type AlfiTurnRequest struct {
	Model             string              `json:"model"`
	Provider          *ProviderConfig     `json:"provider,omitempty"`
	Input             string              `json:"input"`
	History           []map[string]string `json:"history,omitempty"`
	MemorySummary     string              `json:"memorySummary,omitempty"`
	SchedulesSummary  string              `json:"schedulesSummary,omitempty"`
	ConnectorsSummary string              `json:"connectorsSummary,omitempty"`
	WorkspacesSummary string              `json:"workspacesSummary,omitempty"`
	VoiceMode         bool                `json:"voiceMode,omitempty"`
}

type AlfiTurnResponse struct {
	Bubbles []string `json:"bubbles"`
}

type TeamEmployeePrompt struct {
	Slug       string   `json:"slug"`
	Name       string   `json:"name"`
	Role       string   `json:"role"`
	Bio        string   `json:"bio"`
	ToolPolicy string   `json:"toolPolicy"`
	Skills     []string `json:"skills,omitempty"`
}

type TeamTurnRequest struct {
	Model           string              `json:"model"`
	Provider        *ProviderConfig     `json:"provider,omitempty"`
	Employee        TeamEmployeePrompt  `json:"employee"`
	RoomTitle       string              `json:"roomTitle"`
	RoomGoal        string              `json:"roomGoal"`
	CultureRules    []string            `json:"cultureRules,omitempty"`
	History         []map[string]string `json:"history"`
	Directive       string              `json:"directive"`
	Workspace       *WorkspaceRef       `json:"workspace,omitempty"`
	HandsGatewayURL string              `json:"handsGatewayUrl,omitempty"`
}

type TeamTurnResponse struct {
	Content      string `json:"content"`
	TraceSummary string `json:"traceSummary"`
}

type MemoryDreamRequest struct {
	Model          string              `json:"model"`
	Provider       *ProviderConfig     `json:"provider,omitempty"`
	Rollouts       []string            `json:"rollouts"`
	ExistingTopics []map[string]string `json:"existingTopics"`
}

type MemoryDreamTopic struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Body        string `json:"body"`
	MemType     string `json:"memType"`
}

type Client interface {
	ExecuteRun(ctx context.Context, req RunRequest, onEvent func(BrainEvent)) error
	CancelRun(ctx context.Context, runID string) error
	ResolveApproval(ctx context.Context, runID, callID string, allow bool) error
	ResolveApprovalWithScope(ctx context.Context, runID, callID string, allow bool, scope, rule string) error
	SteerRun(ctx context.Context, runID, input string) (bool, error)
	GenerateTitle(ctx context.Context, model string, provider *ProviderConfig, input string) (string, error)
	DiscoverModels(ctx context.Context, req DiscoverModelsRequest) ([]string, error)
	TestMCP(ctx context.Context, req TestMCPRequest) (json.RawMessage, error)
	RunAlfiTurn(ctx context.Context, req AlfiTurnRequest) (*AlfiTurnResponse, error)
	RunTeamTurn(ctx context.Context, req TeamTurnRequest) (*TeamTurnResponse, error)
	ConsolidateMemoryDream(ctx context.Context, req MemoryDreamRequest) ([]MemoryDreamTopic, error)
}

type httpClient struct {
	baseURL       string
	internalToken string
	http          *http.Client
}

func New(baseURL, internalToken string) Client {
	return &httpClient{
		baseURL:       strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		internalToken: internalToken,
		http:          &http.Client{},
	}
}

func (c *httpClient) ExecuteRun(ctx context.Context, req RunRequest, onEvent func(BrainEvent)) error {
	body, err := json.Marshal(req)
	if err != nil {
		return fmt.Errorf("marshal brain run request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/internal/runs", bytes.NewReader(body))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("X-Internal-Token", c.internalToken)

	resp, err := c.http.Do(httpReq)
	if err != nil {
		return fmt.Errorf("call cloud-brain: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("cloud-brain returned %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var evt BrainEvent
		if err := json.Unmarshal([]byte(line), &evt); err != nil {
			return fmt.Errorf("decode brain event: %w", err)
		}
		evt.Raw = json.RawMessage(line)
		if onEvent != nil {
			onEvent(evt)
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("read brain event stream: %w", err)
	}
	return nil
}

func (c *httpClient) CancelRun(ctx context.Context, runID string) error {
	return c.postSimple(ctx, fmt.Sprintf("/internal/runs/%s/cancel", runID), nil)
}

func (c *httpClient) ResolveApproval(ctx context.Context, runID, callID string, allow bool) error {
	return c.ResolveApprovalWithScope(ctx, runID, callID, allow, "", "")
}

func (c *httpClient) ResolveApprovalWithScope(ctx context.Context, runID, callID string, allow bool, scope, rule string) error {
	payload := map[string]any{"allow": allow}
	if scope != "" {
		payload["scope"] = scope
	}
	if rule != "" {
		payload["rule"] = rule
	}
	return c.postSimple(ctx, fmt.Sprintf("/internal/runs/%s/approvals/%s", runID, callID), payload)
}

func (c *httpClient) SteerRun(ctx context.Context, runID, input string) (bool, error) {
	var out struct {
		OK       bool `json:"ok"`
		Accepted bool `json:"accepted"`
	}
	if err := c.postJSON(ctx, fmt.Sprintf("/internal/runs/%s/steer", runID), map[string]string{"input": input}, &out, 15*time.Second); err != nil {
		return false, err
	}
	return out.Accepted, nil
}

func (c *httpClient) GenerateTitle(ctx context.Context, model string, provider *ProviderConfig, input string) (string, error) {
	var out struct {
		Title string `json:"title"`
	}
	if err := c.postJSON(ctx, "/internal/title", map[string]any{
		"model":    model,
		"provider": provider,
		"input":    input,
	}, &out, 20*time.Second); err != nil {
		return "", err
	}
	return out.Title, nil
}

func (c *httpClient) DiscoverModels(ctx context.Context, req DiscoverModelsRequest) ([]string, error) {
	var out struct {
		Models []string `json:"models"`
	}
	if err := c.postJSON(ctx, "/internal/providers/discover", req, &out, 20*time.Second); err != nil {
		return nil, err
	}
	return out.Models, nil
}

func (c *httpClient) TestMCP(ctx context.Context, req TestMCPRequest) (json.RawMessage, error) {
	var out struct {
		Status json.RawMessage `json:"status"`
	}
	if err := c.postJSON(ctx, "/internal/mcp/test", req, &out, 25*time.Second); err != nil {
		return nil, err
	}
	return out.Status, nil
}

func (c *httpClient) RunAlfiTurn(ctx context.Context, req AlfiTurnRequest) (*AlfiTurnResponse, error) {
	var out AlfiTurnResponse
	if err := c.postJSON(ctx, "/internal/alfi/run", req, &out, 90*time.Second); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *httpClient) RunTeamTurn(ctx context.Context, req TeamTurnRequest) (*TeamTurnResponse, error) {
	var out TeamTurnResponse
	if err := c.postJSON(ctx, "/internal/teams/turn", req, &out, 120*time.Second); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *httpClient) ConsolidateMemoryDream(ctx context.Context, req MemoryDreamRequest) ([]MemoryDreamTopic, error) {
	var out struct {
		Topics []MemoryDreamTopic `json:"topics"`
	}
	if err := c.postJSON(ctx, "/internal/memory/dream", req, &out, 90*time.Second); err != nil {
		return nil, err
	}
	return out.Topics, nil
}

func (c *httpClient) postSimple(ctx context.Context, path string, payload any) error {
	return c.postJSON(ctx, path, payload, nil, 10*time.Second)
}

func (c *httpClient) postJSON(ctx context.Context, path string, payload any, out any, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, body)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Internal-Token", c.internalToken)

	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if resp.StatusCode >= 400 {
		return fmt.Errorf("cloud-brain %s returned %d: %s", path, resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode cloud-brain %s: %w", path, err)
		}
	}
	return nil
}
