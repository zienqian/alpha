package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
)

// ParityHandler serves all Cloud v1 endpoints for Providers, Governance, Skills, Memory, Voice, Personal/Alfi, and Agent Teams.
type ParityHandler struct {
	settings service.SettingsService
	personal service.PersonalService
	teams    service.TeamsService
}

func NewParityHandler(settings service.SettingsService, personal service.PersonalService, teams service.TeamsService) *ParityHandler {
	return &ParityHandler{
		settings: settings,
		personal: personal,
		teams:    teams,
	}
}

func optionalQueryPtr(c *gin.Context, key string) *string {
	v := strings.TrimSpace(c.Query(key))
	if v == "" {
		return nil
	}
	return &v
}

// --- Providers ---

func (h *ParityHandler) GetProviders(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.GetProviderCatalog(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cat)
}

func (h *ParityHandler) SaveProvider(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var input service.SaveProviderInput
	if err := c.ShouldBindJSON(&input); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	cat, err := h.settings.SaveProvider(c.Request.Context(), p.UserID, input)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, cat)
}

func (h *ParityHandler) DeleteProvider(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.DeleteProvider(c.Request.Context(), p.UserID, c.Param("provider_id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "provider not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cat)
}

func (h *ParityHandler) AddProviderModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var m service.ProviderModelSummary
	if err := c.ShouldBindJSON(&m); err != nil || m.ID == "" {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "model id is required")
		return
	}
	cat, err := h.settings.AddProviderModel(c.Request.Context(), p.UserID, c.Param("provider_id"), m)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, cat)
}

func (h *ParityHandler) RemoveProviderModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.RemoveProviderModel(c.Request.Context(), p.UserID, c.Param("provider_id"), c.Param("model_id"))
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, cat)
}

func (h *ParityHandler) DiscoverModels(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ProviderID string `json:"providerId"`
		BaseURL    string `json:"baseURL"`
		AuthKind   string `json:"authKind"`
		APIKey     string `json:"apiKey"`
		APIKeyEnv  string `json:"apiKeyEnv"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	models, err := h.settings.DiscoverModels(c.Request.Context(), p.UserID, body.ProviderID, brainclient.DiscoverModelsRequest{
		BaseURL: body.BaseURL, AuthKind: body.AuthKind, APIKey: body.APIKey, APIKeyEnv: body.APIKeyEnv,
	})
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"models": models})
}

func (h *ParityHandler) SetDefaultModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ModelID    string `json:"modelId"`
		ProviderID string `json:"providerId"`
	}
	if err := c.ShouldBindJSON(&body); err != nil || body.ModelID == "" {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "modelId is required")
		return
	}
	cat, err := h.settings.SetDefaultModel(c.Request.Context(), p.UserID, body.ModelID, body.ProviderID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cat)
}

func (h *ParityHandler) DismissOnboarding(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.DismissOnboarding(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cat)
}

// --- Governance ---

func (h *ParityHandler) GetPermissions(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.GetPermissionsView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) AddPermissionRule(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Bucket      string  `json:"bucket" binding:"required"`
		Rule        string  `json:"rule" binding:"required"`
		WorkspaceID *string `json:"workspace_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	view, err := h.settings.AddPermissionRule(c.Request.Context(), p.UserID, body.WorkspaceID, body.Bucket, body.Rule)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) RemovePermissionRule(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Bucket      string  `json:"bucket" binding:"required"`
		Rule        string  `json:"rule" binding:"required"`
		WorkspaceID *string `json:"workspace_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	view, err := h.settings.RemovePermissionRule(c.Request.Context(), p.UserID, body.WorkspaceID, body.Bucket, body.Rule)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) SimulatePermission(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Tool            string  `json:"tool" binding:"required"`
		Target          string  `json:"target"`
		Mode            string  `json:"mode"`
		InteractionMode string  `json:"interactionMode"`
		WorkspaceID     *string `json:"workspace_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	res, err := h.settings.SimulatePermission(c.Request.Context(), p.UserID, body.WorkspaceID, body.Tool, body.Target, body.Mode, body.InteractionMode)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) GetHooks(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.GetHooksView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) CreateHook(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var hook model.LifecycleHook
	if err := c.ShouldBindJSON(&hook); err != nil || hook.Event == "" || hook.Command == "" {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, "event and command are required")
		return
	}
	hook.Enabled = true
	created, err := h.settings.CreateHook(c.Request.Context(), p.UserID, &hook)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondCreated(c, created)
}

func (h *ParityHandler) DeleteHook(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.settings.DeleteHook(c.Request.Context(), p.UserID, c.Param("id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "hook not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"deleted": true})
}

func (h *ParityHandler) GetInstructions(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.GetInstructionsView(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) UpdateInstructions(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Content string `json:"content"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	view, err := h.settings.UpdateGlobalInstructions(c.Request.Context(), p.UserID, body.Content)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) GetMCP(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.GetMCPView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) UpsertMCP(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Name        string            `json:"name" binding:"required"`
		Transport   string            `json:"transport"`
		URL         string            `json:"url"`
		Command     string            `json:"command"`
		Args        []string          `json:"args"`
		Headers     map[string]string `json:"headers"`
		Env         map[string]string `json:"env"`
		Enabled     *bool             `json:"enabled"`
		WorkspaceID *string           `json:"workspace_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	argsB, _ := json.Marshal(body.Args)
	hdrB, _ := json.Marshal(body.Headers)
	envB, _ := json.Marshal(body.Env)
	srv, err := h.settings.UpsertMCPServer(c.Request.Context(), p.UserID, &model.MCPServer{
		WorkspaceID: body.WorkspaceID,
		Name:        body.Name,
		Transport:   body.Transport,
		URL:         body.URL,
		Command:     body.Command,
		ArgsJSON:    string(argsB),
		HeadersJSON: string(hdrB),
		EnvJSON:     string(envB),
		Enabled:     enabled,
	})
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, srv)
}

func (h *ParityHandler) DeleteMCP(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.settings.DeleteMCPServer(c.Request.Context(), p.UserID, c.Param("id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "mcp server not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"deleted": true})
}

func (h *ParityHandler) TestMCP(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ServerName  string  `json:"serverName" binding:"required"`
		WorkspaceID *string `json:"workspace_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	st, err := h.settings.TestMCPServer(c.Request.Context(), p.UserID, body.WorkspaceID, body.ServerName)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	var parsed any
	_ = json.Unmarshal(st, &parsed)
	respondOK(c, gin.H{"status": parsed})
}

// --- Skills ---

func (h *ParityHandler) ListSkills(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.ListSkillsView(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) GetSkillContent(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.settings.GetSkillContent(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"), c.Query("name"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "skill not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) UpdateSkillsSettings(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	if err := c.ShouldBindJSON(&patch); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	res, err := h.settings.UpdateSkillsSettings(c.Request.Context(), p.UserID, patch)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) InstallSkill(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	wsID := optionalQueryPtr(c, "workspace_id")
	ct := c.GetHeader("Content-Type")
	if strings.Contains(ct, "application/zip") || strings.Contains(ct, "application/octet-stream") {
		raw, err := io.ReadAll(io.LimitReader(c.Request.Body, 10<<20))
		if err != nil {
			respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
			return
		}
		names, err := h.settings.InstallSkillFromZip(c.Request.Context(), p.UserID, wsID, raw)
		if err != nil {
			respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
			return
		}
		respondCreated(c, gin.H{"installed": names, "directory": "user-cloud"})
		return
	}
	var body struct {
		URL     string            `json:"url"`
		Name    string            `json:"name"`
		Content string            `json:"content"`
		Files   map[string]string `json:"files"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	if body.URL != "" {
		names, err := h.settings.InstallSkillFromURL(c.Request.Context(), p.UserID, wsID, body.URL)
		if err != nil {
			respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
			return
		}
		respondCreated(c, gin.H{"installed": names, "directory": "user-cloud"})
		return
	}
	sk, err := h.settings.InstallSkillFromContent(c.Request.Context(), p.UserID, wsID, body.Name, body.Content, body.Files)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, gin.H{"installed": []string{sk.Name}, "directory": "user-cloud"})
}

func (h *ParityHandler) DeleteSkill(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	name := c.Query("name")
	if name == "" {
		name = c.Param("name")
	}
	if err := h.settings.DeleteSkill(c.Request.Context(), p.UserID, optionalQueryPtr(c, "workspace_id"), name); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "skill not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"removed": name})
}

// --- Memory ---

func (h *ParityHandler) GetMemorySettings(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.settings.GetMemorySettings(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) UpdateMemorySettings(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	if err := c.ShouldBindJSON(&patch); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	view, err := h.settings.UpdateMemorySettings(c.Request.Context(), p.UserID, patch)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) ListMemoryEntries(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	q := strings.TrimSpace(c.Query("q"))
	scopeType := c.Query("scope_type")
	scopeID := c.Query("scope_id")
	var list []model.MemoryEntry
	var err error
	if q != "" {
		list, err = h.settings.SearchMemoryEntries(c.Request.Context(), p.UserID, scopeType, scopeID, q)
	} else {
		list, err = h.settings.ListMemoryEntries(c.Request.Context(), p.UserID, scopeType, scopeID, c.Query("status"))
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"items": list})
}

func (h *ParityHandler) Remember(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ScopeType string `json:"scope_type"`
		ScopeID   string `json:"scope_id"`
		Content   string `json:"content" binding:"required"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	entry, err := h.settings.Remember(c.Request.Context(), p.UserID, body.ScopeType, body.ScopeID, body.Content, true)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, entry)
}

func (h *ParityHandler) DeleteMemoryEntry(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	scopeType := c.DefaultQuery("scope_type", "user")
	scopeID := c.DefaultQuery("scope_id", "default")
	if err := h.settings.DeleteMemoryEntry(c.Request.Context(), p.UserID, scopeType, scopeID, c.Param("slug")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "memory entry not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"deleted": true})
}

func (h *ParityHandler) RunMemoryDream(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	entries, err := h.settings.RunMemoryDream(c.Request.Context(), p.UserID, c.DefaultQuery("scope_type", "user"), c.DefaultQuery("scope_id", "default"))
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"consolidated": entries})
}

// --- Personal / Alfi / Connectors / Schedules ---

func (h *ParityHandler) GetAlfi(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	st, err := h.personal.GetAlfiState(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, st)
}

func (h *ParityHandler) SendAlfiMessage(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Input     string `json:"input" binding:"required"`
		RequestID string `json:"requestId"`
		VoiceMode bool   `json:"voiceMode"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	reqID, err := h.personal.SendAlfiMessage(c.Request.Context(), p.UserID, body.Input, body.RequestID, body.VoiceMode)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"data": gin.H{"requestId": reqID, "status": "accepted"}, "request_id": middleware.GetRequestID(c)})
}

func (h *ParityHandler) ConfirmAlfi(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		TaskID    string `json:"taskId" binding:"required"`
		ConfirmID string `json:"confirmId"`
		Choice    string `json:"choice" binding:"required"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	st, err := h.personal.ConfirmAlfiTask(c.Request.Context(), p.UserID, body.TaskID, body.ConfirmID, body.Choice)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, st)
}

func (h *ParityHandler) CancelAlfi(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	_ = h.personal.CancelAlfi(c.Request.Context(), p.UserID)
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) ListConnectors(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.GetConnectorsView(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) CreateConnector(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	conn, err := h.personal.CreateConnector(c.Request.Context(), p.UserID, body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, gin.H{"connector": conn})
}

func (h *ParityHandler) UpdateConnector(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	conn, err := h.personal.UpdateConnector(c.Request.Context(), p.UserID, c.Param("id"), body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"connector": conn})
}

func (h *ParityHandler) DeleteConnector(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.personal.DeleteConnector(c.Request.Context(), p.UserID, c.Param("id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "connector not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) TestConnector(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.TestConnector(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) ListSchedules(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.ListSchedulesView(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) CreateSchedule(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	sc, err := h.personal.CreateSchedule(c.Request.Context(), p.UserID, body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, gin.H{"schedule": sc})
}

func (h *ParityHandler) UpdateSchedule(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	sc, err := h.personal.UpdateSchedule(c.Request.Context(), p.UserID, c.Param("id"), body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"schedule": sc})
}

func (h *ParityHandler) DeleteSchedule(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.personal.DeleteSchedule(c.Request.Context(), p.UserID, c.Param("id")); errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "schedule not found")
		return
	} else if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) RunScheduleNow(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.RunScheduleNow(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"data": res, "request_id": middleware.GetRequestID(c)})
}

// --- Agent Teams ---

func (h *ParityHandler) GetTeamsState(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	st, err := h.teams.GetTeamsState(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, st)
}

func (h *ParityHandler) GetTeamAutonomy(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cfg, err := h.teams.GetAutonomyConfig(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cfg)
}

func (h *ParityHandler) UpdateTeamAutonomy(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	if err := c.ShouldBindJSON(&patch); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	cfg, err := h.teams.UpdateAutonomyConfig(c.Request.Context(), p.UserID, patch)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, cfg)
}

func (h *ParityHandler) RunTeamPatrol(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ProjectID  string `json:"projectId"`
		Force      bool   `json:"force"`
		PreferIdea bool   `json:"preferIdea"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.teams.RunAutonomyPatrol(c.Request.Context(), p.UserID, body.ProjectID, body.Force, body.PreferIdea)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, res)
}

func (h *ParityHandler) CreateTeamChannel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	room, err := h.teams.CreateChannel(c.Request.Context(), p.UserID, body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, gin.H{"room": room})
}

func (h *ParityHandler) GetTeamRoom(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	view, err := h.teams.GetRoomView(c.Request.Context(), p.UserID, c.Param("room_id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "room not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, view)
}

func (h *ParityHandler) PostTeamMessage(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Content          string `json:"content" binding:"required"`
		ReplyToMessageID string `json:"replyToMessageId"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	res, err := h.teams.PostRoomMessage(c.Request.Context(), p.UserID, c.Param("room_id"), body.Content, body.ReplyToMessageID)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"data": res, "request_id": middleware.GetRequestID(c)})
}

func (h *ParityHandler) SettleTeamChannel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Outcome string `json:"outcome"`
		Reason  string `json:"reason"`
	}
	_ = c.ShouldBindJSON(&body)
	if err := h.teams.SettleChannel(c.Request.Context(), p.UserID, c.Param("room_id"), body.Outcome, body.Reason); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) CancelTeamChannel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.teams.CancelChannel(c.Request.Context(), p.UserID, c.Param("room_id")); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) ResumeTeamChannel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Directive string `json:"directive"`
	}
	_ = c.ShouldBindJSON(&body)
	if err := h.teams.ResumeChannel(c.Request.Context(), p.UserID, c.Param("room_id"), body.Directive); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"data": gin.H{"ok": true}, "request_id": middleware.GetRequestID(c)})
}

func (h *ParityHandler) DeleteTeamChannel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.teams.DeleteChannel(c.Request.Context(), p.UserID, c.Param("room_id")); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondOK(c, gin.H{"ok": true})
}

func (h *ParityHandler) GetEmployeeProfile(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	prof, err := h.teams.GetEmployeeProfile(c.Request.Context(), p.UserID, c.Param("emp_id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "employee not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, prof)
}

func (h *ParityHandler) HireEmployee(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	emp, err := h.teams.HireEmployee(c.Request.Context(), p.UserID, body)
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	respondCreated(c, emp)
}

// --- Voice ---

func (h *ParityHandler) GetVoiceState(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	st, err := h.settings.GetVoiceState(c.Request.Context(), p.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, st)
}

func (h *ParityHandler) UpdateVoiceSettings(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	if err := c.ShouldBindJSON(&patch); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	st, err := h.settings.UpdateVoiceSettings(c.Request.Context(), p.UserID, patch)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, err.Error())
		return
	}
	respondOK(c, st)
}

func (h *ParityHandler) SynthesizeTTS(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Text      string  `json:"text"`
		SpeakerID string  `json:"speakerId"`
		Speed     float64 `json:"speed"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	if strings.TrimSpace(body.Text) == "" {
		c.Status(http.StatusNoContent)
		return
	}
	audio, ct, err := h.settings.SynthesizeSpeech(c.Request.Context(), p.UserID, body.Text, body.SpeakerID, body.Speed)
	if err != nil {
		respondError(c, http.StatusBadGateway, "TTS_UNAVAILABLE", err.Error())
		return
	}
	if ct == "" {
		ct = "audio/wav"
	}
	c.Data(http.StatusOK, ct, audio)
}

func (h *ParityHandler) TranscribeASR(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	raw, err := io.ReadAll(io.LimitReader(c.Request.Body, 16<<20))
	if err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}
	text, err := h.settings.TranscribeSpeech(c.Request.Context(), p.UserID, raw, c.GetHeader("Content-Type"))
	if err != nil {
		respondError(c, http.StatusBadGateway, "ASR_UNAVAILABLE", err.Error())
		return
	}
	respondOK(c, gin.H{"text": text})
}
