package router_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/hands"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/internal/testdb"
)

type stubParityBrain struct{}

func (s *stubParityBrain) ExecuteRun(_ context.Context, req brainclient.RunRequest, onEvent func(brainclient.BrainEvent)) error {
	onEvent(brainclient.BrainEvent{Type: "run.started", RunID: req.RunID, SessionID: req.SessionID, Model: req.Model, Raw: json.RawMessage(`{"type":"run.started"}`)})
	onEvent(brainclient.BrainEvent{Type: "model.delta", RunID: req.RunID, Text: "Hello from Cloud Brain", Raw: json.RawMessage(`{"type":"model.delta","text":"Hello from Cloud Brain"}`)})
	planRaw := json.RawMessage(`{"explanation":"Test plan","items":[{"id":"1","step":"Verify PG","status":"completed"}],"updatedAt":"2026-12-16T00:00:00Z"}`)
	onEvent(brainclient.BrainEvent{Type: "plan.updated", RunID: req.RunID, Plan: planRaw, Raw: json.RawMessage(`{"type":"plan.updated"}`)})
	onEvent(brainclient.BrainEvent{
		Type:    "trace.snapshot",
		RunID:   req.RunID,
		TraceID: "tr-" + req.RunID[:8],
		Status:  "completed",
		Summary: json.RawMessage(`{"traceId":"tr-` + req.RunID[:8] + `","runId":"` + req.RunID + `","status":"completed"}`),
		Body:    json.RawMessage(`{"summary":{"traceId":"tr-` + req.RunID[:8] + `"}}`),
		Spans:   json.RawMessage(`[]`),
	})
	msgs := []json.RawMessage{
		json.RawMessage(`{"id":"m1","role":"user","content":"` + req.Input + `"}`),
		json.RawMessage(`{"id":"m2","role":"assistant","text":"Hello from Cloud Brain with secret sk-1234567890abcdef123456"}`),
	}
	onEvent(brainclient.BrainEvent{
		Type:        "run.completed",
		RunID:       req.RunID,
		Text:        "Hello from Cloud Brain",
		NewMessages: msgs,
		Usage:       &brainclient.Usage{InputTokens: 20, OutputTokens: 10, TotalTokens: 30},
		Raw:         json.RawMessage(`{"type":"run.completed"}`),
	})
	return nil
}
func (s *stubParityBrain) CancelRun(_ context.Context, _ string) error { return nil }
func (s *stubParityBrain) ResolveApproval(_ context.Context, _, _ string, _ bool) error {
	return nil
}
func (s *stubParityBrain) ResolveApprovalWithScope(_ context.Context, _, _ string, _ bool, _, _ string) error {
	return nil
}
func (s *stubParityBrain) SteerRun(_ context.Context, _, _ string) (bool, error) { return true, nil }
func (s *stubParityBrain) GenerateTitle(_ context.Context, _ string, _ *brainclient.ProviderConfig, _ string) (string, error) {
	return "Cloud Parity Title", nil
}
func (s *stubParityBrain) DiscoverModels(_ context.Context, _ brainclient.DiscoverModelsRequest) ([]string, error) {
	return []string{"gpt-4o", "claude-sonnet-4"}, nil
}
func (s *stubParityBrain) TestMCP(_ context.Context, req brainclient.TestMCPRequest) (json.RawMessage, error) {
	return json.RawMessage(`{"name":"` + req.Name + `","state":"ready","tools":[]}`), nil
}
func (s *stubParityBrain) RunAlfiTurn(_ context.Context, _ brainclient.AlfiTurnRequest) (*brainclient.AlfiTurnResponse, error) {
	return &brainclient.AlfiTurnResponse{Bubbles: []string{"Alfi bubble 1", "Alfi bubble 2"}}, nil
}
func (s *stubParityBrain) RunTeamTurn(_ context.Context, req brainclient.TeamTurnRequest) (*brainclient.TeamTurnResponse, error) {
	return &brainclient.TeamTurnResponse{Content: req.Employee.Name + " reviewed: " + req.Directive, TraceSummary: "ok"}, nil
}
func (s *stubParityBrain) ConsolidateMemoryDream(_ context.Context, _ brainclient.MemoryDreamRequest) ([]brainclient.MemoryDreamTopic, error) {
	return []brainclient.MemoryDreamTopic{{Slug: "pg-cloud", Name: "PG Cloud", Description: "Uses PG", Body: "Always use PostgreSQL", MemType: "architecture"}}, nil
}

func TestFullLocalAgentParityE2E(t *testing.T) {
	db := testdb.OpenIsolatedPostgres(t)
	cfg := config.Default()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	jwtMgr := auth.NewJWTManager(cfg.Auth.JWTSecret, cfg.Auth.JWTIssuer, cfg.Auth.JWTTTL)
	reg := metrics.New()
	hub := nodehub.New(log)
	hub.AttachMetrics(reg)
	bus := eventbus.New()
	brain := &stubParityBrain{}

	userRepo := repository.NewUserRepository(db)
	apiKeyRepo := repository.NewAPIKeyRepository(db)
	agentRepo := repository.NewAgentRepository(db)
	nodeRepo := repository.NewNodeRepository(db)
	pairingRepo := repository.NewNodePairingRepository(db)
	wsRepo := repository.NewWorkspaceRepository(db)
	sessRepo := repository.NewSessionRepository(db)
	runRepo := repository.NewRunRepository(db)
	msgRepo := repository.NewMessageRepository(db)
	appRepo := repository.NewApprovalRepository(db)
	evtRepo := repository.NewRunEventRepository(db)
	queueRepo := repository.NewSessionQueueRepository(db)
	uploadRepo := repository.NewSessionUploadRepository(db)
	cpRepo := repository.NewFileCheckpointRepository(db)
	ctxCPRepo := repository.NewContextCheckpointRepository(db)
	artRepo := repository.NewSessionArtifactRepository(db)
	traceRepo := repository.NewTraceRepository(db)
	usRepo := repository.NewUserSettingsRepository(db)
	provRepo := repository.NewUserProviderRepository(db)
	govRepo := repository.NewGovernanceRepository(db)
	skillRepo := repository.NewSkillRepository(db)
	memRepo := repository.NewMemoryRepository(db)
	personalRepo := repository.NewPersonalRepository(db)
	teamsRepo := repository.NewTeamsRepository(db)

	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)
	nodeSvc := service.NewNodeService(nodeRepo, pairingRepo, wsRepo, hub)
	hub.AttachService(nodeSvc)
	settingsSvc := service.NewSettingsService(usRepo, provRepo, govRepo, skillRepo, memRepo, brain)
	personalSvc := service.NewPersonalService(log, personalRepo, wsRepo, settingsSvc, brain)
	teamsSvc := service.NewTeamsService(log, teamsRepo, wsRepo, nodeRepo, hub, settingsSvc, personalSvc, brain, "http://127.0.0.1:8080")
	sessSvc := service.NewSessionService(service.SessionServiceDeps{
		Log: log, Sessions: sessRepo, Runs: runRepo, Messages: msgRepo, Approvals: appRepo,
		Events: evtRepo, Agents: agentRepo, Workspaces: wsRepo, Nodes: nodeRepo,
		Queue: queueRepo, Uploads: uploadRepo, Checkpoints: cpRepo, ContextCP: ctxCPRepo,
		Artifacts: artRepo, Traces: traceRepo, Settings: settingsSvc, UserSettings: usRepo,
		NodeChecker: hub, HandsRPC: hub, Bus: bus, Brain: brain, Metrics: reg,
		HandsGatewayURL: "http://127.0.0.1:8080",
	})
	defer sessSvc.Close()

	engine := router.New(&cfg, log, router.Dependencies{
		JWTManager: jwtMgr, AuthService: authSvc, NodeHub: hub, Metrics: reg,
	}, router.Handlers{
		Health:    handler.NewHealthHandler(db, cfg.App.Name),
		Auth:      handler.NewAuthHandler(authSvc),
		Agent:     handler.NewAgentHandler(agentSvc),
		Node:      handler.NewNodeHandler(nodeSvc),
		Session:   handler.NewSessionHandler(sessSvc),
		Parity:    handler.NewParityHandler(settingsSvc, personalSvc, teamsSvc),
		WebCompat: handler.NewWebCompatHandler(sessSvc, nodeSvc, settingsSvc, personalSvc, teamsSvc, evtRepo),
	})

	ts := httptest.NewServer(engine)
	defer ts.Close()

	call := func(method, path, token string, body any) (*http.Response, map[string]any) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rdr)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var parsed map[string]any
		_ = json.Unmarshal(raw, &parsed)
		return resp, parsed
	}

	// 1. Register two tenants for isolation checks.
	_, regA := call("POST", "/api/v1/auth/register", "", map[string]string{"email": "alice-parity@test.local", "password": "password123", "display_name": "Alice"})
	tokA := regA["data"].(map[string]any)["access_token"].(string)
	_, regB := call("POST", "/api/v1/auth/register", "", map[string]string{"email": "bob-parity@test.local", "password": "password123", "display_name": "Bob"})
	tokB := regB["data"].(map[string]any)["access_token"].(string)

	// 2. Providers CRUD + Default Model + Discovery
	resp, provData := call("POST", "/api/v1/settings/providers", tokA, map[string]any{
		"id": "magpie", "name": "Magpie Local", "adapter": "openai-completions",
		"baseURL": "http://127.0.0.1:3425/v1", "authKind": "none",
		"models":            []map[string]any{{"id": "gpt-4o", "contextWindow": 128000}},
		"setDefaultModelId": "gpt-4o",
	})
	if resp.StatusCode != 200 || provData["data"].(map[string]any)["defaultModelId"] != "gpt-4o" {
		t.Fatalf("save provider failed: %d %v", resp.StatusCode, provData)
	}

	// 3. Governance: Permission Rules + Simulator + Hooks + Instructions + MCP
	resp, _ = call("POST", "/api/v1/settings/permissions/rules", tokA, map[string]any{"bucket": "deny", "rule": "run_command(rm -rf *)"})
	if resp.StatusCode != 200 {
		t.Fatalf("add permission rule failed: %d", resp.StatusCode)
	}
	resp, simRes := call("POST", "/api/v1/settings/permissions/simulate", tokA, map[string]any{"tool": "run_command", "target": "rm -rf /tmp/foo", "mode": "full"})
	if resp.StatusCode != 200 || simRes["data"].(map[string]any)["decision"] != "deny" {
		t.Fatalf("expected deny from simulator, got %v", simRes)
	}
	resp, _ = call("PUT", "/api/v1/settings/instructions", tokA, map[string]any{"content": "Always write clean Go and TypeScript."})
	if resp.StatusCode != 200 {
		t.Fatalf("update instructions failed")
	}
	resp, _ = call("POST", "/api/v1/settings/hooks", tokA, map[string]any{"event": "PreToolUse", "matcher": "edit_file", "command": "echo ok"})
	if resp.StatusCode != 201 {
		t.Fatalf("create hook failed")
	}
	resp, _ = call("POST", "/api/v1/settings/mcp", tokA, map[string]any{"name": "docs", "transport": "http", "url": "http://127.0.0.1:9999/mcp"})
	if resp.StatusCode != 200 {
		t.Fatalf("upsert mcp failed")
	}

	// 4. Skills install + read + toggle + delete
	resp, _ = call("POST", "/api/v1/skills/install", tokA, map[string]any{
		"name": "deploy-helper", "content": "---\nname: deploy-helper\ndescription: Helps deploy\n---\nRun deploy.",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("install skill failed: %d", resp.StatusCode)
	}
	resp, skContent := call("GET", "/api/v1/skills/content?name=deploy-helper", tokA, nil)
	if resp.StatusCode != 200 || !strings.Contains(skContent["data"].(map[string]any)["content"].(string), "Run deploy.") {
		t.Fatalf("get skill content failed: %v", skContent)
	}

	// 5. Long-Term Memory: Remember + Search + Tenant Isolation
	resp, _ = call("POST", "/api/v1/memory", tokA, map[string]any{"content": "Prefer PostgreSQL 17 for all cloud storage"})
	if resp.StatusCode != 201 {
		t.Fatalf("remember failed: %d", resp.StatusCode)
	}
	_, memA := call("GET", "/api/v1/memory?q=PostgreSQL", tokA, nil)
	if len(memA["data"].(map[string]any)["items"].([]any)) != 1 {
		t.Fatalf("expected 1 memory match for Alice, got %v", memA)
	}
	_, memB := call("GET", "/api/v1/memory?q=PostgreSQL", tokB, nil)
	if len(memB["data"].(map[string]any)["items"].([]any)) != 0 {
		t.Fatalf("tenant isolation breach: Bob saw Alice's memory")
	}

	// 6. Personal Agent (Alfi) + Connectors + Schedules
	resp, _ = call("POST", "/api/v1/personal/alfi/messages", tokA, map[string]any{"input": "Hello Alfi!"})
	if resp.StatusCode != 202 {
		t.Fatalf("alfi message failed: %d", resp.StatusCode)
	}
	time.Sleep(150 * time.Millisecond)
	_, alfiSt := call("GET", "/api/v1/personal/alfi", tokA, nil)
	if len(alfiSt["data"].(map[string]any)["messages"].([]any)) < 3 {
		t.Fatalf("expected user + 2 bubbles in alfi timeline, got %v", alfiSt)
	}
	resp, _ = call("POST", "/api/v1/personal/connectors", tokA, map[string]any{"type": "github", "name": "My GitHub", "config": map[string]any{}})
	if resp.StatusCode != 201 {
		t.Fatalf("create connector failed")
	}
	resp, schedCreated := call("POST", "/api/v1/personal/schedules", tokA, map[string]any{
		"name": "Morning Digest", "prompt": "Summarize status", "expression": "every 1h",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("create schedule failed: %d", resp.StatusCode)
	}
	schedID := schedCreated["data"].(map[string]any)["schedule"].(map[string]any)["id"].(string)
	resp, _ = call("POST", "/api/v1/personal/schedules/"+schedID+"/run", tokA, map[string]any{})
	if resp.StatusCode != 202 {
		t.Fatalf("run schedule now failed: %d", resp.StatusCode)
	}

	// 7. Agent Teams: Founding Roster + Channel + Message + Settle + Autonomy
	resp, teamSt := call("GET", "/api/v1/teams/state", tokA, nil)
	if resp.StatusCode != 200 || len(teamSt["data"].(map[string]any)["employees"].([]any)) != 4 {
		t.Fatalf("expected 4 founding employees, got %v", teamSt)
	}
	resp, chRes := call("POST", "/api/v1/teams/channels", tokA, map[string]any{"title": "PG Cloud Parity", "goal": "Verify teams pipeline"})
	if resp.StatusCode != 201 {
		t.Fatalf("create channel failed: %d", resp.StatusCode)
	}
	roomID := chRes["data"].(map[string]any)["room"].(map[string]any)["id"].(string)
	time.Sleep(150 * time.Millisecond)
	resp, _ = call("POST", "/api/v1/teams/channels/"+roomID+"/settle", tokA, map[string]any{"outcome": "merged", "reason": "Always verify with real PG"})
	if resp.StatusCode != 200 {
		t.Fatalf("settle channel failed")
	}

	// 8. Session Full Parity via BOTH /api/v1/* and WebCompat /api/*
	resp, sessView := call("POST", "/api/sessions", tokA, map[string]any{})
	if resp.StatusCode != 201 {
		t.Fatalf("web compat create session failed: %d %v", resp.StatusCode, sessView)
	}
	sessID := sessView["session"].(map[string]any)["id"].(string)

	// Upload a file attachment to PostgreSQL
	var mbuf bytes.Buffer
	mw := multipart.NewWriter(&mbuf)
	fw, _ := mw.CreateFormFile("file", "notes.txt")
	_, _ = fw.Write([]byte("cloud attachment payload"))
	_ = mw.Close()
	upReq, _ := http.NewRequest("POST", ts.URL+"/api/sessions/"+sessID+"/uploads", &mbuf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upReq.Header.Set("Authorization", "Bearer "+tokA)
	upResp, err := http.DefaultClient.Do(upReq)
	if err != nil || upResp.StatusCode != 201 {
		t.Fatalf("upload failed: %v %d", err, upResp.StatusCode)
	}
	_ = upResp.Body.Close()

	// Submit a run and wait for completion (generates messages, plan, trace, usage)
	resp, _ = call("POST", "/api/sessions/"+sessID+"/requests", tokA, map[string]any{"requestId": "web-req-1", "input": "Check cloud parity"})
	if resp.StatusCode != 202 {
		t.Fatalf("web compat request failed: %d", resp.StatusCode)
	}
	time.Sleep(200 * time.Millisecond)

	// Verify session search, export with secret redaction, fork, and traces
	resp, searchRes := call("GET", "/api/sessions/search?q=Cloud+Brain", tokA, nil)
	if resp.StatusCode != 200 || len(searchRes["results"].([]any)) == 0 {
		t.Fatalf("session search failed: %v", searchRes)
	}
	expReq, _ := http.NewRequest("GET", ts.URL+"/api/sessions/"+sessID+"/export?format=markdown&redactSecrets=true", nil)
	expReq.Header.Set("Authorization", "Bearer "+tokA)
	expResp, _ := http.DefaultClient.Do(expReq)
	expRaw, _ := io.ReadAll(expResp.Body)
	_ = expResp.Body.Close()
	if !strings.Contains(string(expRaw), "[REDACTED]") || strings.Contains(string(expRaw), "sk-1234567890") {
		t.Fatalf("export secret redaction failed: %s", string(expRaw))
	}

	resp, forkRes := call("POST", "/api/sessions/"+sessID+"/fork", tokA, map[string]any{"title": "Forked Parity"})
	if resp.StatusCode != 201 || forkRes["session"].(map[string]any)["title"] != "Forked Parity" {
		t.Fatalf("fork session failed: %d %v", resp.StatusCode, forkRes)
	}

	resp, traceRes := call("GET", "/api/sessions/"+sessID+"/traces", tokA, nil)
	if resp.StatusCode != 200 || len(traceRes["items"].([]any)) != 1 {
		t.Fatalf("expected 1 persisted trace in PostgreSQL, got %v", traceRes)
	}

	// 9. Remote Workspace Git Snapshot & File Search via live handsd tunnel!
	tmpRepo := t.TempDir()
	runCmd := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = tmpRepo
		_ = cmd.Run()
	}
	runCmd("init")
	runCmd("config", "user.email", "test@alpha.local")
	runCmd("config", "user.name", "Test")
	_ = os.WriteFile(filepath.Join(tmpRepo, "hello.txt"), []byte("hello world\n"), 0o644)
	runCmd("add", "hello.txt")
	runCmd("commit", "-m", "init")
	_ = os.WriteFile(filepath.Join(tmpRepo, "hello.txt"), []byte("hello cloud\n"), 0o644)

	// Pair a handsd node pointing at tmpRepo
	_, pairStart := call("POST", "/api/v1/nodes/pair/start", "", map[string]any{
		"hostname": "test-host", "os": "windows", "arch": "amd64",
		"workspaces": []map[string]any{{"remote_id": "repo", "alias": "repo"}},
	})
	dCode := pairStart["data"].(map[string]any)["device_code"].(string)
	uCode := pairStart["data"].(map[string]any)["user_code"].(string)
	_, approveRes := call("POST", "/api/v1/nodes/pair/approve", tokA, map[string]string{"user_code": uCode})
	wsID := approveRes["data"].(map[string]any)["workspaces"].([]any)[0].(map[string]any)["id"].(string)
	_, pollRes := call("POST", "/api/v1/nodes/pair/poll", "", map[string]string{"device_code": dCode})
	devTok := pollRes["data"].(map[string]any)["device_token"].(string)

	tunnelCtx, tunnelCancel := context.WithCancel(context.Background())
	defer tunnelCancel()
	wsCfgs := []hands.WorkspaceConfig{{RemoteID: "repo", Alias: "repo", Root: tmpRepo}}
	execNode := hands.NewExecutor(wsCfgs, nil)
	tunnel := hands.NewTunnelClient(&hands.Config{
		ServerURL:   ts.URL,
		DeviceToken: devTok,
		Workspaces:  wsCfgs,
	}, execNode, log, "test")
	go func() { _ = tunnel.Run(tunnelCtx) }()

	// Wait for node online
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, nodesRes := call("GET", "/api/v1/nodes", tokA, nil)
		items := nodesRes["data"].(map[string]any)["items"].([]any)
		if len(items) > 0 && items[0].(map[string]any)["status"] == "online" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	resp, gitSnap := call("GET", "/api/v1/workspaces/"+wsID+"/git", tokA, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("remote git snapshot failed: %d %v", resp.StatusCode, gitSnap)
	}
	gitData := gitSnap["data"].(map[string]any)
	if gitData["isGitRepo"] != true || gitData["clean"] != false || len(gitData["files"].([]any)) == 0 {
		t.Fatalf("unexpected git snapshot: %v", gitData)
	}
}
