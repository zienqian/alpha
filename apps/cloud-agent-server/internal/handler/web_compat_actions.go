package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/service"
)

func (h *WebCompatHandler) ProviderAddModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var m service.ProviderModelSummary
	if err := c.ShouldBindJSON(&m); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	cat, err := h.settings.AddProviderModel(c.Request.Context(), p.UserID, c.Param("providerId"), m)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, cat)
}

func (h *WebCompatHandler) ProviderRemoveModel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	cat, err := h.settings.RemoveProviderModel(c.Request.Context(), p.UserID, c.Param("providerId"), c.Param("modelId"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, cat)
}

func (h *WebCompatHandler) SkillsInstall(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	wsID := optionalQueryPtr(c, "projectId")
	if strings.Contains(c.GetHeader("Content-Type"), "application/zip") || strings.Contains(c.GetHeader("Content-Type"), "application/octet-stream") {
		raw, _ := io.ReadAll(io.LimitReader(c.Request.Body, 10<<20))
		names, err := h.settings.InstallSkillFromZip(c.Request.Context(), p.UserID, wsID, raw)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusCreated, gin.H{"installed": names, "directory": "user-cloud", "requiresNewSession": false})
		return
	}
	var body struct {
		URL     string `json:"url"`
		Name    string `json:"name"`
		Content string `json:"content"`
	}
	_ = c.ShouldBindJSON(&body)
	if body.URL != "" {
		names, err := h.settings.InstallSkillFromURL(c.Request.Context(), p.UserID, wsID, body.URL)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusCreated, gin.H{"installed": names, "directory": "user-cloud", "requiresNewSession": false})
		return
	}
	sk, err := h.settings.InstallSkillFromContent(c.Request.Context(), p.UserID, wsID, body.Name, body.Content, nil)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"installed": []string{sk.Name}, "directory": "user-cloud", "requiresNewSession": false})
}

func (h *WebCompatHandler) SkillsDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	name := c.Query("name")
	if err := h.settings.DeleteSkill(c.Request.Context(), p.UserID, optionalQueryPtr(c, "projectId"), name); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"removed": name, "directory": "user-cloud", "requiresNewSession": false})
}

func (h *WebCompatHandler) WorktreeGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.sessions.GetSessionWorktreeStatus(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) WorktreeMerge(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		CommitMessage string `json:"commitMessage"`
		Cleanup       bool   `json:"cleanup"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.sessions.MergeSessionWorktree(c.Request.Context(), p.UserID, c.Param("id"), body.CommitMessage, body.Cleanup)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, _ := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	res["view"] = h.buildSessionView(c.Request.Context(), p.UserID, sess)
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) WorktreeCleanup(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		DeleteBranch bool `json:"deleteBranch"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.sessions.CleanupSessionWorktree(c.Request.Context(), p.UserID, c.Param("id"), body.DeleteBranch)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	sess, _ := h.sessions.GetSession(c.Request.Context(), p.UserID, c.Param("id"))
	res["view"] = h.buildSessionView(c.Request.Context(), p.UserID, sess)
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) AlfiConfirm(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		TaskID    string `json:"taskId"`
		ConfirmID string `json:"confirmId"`
		Choice    string `json:"choice"`
	}
	_ = c.ShouldBindJSON(&body)
	st, err := h.personal.ConfirmAlfiTask(c.Request.Context(), p.UserID, body.TaskID, body.ConfirmID, body.Choice)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, st)
}

func (h *WebCompatHandler) AlfiCancel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	_ = h.personal.CancelAlfi(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) ConnectorCreate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	_ = c.ShouldBindJSON(&body)
	conn, err := h.personal.CreateConnector(c.Request.Context(), p.UserID, body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"connector": conn})
}

func (h *WebCompatHandler) ConnectorUpdate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	_ = c.ShouldBindJSON(&body)
	conn, err := h.personal.UpdateConnector(c.Request.Context(), p.UserID, c.Param("id"), body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"connector": conn})
}

func (h *WebCompatHandler) ConnectorDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.personal.DeleteConnector(c.Request.Context(), p.UserID, c.Param("id")); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) ConnectorTest(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.TestConnector(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, res)
}

func (h *WebCompatHandler) ScheduleCreate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	_ = c.ShouldBindJSON(&body)
	sc, err := h.personal.CreateSchedule(c.Request.Context(), p.UserID, body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"schedule": sc})
}

func (h *WebCompatHandler) ScheduleUpdate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	_ = c.ShouldBindJSON(&body)
	sc, err := h.personal.UpdateSchedule(c.Request.Context(), p.UserID, c.Param("id"), body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"schedule": sc})
}

func (h *WebCompatHandler) ScheduleDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	if err := h.personal.DeleteSchedule(c.Request.Context(), p.UserID, c.Param("id")); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) ScheduleRunNow(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	res, err := h.personal.RunScheduleNow(c.Request.Context(), p.UserID, c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusAccepted, res)
}

func (h *WebCompatHandler) TeamsChannelCreate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body map[string]any
	_ = c.ShouldBindJSON(&body)
	room, err := h.teams.CreateChannel(c.Request.Context(), p.UserID, body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"room": room})
}

func (h *WebCompatHandler) TeamsRoomMessage(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Content          string `json:"content"`
		ReplyToMessageID string `json:"replyToMessageId"`
	}
	_ = c.ShouldBindJSON(&body)
	res, err := h.teams.PostRoomMessage(c.Request.Context(), p.UserID, c.Param("roomId"), body.Content, body.ReplyToMessageID)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusAccepted, res)
}

func (h *WebCompatHandler) TeamsChannelCancel(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	_ = h.teams.CancelChannel(c.Request.Context(), p.UserID, c.Param("roomId"))
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) TeamsChannelResume(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Directive string `json:"directive"`
	}
	_ = c.ShouldBindJSON(&body)
	_ = h.teams.ResumeChannel(c.Request.Context(), p.UserID, c.Param("roomId"), body.Directive)
	c.JSON(http.StatusAccepted, gin.H{"ok": true})
}

func (h *WebCompatHandler) TeamsChannelRecover(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	_ = h.teams.RecoverChannel(c.Request.Context(), p.UserID, c.Param("roomId"))
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) TeamsChannelSettle(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Outcome string `json:"outcome"`
		Reason  string `json:"reason"`
	}
	_ = c.ShouldBindJSON(&body)
	_ = h.teams.SettleChannel(c.Request.Context(), p.UserID, c.Param("roomId"), body.Outcome, body.Reason)
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) TeamsChannelDelete(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	_ = h.teams.DeleteChannel(c.Request.Context(), p.UserID, c.Param("roomId"))
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (h *WebCompatHandler) TeamsEmployeeProfile(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	prof, err := h.teams.GetEmployeeProfile(c.Request.Context(), p.UserID, c.Param("empId"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "employee not found"})
		return
	}
	c.JSON(http.StatusOK, prof)
}

func (h *WebCompatHandler) TeamsAutonomyGet(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	v, _ := h.teams.GetAutonomyConfig(c.Request.Context(), p.UserID)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) TeamsAutonomyPatch(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	_ = c.ShouldBindJSON(&patch)
	v, _ := h.teams.UpdateAutonomyConfig(c.Request.Context(), p.UserID, patch)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) TeamsAutonomyPatrol(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		ProjectID  string `json:"projectId"`
		Force      bool   `json:"force"`
		PreferIdea bool   `json:"preferIdea"`
	}
	_ = c.ShouldBindJSON(&body)
	v, err := h.teams.RunAutonomyPatrol(c.Request.Context(), p.UserID, body.ProjectID, body.Force, body.PreferIdea)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) VoiceSettingsUpdate(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var patch map[string]any
	_ = c.ShouldBindJSON(&patch)
	v, _ := h.settings.UpdateVoiceSettings(c.Request.Context(), p.UserID, patch)
	c.JSON(http.StatusOK, v)
}

func (h *WebCompatHandler) VoiceTTS(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	var body struct {
		Text      string  `json:"text"`
		SpeakerID string  `json:"speakerId"`
		Speed     float64 `json:"speed"`
	}
	_ = c.ShouldBindJSON(&body)
	if strings.TrimSpace(body.Text) == "" {
		c.Status(http.StatusNoContent)
		return
	}
	audio, ct, err := h.settings.SynthesizeSpeech(c.Request.Context(), p.UserID, body.Text, body.SpeakerID, body.Speed)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	if ct == "" {
		ct = "audio/wav"
	}
	c.Data(http.StatusOK, ct, audio)
}

func (h *WebCompatHandler) VoiceASR(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	raw, _ := io.ReadAll(io.LimitReader(c.Request.Body, 16<<20))
	text, err := h.settings.TranscribeSpeech(c.Request.Context(), p.UserID, raw, c.GetHeader("Content-Type"))
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"text": text})
}

func (h *WebCompatHandler) TraceExport(c *gin.Context) {
	p, _ := middleware.GetPrincipal(c)
	tr, err := h.sessions.GetTrace(c.Request.Context(), p.UserID, c.Param("id"), c.Param("traceId"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "trace not found"})
		return
	}
	c.Header("Content-Disposition", "attachment; filename=trace-"+tr.TraceID+".json")
	if json.Valid([]byte(tr.BodyJSON)) {
		c.Data(http.StatusOK, "application/json", []byte(tr.BodyJSON))
		return
	}
	c.JSON(http.StatusOK, tr)
}
