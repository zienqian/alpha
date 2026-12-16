package middleware

import (
	"crypto/subtle"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/service"
)

const (
	principalKey        = "auth_principal"
	APIKeyHeader        = "X-API-Key"
	InternalTokenHeader = "X-Internal-Token"
)

// Principal represents the authenticated tenant identity attached to a request context.
type Principal struct {
	UserID     string
	Email      string
	AuthMethod string // "jwt" | "api_key"
}

// GetPrincipal extracts the authenticated Principal from Gin context.
func GetPrincipal(c *gin.Context) (Principal, bool) {
	v, ok := c.Get(principalKey)
	if !ok {
		return Principal{}, false
	}
	p, ok := v.(Principal)
	return p, ok
}

// Auth authenticates incoming requests via either Bearer JWT or API Key (Bearer ak_... / X-API-Key).
func Auth(jwtMgr *auth.JWTManager, authSvc service.AuthService) gin.HandlerFunc {
	return func(c *gin.Context) {
		rawToken, forcedAPIKey := extractCredential(c)
		if rawToken == "" {
			abortUnauthorized(c, "missing authentication credentials")
			return
		}

		if forcedAPIKey || auth.IsAPIKey(rawToken) {
			user, err := authSvc.AuthenticateAPIKey(c.Request.Context(), rawToken)
			if err != nil {
				abortUnauthorized(c, "invalid or revoked api key")
				return
			}
			c.Set(principalKey, Principal{
				UserID:     user.ID,
				Email:      user.Email,
				AuthMethod: "api_key",
			})
			c.Next()
			return
		}

		claims, err := jwtMgr.Verify(rawToken)
		if err != nil {
			abortUnauthorized(c, "invalid or expired bearer token")
			return
		}
		c.Set(principalKey, Principal{
			UserID:     claims.Subject,
			Email:      claims.Email,
			AuthMethod: "jwt",
		})
		c.Next()
	}
}

// InternalAuth protects loopback control-plane <-> cloud-brain endpoints with constant-time token comparison.
func InternalAuth(expectedToken string) gin.HandlerFunc {
	expected := []byte(expectedToken)
	return func(c *gin.Context) {
		provided := []byte(c.GetHeader(InternalTokenHeader))
		if len(expected) == 0 || subtle.ConstantTimeCompare(provided, expected) != 1 {
			abortUnauthorized(c, "invalid internal token")
			return
		}
		c.Next()
	}
}

func extractCredential(c *gin.Context) (token string, isExplicitAPIKey bool) {
	if key := strings.TrimSpace(c.GetHeader(APIKeyHeader)); key != "" {
		return key, true
	}
	if authHeader := strings.TrimSpace(c.GetHeader("Authorization")); authHeader != "" {
		parts := strings.SplitN(authHeader, " ", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
			return strings.TrimSpace(parts[1]), false
		}
	}
	if cookie, err := c.Cookie("alpha_cloud_token"); err == nil && strings.TrimSpace(cookie) != "" {
		return strings.TrimSpace(cookie), false
	}
	if q := strings.TrimSpace(c.Query("token")); q != "" {
		return q, false
	}
	return "", false
}

func abortUnauthorized(c *gin.Context, message string) {
	c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
		"error": gin.H{
			"code":    "UNAUTHORIZED",
			"message": message,
		},
		"request_id": GetRequestID(c),
	})
}
