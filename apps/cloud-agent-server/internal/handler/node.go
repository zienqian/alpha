package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
	"cloud-agent-server/pkg/handsproto"
)

type NodeHandler struct {
	svc service.NodeService
}

func NewNodeHandler(svc service.NodeService) *NodeHandler {
	return &NodeHandler{svc: svc}
}

type startPairingRequest struct {
	Hostname   string                             `json:"hostname" binding:"required,min=1,max=255"`
	OS         string                             `json:"os" binding:"required,min=1,max=32"`
	Arch       string                             `json:"arch" binding:"required,min=1,max=32"`
	Workspaces []handsproto.WorkspaceAnnouncement `json:"workspaces"`
}

type approvePairingRequest struct {
	UserCode string `json:"user_code" binding:"required,min=4,max=16"`
	NodeName string `json:"node_name" binding:"max=128"`
}

type pollPairingRequest struct {
	DeviceCode string `json:"device_code" binding:"required,min=16,max=128"`
}

type updateWorkspaceRequest struct {
	PermissionMode model.PermissionMode `json:"permission_mode" binding:"required,oneof=ask auto full"`
}

func (h *NodeHandler) StartPairing(c *gin.Context) {
	var req startPairingRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.StartPairing(c.Request.Context(), service.StartPairingInput{
		Hostname:   req.Hostname,
		OS:         req.OS,
		Arch:       req.Arch,
		Workspaces: req.Workspaces,
	})
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to start pairing")
		return
	}

	respondCreated(c, res)
}

func (h *NodeHandler) ApprovePairing(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req approvePairingRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.ApprovePairing(c.Request.Context(), principal.UserID, service.ApprovePairingInput{
		UserCode: req.UserCode,
		NodeName: req.NodeName,
	})
	switch {
	case errors.Is(err, repository.ErrNotFound):
		respondError(c, http.StatusNotFound, CodeNotFound, "pairing code not found")
		return
	case errors.Is(err, service.ErrPairingExpired):
		respondError(c, http.StatusGone, "PAIRING_EXPIRED", "pairing code expired")
		return
	case errors.Is(err, service.ErrPairingConsumed):
		respondError(c, http.StatusConflict, CodeConflict, "pairing code already used")
		return
	case err != nil:
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to approve pairing")
		return
	}

	respondOK(c, res)
}

func (h *NodeHandler) PollPairing(c *gin.Context) {
	var req pollPairingRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.PollPairing(c.Request.Context(), req.DeviceCode)
	switch {
	case errors.Is(err, repository.ErrNotFound):
		respondError(c, http.StatusNotFound, CodeNotFound, "pairing session not found")
		return
	case errors.Is(err, service.ErrPairingConsumed):
		respondError(c, http.StatusGone, "PAIRING_CONSUMED", "pairing session already consumed")
		return
	case err != nil:
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to poll pairing")
		return
	}

	respondOK(c, res)
}

func (h *NodeHandler) ListNodes(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	items, err := h.svc.ListNodes(c.Request.Context(), principal.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to list nodes")
		return
	}

	respondOK(c, gin.H{"items": items})
}

func (h *NodeHandler) RevokeNode(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	err := h.svc.RevokeNode(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "node not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to revoke node")
		return
	}

	c.Status(http.StatusNoContent)
}

func (h *NodeHandler) UpdateWorkspace(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req updateWorkspaceRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	ws, err := h.svc.UpdateWorkspacePermission(c.Request.Context(), principal.UserID, c.Param("id"), req.PermissionMode)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "workspace not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to update workspace")
		return
	}

	respondOK(c, ws)
}
