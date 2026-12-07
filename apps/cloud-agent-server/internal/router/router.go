package router

import (
	"log/slog"

	"github.com/gin-gonic/gin"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/console"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/service"
)

type Handlers struct {
	Health  *handler.HealthHandler
	Auth    *handler.AuthHandler
	Agent   *handler.AgentHandler
	Node    *handler.NodeHandler
	Session *handler.SessionHandler
}

type Dependencies struct {
	JWTManager  *auth.JWTManager
	AuthService service.AuthService
	NodeHub     *nodehub.Hub
	Metrics     *metrics.Registry
	RateLimiter *middleware.RateLimiter
}

// New builds and configures the Gin HTTP engine with middlewares and routes.
func New(cfg *config.Config, log *slog.Logger, deps Dependencies, h Handlers) *gin.Engine {
	if cfg.App.IsProduction() {
		gin.SetMode(gin.ReleaseMode)
	}

	r := gin.New()
	_ = r.SetTrustedProxies(nil)

	r.Use(
		middleware.RequestID(),
		middleware.Logger(log),
		middleware.Recovery(log),
		middleware.CORS(cfg.CORS.AllowOrigins),
	)
	if deps.Metrics != nil {
		r.Use(deps.Metrics.Middleware())
	}

	// Operational probes, metrics, and embedded MVP web console
	r.GET("/healthz", h.Health.Liveness)
	r.GET("/readyz", h.Health.Readiness)
	if deps.Metrics != nil {
		r.GET("/metrics", deps.Metrics.Handler)
	}
	r.GET("/console", console.Handler)

	// Internal loopback endpoints for Go <-> Bun cloud-brain communication.
	internal := r.Group("/internal", middleware.InternalAuth(cfg.Auth.InternalToken))
	{
		internal.GET("/healthz", h.Health.Liveness)
		if deps.NodeHub != nil {
			internal.POST("/hands/rpc", deps.NodeHub.HandleGatewayRPC)
			internal.POST("/hands/exec", deps.NodeHub.HandleGatewayExec)
		}
	}

	// API v1
	v1 := r.Group("/api/v1")
	{
		// Public auth endpoints (rate-limited by IP if configured)
		authGroup := v1.Group("/auth")
		if deps.RateLimiter != nil {
			authGroup.Use(middleware.RateLimit(deps.RateLimiter))
		}
		{
			authGroup.POST("/register", h.Auth.Register)
			authGroup.POST("/login", h.Auth.Login)
		}

		// Public device pairing & WSS tunnel connect endpoints
		if h.Node != nil {
			pairGroup := v1.Group("/nodes/pair")
			if deps.RateLimiter != nil {
				pairGroup.Use(middleware.RateLimit(deps.RateLimiter))
			}
			pairGroup.POST("/start", h.Node.StartPairing)
			pairGroup.POST("/poll", h.Node.PollPairing)
		}
		if deps.NodeHub != nil {
			v1.GET("/nodes/connect", deps.NodeHub.HandleConnect)
		}

		// Authenticated tenant-scoped endpoints
		protectedMiddlewares := []gin.HandlerFunc{
			middleware.Auth(deps.JWTManager, deps.AuthService),
		}
		if deps.RateLimiter != nil {
			protectedMiddlewares = append(protectedMiddlewares, middleware.RateLimit(deps.RateLimiter))
		}
		protected := v1.Group("", protectedMiddlewares...)
		{
			protected.GET("/auth/me", h.Auth.Me)

			apiKeys := protected.Group("/api-keys")
			{
				apiKeys.POST("", h.Auth.CreateAPIKey)
				apiKeys.GET("", h.Auth.ListAPIKeys)
				apiKeys.DELETE("/:id", h.Auth.RevokeAPIKey)
			}

			if h.Node != nil {
				protected.POST("/nodes/pair/approve", h.Node.ApprovePairing)
				protected.GET("/nodes", h.Node.ListNodes)
				protected.DELETE("/nodes/:id", h.Node.RevokeNode)
				protected.PATCH("/workspaces/:id", h.Node.UpdateWorkspace)
			}

			agents := protected.Group("/agents")
			{
				agents.POST("", h.Agent.Create)
				agents.GET("", h.Agent.List)
				agents.GET("/:id", h.Agent.GetByID)
				agents.PATCH("/:id", h.Agent.Update)
				agents.DELETE("/:id", h.Agent.Delete)
				agents.GET("/:id/events", h.Agent.StreamEvents)
			}

			if h.Session != nil {
				protected.GET("/usage/summary", h.Session.GetUsageSummary)

				sessions := protected.Group("/sessions")
				{
					sessions.POST("", h.Session.CreateSession)
					sessions.GET("", h.Session.ListSessions)
					sessions.GET("/:id/messages", h.Session.ListMessages)
					sessions.POST("/:id/runs", h.Session.StartRun)
				}

				runs := protected.Group("/runs")
				{
					runs.GET("/:id", h.Session.GetRun)
					runs.GET("/:id/events", h.Session.StreamRunEvents)
					runs.POST("/:id/cancel", h.Session.CancelRun)
					runs.GET("/:id/approvals", h.Session.ListPendingApprovals)
					runs.POST("/:id/approvals/:call_id", h.Session.DecideApproval)
				}
			}
		}
	}

	return r
}
