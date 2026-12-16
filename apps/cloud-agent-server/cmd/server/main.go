package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/database"
	"cloud-agent-server/internal/eventbus"
	"cloud-agent-server/internal/handler"
	"cloud-agent-server/internal/logger"
	"cloud-agent-server/internal/metrics"
	"cloud-agent-server/internal/middleware"
	"cloud-agent-server/internal/nodehub"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/internal/router"
	"cloud-agent-server/internal/service"
)

func main() {
	configPath := flag.String("config", "", "Path to YAML configuration file (defaults to config.yaml if present)")
	flag.Parse()

	cfg, err := config.Load(*configPath)
	if err != nil {
		slog.Error("failed to load config", slog.Any("error", err))
		os.Exit(1)
	}

	log := logger.New(cfg.App.Env, cfg.Log.Level)
	log.Info("starting server",
		slog.String("app", cfg.App.Name),
		slog.String("env", cfg.App.Env),
		slog.String("db", "postgres"),
		slog.String("brain_url", cfg.Brain.URL),
	)

	db, err := database.New(cfg.Database, cfg.App.IsProduction())
	if err != nil {
		log.Error("failed to connect database", slog.Any("error", err))
		os.Exit(1)
	}
	defer func() {
		if err := database.Close(db); err != nil {
			log.Error("failed to close database", slog.Any("error", err))
		}
	}()

	if cfg.Database.AutoMigrate {
		migCtx, migCancel := context.WithTimeout(context.Background(), 30*time.Second)
		err := database.Migrate(migCtx, db)
		migCancel()
		if err != nil {
			log.Error("failed to run database migrations", slog.Any("error", err))
			os.Exit(1)
		}
	}

	// Dependency wiring
	jwtMgr := auth.NewJWTManager(cfg.Auth.JWTSecret, cfg.Auth.JWTIssuer, cfg.Auth.JWTTTL)
	reg := metrics.New()
	limiter := middleware.NewRateLimiter(cfg.Limits.RateLimitRPS, cfg.Limits.RateLimitBurst)

	userRepo := repository.NewUserRepository(db)
	apiKeyRepo := repository.NewAPIKeyRepository(db)
	agentRepo := repository.NewAgentRepository(db)
	nodeRepo := repository.NewNodeRepository(db)
	pairingRepo := repository.NewNodePairingRepository(db)
	workspaceRepo := repository.NewWorkspaceRepository(db)
	sessionRepo := repository.NewSessionRepository(db)
	runRepo := repository.NewRunRepository(db)
	msgRepo := repository.NewMessageRepository(db)
	approvalRepo := repository.NewApprovalRepository(db)
	eventRepo := repository.NewRunEventRepository(db)
	queueRepo := repository.NewSessionQueueRepository(db)
	uploadRepo := repository.NewSessionUploadRepository(db)
	checkpointRepo := repository.NewFileCheckpointRepository(db)
	contextCPRepo := repository.NewContextCheckpointRepository(db)
	artifactRepo := repository.NewSessionArtifactRepository(db)
	traceRepo := repository.NewTraceRepository(db)
	userSettingsRepo := repository.NewUserSettingsRepository(db)
	providerRepo := repository.NewUserProviderRepository(db)
	governanceRepo := repository.NewGovernanceRepository(db)
	skillRepo := repository.NewSkillRepository(db)
	memoryRepo := repository.NewMemoryRepository(db)
	personalRepo := repository.NewPersonalRepository(db)
	teamsRepo := repository.NewTeamsRepository(db)

	hub := nodehub.New(log)
	hub.AttachMetrics(reg)
	bus := eventbus.New()
	brain := brainclient.New(cfg.Brain.URL, cfg.Auth.InternalToken)

	authSvc := service.NewAuthService(userRepo, apiKeyRepo, jwtMgr)
	agentSvc := service.NewAgentService(agentRepo)
	nodeSvc := service.NewNodeService(nodeRepo, pairingRepo, workspaceRepo, hub)
	hub.AttachService(nodeSvc)

	settingsSvc := service.NewSettingsService(userSettingsRepo, providerRepo, governanceRepo, skillRepo, memoryRepo, brain)
	personalSvc := service.NewPersonalService(log, personalRepo, workspaceRepo, settingsSvc, brain)

	handsGatewayURL := fmt.Sprintf("http://127.0.0.1:%d", cfg.Server.Port)
	if envGW := os.Getenv("HANDS_GATEWAY_URL"); envGW != "" {
		handsGatewayURL = envGW
	}
	teamsSvc := service.NewTeamsService(log, teamsRepo, workspaceRepo, nodeRepo, hub, settingsSvc, personalSvc, brain, handsGatewayURL)

	sessionSvc := service.NewSessionService(service.SessionServiceDeps{
		Log:              log,
		Sessions:         sessionRepo,
		Runs:             runRepo,
		Messages:         msgRepo,
		Approvals:        approvalRepo,
		Events:           eventRepo,
		Agents:           agentRepo,
		Workspaces:       workspaceRepo,
		Nodes:            nodeRepo,
		Queue:            queueRepo,
		Uploads:          uploadRepo,
		Checkpoints:      checkpointRepo,
		ContextCP:        contextCPRepo,
		Artifacts:        artifactRepo,
		Traces:           traceRepo,
		Settings:         settingsSvc,
		UserSettings:     userSettingsRepo,
		NodeChecker:      hub,
		HandsRPC:         hub,
		Bus:              bus,
		Brain:            brain,
		Metrics:          reg,
		HandsGatewayURL:  handsGatewayURL,
		DailyTokenBudget: cfg.Limits.DailyTokenBudget,
	})

	schedCtx, schedCancel := context.WithCancel(context.Background())
	defer schedCancel()
	personalSvc.StartScheduler(schedCtx)

	sessionHandler := handler.NewSessionHandler(sessionSvc)
	parityHandler := handler.NewParityHandler(settingsSvc, personalSvc, teamsSvc)
	webCompatHandler := handler.NewWebCompatHandler(sessionSvc, nodeSvc, settingsSvc, personalSvc, teamsSvc, eventRepo)

	engine := router.New(
		cfg,
		log,
		router.Dependencies{
			JWTManager:  jwtMgr,
			AuthService: authSvc,
			NodeHub:     hub,
			Metrics:     reg,
			RateLimiter: limiter,
		},
		router.Handlers{
			Health:    handler.NewHealthHandler(db, cfg.App.Name),
			Auth:      handler.NewAuthHandler(authSvc),
			Agent:     handler.NewAgentHandler(agentSvc),
			Node:      handler.NewNodeHandler(nodeSvc),
			Session:   sessionHandler,
			Parity:    parityHandler,
			WebCompat: webCompatHandler,
		},
	)

	srv := &http.Server{
		Addr:              cfg.Server.Addr(),
		Handler:           engine,
		ReadHeaderTimeout: cfg.Server.ReadHeaderTimeout,
		ReadTimeout:       cfg.Server.ReadTimeout,
		WriteTimeout:      cfg.Server.WriteTimeout,
		IdleTimeout:       cfg.Server.IdleTimeout,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Info("http server listening", slog.String("addr", srv.Addr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		log.Error("http server stopped unexpectedly", slog.Any("error", err))
		os.Exit(1)
	case sig := <-quit:
		log.Info("shutdown signal received", slog.String("signal", sig.String()))
	}

	schedCancel()
	sessionSvc.Close()
	hub.CloseAll()

	ctx, cancel := context.WithTimeout(context.Background(), cfg.Server.ShutdownTimeout)
	defer cancel()

	if err := srv.Shutdown(ctx); err != nil {
		log.Error("graceful shutdown failed", slog.Any("error", err))
		os.Exit(1)
	}

	log.Info("server stopped cleanly")
}
