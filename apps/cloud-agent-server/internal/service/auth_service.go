package service

import (
	"context"
	"errors"
	"strings"
	"time"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

var (
	ErrInvalidCredentials = errors.New("invalid email or password")
	ErrUnauthorized       = errors.New("unauthorized")
)

type RegisterInput struct {
	Email       string
	Password    string
	DisplayName string
}

type LoginInput struct {
	Email    string
	Password string
}

type AuthTokenResult struct {
	User        *model.User `json:"user"`
	AccessToken string      `json:"access_token"`
	TokenType   string      `json:"token_type"`
	ExpiresAt   time.Time   `json:"expires_at"`
}

type CreateAPIKeyInput struct {
	Name      string
	ExpiresAt *time.Time
}

type CreatedAPIKeyResult struct {
	APIKey *model.APIKey `json:"api_key"`
	Key    string        `json:"key"` // Returned once at creation time.
}

type AuthService interface {
	Register(ctx context.Context, input RegisterInput) (*AuthTokenResult, error)
	Login(ctx context.Context, input LoginInput) (*AuthTokenResult, error)
	GetUserByID(ctx context.Context, userID string) (*model.User, error)
	AuthenticateAPIKey(ctx context.Context, rawKey string) (*model.User, error)
	CreateAPIKey(ctx context.Context, userID string, input CreateAPIKeyInput) (*CreatedAPIKeyResult, error)
	ListAPIKeys(ctx context.Context, userID string) ([]model.APIKey, error)
	RevokeAPIKey(ctx context.Context, userID, keyID string) error
}

type authService struct {
	users   repository.UserRepository
	apiKeys repository.APIKeyRepository
	jwtMgr  *auth.JWTManager
}

func NewAuthService(
	users repository.UserRepository,
	apiKeys repository.APIKeyRepository,
	jwtMgr *auth.JWTManager,
) AuthService {
	return &authService{
		users:   users,
		apiKeys: apiKeys,
		jwtMgr:  jwtMgr,
	}
}

func (s *authService) Register(ctx context.Context, input RegisterInput) (*AuthTokenResult, error) {
	email := strings.ToLower(strings.TrimSpace(input.Email))
	hash, err := auth.HashPassword(input.Password)
	if err != nil {
		return nil, err
	}

	user := &model.User{
		Email:        email,
		PasswordHash: hash,
		DisplayName:  strings.TrimSpace(input.DisplayName),
	}
	if err := s.users.Create(ctx, user); err != nil {
		return nil, err
	}

	return s.issueToken(user)
}

func (s *authService) Login(ctx context.Context, input LoginInput) (*AuthTokenResult, error) {
	email := strings.ToLower(strings.TrimSpace(input.Email))
	user, err := s.users.GetByEmail(ctx, email)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, ErrInvalidCredentials
	}
	if err != nil {
		return nil, err
	}
	if !auth.VerifyPassword(input.Password, user.PasswordHash) {
		return nil, ErrInvalidCredentials
	}

	return s.issueToken(user)
}

func (s *authService) GetUserByID(ctx context.Context, userID string) (*model.User, error) {
	return s.users.GetByID(ctx, userID)
}

func (s *authService) AuthenticateAPIKey(ctx context.Context, rawKey string) (*model.User, error) {
	keyHash := auth.HashSecret(rawKey)
	key, err := s.apiKeys.GetByHash(ctx, keyHash)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, ErrUnauthorized
	}
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	if key.RevokedAt != nil {
		return nil, ErrUnauthorized
	}
	if key.ExpiresAt != nil && now.After(*key.ExpiresAt) {
		return nil, ErrUnauthorized
	}

	user, err := s.users.GetByID(ctx, key.UserID)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, ErrUnauthorized
	}
	if err != nil {
		return nil, err
	}

	_ = s.apiKeys.TouchLastUsed(ctx, key.ID, now)
	return user, nil
}

func (s *authService) CreateAPIKey(ctx context.Context, userID string, input CreateAPIKeyInput) (*CreatedAPIKeyResult, error) {
	raw, prefix, hash, err := auth.GenerateAPIKey()
	if err != nil {
		return nil, err
	}
	key := &model.APIKey{
		UserID:    userID,
		Name:      strings.TrimSpace(input.Name),
		Prefix:    prefix,
		KeyHash:   hash,
		ExpiresAt: input.ExpiresAt,
	}
	if err := s.apiKeys.Create(ctx, key); err != nil {
		return nil, err
	}
	return &CreatedAPIKeyResult{
		APIKey: key,
		Key:    raw,
	}, nil
}

func (s *authService) ListAPIKeys(ctx context.Context, userID string) ([]model.APIKey, error) {
	return s.apiKeys.ListByUser(ctx, userID)
}

func (s *authService) RevokeAPIKey(ctx context.Context, userID, keyID string) error {
	return s.apiKeys.Revoke(ctx, userID, keyID, time.Now().UTC())
}

func (s *authService) issueToken(user *model.User) (*AuthTokenResult, error) {
	tok, exp, err := s.jwtMgr.Sign(user.ID, user.Email)
	if err != nil {
		return nil, err
	}
	return &AuthTokenResult{
		User:        user,
		AccessToken: tok,
		TokenType:   "Bearer",
		ExpiresAt:   exp,
	}, nil
}
