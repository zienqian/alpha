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

type WorkspaceRef struct {
	NodeID         string `json:"nodeId"`
	WorkspaceID    string `json:"workspaceId"`
	Alias          string `json:"alias"`
	ReadOnly       bool   `json:"readOnly"`
	PermissionMode string `json:"permissionMode"`
	OS             string `json:"os,omitempty"`
}

type RunRequest struct {
	RunID           string            `json:"runId"`
	SessionID       string            `json:"sessionId"`
	RequestID       string            `json:"requestId"`
	Model           string            `json:"model"`
	SystemPrompt    string            `json:"systemPrompt,omitempty"`
	MaxSteps        int               `json:"maxSteps,omitempty"`
	Input           string            `json:"input"`
	HistoryMessages []json.RawMessage `json:"historyMessages,omitempty"`
	Workspace       *WorkspaceRef     `json:"workspace,omitempty"`
	HandsGatewayURL string            `json:"handsGatewayUrl,omitempty"`
}

type Usage struct {
	InputTokens  int `json:"inputTokens"`
	OutputTokens int `json:"outputTokens"`
	TotalTokens  int `json:"totalTokens"`
}

type BrainEvent struct {
	Type        string            `json:"type"`
	RunID       string            `json:"run_id"`
	SessionID   string            `json:"session_id,omitempty"`
	Model       string            `json:"model,omitempty"`
	Text        string            `json:"text,omitempty"`
	CallID      string            `json:"call_id,omitempty"`
	Name        string            `json:"name,omitempty"`
	Preview     json.RawMessage   `json:"preview,omitempty"`
	Digest      string            `json:"digest,omitempty"`
	Allow       *bool             `json:"allow,omitempty"`
	Channel     string            `json:"channel,omitempty"`
	Status      string            `json:"status,omitempty"`
	ErrorCode   string            `json:"error_code,omitempty"`
	Message     string            `json:"message,omitempty"`
	NewMessages []json.RawMessage `json:"new_messages,omitempty"`
	Usage       *Usage            `json:"usage,omitempty"`
	Raw         json.RawMessage   `json:"-"`
}

type Client interface {
	ExecuteRun(ctx context.Context, req RunRequest, onEvent func(BrainEvent)) error
	CancelRun(ctx context.Context, runID string) error
	ResolveApproval(ctx context.Context, runID, callID string, allow bool) error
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
		http:          &http.Client{}, // No global timeout so long streaming runs stay open.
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
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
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
	return c.postSimple(ctx, fmt.Sprintf("/internal/runs/%s/approvals/%s", runID, callID), map[string]bool{
		"allow": allow,
	})
}

func (c *httpClient) postSimple(ctx context.Context, path string, payload any) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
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
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("cloud-brain %s returned %d: %s", path, resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return nil
}
