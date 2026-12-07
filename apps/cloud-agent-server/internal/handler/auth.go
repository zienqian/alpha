package handler

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/service"
)

type AuthHandler struct {
	svc service.AuthService
}

func NewAuthHandler(svc service.AuthService) *AuthHandler {
	return &AuthHandler{svc: svc}
}

type registerRequest struct {
	Email       string `json:"email" binding:"required,email,max=255"`
	Password    string `json:"password" binding:"required,min=8,max=128"`
	DisplayName string `json:"display_name" binding:"max=128"`
}

type loginRequest struct {
	Email    string `json:"email" binding:"required,email,max=255"`
	Password string `json:"password" binding:"required,min=1,max=128"`
}

type createAPIKeyRequest struct {
	Name      string     `json:"name" binding:"required,min=1,max=128"`
	ExpiresAt *time.Time `json:"expires_at"`
}

func (h *AuthHandler) Register(c *gin.Context) {
	var req registerRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.Register(c.Request.Context(), service.RegisterInput{
		Email:       req.Email,
		Password:    req.Password,
		DisplayName: req.DisplayName,
	})
	if errors.Is(err, repository.ErrConflict) {
		respondError(c, http.StatusConflict, CodeConflict, "email already registered")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to register user")
		return
	}

	respondCreated(c, res)
}

func (h *AuthHandler) Login(c *gin.Context) {
	var req loginRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.Login(c.Request.Context(), service.LoginInput{
		Email:    req.Email,
		Password: req.Password,
	})
	if errors.Is(err, service.ErrInvalidCredentials) {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "invalid email or password")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to authenticate user")
		return
	}

	respondOK(c, res)
}

func (h *AuthHandler) Me(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	user, err := h.svc.GetUserByID(c.Request.Context(), principal.UserID)
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "user not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to load user profile")
		return
	}

	respondOK(c, gin.H{
		"user":        user,
		"auth_method": principal.AuthMethod,
	})
}

func (h *AuthHandler) CreateAPIKey(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	var req createAPIKeyRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, CodeInvalidArgument, err.Error())
		return
	}

	res, err := h.svc.CreateAPIKey(c.Request.Context(), principal.UserID, service.CreateAPIKeyInput{
		Name:      req.Name,
		ExpiresAt: req.ExpiresAt,
	})
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to create api key")
		return
	}

	respondCreated(c, res)
}

func (h *AuthHandler) ListAPIKeys(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	keys, err := h.svc.ListAPIKeys(c.Request.Context(), principal.UserID)
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to list api keys")
		return
	}

	respondOK(c, gin.H{"items": keys})
}

func (h *AuthHandler) RevokeAPIKey(c *gin.Context) {
	principal, ok := middleware.GetPrincipal(c)
	if !ok {
		respondError(c, http.StatusUnauthorized, CodeUnauthorized, "unauthenticated")
		return
	}

	err := h.svc.RevokeAPIKey(c.Request.Context(), principal.UserID, c.Param("id"))
	if errors.Is(err, repository.ErrNotFound) {
		respondError(c, http.StatusNotFound, CodeNotFound, "api key not found")
		return
	}
	if err != nil {
		respondError(c, http.StatusInternalServerError, CodeInternalError, "failed to revoke api key")
		return
	}

	c.Status(http.StatusNoContent)
}
