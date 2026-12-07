package router_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/hands"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/internal/testdb"
	"cloud-agent-server/pkg/handsproto"
)

func TestGovernanceRateLimitBudgetOfflineMetricsAndConsole(t *testing.T) {
	gin.SetMode(gin.TestMode)

	// Tiny fake brain that immediately completes with 100 tokens used.
	fakeBrain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req brainclient.RunRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		emit := func(v any) {
			b, _ := json.Marshal(v)
			_, _ = w.Write(append(b, '\n'))
		}
		emit(map[string]any{"type": "run.started", "run_id": req.RunID, "session_id": req.SessionID, "model": req.Model})
		emit(map[string]any{
			"type":   "run.completed",
			"run_id": req.RunID,
			"text":   "done",
			"usage":  map[string]int{"inputTokens": 70, "outputTokens": 30},
		})
	}))
	t.Cleanup(fakeBrain.Close)

	cfg := &config.Config{
		App: config.AppConfig{Name: "cloud-agent-server-m3", Env: "test"},
		Auth: config.AuthConfig{
			JWTSecret:     "test-jwt-secret-0123456789abcdef0123456789",
			JWTIssuer:     "cloud-agent-server-m3",
			JWTTTL:        time.Hour,
			InternalToken: testInternalToken,
		},
		Brain:  config.BrainConfig{URL: fakeBrain.URL},
		Limits: config.LimitsConfig{RateLimitRPS: 0.5, RateLimitBurst: 25, DailyTokenBudget: 100},
		CORS:   config.CORSConfig{AllowOrigins: []string{"*"}},
	}

	db := testdb.OpenIsolatedPostgres(t)

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	jwtMgr := auth.NewJWTManager(cfg.Auth.JWTSecret, cfg.Auth.JWTIssuer, cfg.Auth.JWTTTL)
	reg := metrics.New()
	limiter := middleware.NewRateLimiter(cfg.Limits.RateLimitRPS, cfg.Limits.RateLimitBurst)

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
	hub.AttachMetrics(reg)
	bus := eventbus.New()
	brain := brainclient.New(fakeBrain.URL, testInternalToken)

	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)
	nodeSvc := service.NewNodeService(nodeRepo, pairingRepo, workspaceRepo, hub)
	hub.AttachService(nodeSvc)

	sessionSvc := service.NewSessionService(service.SessionServiceDeps{
		Log:              log,
		Sessions:         sessionRepo,
		Runs:             runRepo,
		Messages:         msgRepo,
		Approvals:        approvalRepo,
		Events:           eventRepo,
		Agents:           agentRepo,
		Workspaces:       workspaceRepo,
		Nodes:            nodeRepo,
		NodeChecker:      hub,
		Bus:              bus,
		Brain:            brain,
		Metrics:          reg,
		HandsGatewayURL:  "http://127.0.0.1:9",
		DailyTokenBudget: cfg.Limits.DailyTokenBudget,
	})
	t.Cleanup(sessionSvc.Close)

	engine := router.New(
		cfg,
		log,
		router.Dependencies{
			JWTManager:  jwtMgr,
			AuthService: authSvc,
			NodeHub:     hub,
			Metrics:     reg,
			RateLimiter: limiter,
		},
		router.Handlers{
			Health:  handler.NewHealthHandler(db, cfg.App.Name),
			Auth:    handler.NewAuthHandler(authSvc),
			Agent:   handler.NewAgentHandler(agentSvc),
			Node:    handler.NewNodeHandler(nodeSvc),
			Session: handler.NewSessionHandler(sessionSvc),
		},
	)

	srv := httptest.NewServer(engine)
	t.Cleanup(srv.Close)

	// 1. Embedded Web Console serves HTML at /console
	consoleResp, err := http.Get(srv.URL + "/console")
	if err != nil || consoleResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /console failed: %v %v", consoleResp, err)
	}
	consoleBytes, _ := io.ReadAll(consoleResp.Body)
	_ = consoleResp.Body.Close()
	if !strings.Contains(string(consoleBytes), "Alpha Cloud Agent") {
		t.Fatal("expected Alpha Cloud Agent HTML in /console")
	}

	aliceToken := registerUserHTTP(t, srv.URL, "alice@example.com", "password123")

	doJSON := func(method, path string, body any) (int, []byte) {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, srv.URL+path, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Authorization", "Bearer "+aliceToken)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, raw
	}

	// 2. Create Agent & offline paired workspace -> starting run on offline node returns 503 NODE_OFFLINE
	_, agentRaw := doJSON(http.MethodPost, "/api/v1/agents", map[string]any{"name": "coder", "model": "mock"})
	var agentData struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(agentRaw, &agentData)

	pairStart, _ := hands.StartPairing(context.Background(), srv.Client(), srv.URL, []handsproto.WorkspaceAnnouncement{
		{RemoteID: "ws1", Alias: "ws1"},
	})
	_, approveRaw := doJSON(http.MethodPost, "/api/v1/nodes/pair/approve", map[string]any{"user_code": pairStart.UserCode})
	var approveData struct {
		Data struct {
			Workspaces []struct {
				ID string `json:"id"`
			} `json:"workspaces"`
		} `json:"data"`
	}
	_ = json.Unmarshal(approveRaw, &approveData)

	_, wsSessRaw := doJSON(http.MethodPost, "/api/v1/sessions", map[string]any{
		"agent_id":     agentData.Data.ID,
		"workspace_id": approveData.Data.Workspaces[0].ID,
	})
	var wsSess struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(wsSessRaw, &wsSess)

	offStatus, offRaw := doJSON(http.MethodPost, "/api/v1/sessions/"+wsSess.Data.ID+"/runs", map[string]any{
		"request_id": "offline-1",
		"input":      "run on offline pc",
	})
	if offStatus != http.StatusServiceUnavailable || !strings.Contains(string(offRaw), "NODE_OFFLINE") {
		t.Fatalf("expected 503 NODE_OFFLINE, got %d %s", offStatus, string(offRaw))
	}

	// 3. Pure cloud run consumes 100 tokens -> reaches daily budget (100) -> next run returns 429 TOKEN_BUDGET_EXCEEDED
	_, chatSessRaw := doJSON(http.MethodPost, "/api/v1/sessions", map[string]any{"agent_id": agentData.Data.ID})
	var chatSess struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(chatSessRaw, &chatSess)

	st, run1Raw := doJSON(http.MethodPost, "/api/v1/sessions/"+chatSess.Data.ID+"/runs", map[string]any{
		"request_id": "budget-1",
		"input":      "hi",
	})
	if st != http.StatusAccepted {
		t.Fatalf("run 1 expected 202, got %d %s", st, string(run1Raw))
	}
	var run1 struct {
		Data struct {
			Run struct {
				ID string `json:"id"`
			} `json:"run"`
		} `json:"data"`
	}
	_ = json.Unmarshal(run1Raw, &run1)

	// Drain SSE so run1 finishes and records 100 tokens
	sseReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/runs/"+run1.Data.Run.ID+"/events", nil)
	sseReq.Header.Set("Authorization", "Bearer "+aliceToken)
	sseResp, _ := srv.Client().Do(sseReq)
	_, _ = io.ReadAll(sseResp.Body)
	_ = sseResp.Body.Close()

	// Check /api/v1/usage/summary
	uSt, uRaw := doJSON(http.MethodGet, "/api/v1/usage/summary", nil)
	if uSt != http.StatusOK || !strings.Contains(string(uRaw), `"total_tokens":100`) || !strings.Contains(string(uRaw), `"remaining_tokens":0`) {
		t.Fatalf("unexpected usage summary: %d %s", uSt, string(uRaw))
	}

	// Second run must be blocked with 429 TOKEN_BUDGET_EXCEEDED
	bSt, bRaw := doJSON(http.MethodPost, "/api/v1/sessions/"+chatSess.Data.ID+"/runs", map[string]any{
		"request_id": "budget-2",
		"input":      "second turn over budget",
	})
	if bSt != http.StatusTooManyRequests || !strings.Contains(string(bRaw), "TOKEN_BUDGET_EXCEEDED") {
		t.Fatalf("expected 429 TOKEN_BUDGET_EXCEEDED, got %d %s", bSt, string(bRaw))
	}

	// 4. Prometheus /metrics reports runs & tokens
	mResp, err := http.Get(srv.URL + "/metrics")
	if err != nil || mResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /metrics failed: %v %v", mResp, err)
	}
	mBytes, _ := io.ReadAll(mResp.Body)
	_ = mResp.Body.Close()
	mText := string(mBytes)
	if !strings.Contains(mText, `alpha_cloud_runs_total{status="completed"} 1`) ||
		!strings.Contains(mText, `alpha_cloud_tokens_total{direction="input"} 70`) ||
		!strings.Contains(mText, `alpha_cloud_tokens_total{direction="output"} 30`) {
		t.Fatalf("unexpected /metrics output:\n%s", mText)
	}

	// 5. Rate limiter triggers 429 RATE_LIMITED once burst is exhausted
	hitRateLimit := false
	for i := 0; i < 40; i++ {
		code, body := doJSON(http.MethodGet, "/api/v1/auth/me", nil)
		if code == http.StatusTooManyRequests && strings.Contains(string(body), "RATE_LIMITED") {
			hitRateLimit = true
			break
		}
	}
	if !hitRateLimit {
		t.Fatal("expected token bucket rate limiter to return 429 RATE_LIMITED")
	}
}
