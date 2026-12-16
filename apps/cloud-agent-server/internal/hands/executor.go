package hands

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"sync"
	"sync/atomic"

	"cloud-agent-server/pkg/handsproto"
)

// Executor runs the 6 atomic Hands methods inside user-authorized workspace boundaries.
type Executor struct {
	mu           sync.RWMutex
	workspaces   map[string]WorkspaceConfig
	envAllowlist []string
	hasRipgrep   bool

	activeExecs atomic.Int32
	paused      atomic.Bool
}

func NewExecutor(workspaces []WorkspaceConfig, envAllowlist []string) *Executor {
	wsMap := make(map[string]WorkspaceConfig, len(workspaces))
	for _, ws := range workspaces {
		wsMap[ws.RemoteID] = ws
	}
	_, rgErr := exec.LookPath("rg")
	return &Executor{
		workspaces:   wsMap,
		envAllowlist: append([]string(nil), envAllowlist...),
		hasRipgrep:   rgErr == nil,
	}
}

func (e *Executor) HasRipgrep() bool {
	return e.hasRipgrep
}

func (e *Executor) ActiveExecs() int {
	return int(e.activeExecs.Load())
}

func (e *Executor) IsPaused() bool {
	return e.paused.Load()
}

func (e *Executor) SetPaused(paused bool) {
	e.paused.Store(paused)
}

// Dispatch validates, routes, and executes one handsproto RPC request.
func (e *Executor) Dispatch(
	ctx context.Context,
	workspaceID, method string,
	rawParams json.RawMessage,
	emit StreamEmitter,
) handsproto.RPCResponsePayload {
	if e.paused.Load() {
		return errorResponse(&handsproto.RPCError{
			Code:    handsproto.ErrCodeNodePaused,
			Message: "handsd is currently paused locally",
		})
	}

	e.mu.RLock()
	ws, ok := e.workspaces[workspaceID]
	e.mu.RUnlock()
	if !ok {
		return errorResponse(&handsproto.RPCError{
			Code:    handsproto.ErrCodeWorkspaceNotFound,
			Message: fmt.Sprintf("workspace %q not found on this node", workspaceID),
		})
	}

	var (
		res any
		err error
	)

	switch method {
	case handsproto.MethodFSRead:
		var req handsproto.FSReadRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleFSRead(ctx, ws, req)
		}
	case handsproto.MethodFSWrite:
		var req handsproto.FSWriteRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleFSWrite(ctx, ws, req)
		}
	case handsproto.MethodFSEdit:
		var req handsproto.FSEditRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleFSEdit(ctx, ws, req)
		}
	case handsproto.MethodFSDelete:
		var req handsproto.FSDeleteRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleFSDelete(ctx, ws, req)
		}
	case handsproto.MethodFSList:
		var req handsproto.FSListRequest
		if len(rawParams) > 0 {
			err = decodeParams(rawParams, &req)
		}
		if err == nil {
			res, err = e.handleFSList(ctx, ws, req)
		}
	case handsproto.MethodFSSearch:
		var req handsproto.FSSearchRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleFSSearch(ctx, ws, req)
		}
	case handsproto.MethodExecRun:
		var req handsproto.ExecRunRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleExecRun(ctx, ws, req, emit)
		}
	case handsproto.MethodGitSnapshot:
		var req handsproto.GitSnapshotRequest
		if len(rawParams) > 0 {
			err = decodeParams(rawParams, &req)
		}
		if err == nil {
			res, err = e.handleGitSnapshot(ctx, ws, req)
		}
	case handsproto.MethodGitAction:
		var req handsproto.GitActionRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleGitAction(ctx, ws, req)
		}
	case handsproto.MethodGitWorktree:
		var req handsproto.GitWorktreeRequest
		if err = decodeParams(rawParams, &req); err == nil {
			res, err = e.handleGitWorktree(ctx, ws, req)
		}
	default:
		err = &handsproto.RPCError{
			Code:    handsproto.ErrCodeInvalidArgument,
			Message: fmt.Sprintf("unsupported method %q", method),
		}
	}

	if err != nil {
		var rpcErr *handsproto.RPCError
		if errors.As(err, &rpcErr) {
			return errorResponse(rpcErr)
		}
		return errorResponse(&handsproto.RPCError{
			Code:    handsproto.ErrCodeInternal,
			Message: err.Error(),
		})
	}

	encoded, encErr := json.Marshal(res)
	if encErr != nil {
		return errorResponse(&handsproto.RPCError{
			Code:    handsproto.ErrCodeInternal,
			Message: "marshal rpc result: " + encErr.Error(),
		})
	}
	return handsproto.RPCResponsePayload{
		OK:     true,
		Result: encoded,
	}
}

func decodeParams(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "missing params"}
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "invalid params: " + err.Error()}
	}
	return nil
}

func errorResponse(err *handsproto.RPCError) handsproto.RPCResponsePayload {
	return handsproto.RPCResponsePayload{
		OK:    false,
		Error: err,
	}
}
