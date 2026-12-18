package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
)

// WebCompatHandler adapts AlphaCode Web's local `/api/*` protocol onto our PostgreSQL-backed Cloud services.
// Every endpoint requires a valid Cloud principal (JWT Bearer, X-API-Key, or alpha_cloud_token cookie).
type WebCompatHandler struct {
	instanceID string
	seq        atomic.Int64
	sessions   service.SessionService
	nodes      service.NodeService
	settings   service.SettingsService
	personal   service.PersonalService
	teams      service.TeamsService
	events     repository.RunEventRepository
}

func NewWebCompatHandler(
	sessions service.SessionService,
	nodes service.NodeService,
	settings service.SettingsService,
	personal service.PersonalService,
	teams service.TeamsService,
	events repository.RunEventRepository,
) *WebCompatHandler {
	return &WebCompatHandler{
		instanceID: "cloud-" + uuid.NewString()[:8],
		sessions:   sessions,
		nodes:      nodes,
		settings:   settings,
		personal:   personal,
		teams:      teams,
		events:     events,
	}
}

func (h *WebCompatHandler) nextSeq() int64 {
	return h.seq.Add(1)
}

func (h *WebCompatHandler) Info(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"protocolVersion": 2,
		"instanceId":      h.instanceID,
		"databasePath":    "postgresql://cloud_agent",
		"managed":         true,
		"cloudMode":       true,
	})
}

func (h *WebCompatHandler) GlobalEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "streaming unsupported"})
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)

	writeTick := func() error {
		s := h.nextSeq()
		payload, _ := json.Marshal(gin.H{"instanceId": h.instanceID, "sequence": s})
		_, err := fmt.Fprintf(c.Writer, "id: %s:%d\ndata: %s\n\n", h.instanceID, s, payload)
		if err == nil {
			flusher.Flush()
		}
		return err
	}
	_ = writeTick()

	subCh, unsub := h.sessions.SubscribeSessionUpdates(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-subCh:
			if writeTick() != nil {
				return
			}
		case <-ticker.C:
			if _, err := fmt.Fprint(c.Writer, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// --- Projects (mapped directly to the user's paired Cloud Workspaces + Pure Cloud default) ---

func (h *WebCompatHandler) ListProjects(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	nodes, _ := h.nodes.ListNodes(c.Request.Context(), p.UserID)
	projects := make([]map[string]any, 0)
	for _, n := range nodes {
		for _, ws := range n.Workspaces {
			projects = append(projects, map[string]any{
				"projectId":          ws.ID,
				"workspaceRoot":      fmt.Sprintf("cloud://%s/%s", n.Name, ws.Alias),
				"name":               ws.Alias,
				"isDefaultWorkspace": len(projects) == 0,
				"nodeId":             n.ID,
				"nodeName":           n.Name,
				"nodeStatus":         n.Status,
			})
		}
	}
	if len(projects) == 0 {
		projects = append(projects, map[string]any{
			"projectId":          "cloud-default",
			"workspaceRoot":      "cloud://workspace",
			"name":               "Cloud Workspace",
			"isDefaultWorkspace": true,
		})
	}
	c.JSON(http.StatusOK, gin.H{"projects": projects})
}

func (h *WebCompatHandler) CreateProject(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"project": gin.H{
		"projectId":     "cloud-default",
		"workspaceRoot": "cloud://workspace",
		"name":          "Cloud Workspace",
	}})
}

func (h *WebCompatHandler) DeleteProject(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) ProjectFilesSearch(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	pid := c.Param("projectId")
	if pid == "cloud-default" {
		c.JSON(http.StatusOK, gin.H{"files": []any{}, "truncated": false})
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	files, err := h.sessions.SearchWorkspaceFiles(c.Request.Context(), p.UserID, pid, c.Query("q"), limit)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"files": []any{}, "truncated": false})
		return
	}
	c.JSON(http.StatusOK, gin.H{"files": files, "truncated": false})
}

func (h *WebCompatHandler) ProjectGitSnapshot(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	pid := c.Param("projectId")
	if pid == "cloud-default" {
		c.JSON(http.StatusOK, gin.H{"isGitRepo": false, "branch": "", "clean": true, "files": []any{}})
		return
	}
	snap, err := h.sessions.GetWorkspaceGitSnapshot(c.Request.Context(), p.UserID, pid, "")
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"isGitRepo": false, "branch": "", "clean": true, "files": []any{}})
		return
	}
	c.JSON(http.StatusOK, snap)
}

func (h *WebCompatHandler) ProjectGitAction(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Action string `json:"action"`
		Path   string `json:"path"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	snap, err := h.sessions.ApplyWorkspaceGitAction(c.Request.Context(), p.UserID, c.Param("projectId"), body.Action, body.Path, "")
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, snap)
}

// --- Session Creations (always empty in cloud; PostgreSQL transactions are atomic) ---

func (h *WebCompatHandler) ListSessionCreations(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"creations": []any{}, "nextCursor": nil})
}

// --- Sessions ---

func (h *WebCompatHandler) buildSessionInfo(sess model.Session, wsMap map[string]string) map[string]any {
	projID := "cloud-default"
	wsRoot := "cloud://workspace"
	if sess.WorkspaceID != nil && *sess.WorkspaceID != "" {
		projID = *sess.WorkspaceID
		if alias, ok := wsMap[projID]; ok {
			wsRoot = alias
		}
	}
	var wt any
	if sess.WorktreeJSON != "" {
		_ = json.Unmarshal([]byte(sess.WorktreeJSON), &wt)
	}
	info := map[string]any{
		"id":            sess.ID,
		"projectId":     projID,
		"workspaceRoot": wsRoot,
		"title":         sess.Title,
		"titleStatus":   sess.TitleStatus,
		"createdAt":     sess.CreatedAt.Format(time.RFC3339),
		"updatedAt":     sess.UpdatedAt.Format(time.RFC3339),
		"status":        string(sess.Status),
	}
	if wt != nil {
		info["worktree"] = wt
	}
	return info
}

func (h *WebCompatHandler) workspaceAliasMap(ctx context.Context, ownerID string) map[string]string {
	m := make(map[string]string)
	nodes, _ := h.nodes.ListNodes(ctx, ownerID)
	for _, n := range nodes {
		for _, ws := range n.Workspaces {
			m[ws.ID] = fmt.Sprintf("cloud://%s/%s", n.Name, ws.Alias)
		}
	}
	return m
}

func (h *WebCompatHandler) buildSessionView(ctx context.Context, ownerID string, sess *model.Session) map[string]any {
	wsMap := h.workspaceAliasMap(ctx, ownerID)
	msgs, _ := h.sessions.ListMessages(ctx, ownerID, sess.ID)
	activeRun, _ := h.sessions.GetActiveRun(ctx, ownerID, sess.ID)
	queueItems, _ := h.sessions.ListQueue(ctx, ownerID, sess.ID)
	skills, _ := h.settings.LoadBrainSkills(ctx, ownerID, sess.WorkspaceID)

	chatMsgs := make([]map[string]any, 0, len(msgs)+2)
	for _, m := range msgs {
		chatMsgs = append(chatMsgs, convertStoredMessageToChatMessage(m))
	}

	busy := activeRun != nil
	phase := "idle"
	statusText := "idle"
	var approvalObj any
	var approvalID string
	var requestID string
	var activeStartedAt any

	if activeRun != nil {
		requestID = activeRun.RequestID
		phase = "running"
		statusText = string(activeRun.Status)
		if activeRun.StartedAt != nil {
			activeStartedAt = activeRun.StartedAt.UnixMilli()
		}
		// Overlay live streaming deltas & pending approvals from run_events.
		if h.events != nil {
			evts, _ := h.events.ListAfter(ctx, activeRun.ID, 0)
			// Add optimistic user message for the active turn.
			chatMsgs = append(chatMsgs, map[string]any{
				"id":   "live-user-" + activeRun.ID,
				"role": "user",
				"text": activeRun.InputText,
			})
			var streamed strings.Builder
			for _, ev := range evts {
				if ev.Type == "model.delta" {
					var d struct {
						Text string `json:"text"`
					}
					if json.Unmarshal([]byte(ev.PayloadJSON), &d) == nil {
						streamed.WriteString(d.Text)
					}
				}
			}
			if streamed.Len() > 0 {
				chatMsgs = append(chatMsgs, map[string]any{
					"id":        "live-asst-" + activeRun.ID,
					"role":      "assistant",
					"text":      streamed.String(),
					"streaming": true,
				})
			}
		}
		pending, _ := h.sessions.ListPendingApprovals(ctx, ownerID, activeRun.ID)
		if len(pending) > 0 {
			ap := pending[0]
			approvalID = ap.CallID
			var preview map[string]any
			_ = json.Unmarshal([]byte(ap.PreviewJSON), &preview)
			if preview == nil {
				preview = map[string]any{"type": "tool"}
			}
			approvalObj = map[string]any{
				"name":    ap.ToolName,
				"callId":  ap.CallID,
				"preview": preview,
			}
		}
	}

	queuedViews := make([]map[string]any, 0, len(queueItems))
	for _, q := range queueItems {
		queuedViews = append(queuedViews, map[string]any{
			"requestId": q.RequestID,
			"input":     q.InputText,
			"steering":  q.Steering,
		})
	}

	var planObj any
	if sess.PlanJSON != "" {
		_ = json.Unmarshal([]byte(sess.PlanJSON), &planObj)
	}
	var ctxUsage any
	if sess.ContextUsageJSON != "" {
		_ = json.Unmarshal([]byte(sess.ContextUsageJSON), &ctxUsage)
	}
	var sessUsage any
	if sess.SessionUsageJSON != "" {
		_ = json.Unmarshal([]byte(sess.SessionUsageJSON), &sessUsage)
	}

	chatSkills := make([]map[string]any, 0, len(skills))
	for _, sk := range skills {
		chatSkills = append(chatSkills, map[string]any{
			"name":          sk.Name,
			"description":   sk.Description,
			"argumentHint":  sk.ArgumentHint,
			"userInvocable": sk.UserInvocable,
		})
	}

	modelID := sess.ModelID
	if modelID == "" {
		modelID, _ = h.settings.ResolveProviderConfig(ctx, ownerID, sess.ProviderID, "")
	}

	state := map[string]any{
		"sessionTitle":    sess.Title,
		"titleStatus":     sess.TitleStatus,
		"messages":        chatMsgs,
		"busy":            busy,
		"closing":         false,
		"canSend":         true,
		"canQueue":        true,
		"canSteer":        busy,
		"queuedRequests":  queuedViews,
		"status":          statusText,
		"phase":           phase,
		"connection":      "connected",
		"permissionMode":  sess.PermissionMode,
		"interactionMode": sess.InteractionMode,
		"reasoningEffort": sess.ReasoningEffort,
		"providerId":      sess.ProviderID,
		"settingsSaving":  false,
	}
	if planObj != nil {
		state["plan"] = planObj
	}
	if ctxUsage != nil {
		state["contextUsage"] = ctxUsage
	}
	if sessUsage != nil {
		state["sessionUsage"] = sessUsage
	}
	if approvalObj != nil {
		state["approval"] = approvalObj
	}
	if activeStartedAt != nil {
		state["activeRunStartedAt"] = activeStartedAt
	}

	view := map[string]any{
		"instanceId": h.instanceID,
		"sequence":   h.nextSeq(),
		"session":    h.buildSessionInfo(*sess, wsMap),
		"modelId":    modelID,
		"skills":     chatSkills,
		"state":      state,
	}
	if requestID != "" {
		view["requestId"] = requestID
	}
	if approvalID != "" {
		view["approvalId"] = approvalID
	}
	return view
}

func convertStoredMessageToChatMessage(m model.Message) map[string]any {
	var parsed map[string]any
	_ = json.Unmarshal([]byte(m.ContentJSON), &parsed)
	role := m.Role
	if role == "toolResult" {
		role = "tool"
	}
	text := ""
	if parsed != nil {
		if t, ok := parsed["text"].(string); ok {
			text = t
		} else if c, ok := parsed["content"].(string); ok {
			text = c
		}
	}
	msg := map[string]any{
		"id":       m.ID,
		"sourceId": m.ID,
		"role":     role,
		"text":     text,
	}
	if role == "tool" && parsed != nil {
		callID, _ := parsed["callId"].(string)
		name, _ := parsed["name"].(string)
		if name == "" {
			name = "tool"
		}
		msg["tool"] = map[string]any{
			"id":                m.ID,
			"assistantId":       "",
			"callId":            callID,
			"name":              name,
			"description":       name,
			"descriptionSource": "fallback",
			"target":            "",
			"status":            "succeeded",
			"output":            text,
		}
	}
	return msg
}

func (h *WebCompatHandler) ListSessions(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.sessions.ListSessions(c.Request.Context(), p.UserID, 100, 0)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	wsMap := h.workspaceAliasMap(c.Request.Context(), p.UserID)
	out := make([]map[string]any, 0, len(res.Items))
	for _, it := range res.Items {
		out = append(out, h.buildSessionInfo(it, wsMap))
	}
	c.JSON(http.StatusOK, gin.H{"sessions": out})
}

func (h *WebCompatHandler) CreateSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ProjectID string `json:"projectId"`
		Worktree  any    `json:"worktree"`
	}
	_ = c.ShouldBindJSON(&body)
	var wsID *string
	if body.ProjectID != "" && body.ProjectID != "cloud-default" {
		wsID = &body.ProjectID
	}
	createWT := false
	wtName := ""
	switch v := body.Worktree.(type) {
	case bool:
		createWT = v
	case string:
		createWT = v != ""
		wtName = v
	case map[string]any:
		createWT = true
		wtName, _ = v["name"].(string)
	}
	sess, err := h.sessions.CreateSession(c.Request.Context(), p.UserID, service.CreateSessionInput{
		WorkspaceID:    wsID,
		CreateWorktree: createWT,
		WorktreeName:   wtName,
	})
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) SearchSessions(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	hits, err := h.sessions.SearchSessions(c.Request.Context(), p.UserID, c.Query("q"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	wsMap := h.workspaceAliasMap(c.Request.Context(), p.UserID)
	results := make([]map[string]any, 0, len(hits))
	for _, hit := range hits {
		results = append(results, map[string]any{
			"session":    h.buildSessionInfo(hit.Session, wsMap),
			"matchCount": hit.MatchCount,
			"snippets":   hit.Snippets,
		})
	}
	c.JSON(http.StatusOK, gin.H{"results": results})
}

func (h *WebCompatHandler) GetSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "session not found"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) PatchSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Title string `json:"title"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, err := h.sessions.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{
		Title: &body.Title,
	})
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	wsMap := h.workspaceAliasMap(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, gin.H{"session": h.buildSessionInfo(*sess, wsMap)})
}

func (h *WebCompatHandler) DeleteSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.sessions.DeleteSession(c.Request.Context(), p.UserID, c.Param("id")); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) StreamSessionEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sessionID := c.Param("id")
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, sessionID)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "session not found"})
		return
	}
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "streaming unsupported"})
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)

	sendView := func(cur *model.Session) error {
		view := h.buildSessionView(c.Request.Context(), p.UserID, cur)
		b, _ := json.Marshal(view)
		seq, _ := view["sequence"].(int64)
		_, wErr := fmt.Fprintf(c.Writer, "id: %s:%d\nevent: session-view\ndata: %s\n\n", h.instanceID, seq, b)
		if wErr == nil {
			flusher.Flush()
		}
		return wErr
	}
	if sendView(sess) != nil {
		return
	}

	subCh, unsub := h.sessions.SubscribeSessionUpdates(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-c.Request.Context().Done():
			return
		case scope := <-subCh:
			if scope != "session:"+sessionID && scope != "sessions" {
				continue
			}
			cur, gErr := h.sessions.GetSession(c.Request.Context(), p.UserID, sessionID)
			if gErr != nil {
				return
			}
			if sendView(cur) != nil {
				return
			}
		case <-ticker.C:
			if _, err := fmt.Fprint(c.Writer, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (h *WebCompatHandler) SubmitRequest(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		RequestID     string   `json:"requestId"`
		Input         string   `json:"input"`
		AttachmentIDs []string `json:"attachmentIds"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	run, dedup, err := h.sessions.StartRun(c.Request.Context(), p.UserID, c.Param("id"), service.StartRunInput{
		RequestID:     body.RequestID,
		Input:         body.Input,
		AttachmentIDs: body.AttachmentIDs,
		QueueIfBusy:   true,
	})
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	status := http.StatusAccepted
	if dedup {
		status = http.StatusOK
	}
	c.JSON(status, gin.H{"requestId": run.RequestID, "status": "accepted"})
}

func (h *WebCompatHandler) ManageQueue(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		RequestID       string `json:"requestId"`
		Action          string `json:"action"`
		Input           string `json:"input"`
		ExpectedInput   string `json:"expectedInput"`
		BeforeRequestID string `json:"beforeRequestId"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := h.sessions.ManageQueue(c.Request.Context(), p.UserID, c.Param("id"), body.RequestID, body.Action, body.Input, body.ExpectedInput, body.BeforeRequestID); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, _ := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) CancelSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		RequestID  string `json:"requestId"`
		QueuedOnly bool   `json:"queuedOnly"`
	}
	_ = c.ShouldBindJSON(&body)
	if body.RequestID != "" {
		if err := h.sessions.CancelQueued(c.Request.Context(), p.UserID, c.Param("id"), body.RequestID); err == nil {
			c.JSON(http.StatusOK, gin.H{"ok": true})
			return
		}
	}
	if !body.QueuedOnly {
		if active, err := h.sessions.GetActiveRun(c.Request.Context(), p.UserID, c.Param("id")); err == nil {
			_ = h.sessions.CancelRun(c.Request.Context(), p.UserID, active.ID)
		}
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) DecideApproval(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ApprovalID string `json:"approvalId"`
		Allow      bool   `json:"allow"`
		Scope      string `json:"scope"`
		Rule       string `json:"rule"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	active, err := h.sessions.GetActiveRun(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		c.JSON(http.StatusConflict, gin.H{"error": "no active run"})
		return
	}
	if err := h.sessions.DecideApprovalWithScope(c.Request.Context(), p.UserID, active.ID, body.ApprovalID, body.Allow, body.Scope, body.Rule); err != nil {
		c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) SetPermission(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Mode string `json:"mode"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, err := h.sessions.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{PermissionMode: &body.Mode})
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) SetInteractionMode(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Mode string `json:"mode"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, err := h.sessions.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{InteractionMode: &body.Mode})
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) SetReasoning(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Effort string `json:"effort"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, err := h.sessions.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{ReasoningEffort: &body.Effort})
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) SetModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ModelID    string `json:"modelId"`
		ProviderID string `json:"providerId"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, err := h.sessions.UpdateSession(c.Request.Context(), p.UserID, c.Param("id"), service.UpdateSessionInput{
		ModelID:    &body.ModelID,
		ProviderID: &body.ProviderID,
	})
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, h.buildSessionView(c.Request.Context(), p.UserID, sess))
}

func (h *WebCompatHandler) ForkSession(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		UpToUserMessageID string `json:"upToUserMessageId"`
		TurnCount         int    `json:"turnCount"`
		Title             string `json:"title"`
	}
	_ = c.ShouldBindJSON(&body)
	turnCount := body.TurnCount
	if targetID := strings.TrimSpace(body.UpToUserMessageID); targetID != "" {
		if msgs, err := h.sessions.ListMessages(c.Request.Context(), p.UserID, c.Param("id")); err == nil {
			seenTurns := 0
			for _, m := range msgs {
				if m.Role == "user" {
					seenTurns++
					if m.ID == targetID {
						turnCount = seenTurns
						break
					}
				}
			}
		}
	}
	fork, err := h.sessions.ForkSession(c.Request.Context(), p.UserID, c.Param("id"), turnCount, body.Title)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, h.buildSessionView(c.Request.Context(), p.UserID, fork))
}

func (h *WebCompatHandler) Checkpoints(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	t, _ := strconv.Atoi(c.Query("turnIndex"))
	res, err := h.sessions.GetCheckpoints(c.Request.Context(), p.UserID, c.Param("id"), t)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) Rewind(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		TurnIndex int    `json:"turnIndex"`
		Mode      string `json:"mode"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.sessions.RewindSession(c.Request.Context(), p.UserID, c.Param("id"), body.TurnIndex, body.Mode)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, _ := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	res["view"] = h.buildSessionView(c.Request.Context(), p.UserID, sess)
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) Export(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	content, ct, redacted, err := h.sessions.ExportSession(
		c.Request.Context(), p.UserID, c.Param("id"),
		c.DefaultQuery("format", "markdown"),
		c.DefaultQuery("includeTools", "true") != "false",
		c.DefaultQuery("includeToolOutputs", "true") != "false",
		c.DefaultQuery("redactSecrets", "true") != "false",
	)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.Header("X-Export-Redacted", strconv.Itoa(redacted))
	c.Data(http.StatusOK, ct, []byte(content))
}

func (h *WebCompatHandler) SessionGitSnapshot(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil || sess.WorkspaceID == nil {
		c.JSON(http.StatusOK, gin.H{"isGitRepo": false, "branch": "", "clean": true, "files": []any{}})
		return
	}
	snap, err := h.sessions.GetWorkspaceGitSnapshot(c.Request.Context(), p.UserID, *sess.WorkspaceID, "")
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"isGitRepo": false, "branch": "", "clean": true, "files": []any{}})
		return
	}
	c.JSON(http.StatusOK, snap)
}

func (h *WebCompatHandler) SessionGitAction(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil || sess.WorkspaceID == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "session has no workspace"})
		return
	}
	var body struct {
		Action string `json:"action"`
		Path   string `json:"path"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	snap, err := h.sessions.ApplyWorkspaceGitAction(c.Request.Context(), p.UserID, *sess.WorkspaceID, body.Action, body.Path, "")
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, snap)
}

func (h *WebCompatHandler) SessionFilesSearch(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil || sess.WorkspaceID == nil {
		c.JSON(http.StatusOK, gin.H{"files": []any{}, "truncated": false})
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	files, err := h.sessions.SearchWorkspaceFiles(c.Request.Context(), p.UserID, *sess.WorkspaceID, c.Query("q"), limit)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"files": []any{}, "truncated": false})
		return
	}
	c.JSON(http.StatusOK, gin.H{"files": files, "truncated": false})
}

func (h *WebCompatHandler) SessionFileRead(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	sess, err := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil || sess.WorkspaceID == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "workspace not bound"})
		return
	}
	f, err := h.sessions.ReadWorkspaceFile(c.Request.Context(), p.UserID, *sess.WorkspaceID, c.Query("path"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	if c.Query("mode") == "info" {
		c.JSON(http.StatusOK, gin.H{"path": f.Path, "size": f.Size, "mediaType": "text/plain"})
		return
	}
	c.Data(http.StatusOK, "text/plain; charset=utf-8", []byte(f.Content))
}

func (h *WebCompatHandler) SessionBrowserStatus(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"active": false, "connected": false, "cloudMode": true})
}

func (h *WebCompatHandler) SessionUpload(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	form, err := c.MultipartForm()
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "multipart form required"})
		return
	}
	var attachments []map[string]any
	for _, fhs := range form.File {
		for _, fh := range fhs {
			f, err := fh.Open()
			if err != nil {
				continue
			}
			data, _ := io.ReadAll(io.LimitReader(f, 20<<20))
			_ = f.Close()
			ct := fh.Header.Get("Content-Type")
			if ct == "" {
				ct = http.DetectContentType(data)
			}
			u, err := h.sessions.UploadFile(c.Request.Context(), p.UserID, c.Param("id"), fh.Filename, ct, data)
			if err == nil {
				attachments = append(attachments, map[string]any{
					"id":        u.ID,
					"name":      u.Name,
					"mediaType": u.MediaType,
					"size":      u.Size,
					"sha256":    u.SHA256,
					"url":       fmt.Sprintf("/api/sessions/%s/uploads/%s", c.Param("id"), u.ID),
				})
			}
		}
	}
	c.JSON(http.StatusCreated, gin.H{"attachments": attachments})
}

func (h *WebCompatHandler) SessionTracesList(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	list, err := h.sessions.ListTraces(c.Request.Context(), p.UserID, c.Param("id"), 30)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"items": []any{}, "health": gin.H{"persistence": "ready", "droppedEvents": 0}})
		return
	}
	items := make([]any, 0, len(list))
	for _, tr := range list {
		var sum any
		_ = json.Unmarshal([]byte(tr.SummaryJSON), &sum)
		items = append(items, sum)
	}
	c.JSON(http.StatusOK, gin.H{"items": items, "health": gin.H{"persistence": "ready", "droppedEvents": 0}})
}

func (h *WebCompatHandler) SessionTraceByReply(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	tr, err := h.sessions.FindTraceByReply(c.Request.Context(), p.UserID, c.Param("id"), c.Query("replyId"))
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"traceId": nil})
		return
	}
	c.JSON(http.StatusOK, gin.H{"traceId": tr.TraceID})
}

func (h *WebCompatHandler) SessionTraceGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	tr, err := h.sessions.GetTrace(c.Request.Context(), p.UserID, c.Param("id"), c.Param("traceId"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "trace not found"})
		return
	}
	var sum, body, spans any
	_ = json.Unmarshal([]byte(tr.SummaryJSON), &sum)
	_ = json.Unmarshal([]byte(tr.BodyJSON), &body)
	_ = json.Unmarshal([]byte(tr.SpansJSON), &spans)
	c.JSON(http.StatusOK, gin.H{"summary": sum, "body": body, "spans": spans, "revision": tr.Revision, "health": gin.H{"persistence": "ready", "droppedEvents": 0}})
}

// --- Settings / Skills / Personal / Teams / Voice direct JSON passthrough (no {data} wrapper) ---

func (h *WebCompatHandler) ProvidersGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.GetProviderCatalog(c.Request.Context(), p.UserID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) ProvidersSave(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var input service.SaveProviderInput
	if err := c.ShouldBindJSON(&input); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	cat, err := h.settings.SaveProvider(c.Request.Context(), p.UserID, input)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) ProvidersDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.DeleteProvider(c.Request.Context(), p.UserID, c.Param("providerId"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) ProvidersDiscover(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ProviderID string `json:"providerId"`
		BaseURL    string `json:"baseURL"`
		AuthKind   string `json:"authKind"`
		APIKey     string `json:"apiKey"`
		APIKeyEnv  string `json:"apiKeyEnv"`
	}
	_ = c.ShouldBindJSON(&body)
	models, err := h.settings.DiscoverModels(c.Request.Context(), p.UserID, body.ProviderID, struct {
		BaseURL   string `json:"baseURL"`
		AuthKind  string `json:"authKind,omitempty"`
		APIKey    string `json:"apiKey,omitempty"`
		APIKeyEnv string `json:"apiKeyEnv,omitempty"`
	}{BaseURL: body.BaseURL, AuthKind: body.AuthKind, APIKey: body.APIKey, APIKeyEnv: body.APIKeyEnv})
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"models": models})
}

func (h *WebCompatHandler) DefaultModelSet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ModelID    string `json:"modelId"`
		ProviderID string `json:"providerId"`
	}
	_ = c.ShouldBindJSON(&body)
	cat, err := h.settings.SetDefaultModel(c.Request.Context(), p.UserID, body.ModelID, body.ProviderID)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) OnboardingDismiss(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, _ := h.settings.DismissOnboarding(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) MemoryGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetMemorySettings(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) MemoryPatch(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	_ = c.ShouldBindJSON(&patch)
	v, _ := h.settings.UpdateMemorySettings(c.Request.Context(), p.UserID, patch)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) PermissionsGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetPermissionsView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"))
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) PermissionsAdd(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Bucket    string  `json:"bucket"`
		Rule      string  `json:"rule"`
		ProjectID *string `json:"projectId"`
	}
	_ = c.ShouldBindJSON(&body)
	v, err := h.settings.AddPermissionRule(c.Request.Context(), p.UserID, body.ProjectID, body.Bucket, body.Rule)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) PermissionsDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Bucket    string  `json:"bucket"`
		Rule      string  `json:"rule"`
		ProjectID *string `json:"projectId"`
	}
	_ = c.ShouldBindJSON(&body)
	v, err := h.settings.RemovePermissionRule(c.Request.Context(), p.UserID, body.ProjectID, body.Bucket, body.Rule)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) PermissionsSimulate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Tool            string  `json:"tool"`
		Target          string  `json:"target"`
		Mode            string  `json:"mode"`
		InteractionMode string  `json:"interactionMode"`
		ProjectID       *string `json:"projectId"`
	}
	_ = c.ShouldBindJSON(&body)
	res, _ := h.settings.SimulatePermission(c.Request.Context(), p.UserID, body.ProjectID, body.Tool, body.Target, body.Mode, body.InteractionMode)
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) HooksGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetHooksView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"))
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) InstructionsGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetInstructionsView(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) MCPGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetMCPView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"))
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) MCPTest(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ServerName string  `json:"serverName"`
		ProjectID  *string `json:"projectId"`
	}
	_ = c.ShouldBindJSON(&body)
	st, err := h.settings.TestMCPServer(c.Request.Context(), p.UserID, body.ProjectID, body.ServerName)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	var parsed any
	_ = json.Unmarshal(st, &parsed)
	c.JSON(http.StatusOK, gin.H{"status": parsed})
}

func (h *WebCompatHandler) SkillsList(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.ListSkillsView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"))
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) SkillsContent(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, err := h.settings.GetSkillContent(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"), c.Query("name"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "skill not found"})
		return
	}
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) SkillsSettingsPatch(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	_ = c.ShouldBindJSON(&patch)
	v, _ := h.settings.UpdateSkillsSettings(c.Request.Context(), p.UserID, patch)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) AlfiGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.personal.GetAlfiState(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) AlfiEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)
	send := func() error {
		v, _ := h.personal.GetAlfiState(c.Request.Context(), p.UserID)
		b, _ := json.Marshal(v)
		_, err := fmt.Fprintf(c.Writer, "data: %s\n\n", b)
		if err == nil {
			flusher.Flush()
		}
		return err
	}
	_ = send()
	subCh, unsub := h.personal.Subscribe(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-subCh:
			if send() != nil {
				return
			}
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func (h *WebCompatHandler) AlfiSendMessage(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Input     string `json:"input"`
		RequestID string `json:"requestId"`
		VoiceMode bool   `json:"voiceMode"`
	}
	_ = c.ShouldBindJSON(&body)
	reqID, err := h.personal.SendAlfiMessage(c.Request.Context(), p.UserID, body.Input, body.RequestID, body.VoiceMode)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"requestId": reqID, "status": "accepted"})
}

func (h *WebCompatHandler) ConnectorsList(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.personal.GetConnectorsView(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) SchedulesList(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.personal.ListSchedulesView(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) SchedulesEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)
	send := func() error {
		v, _ := h.personal.ListSchedulesView(c.Request.Context(), p.UserID)
		b, _ := json.Marshal(v)
		_, err := fmt.Fprintf(c.Writer, "data: %s\n\n", b)
		if err == nil {
			flusher.Flush()
		}
		return err
	}
	_ = send()
	subCh, unsub := h.personal.Subscribe(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-subCh:
			if send() != nil {
				return
			}
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func (h *WebCompatHandler) TeamsState(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.teams.GetTeamsState(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) TeamsEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)
	send := func() error {
		v, _ := h.teams.GetTeamsState(c.Request.Context(), p.UserID)
		b, _ := json.Marshal(v)
		_, err := fmt.Fprintf(c.Writer, "data: %s\n\n", b)
		if err == nil {
			flusher.Flush()
		}
		return err
	}
	_ = send()
	subCh, unsub := h.teams.Subscribe(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-subCh:
			if send() != nil {
				return
			}
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func (h *WebCompatHandler) TeamsRoomGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, err := h.teams.GetRoomView(c.Request.Context(), p.UserID, c.Param("roomId"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "room not found"})
		return
	}
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) TeamsRoomEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	roomID := c.Param("roomId")
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)
	send := func() error {
		v, err := h.teams.GetRoomView(c.Request.Context(), p.UserID, roomID)
		if err != nil {
			return err
		}
		b, _ := json.Marshal(v)
		_, err = fmt.Fprintf(c.Writer, "data: %s\n\n", b)
		if err == nil {
			flusher.Flush()
		}
		return err
	}
	if send() != nil {
		return
	}
	subCh, unsub := h.teams.Subscribe(p.UserID)
	defer unsub()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-subCh:
			if send() != nil {
				return
			}
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func (h *WebCompatHandler) VoiceState(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.settings.GetVoiceState(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) VoiceEvents(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		return
	}
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)
	v, _ := h.settings.GetVoiceState(c.Request.Context(), p.UserID)
	b, _ := json.Marshal(v)
	_, _ = fmt.Fprintf(c.Writer, "data: %s\n\n", b)
	flusher.Flush()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}
