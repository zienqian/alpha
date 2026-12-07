package router_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/hands"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/internal/testdb"
	"cloud-agent-server/pkg/handsproto"
)

func setupFullM2Server(t *testing.T, brainURL string) (*httptest.Server, *nodehub.Hub) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	cfg := &config.Config{
		App: config.AppConfig{
			Name: "cloud-agent-server-m2",
			Env:  "test",
		},
		Auth: config.AuthConfig{
			JWTSecret:     "test-jwt-secret-0123456789abcdef0123456789",
			JWTIssuer:     "cloud-agent-server-m2",
			JWTTTL:        time.Hour,
			InternalToken: testInternalToken,
		},
		Brain: config.BrainConfig{
			URL: brainURL,
		},
		CORS: config.CORSConfig{
			AllowOrigins: []string{"*"},
		},
	}

	db := testdb.OpenIsolatedPostgres(t)

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	jwtMgr := auth.NewJWTManager(cfg.Auth.JWTSecret, cfg.Auth.JWTIssuer, cfg.Auth.JWTTTL)

	userRepo := repository.NewUserRepository(db)
	apiKeyRepo := repository.NewAPIKeyRepository(db)
	agentRepo := repository.NewAgentRepository(db)
	nodeRepo := repository.NewNodeRepository(db)
	pairingRepo := repository.NewNodePairingRepository(db)
	workspaceRepo := repository.NewWorkspaceRepository(db)
	sessionRepo := repository.NewSessionRepository(db)
	runRepo := repository.NewRunRepository(db)
	msgRepo := repository.NewMessageRepository(db)
	approvalRepo := repository.NewApprovalRepository(db)
	eventRepo := repository.NewRunEventRepository(db)

	hub := nodehub.New(log)
	bus := eventbus.New()
	brain := brainclient.New(brainURL, testInternalToken)

	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)
	nodeSvc := service.NewNodeService(nodeRepo, pairingRepo, workspaceRepo, hub)
	hub.AttachService(nodeSvc)

	var srv *httptest.Server
	var sessionSvc service.SessionService

	// Bind server first so HandsGatewayURL points at the live httptest.Server address.
	srv = httptest.NewUnstartedServer(nil)
	srv.Start()

	sessionSvc = service.NewSessionService(service.SessionServiceDeps{
		Log:             log,
		Sessions:        sessionRepo,
		Runs:            runRepo,
		Messages:        msgRepo,
		Approvals:       approvalRepo,
		Events:          eventRepo,
		Agents:          agentRepo,
		Workspaces:      workspaceRepo,
		Nodes:           nodeRepo,
		Bus:             bus,
		Brain:           brain,
		HandsGatewayURL: srv.URL,
	})

	srv.Config.Handler = router.New(
		cfg,
		log,
		router.Dependencies{
			JWTManager:  jwtMgr,
			AuthService: authSvc,
			NodeHub:     hub,
		},
		router.Handlers{
			Health:  handler.NewHealthHandler(db, cfg.App.Name),
			Auth:    handler.NewAuthHandler(authSvc),
			Agent:   handler.NewAgentHandler(agentSvc),
			Node:    handler.NewNodeHandler(nodeSvc),
			Session: handler.NewSessionHandler(sessionSvc),
		},
	)

	t.Cleanup(func() {
		sessionSvc.Close()
		hub.CloseAll()
		srv.Close()
	})
	return srv, hub
}

func TestSessionRunSSELastEventIDAndApprovalWithHandsE2E(t *testing.T) {
	// Fake Bun cloud-brain server that simulates:
	// 1. Pure cloud chat (workspace == nil)
	// 2. Remote workspace run: emits approval.required -> waits for Go approval callback -> calls Go HandsGateway fs.write -> completes!
	var (
		mu        sync.Mutex
		approvals = make(map[string]chan bool)
	)

	fakeBrain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Internal-Token") != testInternalToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		// Approval callback from Go server
		if strings.HasPrefix(r.URL.Path, "/internal/runs/") && strings.Contains(r.URL.Path, "/approvals/") {
			parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/internal/runs/"), "/")
			key := parts[0] + ":" + parts[2]
			var body struct {
				Allow bool `json:"allow"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			ch := approvals[key]
			delete(approvals, key)
			mu.Unlock()
			if ch != nil {
				ch <- body.Allow
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}

		if r.URL.Path != "/internal/runs" {
			w.WriteHeader(http.StatusNotFound)
			return
		}

		var req brainclient.RunRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		flusher := w.(http.Flusher)
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)

		emit := func(v any) {
			b, _ := json.Marshal(v)
			_, _ = w.Write(append(b, '\n'))
			flusher.Flush()
		}

		emit(map[string]any{"type": "run.started", "run_id": req.RunID, "session_id": req.SessionID, "model": req.Model})

		if req.Workspace == nil {
			emit(map[string]any{"type": "model.delta", "run_id": req.RunID, "text": "Hello "})
			emit(map[string]any{"type": "model.delta", "run_id": req.RunID, "text": "world!"})
			emit(map[string]any{
				"type":   "run.completed",
				"run_id": req.RunID,
				"text":   "Hello world!",
				"new_messages": []map[string]any{
					{"id": "u1", "role": "user", "content": req.Input},
					{"id": "a1", "role": "assistant", "text": "Hello world!"},
				},
				"usage": map[string]int{"inputTokens": 15, "outputTokens": 5},
			})
			return
		}

		// Workspace run: request approval, then call Go HandsGateway fs.write over WSS tunnel!
		callID := "call-write-1"
		ch := make(chan bool, 1)
		mu.Lock()
		approvals[req.RunID+":"+callID] = ch
		mu.Unlock()

		emit(map[string]any{
			"type":    "approval.required",
			"run_id":  req.RunID,
			"call_id": callID,
			"name":    "create_file",
			"digest":  "sha256-test-digest",
			"preview": map[string]any{"type": "diff", "path": "brain-output.txt"},
		})

		allow := false
		select {
		case allow = <-ch:
		case <-r.Context().Done():
			return
		case <-time.After(5 * time.Second):
			return
		}

		emit(map[string]any{"type": "approval.resolved", "run_id": req.RunID, "call_id": callID, "allow": allow})

		if allow {
			// Brain invokes Go HandsGateway -> NodeHub -> live handsd -> writes local file!
			rpcBody, _ := json.Marshal(map[string]any{
				"node_id":      req.Workspace.NodeID,
				"workspace_id": req.Workspace.WorkspaceID,
				"method":       handsproto.MethodFSWrite,
				"params": handsproto.FSWriteRequest{
					Path:    "brain-output.txt",
					Content: "written by cloud brain through handsd!\n",
				},
			})
			gwReq, _ := http.NewRequestWithContext(r.Context(), http.MethodPost, req.HandsGatewayURL+"/internal/hands/rpc", bytes.NewReader(rpcBody))
			gwReq.Header.Set("Content-Type", "application/json")
			gwReq.Header.Set("X-Internal-Token", testInternalToken)
			gwResp, err := http.DefaultClient.Do(gwReq)
			if err != nil || gwResp.StatusCode != http.StatusOK {
				emit(map[string]any{"type": "run.failed", "run_id": req.RunID, "error_code": "HANDS_FAILED", "message": "gateway write failed"})
				return
			}
			_ = gwResp.Body.Close()
		}

		emit(map[string]any{"type": "tool.completed", "run_id": req.RunID, "call_id": callID, "status": "succeeded"})
		emit(map[string]any{"type": "model.delta", "run_id": req.RunID, "text": "File created on your PC."})
		emit(map[string]any{
			"type":   "run.completed",
			"run_id": req.RunID,
			"text":   "File created on your PC.",
			"new_messages": []map[string]any{
				{"id": "u2", "role": "user", "content": req.Input},
				{"id": "a2", "role": "assistant", "text": "File created on your PC."},
			},
			"usage": map[string]int{"inputTokens": 40, "outputTokens": 12},
		})
	}))
	t.Cleanup(fakeBrain.Close)

	srv, _ := setupFullM2Server(t, fakeBrain.URL)
	aliceToken := registerUserHTTP(t, srv.URL, "alice@example.com", "password123")
	bobToken := registerUserHTTP(t, srv.URL, "bob@example.com", "password123")

	doJSON := func(method, path, token string, body any) (int, []byte) {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, srv.URL+path, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, raw
	}

	// 1. Create Agent
	status, raw := doJSON(http.MethodPost, "/api/v1/agents", aliceToken, map[string]any{
		"name":  "alpha-cloud",
		"model": "mock-model",
	})
	if status != http.StatusCreated {
		t.Fatalf("create agent: %d %s", status, string(raw))
	}
	var agentResp struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &agentResp)

	// 2. Create pure cloud Session (no workspace)
	status, raw = doJSON(http.MethodPost, "/api/v1/sessions", aliceToken, map[string]any{
		"agent_id": agentResp.Data.ID,
		"title":    "Pure Chat",
	})
	if status != http.StatusCreated {
		t.Fatalf("create session: %d %s", status, string(raw))
	}
	var sessResp struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &sessResp)
	sessionID := sessResp.Data.ID

	// 3. Start Run + verify request_id idempotency
	status, raw = doJSON(http.MethodPost, "/api/v1/sessions/"+sessionID+"/runs", aliceToken, map[string]any{
		"request_id": "idem-1",
		"input":      "Hi cloud",
	})
	if status != http.StatusAccepted {
		t.Fatalf("start run: %d %s", status, string(raw))
	}
	var runResp struct {
		Data struct {
			Run struct {
				ID string `json:"id"`
			} `json:"run"`
			Deduplicated bool `json:"deduplicated"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &runResp)
	runID := runResp.Data.Run.ID
	if runResp.Data.Deduplicated {
		t.Fatal("first run should not be deduplicated")
	}

	// Duplicate request_id returns same run with deduplicated: true
	status, dupRaw := doJSON(http.MethodPost, "/api/v1/sessions/"+sessionID+"/runs", aliceToken, map[string]any{
		"request_id": "idem-1",
		"input":      "Hi cloud",
	})
	if status != http.StatusAccepted || !strings.Contains(string(dupRaw), runID) || !strings.Contains(string(dupRaw), `"deduplicated":true`) {
		t.Fatalf("expected deduplicated run %s, got %d %s", runID, status, string(dupRaw))
	}

	// 4. Consume SSE events and verify Last-Event-ID replay
	sseReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/runs/"+runID+"/events", nil)
	sseReq.Header.Set("Authorization", "Bearer "+aliceToken)
	sseResp, err := srv.Client().Do(sseReq)
	if err != nil || sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE open failed: %v %v", sseResp, err)
	}
	sseBytes, _ := io.ReadAll(sseResp.Body)
	_ = sseResp.Body.Close()
	sseText := string(sseBytes)
	if !strings.Contains(sseText, "event: run.started") || !strings.Contains(sseText, "Hello ") || !strings.Contains(sseText, "event: run.completed") {
		t.Fatalf("unexpected SSE stream:\n%s", sseText)
	}

	// Replay after event id 1 -> must omit run.started (id 1) and include model.delta + run.completed
	replayReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/runs/"+runID+"/events", nil)
	replayReq.Header.Set("Authorization", "Bearer "+aliceToken)
	replayReq.Header.Set("Last-Event-ID", "1")
	replayResp, err := srv.Client().Do(replayReq)
	if err != nil || replayResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE replay failed: %v %v", replayResp, err)
	}
	replayBytes, _ := io.ReadAll(replayResp.Body)
	_ = replayResp.Body.Close()
	replayText := string(replayBytes)
	if strings.Contains(replayText, "event: run.started") || !strings.Contains(replayText, "event: run.completed") {
		t.Fatalf("unexpected Last-Event-ID replay:\n%s", replayText)
	}

	// Verify messages persisted + Bob tenant isolation
	status, msgsRaw := doJSON(http.MethodGet, "/api/v1/sessions/"+sessionID+"/messages", aliceToken, nil)
	if status != http.StatusOK || !strings.Contains(string(msgsRaw), "Hello world!") {
		t.Fatalf("expected persisted messages, got %d %s", status, string(msgsRaw))
	}
	if bobStatus, _ := doJSON(http.MethodGet, "/api/v1/runs/"+runID, bobToken, nil); bobStatus != http.StatusNotFound {
		t.Fatalf("Bob must get 404 on Alice run, got %d", bobStatus)
	}

	// 5. Pair & connect real handsd tunnel, then run workspace session with approval gate -> writes real local disk file!
	wsRoot := t.TempDir()
	wsConfig := []hands.WorkspaceConfig{{RemoteID: "alpha", Alias: "alpha", Root: wsRoot}}
	pairStart, err := hands.StartPairing(context.Background(), srv.Client(), srv.URL, []handsproto.WorkspaceAnnouncement{
		{RemoteID: "alpha", Alias: "alpha"},
	})
	if err != nil {
		t.Fatalf("StartPairing: %v", err)
	}
	status, approveRaw := doJSON(http.MethodPost, "/api/v1/nodes/pair/approve", aliceToken, map[string]any{
		"user_code": pairStart.UserCode,
		"node_name": "alice-pc",
	})
	if status != http.StatusOK {
		t.Fatalf("approve pairing: %d %s", status, string(approveRaw))
	}
	var approveData struct {
		Data struct {
			Workspaces []struct {
				ID string `json:"id"`
			} `json:"workspaces"`
		} `json:"data"`
	}
	_ = json.Unmarshal(approveRaw, &approveData)
	workspaceID := approveData.Data.Workspaces[0].ID

	pollRes, err := hands.PollPairing(context.Background(), srv.Client(), srv.URL, pairStart.DeviceCode)
	if err != nil || pollRes.Status != "approved" {
		t.Fatalf("PollPairing: %+v err=%v", pollRes, err)
	}

	client := hands.NewTunnelClient(&hands.Config{
		ServerURL:   srv.URL,
		NodeID:      pollRes.NodeID,
		DeviceToken: pollRes.DeviceToken,
		Workspaces:  wsConfig,
	}, hands.NewExecutor(wsConfig, nil), slog.New(slog.NewTextHandler(io.Discard, nil)), "0.1.0-m2")

	connected := make(chan struct{}, 1)
	client.OnConnected(func(string) {
		select {
		case connected <- struct{}{}:
		default:
		}
	})
	tCtx, tCancel := context.WithCancel(context.Background())
	defer tCancel()
	go func() { _ = client.RunOnce(tCtx) }()
	<-connected

	// Create workspace-bound session & start run
	status, raw = doJSON(http.MethodPost, "/api/v1/sessions", aliceToken, map[string]any{
		"agent_id":     agentResp.Data.ID,
		"workspace_id": workspaceID,
		"title":        "Remote Coding",
	})
	if status != http.StatusCreated {
		t.Fatalf("create ws session: %d %s", status, string(raw))
	}
	var wsSess struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &wsSess)

	status, raw = doJSON(http.MethodPost, "/api/v1/sessions/"+wsSess.Data.ID+"/runs", aliceToken, map[string]any{
		"request_id": "ws-run-1",
		"input":      "Create brain-output.txt on my PC",
	})
	if status != http.StatusAccepted {
		t.Fatalf("start ws run: %d %s", status, string(raw))
	}
	var wsRun struct {
		Data struct {
			Run struct {
				ID string `json:"id"`
			} `json:"run"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &wsRun)
	wsRunID := wsRun.Data.Run.ID

	// Stream SSE; when approval.required arrives, Alice approves it and we verify CAS rejects duplicate decision!
	wsSSEReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/runs/"+wsRunID+"/events", nil)
	wsSSEReq.Header.Set("Authorization", "Bearer "+aliceToken)
	wsSSEResp, err := srv.Client().Do(wsSSEReq)
	if err != nil || wsSSEResp.StatusCode != http.StatusOK {
		t.Fatalf("ws SSE failed: %v %v", wsSSEResp, err)
	}
	defer func() { _ = wsSSEResp.Body.Close() }()

	sawApproval := false
	sawCompleted := false
	scanner := bufio.NewScanner(wsSSEResp.Body)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "data: ") {
			dataStr := strings.TrimPrefix(line, "data: ")
			var evt struct {
				Type   string `json:"type"`
				CallID string `json:"call_id"`
			}
			_ = json.Unmarshal([]byte(dataStr), &evt)
			if evt.Type == "approval.required" {
				sawApproval = true
				st, _ := doJSON(http.MethodPost, "/api/v1/runs/"+wsRunID+"/approvals/"+evt.CallID, aliceToken, map[string]bool{"allow": true})
				if st != http.StatusOK {
					t.Fatalf("approve tool call expected 200, got %d", st)
				}
				// Duplicate approval decision must fail with 409 CONFLICT (one-shot CAS).
				dupSt, _ := doJSON(http.MethodPost, "/api/v1/runs/"+wsRunID+"/approvals/"+evt.CallID, aliceToken, map[string]bool{"allow": false})
				if dupSt != http.StatusConflict {
					t.Fatalf("duplicate approval expected 409, got %d", dupSt)
				}
			}
			if evt.Type == "run.completed" {
				sawCompleted = true
			}
		}
	}

	if !sawApproval || !sawCompleted {
		t.Fatalf("expected approval.required and run.completed, sawApproval=%v sawCompleted=%v", sawApproval, sawCompleted)
	}

	// Verify the file was ACTUALLY written to local disk through Brain -> Go HandsGateway -> WSS -> handsd!
	written, err := os.ReadFile(filepath.Join(wsRoot, "brain-output.txt"))
	if err != nil || string(written) != "written by cloud brain through handsd!\n" {
		t.Fatalf("expected brain-output.txt written on disk, got %q err=%v", string(written), err)
	}
}
