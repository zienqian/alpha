package hands

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"cloud-agent-server/pkg/handsproto"
)

type PairStartResponse struct {
	DeviceCode      string    `json:"device_code"`
	UserCode        string    `json:"user_code"`
	ExpiresAt       time.Time `json:"expires_at"`
	IntervalSeconds int       `json:"interval_seconds"`
}

type PairPollResponse struct {
	Status      string `json:"status"`
	NodeID      string `json:"node_id,omitempty"`
	DeviceToken string `json:"device_token,omitempty"`
}

func StartPairing(ctx context.Context, httpClient *http.Client, serverURL string, workspaces []handsproto.WorkspaceAnnouncement) (*PairStartResponse, error) {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "unknown-host"
	}

	body, err := json.Marshal(map[string]any{
		"hostname":   hostname,
		"os":         runtime.GOOS,
		"arch":       runtime.GOARCH,
		"workspaces": workspaces,
	})
	if err != nil {
		return nil, err
	}

	endpoint := strings.TrimRight(serverURL, "/") + "/api/v1/nodes/pair/start"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusCreated {
		return nil, fmt.Errorf("pair start failed (%d): %s", resp.StatusCode, string(raw))
	}

	var envelope struct {
		Data PairStartResponse `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, fmt.Errorf("decode pair start response: %w", err)
	}
	return &envelope.Data, nil
}

func PollPairing(ctx context.Context, httpClient *http.Client, serverURL, deviceCode string) (*PairPollResponse, error) {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}
	body, err := json.Marshal(map[string]string{
		"device_code": deviceCode,
	})
	if err != nil {
		return nil, err
	}

	endpoint := strings.TrimRight(serverURL, "/") + "/api/v1/nodes/pair/poll"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("pair poll failed (%d): %s", resp.StatusCode, string(raw))
	}

	var envelope struct {
		Data PairPollResponse `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, fmt.Errorf("decode pair poll response: %w", err)
	}
	return &envelope.Data, nil
}
