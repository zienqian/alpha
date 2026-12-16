package handler

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
)

func (h *SessionHandler) GetSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	sess, err := h.svc.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, sess)
}

func (h *SessionHandler) UpdateSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		Title           *string `json:"title"`
		PermissionMode  *string `json:"permission_mode"`
		InteractionMode *string `json:"interaction_mode"`
		ReasoningEffort *string `json:"reasoning_effort"`
		ModelID         *string `json:"model_id"`
		ProviderID      *string `json:"provider_id"`
		Status          *string `json:"status"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	var statusPtr *model.SessionStatus
	if body.Status != nil {
		st := model.SessionStatus(*body.Status)
		statusPtr = &st
	}
	sess, err := h.svc.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{
		Title:           body.Title,
		PermissionMode:  body.PermissionMode,
		InteractionMode: body.InteractionMode,
		ReasoningEffort: body.ReasoningEffort,
		ModelID:         body.ModelID,
		ProviderID:      body.ProviderID,
		Status:          statusPtr,
	})
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, sess)
}

func (h *SessionHandler) DeleteSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	if err := h.svc.DeleteSession(c.Request.Context(), p.UserID, c.Param("id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"deleted": true})
}

func (h *SessionHandler) SearchSessions(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	hits, err := h.svc.SearchSessions(c.Request.Context(), p.UserID, c.Query("q"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"results": hits})
}

func (h *SessionHandler) ListRuns(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "20"))
	runs, err := h.svc.ListRuns(c.Request.Context(), p.UserID, c.Param("id"), limit)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"items": runs})
}

func (h *SessionHandler) SteerRun(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		Input string `json:"input" binding:"required"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	accepted, err := h.svc.SteerRun(c.Request.Context(), p.UserID, c.Param("id"), body.Input)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "run not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"accepted": accepted})
}

func (h *SessionHandler) ListQueue(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	items, err := h.svc.ListQueue(c.Request.Context(), p.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"items": items})
}

func (h *SessionHandler) ManageQueue(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		RequestID       string `json:"request_id"`
		Action          string `json:"action"`
		Input           string `json:"input"`
		ExpectedInput   string `json:"expected_input"`
		BeforeRequestID string `json:"before_request_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	if err := h.svc.ManageQueue(c.Request.Context(), p.UserID, c.Param("id"), body.RequestID, body.Action, body.Input, body.ExpectedInput, body.BeforeRequestID); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *SessionHandler) ForkSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		TurnCount int    `json:"turn_count"`
		Title     string `json:"title"`
	}
	_ = c.ShouldBindJSON(&body)
	fork, err := h.svc.ForkSession(c.Request.Context(), p.UserID, c.Param("id"), body.TurnCount, body.Title)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondCreated(c, fork)
}

func (h *SessionHandler) ExportSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	format := c.DefaultQuery("format", "markdown")
	includeTools := c.DefaultQuery("includeTools", "true") != "false"
	includeOutputs := c.DefaultQuery("includeToolOutputs", "true") != "false"
	redact := c.DefaultQuery("redactSecrets", "true") != "false"
	content, contentType, redacted, err := h.svc.ExportSession(c.Request.Context(), p.UserID, c.Param("id"), format, includeTools, includeOutputs, redact)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	c.Header("X-Export-Redacted", strconv.Itoa(redacted))
	c.Data(http.StatusOK, contentType, []byte(content))
}

func (h *SessionHandler) GetCheckpoints(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	targetTurn, _ := strconv.Atoi(c.Query("turnIndex"))
	res, err := h.svc.GetCheckpoints(c.Request.Context(), p.UserID, c.Param("id"), targetTurn)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *SessionHandler) RewindSession(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		TurnIndex int    `json:"turn_index"`
		Mode      string `json:"mode"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	res, err := h.svc.RewindSession(c.Request.Context(), p.UserID, c.Param("id"), body.TurnIndex, body.Mode)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *SessionHandler) UploadFile(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	fh, err := c.FormFile("file")
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "multipart file field 'file' is required")
		return
	}
	f, err := fh.Open()
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, (20<<20)+1))
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	mediaType := fh.Header.Get("Content-Type")
	if mediaType == "" {
		mediaType = http.DetectContentType(data)
	}
	u, err := h.svc.UploadFile(c.Request.Context(), p.UserID, c.Param("id"), fh.Filename, mediaType, data)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, u)
}

func (h *SessionHandler) ListUploads(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	list, err := h.svc.ListUploads(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"items": list})
}

func (h *SessionHandler) GetUpload(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	u, err := h.svc.GetUpload(c.Request.Context(), p.UserID, c.Param("id"), c.Param("upload_id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "upload not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	if c.Query("mode") == "info" {
		respondOK(c, u)
		return
	}
	c.Data(http.StatusOK, u.MediaType, u.Data)
}

func (h *SessionHandler) DeleteUpload(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	if err := h.svc.DeleteUpload(c.Request.Context(), p.UserID, c.Param("id"), c.Param("upload_id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "upload not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"deleted": true})
}

func (h *SessionHandler) ListTraces(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "30"))
	list, err := h.svc.ListTraces(c.Request.Context(), p.UserID, c.Param("id"), limit)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"items": list})
}

func (h *SessionHandler) GetTrace(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	tr, err := h.svc.GetTrace(c.Request.Context(), p.UserID, c.Param("id"), c.Param("trace_id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "trace not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, tr)
}

func (h *SessionHandler) GetWorkspaceGit(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	snap, err := h.svc.GetWorkspaceGitSnapshot(c.Request.Context(), p.UserID, c.Param("id"), c.Query("subpath"))
	if errors.Is(err, service.ErrNodeOffline) {
		respondError(c, http.StatusServiceUnavailable, "NODE_OFFLINE", err.Error())
		return
	}
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, snap)
}

func (h *SessionHandler) ApplyWorkspaceGitAction(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		Action  string `json:"action" binding:"required"`
		Path    string `json:"path" binding:"required"`
		Subpath string `json:"subpath"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	snap, err := h.svc.ApplyWorkspaceGitAction(c.Request.Context(), p.UserID, c.Param("id"), body.Action, body.Path, body.Subpath)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, snap)
}

func (h *SessionHandler) SearchWorkspaceFiles(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	files, err := h.svc.SearchWorkspaceFiles(c.Request.Context(), p.UserID, c.Param("id"), c.Query("q"), limit)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"files": files})
}

func (h *SessionHandler) ReadWorkspaceFile(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	path := strings.TrimSpace(c.Query("path"))
	if path == "" {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "path query param is required")
		return
	}
	file, err := h.svc.ReadWorkspaceFile(c.Request.Context(), p.UserID, c.Param("id"), path)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, file)
}

func (h *SessionHandler) GetWorktree(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	res, err := h.svc.GetSessionWorktreeStatus(c.Request.Context(), p.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "session has no worktree")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *SessionHandler) MergeWorktree(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		CommitMessage string `json:"commitMessage"`
		Cleanup       bool   `json:"cleanup"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.svc.MergeSessionWorktree(c.Request.Context(), p.UserID, c.Param("id"), body.CommitMessage, body.Cleanup)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *SessionHandler) CleanupWorktree(c *gin.Context) {
	p, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}
	var body struct {
		DeleteBranch bool `json:"deleteBranch"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.svc.CleanupSessionWorktree(c.Request.Context(), p.UserID, c.Param("id"), body.DeleteBranch)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, res)
}
