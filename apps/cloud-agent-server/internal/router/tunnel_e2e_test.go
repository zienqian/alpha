package router_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/hands"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/internal/testdb"
	"cloud-agent-server/pkg/handsproto"
	"github.com/gin-gonic/gin"
)

func setupLiveTestServer(t *testing.T) (*httptest.Server, *nodehub.Hub) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	cfg := &config.Config{
		App: config.AppConfig{
			Name: "cloud-agent-server-e2e",
			Env:  "test",
		},
		Auth: config.AuthConfig{
			JWTSecret:     "test-jwt-secret-0123456789abcdef0123456789",
			JWTIssuer:     "cloud-agent-server-e2e",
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
	nodeRepo := repository.NewNodeRepository(db)
	pairingRepo := repository.NewNodePairingRepository(db)
	workspaceRepo := repository.NewWorkspaceRepository(db)

	hub := nodehub.New(log)
	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)
	nodeSvc := service.NewNodeService(nodeRepo, pairingRepo, workspaceRepo, hub)
	hub.AttachService(nodeSvc)

	engine := router.New(
		cfg,
		log,
		router.Dependencies{
			JWTManager:  jwtMgr,
			AuthService: authSvc,
			NodeHub:     hub,
		},
		router.Handlers{
			Health: handler.NewHealthHandler(db, cfg.App.Name),
			Auth:   handler.NewAuthHandler(authSvc),
			Agent:  handler.NewAgentHandler(agentSvc),
			Node:   handler.NewNodeHandler(nodeSvc),
		},
	)

	srv := httptest.NewServer(engine)
	t.Cleanup(func() {
		hub.CloseAll()
		srv.Close()
	})
	return srv, hub
}

func registerUserHTTP(t *testing.T, serverURL, email, password string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{
		"email":    email,
		"password": password,
	})
	resp, err := http.Post(serverURL+"/api/v1/auth/register", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("register HTTP failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("register %s expected 201, got %d (%s)", email, resp.StatusCode, string(raw))
	}
	var out struct {
		Data struct {
			AccessToken string `json:"access_token"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode register: %v", err)
	}
	return out.Data.AccessToken
}

func TestPairingTunnelHandsGatewayAndRevokeE2E(t *testing.T) {
	srv, hub := setupLiveTestServer(t)
	aliceToken := registerUserHTTP(t, srv.URL, "alice@example.com", "password123")
	bobToken := registerUserHTTP(t, srv.URL, "bob@example.com", "password123")

	wsRoot := t.TempDir()
	wsConfig := []hands.WorkspaceConfig{
		{RemoteID: "alpha", Alias: "Alpha Project", Root: wsRoot},
	}
	announcements := []handsproto.WorkspaceAnnouncement{
		{RemoteID: "alpha", Alias: "Alpha Project", ReadOnly: false},
	}

	// 1. Daemon initiates pairing
	pairStart, err := hands.StartPairing(context.Background(), srv.Client(), srv.URL, announcements)
	if err != nil {
		t.Fatalf("StartPairing failed: %v", err)
	}
	if pairStart.DeviceCode == "" || pairStart.UserCode == "" {
		t.Fatalf("expected device_code and user_code, got %+v", pairStart)
	}

	// Poll before approval -> pending
	pollPending, err := hands.PollPairing(context.Background(), srv.Client(), srv.URL, pairStart.DeviceCode)
	if err != nil || pollPending.Status != "pending" {
		t.Fatalf("expected pending before approval, got %+v, err=%v", pollPending, err)
	}

	// 2. Alice approves pairing
	approveBody, _ := json.Marshal(map[string]string{
		"user_code": pairStart.UserCode,
		"node_name": "alice-workstation",
	})
	approveReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/nodes/pair/approve", bytes.NewReader(approveBody))
	approveReq.Header.Set("Content-Type", "application/json")
	approveReq.Header.Set("Authorization", "Bearer "+aliceToken)
	approveResp, err := srv.Client().Do(approveReq)
	if err != nil || approveResp.StatusCode != http.StatusOK {
		t.Fatalf("approve pairing failed: status=%v err=%v", approveResp, err)
	}
	_ = approveResp.Body.Close()

	// 3. Daemon polls and receives one-time device token
	pollApproved, err := hands.PollPairing(context.Background(), srv.Client(), srv.URL, pairStart.DeviceCode)
	if err != nil || pollApproved.Status != "approved" || !strings.HasPrefix(pollApproved.DeviceToken, "dt_") {
		t.Fatalf("expected approved with dt_ token, got %+v, err=%v", pollApproved, err)
	}
	nodeID := pollApproved.NodeID

	// Re-polling consumed device_code must fail
	if _, err := hands.PollPairing(context.Background(), srv.Client(), srv.URL, pairStart.DeviceCode); err == nil {
		t.Fatal("expected second poll of consumed pairing to fail")
	}

	// 4. Start live handsd reverse tunnel connected to NodeHub
	daemonCfg := &hands.Config{
		ServerURL:   srv.URL,
		NodeID:      nodeID,
		DeviceToken: pollApproved.DeviceToken,
		Workspaces:  wsConfig,
	}
	executor := hands.NewExecutor(wsConfig, nil)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	client := hands.NewTunnelClient(daemonCfg, executor, log, "0.1.0-test")

	connectedCh := make(chan string, 1)
	client.OnConnected(func(id string) {
		select {
		case connectedCh <- id:
		default:
		}
	})

	tunnelCtx, tunnelCancel := context.WithCancel(context.Background())
	defer tunnelCancel()
	tunnelDone := make(chan error, 1)
	go func() {
		tunnelDone <- client.Run(tunnelCtx)
	}()

	select {
	case gotID := <-connectedCh:
		if gotID != nodeID {
			t.Fatalf("connected node id mismatch: got %s want %s", gotID, nodeID)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for handsd tunnel handshake")
	}

	if !hub.IsOnline(nodeID) {
		t.Fatalf("expected node %s to be online in hub", nodeID)
	}

	// 5. Verify Alice sees online node + workspace, and Bob is isolated
	listNodes := func(tok string) (int, string) {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/nodes", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET /nodes failed: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(raw)
	}

	aliceStatus, aliceNodesBody := listNodes(aliceToken)
	if aliceStatus != http.StatusOK || !strings.Contains(aliceNodesBody, `"status":"online"`) || !strings.Contains(aliceNodesBody, `"remote_id":"alpha"`) {
		t.Fatalf("unexpected Alice nodes list: %d %s", aliceStatus, aliceNodesBody)
	}

	_, bobNodesBody := listNodes(bobToken)
	if strings.Contains(bobNodesBody, nodeID) {
		t.Fatalf("Bob must not see Alice's node: %s", bobNodesBody)
	}

	// Bob cannot revoke Alice's node -> 404
	bobRevoke, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/v1/nodes/"+nodeID, nil)
	bobRevoke.Header.Set("Authorization", "Bearer "+bobToken)
	bobRevokeResp, err := srv.Client().Do(bobRevoke)
	if err != nil || bobRevokeResp.StatusCode != http.StatusNotFound {
		t.Fatalf("Bob revoke expected 404, got %v err=%v", bobRevokeResp, err)
	}
	_ = bobRevokeResp.Body.Close()

	// 6. Call internal HandsGateway RPCs over the live WSS tunnel
	callGatewayRPC := func(method string, params any) (int, handsproto.RPCResponsePayload) {
		rawParams, _ := json.Marshal(params)
		body, _ := json.Marshal(map[string]any{
			"node_id":      nodeID,
			"workspace_id": "alpha",
			"method":       method,
			"params":       json.RawMessage(rawParams),
		})
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/internal/hands/rpc", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Internal-Token", testInternalToken)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("gateway rpc %s failed: %v", method, err)
		}
		defer func() { _ = resp.Body.Close() }()
		var payload handsproto.RPCResponsePayload
		if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
			t.Fatalf("decode gateway rpc %s: %v", method, err)
		}
		return resp.StatusCode, payload
	}

	// fs.write -> verify written to disk inside wsRoot
	status, writeRPC := callGatewayRPC(handsproto.MethodFSWrite, handsproto.FSWriteRequest{
		Path:    "notes/hello.txt",
		Content: "hello from cloud brain\n",
	})
	if status != http.StatusOK || !writeRPC.OK {
		t.Fatalf("gateway fs.write failed: status=%d resp=%+v", status, writeRPC)
	}
	diskContent, err := os.ReadFile(filepath.Join(wsRoot, "notes", "hello.txt"))
	if err != nil || string(diskContent) != "hello from cloud brain\n" {
		t.Fatalf("expected file on local disk, got %q err=%v", string(diskContent), err)
	}

	// fs.read -> returns matching content & revision
	status, readRPC := callGatewayRPC(handsproto.MethodFSRead, handsproto.FSReadRequest{Path: "notes/hello.txt"})
	if status != http.StatusOK || !readRPC.OK {
		t.Fatalf("gateway fs.read failed: status=%d resp=%+v", status, readRPC)
	}
	var readRes handsproto.FSReadResponse
	_ = json.Unmarshal(readRPC.Result, &readRes)
	if readRes.Content != "hello from cloud brain\n" || readRes.Revision == "" {
		t.Fatalf("unexpected fs.read result: %+v", readRes)
	}

	// fs.read escape attempt -> rejected
	status, escapeRPC := callGatewayRPC(handsproto.MethodFSRead, handsproto.FSReadRequest{Path: "../../etc/passwd"})
	if status != http.StatusOK || escapeRPC.OK || escapeRPC.Error == nil || escapeRPC.Error.Code != handsproto.ErrCodePathEscape {
		t.Fatalf("expected PATH_OUTSIDE_WORKSPACE, got status=%d resp=%+v", status, escapeRPC)
	}

	// 7. Streaming exec.run over internal HandsGateway NDJSON
	execBody, _ := json.Marshal(map[string]any{
		"node_id":      nodeID,
		"workspace_id": "alpha",
		"params": handsproto.ExecRunRequest{
			Command: "echo tunnel-stream-ok",
		},
	})
	execReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/internal/hands/exec", bytes.NewReader(execBody))
	execReq.Header.Set("Content-Type", "application/json")
	execReq.Header.Set("X-Internal-Token", testInternalToken)
	execResp, err := srv.Client().Do(execReq)
	if err != nil || execResp.StatusCode != http.StatusOK {
		t.Fatalf("gateway exec failed: status=%v err=%v", execResp, err)
	}
	scanner := bufio.NewScanner(execResp.Body)
	sawStream := false
	sawResult := false
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, `"type":"stream"`) && strings.Contains(line, "tunnel-stream-ok") {
			sawStream = true
		}
		if strings.Contains(line, `"type":"result"`) && strings.Contains(line, `"ok":true`) {
			sawResult = true
		}
	}
	_ = execResp.Body.Close()
	if !sawStream || !sawResult {
		t.Fatalf("expected both stream chunk and ok result in NDJSON, sawStream=%v sawResult=%v", sawStream, sawResult)
	}

	// 8. Mid-flight cancellation via HTTP context cancel propagates rpc.cancel over WSS and kills subprocess tree
	sleepCmd := "sleep 15"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 15 127.0.0.1 > nul"
	}
	cancelBody, _ := json.Marshal(map[string]any{
		"node_id":      nodeID,
		"workspace_id": "alpha",
		"params":       handsproto.ExecRunRequest{Command: sleepCmd},
	})
	cancelCtx, cancelFn := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancelFn()
	cancelReq, _ := http.NewRequestWithContext(cancelCtx, http.MethodPost, srv.URL+"/internal/hands/exec", bytes.NewReader(cancelBody))
	cancelReq.Header.Set("Content-Type", "application/json")
	cancelReq.Header.Set("X-Internal-Token", testInternalToken)
	cancelStart := time.Now()
	if resp, err := srv.Client().Do(cancelReq); err == nil {
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
	}
	if time.Since(cancelStart) > 3*time.Second {
		t.Fatalf("expected cancelled exec to abort promptly, took %v", time.Since(cancelStart))
	}

	// Wait briefly for handsd active exec count to drop back to 0 after rpc.cancel kills the process tree.
	deadline := time.Now().Add(3 * time.Second)
	for executor.ActiveExecs() > 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if executor.ActiveExecs() != 0 {
		t.Fatalf("expected active execs to return to 0 after cancel, got %d", executor.ActiveExecs())
	}

	// 9. Alice revokes node -> live tunnel disconnects immediately, subsequent RPC returns 503 NODE_OFFLINE
	aliceRevoke, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/v1/nodes/"+nodeID, nil)
	aliceRevoke.Header.Set("Authorization", "Bearer "+aliceToken)
	aliceRevokeResp, err := srv.Client().Do(aliceRevoke)
	if err != nil || aliceRevokeResp.StatusCode != http.StatusNoContent {
		t.Fatalf("Alice revoke expected 204, got %v err=%v", aliceRevokeResp, err)
	}
	_ = aliceRevokeResp.Body.Close()

	select {
	case err := <-tunnelDone:
		if !errors.Is(err, hands.ErrDeviceRevoked) {
			t.Fatalf("expected hands.ErrDeviceRevoked after node revoke, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("expected handsd tunnel Run loop to stop immediately after node revoke")
	}

	if hub.IsOnline(nodeID) {
		t.Fatal("expected revoked node to be offline in hub")
	}

	status, offlineRPC := callGatewayRPC(handsproto.MethodFSRead, handsproto.FSReadRequest{Path: "notes/hello.txt"})
	if status != http.StatusServiceUnavailable || offlineRPC.Error == nil || offlineRPC.Error.Code != handsproto.ErrCodeNodeOffline {
		t.Fatalf("expected 503 NODE_OFFLINE after revoke, got status=%d resp=%+v", status, offlineRPC)
	}
}
