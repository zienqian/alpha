package router_test

import (
	"bytes"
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
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/internal/testdb"
)

const testInternalToken = "test-internal-token-0123456789abcdef"

func setupTestEngine(t *testing.T) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)

	cfg := &config.Config{
		App: config.AppConfig{
			Name: "cloud-agent-server-test",
			Env:  "test",
		},
		Auth: config.AuthConfig{
			JWTSecret:     "test-jwt-secret-0123456789abcdef0123456789",
			JWTIssuer:     "cloud-agent-server-test",
			JWTTTL:        time.Hour,
			InternalToken: testInternalToken,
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

	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)

	return router.New(
		cfg,
		log,
		router.Dependencies{
			JWTManager:  jwtMgr,
			AuthService: authSvc,
		},
		router.Handlers{
			Health: handler.NewHealthHandler(db, cfg.App.Name),
			Auth:   handler.NewAuthHandler(authSvc),
			Agent:  handler.NewAgentHandler(agentSvc),
		},
	)
}

func registerUser(t *testing.T, engine *gin.Engine, email, password, name string) (userID string, accessToken string) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{
		"email":        email,
		"password":     password,
		"display_name": name,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/register", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("register %s: expected 201, got %d (%s)", email, rec.Code, rec.Body.String())
	}

	var resp struct {
		Data struct {
			User struct {
				ID string `json:"id"`
			} `json:"user"`
			AccessToken string `json:"access_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal register response: %v", err)
	}
	if resp.Data.User.ID == "" || resp.Data.AccessToken == "" {
		t.Fatalf("expected user id and token, got %+v", resp)
	}
	return resp.Data.User.ID, resp.Data.AccessToken
}

func TestHealthEndpoints(t *testing.T) {
	engine := setupTestEngine(t)

	for _, path := range []string{"/healthz", "/readyz"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: expected 200, got %d (%s)", path, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("X-Request-ID") == "" {
			t.Fatalf("GET %s: expected X-Request-ID header", path)
		}
	}
}

func TestInternalEndpointRequiresInternalToken(t *testing.T) {
	engine := setupTestEngine(t)

	// Missing token -> 401
	req := httptest.NewRequest(http.MethodGet, "/internal/healthz", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing internal token: expected 401, got %d", rec.Code)
	}

	// Wrong token -> 401
	req = httptest.NewRequest(http.MethodGet, "/internal/healthz", nil)
	req.Header.Set("X-Internal-Token", "wrong-token")
	rec = httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong internal token: expected 401, got %d", rec.Code)
	}

	// Valid token -> 200
	req = httptest.NewRequest(http.MethodGet, "/internal/healthz", nil)
	req.Header.Set("X-Internal-Token", testInternalToken)
	rec = httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid internal token: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
}

func TestUnauthenticatedRequestsRejected(t *testing.T) {
	engine := setupTestEngine(t)

	endpoints := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/auth/me"},
		{http.MethodGet, "/api/v1/api-keys"},
		{http.MethodGet, "/api/v1/agents"},
		{http.MethodPost, "/api/v1/agents"},
	}

	for _, ep := range endpoints {
		req := httptest.NewRequest(ep.method, ep.path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s without auth: expected 401, got %d (%s)", ep.method, ep.path, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"UNAUTHORIZED"`) {
			t.Fatalf("%s %s expected UNAUTHORIZED code, got %s", ep.method, ep.path, rec.Body.String())
		}
	}
}

func TestAuthRegisterLoginAndAPIKeyLifecycle(t *testing.T) {
	engine := setupTestEngine(t)

	_, token := registerUser(t, engine, "alice@example.com", "password123", "Alice")

	// Duplicate email -> 409 CONFLICT
	dupReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/register", strings.NewReader(`{"email":"alice@example.com","password":"password123"}`))
	dupReq.Header.Set("Content-Type", "application/json")
	dupRec := httptest.NewRecorder()
	engine.ServeHTTP(dupRec, dupReq)
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("duplicate register: expected 409, got %d", dupRec.Code)
	}

	// Wrong password login -> 401
	badLogin := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"email":"alice@example.com","password":"wrong"}`))
	badLogin.Header.Set("Content-Type", "application/json")
	badLoginRec := httptest.NewRecorder()
	engine.ServeHTTP(badLoginRec, badLogin)
	if badLoginRec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password login: expected 401, got %d", badLoginRec.Code)
	}

	// Valid login -> 200
	goodLogin := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"email":"alice@example.com","password":"password123"}`))
	goodLogin.Header.Set("Content-Type", "application/json")
	goodLoginRec := httptest.NewRecorder()
	engine.ServeHTTP(goodLoginRec, goodLogin)
	if goodLoginRec.Code != http.StatusOK {
		t.Fatalf("valid login: expected 200, got %d (%s)", goodLoginRec.Code, goodLoginRec.Body.String())
	}

	// GET /api/v1/auth/me with JWT
	meReq := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+token)
	meRec := httptest.NewRecorder()
	engine.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK || !strings.Contains(meRec.Body.String(), `"jwt"`) {
		t.Fatalf("GET /auth/me with JWT failed: %d (%s)", meRec.Code, meRec.Body.String())
	}

	// Create API key
	createKeyReq := httptest.NewRequest(http.MethodPost, "/api/v1/api-keys", strings.NewReader(`{"name":"cli-key"}`))
	createKeyReq.Header.Set("Content-Type", "application/json")
	createKeyReq.Header.Set("Authorization", "Bearer "+token)
	createKeyRec := httptest.NewRecorder()
	engine.ServeHTTP(createKeyRec, createKeyReq)
	if createKeyRec.Code != http.StatusCreated {
		t.Fatalf("POST /api-keys: expected 201, got %d (%s)", createKeyRec.Code, createKeyRec.Body.String())
	}

	var keyResp struct {
		Data struct {
			APIKey struct {
				ID     string `json:"id"`
				Prefix string `json:"prefix"`
			} `json:"api_key"`
			Key string `json:"key"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createKeyRec.Body.Bytes(), &keyResp); err != nil {
		t.Fatalf("unmarshal api key response: %v", err)
	}
	if !strings.HasPrefix(keyResp.Data.Key, "ak_") {
		t.Fatalf("expected ak_ key prefix, got %q", keyResp.Data.Key)
	}

	// Authenticate using X-API-Key header
	apiKeyMe := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	apiKeyMe.Header.Set("X-API-Key", keyResp.Data.Key)
	apiKeyMeRec := httptest.NewRecorder()
	engine.ServeHTTP(apiKeyMeRec, apiKeyMe)
	if apiKeyMeRec.Code != http.StatusOK || !strings.Contains(apiKeyMeRec.Body.String(), `"api_key"`) {
		t.Fatalf("GET /auth/me with X-API-Key failed: %d (%s)", apiKeyMeRec.Code, apiKeyMeRec.Body.String())
	}

	// Authenticate using Authorization: Bearer ak_...
	bearerKeyMe := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	bearerKeyMe.Header.Set("Authorization", "Bearer "+keyResp.Data.Key)
	bearerKeyMeRec := httptest.NewRecorder()
	engine.ServeHTTP(bearerKeyMeRec, bearerKeyMe)
	if bearerKeyMeRec.Code != http.StatusOK {
		t.Fatalf("GET /auth/me with Bearer api key failed: %d (%s)", bearerKeyMeRec.Code, bearerKeyMeRec.Body.String())
	}

	// Revoke API key -> 204
	revokeReq := httptest.NewRequest(http.MethodDelete, "/api/v1/api-keys/"+keyResp.Data.APIKey.ID, nil)
	revokeReq.Header.Set("Authorization", "Bearer "+token)
	revokeRec := httptest.NewRecorder()
	engine.ServeHTTP(revokeRec, revokeReq)
	if revokeRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /api-keys/:id: expected 204, got %d", revokeRec.Code)
	}

	// Revoked API key must now fail with 401
	revokedMe := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	revokedMe.Header.Set("X-API-Key", keyResp.Data.Key)
	revokedMeRec := httptest.NewRecorder()
	engine.ServeHTTP(revokedMeRec, revokedMe)
	if revokedMeRec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked api key: expected 401, got %d", revokedMeRec.Code)
	}
}

func TestAgentCRUDAndTenantIsolation(t *testing.T) {
	engine := setupTestEngine(t)

	aliceID, aliceToken := registerUser(t, engine, "alice@example.com", "password123", "Alice")
	_, bobToken := registerUser(t, engine, "bob@example.com", "password123", "Bob")

	// 1. Validation error on missing required fields
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/agents", strings.NewReader(`{"name":""}`))
	badReq.Header.Set("Content-Type", "application/json")
	badReq.Header.Set("Authorization", "Bearer "+aliceToken)
	badRec := httptest.NewRecorder()
	engine.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("POST invalid agent: expected 400, got %d", badRec.Code)
	}

	// 2. Alice creates agent
	createBody := `{"name":"research-bot","description":"Cloud research agent","model":"gpt-5","system_prompt":"You are helpful.","max_steps":32}`
	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/agents", bytes.NewBufferString(createBody))
	createReq.Header.Set("Content-Type", "application/json")
	createReq.Header.Set("Authorization", "Bearer "+aliceToken)
	createRec := httptest.NewRecorder()
	engine.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST agent: expected 201, got %d (%s)", createRec.Code, createRec.Body.String())
	}

	var created struct {
		Data struct {
			ID       string `json:"id"`
			OwnerID  string `json:"owner_id"`
			Name     string `json:"name"`
			MaxSteps int    `json:"max_steps"`
			Status   string `json:"status"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal create response: %v", err)
	}
	if created.Data.ID == "" || created.Data.OwnerID != aliceID || created.Data.MaxSteps != 32 {
		t.Fatalf("unexpected created agent: %+v", created.Data)
	}

	// 3. Cross-tenant isolation: Bob cannot list, read, update, stream, or delete Alice's agent
	bobList := httptest.NewRequest(http.MethodGet, "/api/v1/agents", nil)
	bobList.Header.Set("Authorization", "Bearer "+bobToken)
	bobListRec := httptest.NewRecorder()
	engine.ServeHTTP(bobListRec, bobList)
	if bobListRec.Code != http.StatusOK || !strings.Contains(bobListRec.Body.String(), `"total":0`) {
		t.Fatalf("Bob list agents should be empty, got %d (%s)", bobListRec.Code, bobListRec.Body.String())
	}

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/agents/" + created.Data.ID, ""},
		{http.MethodPatch, "/api/v1/agents/" + created.Data.ID, `{"status":"running"}`},
		{http.MethodDelete, "/api/v1/agents/" + created.Data.ID, ""},
		{http.MethodGet, "/api/v1/agents/" + created.Data.ID + "/events", ""},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Authorization", "Bearer "+bobToken)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("Bob %s %s: expected 404 (tenant isolated), got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Alice updates agent
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+created.Data.ID, strings.NewReader(`{"status":"running","max_steps":48}`))
	patchReq.Header.Set("Content-Type", "application/json")
	patchReq.Header.Set("Authorization", "Bearer "+aliceToken)
	patchRec := httptest.NewRecorder()
	engine.ServeHTTP(patchRec, patchReq)
	if patchRec.Code != http.StatusOK || !strings.Contains(patchRec.Body.String(), `"max_steps":48`) {
		t.Fatalf("PATCH agent: expected 200 with max_steps 48, got %d (%s)", patchRec.Code, patchRec.Body.String())
	}

	// 5. Alice streams SSE events
	sseReq := httptest.NewRequest(http.MethodGet, "/api/v1/agents/"+created.Data.ID+"/events", nil)
	sseReq.Header.Set("Authorization", "Bearer "+aliceToken)
	sseRec := httptest.NewRecorder()
	engine.ServeHTTP(sseRec, sseReq)
	if sseRec.Code != http.StatusOK {
		t.Fatalf("GET events: expected 200, got %d", sseRec.Code)
	}
	if ct := sseRec.Header().Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("GET events: expected text/event-stream, got %q", ct)
	}
	if !strings.Contains(sseRec.Body.String(), "agent.connected") {
		t.Fatalf("GET events: unexpected body %q", sseRec.Body.String())
	}

	// 6. Alice deletes agent -> 204, subsequent GET -> 404
	delReq := httptest.NewRequest(http.MethodDelete, "/api/v1/agents/"+created.Data.ID, nil)
	delReq.Header.Set("Authorization", "Bearer "+aliceToken)
	delRec := httptest.NewRecorder()
	engine.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE agent: expected 204, got %d", delRec.Code)
	}

	afterDelReq := httptest.NewRequest(http.MethodGet, "/api/v1/agents/"+created.Data.ID, nil)
	afterDelReq.Header.Set("Authorization", "Bearer "+aliceToken)
	afterDelRec := httptest.NewRecorder()
	engine.ServeHTTP(afterDelRec, afterDelReq)
	if afterDelRec.Code != http.StatusNotFound {
		t.Fatalf("GET deleted agent: expected 404, got %d", afterDelRec.Code)
	}
}
