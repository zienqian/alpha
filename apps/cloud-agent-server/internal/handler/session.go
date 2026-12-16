package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
)

type SessionHandler struct {
	svc service.SessionService
}

func NewSessionHandler(svc service.SessionService) *SessionHandler {
	return &SessionHandler{svc: svc}
}

type createSessionRequest struct {
	AgentID         string  `json:"agent_id" binding:"omitempty,max=36"`
	WorkspaceID     *string `json:"workspace_id" binding:"omitempty,min=1,max=36"`
	Title           string  `json:"title" binding:"max=255"`
	PermissionMode  string  `json:"permission_mode"`
	InteractionMode string  `json:"interaction_mode"`
	ReasoningEffort string  `json:"reasoning_effort"`
	ModelID         string  `json:"model_id"`
	ProviderID      string  `json:"provider_id"`
	CreateWorktree  bool    `json:"create_worktree"`
	WorktreeName    string  `json:"worktree_name"`
}

type startRunRequest struct {
	RequestID     string   `json:"request_id" binding:"max=128"`
	Input         string   `json:"input" binding:"required,min=1"`
	AttachmentIDs []string `json:"attachment_ids"`
	MaxBudgetUSD  float64  `json:"max_budget_usd"`
	QueueIfBusy   bool     `json:"queue_if_busy"`
}

type decideApprovalRequest struct {
	Allow *bool  `json:"allow" binding:"required"`
	Scope string `json:"scope"`
	Rule  string `json:"rule"`
}

func (h *SessionHandler) CreateSession(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req createSessionRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	session, err := h.svc.CreateSession(c.Request.Context(), principal.UserID, service.CreateSessionInput{
		AgentID:         req.AgentID,
		WorkspaceID:     req.WorkspaceID,
		Title:           req.Title,
		PermissionMode:  req.PermissionMode,
		InteractionMode: req.InteractionMode,
		ReasoningEffort: req.ReasoningEffort,
		ModelID:         req.ModelID,
		ProviderID:      req.ProviderID,
		CreateWorktree:  req.CreateWorktree,
		WorktreeName:    req.WorktreeName,
	})
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "agent or workspace not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to create session")
		return
	}

	respondCreated(c, session)
}

func (h *SessionHandler) ListSessions(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "20"))
	offset, _ := strconv.Atoi(c.DefaultQuery("offset", "0"))

	res, err := h.svc.ListSessions(c.Request.Context(), principal.UserID, limit, offset)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to list sessions")
		return
	}
	respondOK(c, res)
}

func (h *SessionHandler) ListMessages(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	msgs, err := h.svc.ListMessages(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to list messages")
		return
	}
	respondOK(c, gin.H{"items": msgs})
}

func (h *SessionHandler) StartRun(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req startRunRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	run, deduplicated, err := h.svc.StartRun(c.Request.Context(), principal.UserID, c.Param("id"), service.StartRunInput{
		RequestID:     req.RequestID,
		Input:         req.Input,
		AttachmentIDs: req.AttachmentIDs,
		MaxBudgetUSD:  req.MaxBudgetUSD,
		QueueIfBusy:   req.QueueIfBusy,
	})
	switch {
	case errors.Is(err, repository.ErrNotFound):
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	case errors.Is(err, service.ErrSessionBusy):
		respondError(c, http.StatusConflict, "SESSION_BUSY", "session already has an active run")
		return
	case errors.Is(err, service.ErrTokenBudgetExceeded):
		respondError(c, http.StatusTooManyRequests, "TOKEN_BUDGET_EXCEEDED", "daily token budget exceeded")
		return
	case errors.Is(err, service.ErrNodeOffline):
		respondError(c, http.StatusServiceUnavailable, "NODE_OFFLINE", "workspace node is currently offline")
		return
	case err != nil:
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to start run")
		return
	}

	c.JSON(http.StatusAccepted, gin.H{
		"data": gin.H{
			"run":          run,
			"deduplicated": deduplicated,
		},
		"request_id": middleware.GetRequestID(c),
	})
}

func (h *SessionHandler) GetRun(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	run, err := h.svc.GetRun(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to load run")
		return
	}
	respondOK(c, run)
}

func (h *SessionHandler) CancelRun(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	err := h.svc.CancelRun(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to cancel run")
		return
	}
	respondOK(c, gin.H{"cancelled": true})
}

func (h *SessionHandler) ListPendingApprovals(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	items, err := h.svc.ListPendingApprovals(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to list approvals")
		return
	}
	respondOK(c, gin.H{"items": items})
}

func (h *SessionHandler) GetUsageSummary(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	summary, err := h.svc.GetUsageSummary(c.Request.Context(), principal.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to load usage summary")
		return
	}
	respondOK(c, summary)
}

func (h *SessionHandler) DecideApproval(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req decideApprovalRequest
	if err := c.ShouldBindJSON(&req); err != nil || req.Allow == nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "allow boolean is required")
		return
	}

	err := h.svc.DecideApprovalWithScope(c.Request.Context(), principal.UserID, c.Param("id"), c.Param("call_id"), *req.Allow, req.Scope, req.Rule)
	switch {
	case errors.Is(err, repository.ErrNotFound):
		respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
		return
	case errors.Is(err, service.ErrApprovalStale):
		respondError(c, http.StatusConflict, CodeConflict, "approval already decided or expired")
		return
	case err != nil:
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to decide approval")
		return
	}
	respondOK(c, gin.H{"resolved": true, "allow": *req.Allow})
}

// StreamRunEvents streams durable RunEvents over SSE with Last-Event-ID replay support.
func (h *SessionHandler) StreamRunEvents(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var afterID int64
	if raw := c.GetHeader("Last-Event-ID"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			afterID = parsed
		}
	} else if raw := c.Query("after_id"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			afterID = parsed
		}
	}

	// Verify ownership before committing SSE headers so 404/401 remain clean JSON responses.
	if _, err := h.svc.GetRun(c.Request.Context(), principal.UserID, c.Param("id")); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
			return
		}
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to load run")
		return
	}

	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		respondError(c, http.StatusInternalServerError, "STREAMING_UNSUPPORTED", "streaming unsupported")
		return
	}

	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	flusher.Flush()

	_ = h.svc.StreamRunEvents(c.Request.Context(), principal.UserID, c.Param("id"), afterID, func(evt model.RunEvent) error {
		payload := evt.PayloadJSON
		if !json.Valid([]byte(payload)) {
			b, _ := json.Marshal(map[string]any{"type": evt.Type, "run_id": evt.RunID})
			payload = string(b)
		}
		_, err := fmt.Fprintf(c.Writer, "id: %d\nevent: %s\ndata: %s\n\n", evt.ID, evt.Type, payload)
		if err != nil {
			return err
		}
		flusher.Flush()
		return nil
	})
}
