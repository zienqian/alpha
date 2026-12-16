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
	Health    *handler.HealthHandler
	Auth      *handler.AuthHandler
	Agent     *handler.AgentHandler
	Node      *handler.NodeHandler
	Session   *handler.SessionHandler
	Parity    *handler.ParityHandler
	WebCompat *handler.WebCompatHandler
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
		authGroup := v1.Group("/auth")
		if deps.RateLimiter != nil {
			authGroup.Use(middleware.RateLimit(deps.RateLimiter))
		}
		{
			authGroup.POST("/register", h.Auth.Register)
			authGroup.POST("/login", h.Auth.Login)
		}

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

				workspaces := protected.Group("/workspaces")
				{
					workspaces.GET("/:id/git", h.Session.GetWorkspaceGit)
					workspaces.POST("/:id/git/action", h.Session.ApplyWorkspaceGitAction)
					workspaces.GET("/:id/files/search", h.Session.SearchWorkspaceFiles)
					workspaces.GET("/:id/files", h.Session.ReadWorkspaceFile)
				}

				sessions := protected.Group("/sessions")
				{
					sessions.POST("", h.Session.CreateSession)
					sessions.GET("", h.Session.ListSessions)
					sessions.GET("/search", h.Session.SearchSessions)
					sessions.GET("/:id", h.Session.GetSession)
					sessions.PATCH("/:id", h.Session.UpdateSession)
					sessions.DELETE("/:id", h.Session.DeleteSession)
					sessions.GET("/:id/messages", h.Session.ListMessages)
					sessions.GET("/:id/runs", h.Session.ListRuns)
					sessions.POST("/:id/runs", h.Session.StartRun)
					sessions.GET("/:id/queue", h.Session.ListQueue)
					sessions.POST("/:id/queue", h.Session.ManageQueue)
					sessions.POST("/:id/fork", h.Session.ForkSession)
					sessions.GET("/:id/export", h.Session.ExportSession)
					sessions.GET("/:id/checkpoints", h.Session.GetCheckpoints)
					sessions.POST("/:id/rewind", h.Session.RewindSession)
					sessions.POST("/:id/uploads", h.Session.UploadFile)
					sessions.GET("/:id/uploads", h.Session.ListUploads)
					sessions.GET("/:id/uploads/:upload_id", h.Session.GetUpload)
					sessions.DELETE("/:id/uploads/:upload_id", h.Session.DeleteUpload)
					sessions.GET("/:id/traces", h.Session.ListTraces)
					sessions.GET("/:id/traces/:trace_id", h.Session.GetTrace)
					sessions.GET("/:id/worktree", h.Session.GetWorktree)
					sessions.POST("/:id/worktree/merge", h.Session.MergeWorktree)
					sessions.POST("/:id/worktree/cleanup", h.Session.CleanupWorktree)
				}

				runs := protected.Group("/runs")
				{
					runs.GET("/:id", h.Session.GetRun)
					runs.GET("/:id/events", h.Session.StreamRunEvents)
					runs.POST("/:id/cancel", h.Session.CancelRun)
					runs.POST("/:id/steer", h.Session.SteerRun)
					runs.GET("/:id/approvals", h.Session.ListPendingApprovals)
					runs.POST("/:id/approvals/:call_id", h.Session.DecideApproval)
				}
			}

			if h.Parity != nil {
				// Providers & Onboarding
				protected.GET("/settings/providers", h.Parity.GetProviders)
				protected.POST("/settings/providers", h.Parity.SaveProvider)
				protected.DELETE("/settings/providers/:provider_id", h.Parity.DeleteProvider)
				protected.POST("/settings/providers/:provider_id/models", h.Parity.AddProviderModel)
				protected.DELETE("/settings/providers/:provider_id/models/:model_id", h.Parity.RemoveProviderModel)
				protected.POST("/settings/providers/discover", h.Parity.DiscoverModels)
				protected.POST("/settings/default-model", h.Parity.SetDefaultModel)
				protected.POST("/settings/onboarding/dismiss", h.Parity.DismissOnboarding)

				// Governance (Permissions, Hooks, Instructions, MCP)
				protected.GET("/settings/permissions", h.Parity.GetPermissions)
				protected.POST("/settings/permissions/rules", h.Parity.AddPermissionRule)
				protected.DELETE("/settings/permissions/rules", h.Parity.RemovePermissionRule)
				protected.POST("/settings/permissions/simulate", h.Parity.SimulatePermission)
				protected.GET("/settings/hooks", h.Parity.GetHooks)
				protected.POST("/settings/hooks", h.Parity.CreateHook)
				protected.DELETE("/settings/hooks/:id", h.Parity.DeleteHook)
				protected.GET("/settings/instructions", h.Parity.GetInstructions)
				protected.PUT("/settings/instructions", h.Parity.UpdateInstructions)
				protected.GET("/settings/mcp", h.Parity.GetMCP)
				protected.POST("/settings/mcp", h.Parity.UpsertMCP)
				protected.DELETE("/settings/mcp/:id", h.Parity.DeleteMCP)
				protected.POST("/settings/mcp/test", h.Parity.TestMCP)

				// Skills
				protected.GET("/skills", h.Parity.ListSkills)
				protected.GET("/skills/content", h.Parity.GetSkillContent)
				protected.PATCH("/skills/settings", h.Parity.UpdateSkillsSettings)
				protected.POST("/skills/install", h.Parity.InstallSkill)
				protected.DELETE("/skills", h.Parity.DeleteSkill)
				protected.DELETE("/skills/:name", h.Parity.DeleteSkill)

				// Memory
				protected.GET("/settings/memory", h.Parity.GetMemorySettings)
				protected.PATCH("/settings/memory", h.Parity.UpdateMemorySettings)
				protected.GET("/memory", h.Parity.ListMemoryEntries)
				protected.POST("/memory", h.Parity.Remember)
				protected.DELETE("/memory/:slug", h.Parity.DeleteMemoryEntry)
				protected.POST("/memory/dream", h.Parity.RunMemoryDream)

				// Personal Agent (Alfi + Connectors + Schedules)
				protected.GET("/personal/alfi", h.Parity.GetAlfi)
				protected.POST("/personal/alfi/messages", h.Parity.SendAlfiMessage)
				protected.POST("/personal/alfi/confirm", h.Parity.ConfirmAlfi)
				protected.POST("/personal/alfi/cancel", h.Parity.CancelAlfi)
				protected.GET("/personal/connectors", h.Parity.ListConnectors)
				protected.POST("/personal/connectors", h.Parity.CreateConnector)
				protected.PATCH("/personal/connectors/:id", h.Parity.UpdateConnector)
				protected.DELETE("/personal/connectors/:id", h.Parity.DeleteConnector)
				protected.POST("/personal/connectors/:id/test", h.Parity.TestConnector)
				protected.GET("/personal/schedules", h.Parity.ListSchedules)
				protected.POST("/personal/schedules", h.Parity.CreateSchedule)
				protected.PATCH("/personal/schedules/:id", h.Parity.UpdateSchedule)
				protected.DELETE("/personal/schedules/:id", h.Parity.DeleteSchedule)
				protected.POST("/personal/schedules/:id/run", h.Parity.RunScheduleNow)

				// Agent Teams
				protected.GET("/teams/state", h.Parity.GetTeamsState)
				protected.GET("/teams/autonomy", h.Parity.GetTeamAutonomy)
				protected.PATCH("/teams/autonomy", h.Parity.UpdateTeamAutonomy)
				protected.POST("/teams/autonomy/patrol", h.Parity.RunTeamPatrol)
				protected.POST("/teams/employees", h.Parity.HireEmployee)
				protected.GET("/teams/employees/:emp_id/profile", h.Parity.GetEmployeeProfile)
				protected.POST("/teams/channels", h.Parity.CreateTeamChannel)
				protected.GET("/teams/rooms/:room_id", h.Parity.GetTeamRoom)
				protected.POST("/teams/rooms/:room_id/messages", h.Parity.PostTeamMessage)
				protected.POST("/teams/channels/:room_id/settle", h.Parity.SettleTeamChannel)
				protected.POST("/teams/channels/:room_id/cancel", h.Parity.CancelTeamChannel)
				protected.POST("/teams/channels/:room_id/resume", h.Parity.ResumeTeamChannel)
				protected.DELETE("/teams/channels/:room_id", h.Parity.DeleteTeamChannel)

				// Voice
				protected.GET("/voice/state", h.Parity.GetVoiceState)
				protected.PATCH("/voice/settings", h.Parity.UpdateVoiceSettings)
				protected.POST("/voice/tts", h.Parity.SynthesizeTTS)
				protected.POST("/voice/asr", h.Parity.TranscribeASR)
			}
		}
	}

	// AlphaCode Web Compatibility Layer (/api/*) backed by the exact same PostgreSQL Cloud Services!
	if h.WebCompat != nil {
		api := r.Group("/api", middleware.Auth(deps.JWTManager, deps.AuthService))
		{
			api.GET("/info", h.WebCompat.Info)
			api.GET("/events", h.WebCompat.GlobalEvents)

			api.GET("/projects", h.WebCompat.ListProjects)
			api.POST("/projects", h.WebCompat.CreateProject)
			api.DELETE("/projects/:projectId", h.WebCompat.DeleteProject)
			api.GET("/projects/:projectId/files/search", h.WebCompat.ProjectFilesSearch)
			api.GET("/projects/:projectId/git", h.WebCompat.ProjectGitSnapshot)
			api.POST("/projects/:projectId/git/action", h.WebCompat.ProjectGitAction)

			api.GET("/session-creations", h.WebCompat.ListSessionCreations)

			api.GET("/sessions", h.WebCompat.ListSessions)
			api.POST("/sessions", h.WebCompat.CreateSession)
			api.GET("/sessions/search", h.WebCompat.SearchSessions)
			api.GET("/sessions/:id", h.WebCompat.GetSession)
			api.PATCH("/sessions/:id", h.WebCompat.PatchSession)
			api.DELETE("/sessions/:id", h.WebCompat.DeleteSession)
			api.GET("/sessions/:id/events", h.WebCompat.StreamSessionEvents)
			api.POST("/sessions/:id/requests", h.WebCompat.SubmitRequest)
			api.POST("/sessions/:id/queue", h.WebCompat.ManageQueue)
			api.POST("/sessions/:id/cancel", h.WebCompat.CancelSession)
			api.POST("/sessions/:id/approval", h.WebCompat.DecideApproval)
			api.POST("/sessions/:id/permission", h.WebCompat.SetPermission)
			api.POST("/sessions/:id/interaction-mode", h.WebCompat.SetInteractionMode)
			api.POST("/sessions/:id/reasoning", h.WebCompat.SetReasoning)
			api.POST("/sessions/:id/model", h.WebCompat.SetModel)
			api.POST("/sessions/:id/fork", h.WebCompat.ForkSession)
			api.GET("/sessions/:id/checkpoints", h.WebCompat.Checkpoints)
			api.POST("/sessions/:id/rewind", h.WebCompat.Rewind)
			api.GET("/sessions/:id/export", h.WebCompat.Export)
			api.GET("/sessions/:id/worktree", h.WebCompat.WorktreeGet)
			api.POST("/sessions/:id/worktree/merge", h.WebCompat.WorktreeMerge)
			api.POST("/sessions/:id/worktree/cleanup", h.WebCompat.WorktreeCleanup)
			api.POST("/sessions/:id/uploads", h.WebCompat.SessionUpload)
			api.GET("/sessions/:id/uploads/:upload_id", h.Session.GetUpload)
			api.DELETE("/sessions/:id/uploads/:upload_id", h.Session.DeleteUpload)
			api.GET("/sessions/:id/files", h.WebCompat.SessionFileRead)
			api.GET("/sessions/:id/files/search", h.WebCompat.SessionFilesSearch)
			api.GET("/sessions/:id/git", h.WebCompat.SessionGitSnapshot)
			api.POST("/sessions/:id/git/action", h.WebCompat.SessionGitAction)
			api.GET("/sessions/:id/browser", h.WebCompat.SessionBrowserStatus)
			api.GET("/sessions/:id/traces", h.WebCompat.SessionTracesList)
			api.GET("/sessions/:id/traces/by-reply", h.WebCompat.SessionTraceByReply)
			api.GET("/sessions/:id/traces/:traceId", h.WebCompat.SessionTraceGet)
			api.GET("/sessions/:id/traces/:traceId/view", h.WebCompat.SessionTraceGet)
			api.GET("/sessions/:id/traces/:traceId/export", h.WebCompat.TraceExport)

			api.GET("/skills", h.WebCompat.SkillsList)
			api.GET("/skills/content", h.WebCompat.SkillsContent)
			api.PATCH("/skills/settings", h.WebCompat.SkillsSettingsPatch)
			api.POST("/skills/install", h.WebCompat.SkillsInstall)
			api.DELETE("/skills", h.WebCompat.SkillsDelete)

			api.GET("/settings/providers", h.WebCompat.ProvidersGet)
			api.POST("/settings/providers", h.WebCompat.ProvidersSave)
			api.DELETE("/settings/providers/:providerId", h.WebCompat.ProvidersDelete)
			api.POST("/settings/providers/:providerId/models", h.WebCompat.ProviderAddModel)
			api.DELETE("/settings/providers/:providerId/models/:modelId", h.WebCompat.ProviderRemoveModel)
			api.POST("/settings/providers/discover", h.WebCompat.ProvidersDiscover)
			api.POST("/settings/default-model", h.WebCompat.DefaultModelSet)
			api.POST("/settings/onboarding/dismiss", h.WebCompat.OnboardingDismiss)
			api.GET("/settings/magpie/status", h.WebCompat.MagpieStatus)
			api.GET("/settings/memory", h.WebCompat.MemoryGet)
			api.PATCH("/settings/memory", h.WebCompat.MemoryPatch)
			api.GET("/settings/permissions", h.WebCompat.PermissionsGet)
			api.POST("/settings/permissions/rules", h.WebCompat.PermissionsAdd)
			api.DELETE("/settings/permissions/rules", h.WebCompat.PermissionsDelete)
			api.POST("/settings/permissions/simulate", h.WebCompat.PermissionsSimulate)
			api.GET("/settings/hooks", h.WebCompat.HooksGet)
			api.GET("/settings/instructions", h.WebCompat.InstructionsGet)
			api.GET("/settings/mcp", h.WebCompat.MCPGet)
			api.POST("/settings/mcp/test", h.WebCompat.MCPTest)

			api.GET("/personal/alfi", h.WebCompat.AlfiGet)
			api.GET("/personal/alfi/events", h.WebCompat.AlfiEvents)
			api.POST("/personal/alfi/messages", h.WebCompat.AlfiSendMessage)
			api.POST("/personal/alfi/confirm", h.WebCompat.AlfiConfirm)
			api.POST("/personal/alfi/cancel", h.WebCompat.AlfiCancel)
			api.GET("/personal/connectors", h.WebCompat.ConnectorsList)
			api.POST("/personal/connectors", h.WebCompat.ConnectorCreate)
			api.PATCH("/personal/connectors/:id", h.WebCompat.ConnectorUpdate)
			api.DELETE("/personal/connectors/:id", h.WebCompat.ConnectorDelete)
			api.POST("/personal/connectors/:id/test", h.WebCompat.ConnectorTest)
			api.GET("/personal/schedules", h.WebCompat.SchedulesList)
			api.GET("/personal/schedules/events", h.WebCompat.SchedulesEvents)
			api.POST("/personal/schedules", h.WebCompat.ScheduleCreate)
			api.PATCH("/personal/schedules/:id", h.WebCompat.ScheduleUpdate)
			api.DELETE("/personal/schedules/:id", h.WebCompat.ScheduleDelete)
			api.POST("/personal/schedules/:id/run", h.WebCompat.ScheduleRunNow)

			api.GET("/teams/state", h.WebCompat.TeamsState)
			api.GET("/teams/events", h.WebCompat.TeamsEvents)
			api.GET("/teams/autonomy", h.WebCompat.TeamsAutonomyGet)
			api.PATCH("/teams/autonomy", h.WebCompat.TeamsAutonomyPatch)
			api.POST("/teams/autonomy", h.WebCompat.TeamsAutonomyPatch)
			api.POST("/teams/autonomy/patrol", h.WebCompat.TeamsAutonomyPatrol)
			api.POST("/teams/channels", h.WebCompat.TeamsChannelCreate)
			api.GET("/teams/rooms/:roomId", h.WebCompat.TeamsRoomGet)
			api.GET("/teams/rooms/:roomId/events", h.WebCompat.TeamsRoomEvents)
			api.POST("/teams/rooms/:roomId/messages", h.WebCompat.TeamsRoomMessage)
			api.POST("/teams/channels/:roomId/cancel", h.WebCompat.TeamsChannelCancel)
			api.POST("/teams/channels/:roomId/resume", h.WebCompat.TeamsChannelResume)
			api.POST("/teams/channels/:roomId/recover", h.WebCompat.TeamsChannelRecover)
			api.POST("/teams/channels/:roomId/settle", h.WebCompat.TeamsChannelSettle)
			api.DELETE("/teams/channels/:roomId", h.WebCompat.TeamsChannelDelete)
			api.GET("/teams/employees/:empId/profile", h.WebCompat.TeamsEmployeeProfile)

			api.GET("/voice/state", h.WebCompat.VoiceState)
			api.GET("/voice/events", h.WebCompat.VoiceEvents)
			api.POST("/voice/warmup", h.WebCompat.VoiceState)
			api.POST("/voice/settings", h.WebCompat.VoiceSettingsUpdate)
			api.PATCH("/voice/settings", h.WebCompat.VoiceSettingsUpdate)
			api.POST("/voice/tts", h.WebCompat.VoiceTTS)
			api.POST("/voice/asr", h.WebCompat.VoiceASR)
		}
	}

	return r
}
