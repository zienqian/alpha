package nodehub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/pkg/handsproto"
)

const (
	maxWebSocketReadBytes = 4 << 20 // 4 MiB
	writeQueueCapacity    = 128
	handshakeTimeout      = 10 * time.Second
)

type StreamHandler func(chunk handsproto.RPCStreamPayload)

type pendingCall struct {
	onStream StreamHandler
	done     chan callOutcome
}

type callOutcome struct {
	resp *handsproto.RPCResponsePayload
	err  error
}

type nodeConn struct {
	nodeID    string
	ownerID   string
	ws        *websocket.Conn
	sendCh    chan *handsproto.Frame
	closed    chan struct{}
	closeOnce sync.Once

	mu      sync.Mutex
	pending map[string]*pendingCall

	paused       atomic.Bool
	lastSeenUnix atomic.Int64
}

func (nc *nodeConn) close(reason string) {
	nc.closeOnce.Do(func() {
		close(nc.closed)
		_ = nc.ws.Close(websocket.StatusNormalClosure, reason)

		nc.mu.Lock()
		pending := nc.pending
		nc.pending = make(map[string]*pendingCall)
		nc.mu.Unlock()

		disconnectErr := &handsproto.RPCError{
			Code:    handsproto.ErrCodeOutcomeUnknown,
			Message: "node disconnected during execution",
		}
		for _, call := range pending {
			select {
			case call.done <- callOutcome{err: disconnectErr}:
			default:
			}
		}
	})
}

func (nc *nodeConn) enqueue(ctx context.Context, frame *handsproto.Frame) error {
	select {
	case <-nc.closed:
		return &handsproto.RPCError{Code: handsproto.ErrCodeNodeOffline, Message: "node connection closed"}
	case <-ctx.Done():
		return ctx.Err()
	case nc.sendCh <- frame:
		return nil
	}
}

// Hub manages live WSS reverse tunnels from handsd daemons and multiplexes RPC calls to them.
type Hub struct {
	log              *slog.Logger
	svc              service.NodeService
	metrics          *metrics.Registry
	heartbeatTimeout time.Duration

	mu    sync.RWMutex
	conns map[string]*nodeConn
}

func New(log *slog.Logger) *Hub {
	return &Hub{
		log:              log,
		heartbeatTimeout: handsproto.DefaultHeartbeatTimeout,
		conns:            make(map[string]*nodeConn),
	}
}

// AttachService wires NodeService after Hub construction to break circular initialization.
func (h *Hub) AttachService(svc service.NodeService) {
	h.svc = svc
}

// AttachMetrics connects operational gauges/counters to the Hub.
func (h *Hub) AttachMetrics(m *metrics.Registry) {
	h.metrics = m
}

// Invoke calls a non-streaming atomic Hands RPC method on a connected node.
func (h *Hub) Invoke(ctx context.Context, nodeID, workspaceID, method string, params any) (*handsproto.RPCResponsePayload, error) {
	return h.CallRPC(ctx, nodeID, workspaceID, method, params, nil)
}

// SetHeartbeatTimeout overrides the liveness timeout (primarily for tests).
func (h *Hub) SetHeartbeatTimeout(d time.Duration) {
	if d > 0 {
		h.heartbeatTimeout = d
	}
}

// IsOnline reports whether a node currently holds an active tunnel in the Hub.
func (h *Hub) IsOnline(nodeID string) bool {
	h.mu.RLock()
	_, ok := h.conns[nodeID]
	h.mu.RUnlock()
	return ok
}

// Disconnect forcefully terminates a node's live WSS tunnel (e.g. on revoke).
func (h *Hub) Disconnect(nodeID, reason string) {
	h.mu.Lock()
	conn, ok := h.conns[nodeID]
	if ok {
		delete(h.conns, nodeID)
	}
	count := len(h.conns)
	h.mu.Unlock()
	h.metrics.SetNodesOnline(count)

	if ok && conn != nil {
		conn.close(reason)
	}
}

// CloseAll shuts down every live tunnel gracefully during server shutdown.
func (h *Hub) CloseAll() {
	h.mu.Lock()
	conns := make([]*nodeConn, 0, len(h.conns))
	for id, conn := range h.conns {
		conns = append(conns, conn)
		delete(h.conns, id)
	}
	h.mu.Unlock()
	h.metrics.SetNodesOnline(0)

	for _, conn := range conns {
		conn.close("server shutting down")
	}
}

// HandleConnect upgrades an authenticated handsd connection to a multiplexed WSS reverse tunnel.
func (h *Hub) HandleConnect(c *gin.Context) {
	if h.svc == nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "INTERNAL_ERROR", "message": "node service not attached"}})
		return
	}

	rawToken := extractBearer(c.GetHeader("Authorization"))
	if rawToken == "" {
		c.JSON(http.StatusUnauthorized, gin.H{"error": gin.H{"code": "UNAUTHORIZED", "message": "missing device token"}})
		return
	}

	node, err := h.svc.AuthenticateNodeToken(c.Request.Context(), rawToken)
	if err != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": gin.H{"code": "UNAUTHORIZED", "message": "invalid or revoked device token"}})
		return
	}

	ws, err := websocket.Accept(c.Writer, c.Request, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		h.log.Warn("websocket accept failed", slog.String("node_id", node.ID), slog.Any("error", err))
		return
	}
	ws.SetReadLimit(maxWebSocketReadBytes)

	// 1. Handshake: expect hello frame within timeout.
	helloCtx, helloCancel := context.WithTimeout(c.Request.Context(), handshakeTimeout)
	helloFrame, err := readFrame(helloCtx, ws)
	helloCancel()
	if err != nil || helloFrame.Type != handsproto.FrameHello {
		_ = ws.Close(websocket.StatusPolicyViolation, "expected hello handshake")
		return
	}

	var hello handsproto.HelloPayload
	if err := helloFrame.DecodePayload(&hello); err != nil {
		_ = ws.Close(websocket.StatusPolicyViolation, "invalid hello payload")
		return
	}
	if hello.ProtocolVersion != handsproto.ProtocolVersion {
		_ = ws.Close(websocket.StatusPolicyViolation, "unsupported protocol version")
		return
	}

	if _, err := h.svc.RecordNodeHello(c.Request.Context(), node, hello); err != nil {
		h.log.Error("failed to record node hello", slog.String("node_id", node.ID), slog.Any("error", err))
		_ = ws.Close(websocket.StatusInternalError, "handshake persistence failed")
		return
	}

	ackFrame, err := handsproto.NewFrame(handsproto.FrameHelloAck, "", "", "", handsproto.HelloAckPayload{
		NodeID:                   node.ID,
		HeartbeatIntervalSeconds: int(handsproto.DefaultHeartbeatInterval.Seconds()),
		MaxStreamBytesPerChannel: handsproto.MaxExecStreamBytes,
	})
	if err != nil {
		_ = ws.Close(websocket.StatusInternalError, "failed to encode hello_ack")
		return
	}
	ackCtx, ackCancel := context.WithTimeout(c.Request.Context(), handshakeTimeout)
	err = writeFrame(ackCtx, ws, ackFrame)
	ackCancel()
	if err != nil {
		_ = ws.Close(websocket.StatusInternalError, "failed to send hello_ack")
		return
	}

	// 2. Register active connection (replacing any stale socket for the same node).
	conn := &nodeConn{
		nodeID:  node.ID,
		ownerID: node.OwnerID,
		ws:      ws,
		sendCh:  make(chan *handsproto.Frame, writeQueueCapacity),
		closed:  make(chan struct{}),
		pending: make(map[string]*pendingCall),
	}
	conn.lastSeenUnix.Store(time.Now().UTC().UnixNano())

	h.mu.Lock()
	prev := h.conns[node.ID]
	h.conns[node.ID] = conn
	onlineCount := len(h.conns)
	h.mu.Unlock()
	h.metrics.SetNodesOnline(onlineCount)
	if prev != nil {
		prev.close("replaced by newer connection")
	}

	h.log.Info("node connected",
		slog.String("node_id", node.ID),
		slog.String("owner_id", node.OwnerID),
		slog.String("os", hello.OS),
		slog.Int("workspaces", len(hello.Workspaces)),
	)

	defer func() {
		conn.close("connection ended")
		h.mu.Lock()
		isCurrent := h.conns[node.ID] == conn
		if isCurrent {
			delete(h.conns, node.ID)
		}
		remaining := len(h.conns)
		h.mu.Unlock()
		h.metrics.SetNodesOnline(remaining)

		if isCurrent {
			offCtx, offCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = h.svc.MarkNodeOffline(offCtx, node.ID)
			offCancel()
			h.log.Info("node disconnected", slog.String("node_id", node.ID))
		}
	}()

	// 3. Pump writes, liveness watchdog, and incoming frames.
	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		h.writeLoop(ctx, conn)
		cancel()
	}()
	go func() {
		defer wg.Done()
		h.watchdogLoop(ctx, conn)
		cancel()
	}()

	h.readLoop(ctx, conn)
	cancel()
	conn.close("read loop exited")
	wg.Wait()
}

// CallRPC dispatches a single RPC method to an online node and streams intermediate output chunks.
func (h *Hub) CallRPC(
	ctx context.Context,
	nodeID, workspaceID, method string,
	params any,
	onStream StreamHandler,
) (*handsproto.RPCResponsePayload, error) {
	if !handsproto.IsValidMethod(method) {
		return nil, &handsproto.RPCError{
			Code:    handsproto.ErrCodeInvalidArgument,
			Message: fmt.Sprintf("unsupported rpc method %q", method),
		}
	}

	h.mu.RLock()
	conn, ok := h.conns[nodeID]
	h.mu.RUnlock()
	if !ok {
		return nil, &handsproto.RPCError{
			Code:    handsproto.ErrCodeNodeOffline,
			Message: "target node is offline",
		}
	}
	if conn.paused.Load() {
		return nil, &handsproto.RPCError{
			Code:    handsproto.ErrCodeNodePaused,
			Message: "target node is paused by local user",
		}
	}

	reqID := uuid.NewString()
	frame, err := handsproto.NewFrame(handsproto.FrameRPCRequest, reqID, workspaceID, method, params)
	if err != nil {
		return nil, err
	}

	call := &pendingCall{
		onStream: onStream,
		done:     make(chan callOutcome, 1),
	}

	conn.mu.Lock()
	select {
	case <-conn.closed:
		conn.mu.Unlock()
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeNodeOffline, Message: "target node is offline"}
	default:
		conn.pending[reqID] = call
	}
	conn.mu.Unlock()

	if err := conn.enqueue(ctx, frame); err != nil {
		conn.mu.Lock()
		delete(conn.pending, reqID)
		conn.mu.Unlock()
		return nil, err
	}

	select {
	case outcome := <-call.done:
		h.metrics.RecordHandsRPC(outcome.err == nil && outcome.resp != nil && outcome.resp.OK)
		return outcome.resp, outcome.err
	case <-ctx.Done():
		h.metrics.RecordHandsRPC(false)
		conn.mu.Lock()
		delete(conn.pending, reqID)
		conn.mu.Unlock()

		// Best-effort cancel notification so handsd terminates any running child process tree.
		cancelFrame, _ := handsproto.NewFrame(
			handsproto.FrameRPCCancel,
			reqID,
			workspaceID,
			method,
			handsproto.RPCCancelPayload{Reason: ctx.Err().Error()},
		)
		if cancelFrame != nil {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = conn.enqueue(cancelCtx, cancelFrame)
			cancel()
		}
		return nil, ctx.Err()
	}
}

func (h *Hub) readLoop(ctx context.Context, conn *nodeConn) {
	for {
		frame, err := readFrame(ctx, conn.ws)
		if err != nil {
			return
		}
		conn.lastSeenUnix.Store(time.Now().UTC().UnixNano())

		switch frame.Type {
		case handsproto.FramePing:
			var ping handsproto.PingPayload
			_ = frame.DecodePayload(&ping)
			conn.paused.Store(ping.Paused)
			hbCtx, hbCancel := context.WithTimeout(ctx, 3*time.Second)
			_ = h.svc.MarkNodeHeartbeat(hbCtx, conn.nodeID, ping.Paused)
			hbCancel()

			pong, err := handsproto.NewFrame(handsproto.FramePong, "", "", "", handsproto.PongPayload{
				TimestampUnix: time.Now().UTC().Unix(),
			})
			if err == nil {
				_ = conn.enqueue(ctx, pong)
			}

		case handsproto.FrameRPCStream:
			var chunk handsproto.RPCStreamPayload
			if err := frame.DecodePayload(&chunk); err != nil {
				continue
			}
			conn.mu.Lock()
			call := conn.pending[frame.ReqID]
			conn.mu.Unlock()
			if call != nil && call.onStream != nil {
				call.onStream(chunk)
			}

		case handsproto.FrameRPCResponse:
			var resp handsproto.RPCResponsePayload
			if err := frame.DecodePayload(&resp); err != nil {
				resp = handsproto.RPCResponsePayload{
					OK: false,
					Error: &handsproto.RPCError{
						Code:    handsproto.ErrCodeInternal,
						Message: "malformed rpc.response payload",
					},
				}
			}
			conn.mu.Lock()
			call := conn.pending[frame.ReqID]
			delete(conn.pending, frame.ReqID)
			conn.mu.Unlock()
			if call != nil {
				select {
				case call.done <- callOutcome{resp: &resp}:
				default:
				}
			}
		}
	}
}

func (h *Hub) writeLoop(ctx context.Context, conn *nodeConn) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-conn.closed:
			return
		case frame := <-conn.sendCh:
			wCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := writeFrame(wCtx, conn.ws, frame)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func (h *Hub) watchdogLoop(ctx context.Context, conn *nodeConn) {
	checkInterval := h.heartbeatTimeout / 3
	if checkInterval < 50*time.Millisecond {
		checkInterval = 50 * time.Millisecond
	}
	ticker := time.NewTicker(checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-conn.closed:
			return
		case <-ticker.C:
			lastSeen := time.Unix(0, conn.lastSeenUnix.Load())
			if time.Since(lastSeen) > h.heartbeatTimeout {
				h.log.Warn("node heartbeat timeout", slog.String("node_id", conn.nodeID))
				conn.close("heartbeat timeout")
				return
			}
		}
	}
}

func readFrame(ctx context.Context, ws *websocket.Conn) (*handsproto.Frame, error) {
	msgType, data, err := ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	if msgType != websocket.MessageText {
		return nil, errors.New("expected text websocket frame")
	}
	var frame handsproto.Frame
	if err := json.Unmarshal(data, &frame); err != nil {
		return nil, fmt.Errorf("unmarshal frame: %w", err)
	}
	if err := frame.Validate(); err != nil {
		return nil, err
	}
	return &frame, nil
}

func writeFrame(ctx context.Context, ws *websocket.Conn, frame *handsproto.Frame) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return ws.Write(ctx, websocket.MessageText, data)
}

func extractBearer(header string) string {
	parts := strings.SplitN(strings.TrimSpace(header), " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return ""
	}
	return strings.TrimSpace(parts[1])
}
