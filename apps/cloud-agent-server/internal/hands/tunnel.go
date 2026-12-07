package hands

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"cloud-agent-server/pkg/handsproto"
)

const maxTunnelReadBytes = 4 << 20 // 4 MiB

// ErrDeviceRevoked indicates the server permanently rejected or revoked this node's device token.
var ErrDeviceRevoked = errors.New("device token unauthorized or revoked; re-pair with `handsd pair`")

// TunnelClient maintains the outbound WSS reverse tunnel from handsd to Cloud NodeHub.
type TunnelClient struct {
	cfg           *Config
	exec          *Executor
	log           *slog.Logger
	daemonVersion string

	onConnected func(nodeID string)
}

func NewTunnelClient(cfg *Config, exec *Executor, log *slog.Logger, daemonVersion string) *TunnelClient {
	return &TunnelClient{
		cfg:           cfg,
		exec:          exec,
		log:           log,
		daemonVersion: daemonVersion,
	}
}

// OnConnected registers an optional callback invoked after each successful hello_ack handshake.
func (c *TunnelClient) OnConnected(fn func(nodeID string)) {
	c.onConnected = fn
}

// Run maintains a resilient tunnel with exponential backoff until ctx is cancelled.
func (c *TunnelClient) Run(ctx context.Context) error {
	backoff := time.Second
	const maxBackoff = 30 * time.Second

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		connectedAt := time.Now()
		err := c.RunOnce(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, ErrDeviceRevoked) {
			c.log.Error("device revoked or unauthorized, stopping reconnect loop", slog.Any("error", err))
			return err
		}

		// Reset backoff if the session stayed connected long enough to be considered healthy.
		if time.Since(connectedAt) > 10*time.Second {
			backoff = time.Second
		}

		c.log.Warn("tunnel disconnected, scheduling reconnect",
			slog.Duration("backoff", backoff),
			slog.Any("error", err),
		)

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}

		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

// RunOnce establishes a single WSS tunnel session and blocks until it closes or ctx is cancelled.
func (c *TunnelClient) RunOnce(ctx context.Context) error {
	wsURL, err := buildConnectURL(c.cfg.ServerURL)
	if err != nil {
		return err
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 15*time.Second)
	ws, resp, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization": []string{"Bearer " + c.cfg.DeviceToken},
		},
	})
	dialCancel()
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("%w (HTTP 401)", ErrDeviceRevoked)
		}
		return fmt.Errorf("dial nodehub %s: %w", wsURL, err)
	}
	defer func() { _ = ws.Close(websocket.StatusNormalClosure, "handsd closing") }()
	ws.SetReadLimit(maxTunnelReadBytes)

	hostname, _ := os.Hostname()
	helloFrame, err := handsproto.NewFrame(handsproto.FrameHello, "", "", "", handsproto.HelloPayload{
		ProtocolVersion: handsproto.ProtocolVersion,
		DaemonVersion:   c.daemonVersion,
		Hostname:        hostname,
		OS:              runtime.GOOS,
		Arch:            runtime.GOARCH,
		HasRipgrep:      c.exec.HasRipgrep(),
		Workspaces:      c.cfg.Announcements(),
	})
	if err != nil {
		return err
	}

	hsCtx, hsCancel := context.WithTimeout(ctx, 10*time.Second)
	err = writeWSFrame(hsCtx, ws, helloFrame)
	if err == nil {
		var ackFrame *handsproto.Frame
		ackFrame, err = readWSFrame(hsCtx, ws)
		if err == nil {
			if ackFrame.Type != handsproto.FrameHelloAck {
				err = fmt.Errorf("expected hello_ack, got %s", ackFrame.Type)
			} else {
				var ack handsproto.HelloAckPayload
				if decErr := ackFrame.DecodePayload(&ack); decErr != nil {
					err = decErr
				} else {
					c.log.Info("connected to cloud nodehub",
						slog.String("node_id", ack.NodeID),
						slog.Int("heartbeat_seconds", ack.HeartbeatIntervalSeconds),
					)
					if c.onConnected != nil {
						c.onConnected(ack.NodeID)
					}
				}
			}
		}
	}
	hsCancel()
	if err != nil {
		return fmt.Errorf("handshake failed: %w", err)
	}

	sessionCtx, sessionCancel := context.WithCancel(ctx)
	defer sessionCancel()

	sendCh := make(chan *handsproto.Frame, 128)
	var (
		inflightMu sync.Mutex
		inflight   = make(map[string]context.CancelFunc)
		wg         sync.WaitGroup
	)

	cancelAllInflight := func() {
		inflightMu.Lock()
		for id, fn := range inflight {
			fn()
			delete(inflight, id)
		}
		inflightMu.Unlock()
	}

	enqueue := func(frame *handsproto.Frame) {
		select {
		case <-sessionCtx.Done():
		case sendCh <- frame:
		}
	}

	// Writer loop
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case frame := <-sendCh:
				wCtx, cancel := context.WithTimeout(sessionCtx, 10*time.Second)
				err := writeWSFrame(wCtx, ws, frame)
				cancel()
				if err != nil {
					sessionCancel()
					return
				}
			}
		}
	}()

	// Heartbeat loop
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(handsproto.DefaultHeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-ticker.C:
				pingFrame, err := handsproto.NewFrame(handsproto.FramePing, "", "", "", handsproto.PingPayload{
					TimestampUnix: time.Now().UTC().Unix(),
					ActiveExecs:   c.exec.ActiveExecs(),
					Paused:        c.exec.IsPaused(),
				})
				if err == nil {
					enqueue(pingFrame)
				}
			}
		}
	}()

	// Reader loop
	var readErr error
	for {
		frame, err := readWSFrame(sessionCtx, ws)
		if err != nil {
			readErr = err
			break
		}

		switch frame.Type {
		case handsproto.FramePong:
			// Heartbeat acknowledged.

		case handsproto.FrameRPCCancel:
			inflightMu.Lock()
			cancelFn := inflight[frame.ReqID]
			inflightMu.Unlock()
			if cancelFn != nil {
				c.log.Info("cancelling in-flight rpc", slog.String("req_id", frame.ReqID))
				cancelFn()
			}

		case handsproto.FrameRPCRequest:
			reqFrame := frame
			reqCtx, reqCancel := context.WithCancel(sessionCtx)

			inflightMu.Lock()
			inflight[reqFrame.ReqID] = reqCancel
			inflightMu.Unlock()

			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() {
					reqCancel()
					inflightMu.Lock()
					delete(inflight, reqFrame.ReqID)
					inflightMu.Unlock()
				}()

				c.log.Info("executing remote rpc",
					slog.String("req_id", reqFrame.ReqID),
					slog.String("workspace_id", reqFrame.WorkspaceID),
					slog.String("method", reqFrame.Method),
				)

				var seq atomic.Int64
				respPayload := c.exec.Dispatch(
					reqCtx,
					reqFrame.WorkspaceID,
					reqFrame.Method,
					reqFrame.Payload,
					func(chunk handsproto.RPCStreamPayload) {
						sf, err := handsproto.NewFrame(handsproto.FrameRPCStream, reqFrame.ReqID, reqFrame.WorkspaceID, reqFrame.Method, chunk)
						if err != nil {
							return
						}
						sf.Seq = seq.Add(1)
						enqueue(sf)
					},
				)

				rf, err := handsproto.NewFrame(handsproto.FrameRPCResponse, reqFrame.ReqID, reqFrame.WorkspaceID, reqFrame.Method, respPayload)
				if err == nil {
					enqueue(rf)
				}
			}()
		}
	}

	cancelAllInflight()
	sessionCancel()
	_ = ws.Close(websocket.StatusNormalClosure, "session ending")
	wg.Wait()
	if readErr != nil && strings.Contains(strings.ToLower(readErr.Error()), "revoked") {
		return fmt.Errorf("%w: %v", ErrDeviceRevoked, readErr)
	}
	return readErr
}

func buildConnectURL(serverURL string) (string, error) {
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(serverURL), "/"))
	if err != nil {
		return "", fmt.Errorf("parse server url: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "https", "wss":
		u.Scheme = "wss"
	case "http", "ws":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported server url scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/api/v1/nodes/connect"
	return u.String(), nil
}

func readWSFrame(ctx context.Context, ws *websocket.Conn) (*handsproto.Frame, error) {
	msgType, data, err := ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	if msgType != websocket.MessageText {
		return nil, errors.New("expected text websocket frame")
	}
	var frame handsproto.Frame
	if err := json.Unmarshal(data, &frame); err != nil {
		return nil, err
	}
	if err := frame.Validate(); err != nil {
		return nil, err
	}
	return &frame, nil
}

func writeWSFrame(ctx context.Context, ws *websocket.Conn, frame *handsproto.Frame) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return ws.Write(ctx, websocket.MessageText, data)
}
