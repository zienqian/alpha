package handsproto

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

const (
	// ProtocolVersion is the wire protocol version negotiated during handshake.
	ProtocolVersion = "1"

	// DefaultHeartbeatInterval is the expected interval between handsd ping frames.
	DefaultHeartbeatInterval = 15 * time.Second

	// DefaultHeartbeatTimeout is the maximum silence before NodeHub marks a node offline.
	DefaultHeartbeatTimeout = 45 * time.Second
)

// FrameType identifies the message category multiplexed over a single WSS tunnel.
type FrameType string

const (
	FrameHello       FrameType = "hello"
	FrameHelloAck    FrameType = "hello_ack"
	FramePing        FrameType = "ping"
	FramePong        FrameType = "pong"
	FrameRPCRequest  FrameType = "rpc.request"
	FrameRPCStream   FrameType = "rpc.stream"
	FrameRPCResponse FrameType = "rpc.response"
	FrameRPCCancel   FrameType = "rpc.cancel"
)

// Standard RPC error codes shared across handsd, NodeHub, and cloud-brain.
const (
	ErrCodeInvalidArgument   = "INVALID_ARGUMENT"
	ErrCodeWorkspaceNotFound = "WORKSPACE_NOT_FOUND"
	ErrCodePathEscape        = "PATH_OUTSIDE_WORKSPACE"
	ErrCodeSymlinkForbidden  = "LINK_NOT_ALLOWED"
	ErrCodeReadOnly          = "WORKSPACE_READ_ONLY"
	ErrCodeFileNotFound      = "FILE_NOT_FOUND"
	ErrCodeRevisionConflict  = "REVISION_CONFLICT"
	ErrCodeCommandTimeout    = "COMMAND_TIMEOUT"
	ErrCodeCancelled         = "CANCELLED"
	ErrCodeNodeOffline       = "NODE_OFFLINE"
	ErrCodeNodePaused        = "NODE_PAUSED"
	ErrCodeOutcomeUnknown    = "OUTCOME_UNKNOWN"
	ErrCodeInternal          = "INTERNAL_ERROR"
)

// Frame is the outer WebSocket JSON envelope multiplexed by ReqID.
type Frame struct {
	Type        FrameType       `json:"type"`
	ReqID       string          `json:"req_id,omitempty"`
	Seq         int64           `json:"seq,omitempty"`
	WorkspaceID string          `json:"workspace_id,omitempty"`
	Method      string          `json:"method,omitempty"`
	Payload     json.RawMessage `json:"payload,omitempty"`
}

// NewFrame encodes payload into a typed Frame envelope.
func NewFrame(frameType FrameType, reqID, workspaceID, method string, payload any) (*Frame, error) {
	var raw json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("marshal frame payload: %w", err)
		}
		raw = b
	}
	return &Frame{
		Type:        frameType,
		ReqID:       reqID,
		WorkspaceID: workspaceID,
		Method:      method,
		Payload:     raw,
	}, nil
}

// DecodePayload unmarshals the frame's raw JSON payload into dst.
func (f *Frame) DecodePayload(dst any) error {
	if len(f.Payload) == 0 {
		return errors.New("empty frame payload")
	}
	if err := json.Unmarshal(f.Payload, dst); err != nil {
		return fmt.Errorf("decode %s payload: %w", f.Type, err)
	}
	return nil
}

// Validate checks required envelope fields for each frame type.
func (f *Frame) Validate() error {
	switch f.Type {
	case FrameHello, FrameHelloAck, FramePing, FramePong:
		return nil
	case FrameRPCRequest:
		if f.ReqID == "" {
			return errors.New("rpc.request requires req_id")
		}
		if f.WorkspaceID == "" {
			return errors.New("rpc.request requires workspace_id")
		}
		if !IsValidMethod(f.Method) {
			return fmt.Errorf("unsupported rpc method %q", f.Method)
		}
		return nil
	case FrameRPCStream:
		if f.ReqID == "" {
			return errors.New("rpc.stream requires req_id")
		}
		if f.Seq <= 0 {
			return errors.New("rpc.stream requires positive seq")
		}
		return nil
	case FrameRPCResponse, FrameRPCCancel:
		if f.ReqID == "" {
			return fmt.Errorf("%s requires req_id", f.Type)
		}
		return nil
	default:
		return fmt.Errorf("unknown frame type %q", f.Type)
	}
}

// WorkspaceAnnouncement describes a local directory explicitly authorized by the user in handsd.
type WorkspaceAnnouncement struct {
	RemoteID string `json:"remote_id"`
	Alias    string `json:"alias"`
	ReadOnly bool   `json:"read_only"`
}

// HelloPayload is sent by handsd immediately after opening the WSS tunnel.
type HelloPayload struct {
	ProtocolVersion string                  `json:"protocol_version"`
	DaemonVersion   string                  `json:"daemon_version"`
	Hostname        string                  `json:"hostname"`
	OS              string                  `json:"os"`
	Arch            string                  `json:"arch"`
	HasRipgrep      bool                    `json:"has_ripgrep"`
	Workspaces      []WorkspaceAnnouncement `json:"workspaces"`
}

// HelloAckPayload is returned by server to confirm registration and tune limits.
type HelloAckPayload struct {
	NodeID                   string `json:"node_id"`
	HeartbeatIntervalSeconds int    `json:"heartbeat_interval_seconds"`
	MaxStreamBytesPerChannel int64  `json:"max_stream_bytes_per_channel"`
}

// PingPayload carries lightweight node liveness telemetry.
type PingPayload struct {
	TimestampUnix int64 `json:"timestamp_unix"`
	ActiveExecs   int   `json:"active_execs"`
	Paused        bool  `json:"paused"`
}

// PongPayload acknowledges a heartbeat frame.
type PongPayload struct {
	TimestampUnix int64 `json:"timestamp_unix"`
}

// RPCError is a structured error returned in rpc.response frames.
type RPCError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// RPCStreamPayload carries incremental stdout/stderr output for an in-flight exec.run call.
type RPCStreamPayload struct {
	Channel   string `json:"channel"` // "stdout" | "stderr"
	Data      string `json:"data"`
	Truncated bool   `json:"truncated,omitempty"`
}

// RPCResponsePayload wraps the terminal result or error of an RPC call.
type RPCResponsePayload struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *RPCError       `json:"error,omitempty"`
}

// RPCCancelPayload instructs handsd to abort an in-flight RPC call and terminate its process tree.
type RPCCancelPayload struct {
	Reason string `json:"reason,omitempty"`
}
