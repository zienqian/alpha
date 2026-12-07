package nodehub

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/pkg/handsproto"
)

type gatewayRPCRequest struct {
	NodeID      string          `json:"node_id" binding:"required"`
	WorkspaceID string          `json:"workspace_id" binding:"required"`
	Method      string          `json:"method" binding:"required"`
	Params      json.RawMessage `json:"params"`
}

type gatewayExecRequest struct {
	NodeID      string                    `json:"node_id" binding:"required"`
	WorkspaceID string                    `json:"workspace_id" binding:"required"`
	Params      handsproto.ExecRunRequest `json:"params" binding:"required"`
}

// HandleGatewayRPC exposes synchronous atomic Hands methods (fs.*) to the loopback Bun cloud-brain.
func (h *Hub) HandleGatewayRPC(c *gin.Context) {
	var req gatewayRPCRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{
			"ok":    false,
			"error": handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()},
		})
		return
	}
	if req.Method == handsproto.MethodExecRun {
		c.JSON(http.StatusBadRequest, gin.H{
			"ok":    false,
			"error": handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "use /internal/hands/exec for exec.run"},
		})
		return
	}

	resp, err := h.CallRPC(c.Request.Context(), req.NodeID, req.WorkspaceID, req.Method, req.Params, nil)
	if err != nil {
		respondGatewayErr(c, err)
		return
	}

	c.JSON(http.StatusOK, resp)
}

// HandleGatewayExec executes a shell command on a remote handsd node and streams NDJSON output chunks.
func (h *Hub) HandleGatewayExec(c *gin.Context) {
	var req gatewayExecRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{
			"ok":    false,
			"error": handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()},
		})
		return
	}
	if err := req.Params.Validate(); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{
			"ok":    false,
			"error": handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()},
		})
		return
	}

	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		c.JSON(http.StatusInternalServerError, gin.H{
			"ok":    false,
			"error": handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: "streaming unsupported"},
		})
		return
	}

	c.Header("Content-Type", "application/x-ndjson")
	c.Header("Cache-Control", "no-cache")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)

	var writeMu sync.Mutex
	writeLine := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = c.Writer.Write(append(b, '\n'))
		flusher.Flush()
		writeMu.Unlock()
	}

	resp, err := h.CallRPC(
		c.Request.Context(),
		req.NodeID,
		req.WorkspaceID,
		handsproto.MethodExecRun,
		req.Params,
		func(chunk handsproto.RPCStreamPayload) {
			writeLine(gin.H{
				"type":      "stream",
				"channel":   chunk.Channel,
				"data":      chunk.Data,
				"truncated": chunk.Truncated,
			})
		},
	)

	if err != nil {
		rpcErr := toRPCError(err)
		writeLine(gin.H{
			"type":  "result",
			"ok":    false,
			"error": rpcErr,
		})
		return
	}

	writeLine(gin.H{
		"type":   "result",
		"ok":     resp.OK,
		"result": resp.Result,
		"error":  resp.Error,
	})
}

func respondGatewayErr(c *gin.Context, err error) {
	rpcErr := toRPCError(err)
	status := http.StatusBadGateway
	switch rpcErr.Code {
	case handsproto.ErrCodeInvalidArgument:
		status = http.StatusBadRequest
	case handsproto.ErrCodeNodeOffline, handsproto.ErrCodeNodePaused:
		status = http.StatusServiceUnavailable
	}
	c.JSON(status, gin.H{
		"ok":    false,
		"error": rpcErr,
	})
}

func toRPCError(err error) *handsproto.RPCError {
	var rpcErr *handsproto.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr
	}
	return &handsproto.RPCError{
		Code:    handsproto.ErrCodeInternal,
		Message: err.Error(),
	}
}
