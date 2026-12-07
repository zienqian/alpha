package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"cloud-agent-server/internal/hands"
	"cloud-agent-server/pkg/handsproto"
)

const daemonVersion = "0.1.0"

type workspaceFlags []string

func (w *workspaceFlags) String() string { return strings.Join(*w, ",") }
func (w *workspaceFlags) Set(value string) error {
	*w = append(*w, value)
	return nil
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(1)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	var err error
	switch cmd {
	case "version", "--version", "-v":
		fmt.Printf("handsd %s (protocol v%s)\n", daemonVersion, handsproto.ProtocolVersion)
		return
	case "init":
		err = runInit(args)
	case "pair":
		err = runPair(args)
	case "run":
		err = runDaemon(args)
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", cmd)
		printUsage()
		os.Exit(1)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Printf("handsd %s (protocol v%s) - Alpha Cloud Agent local/sandbox execution daemon\n\n", daemonVersion, handsproto.ProtocolVersion)
	fmt.Println("Usage:")
	fmt.Println("  handsd init --server <url> --workspace <alias>=<dir> [--workspace ...] [--config <path>]")
	fmt.Println("  handsd pair [--server <url>] [--config <path>]")
	fmt.Println("  handsd run [--config <path>]")
	fmt.Println("  handsd version")
}

func resolveConfigPath(explicit string) (string, error) {
	if strings.TrimSpace(explicit) != "" {
		return explicit, nil
	}
	return hands.DefaultConfigPath()
}

func runInit(args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	serverURL := fs.String("server", "http://127.0.0.1:8080", "Cloud Agent Server base URL")
	cfgPathFlag := fs.String("config", "", "Path to handsd config.yaml")
	var wsFlags workspaceFlags
	fs.Var(&wsFlags, "workspace", "Workspace mapping in <alias>=<path> format (repeatable; append :ro for read-only)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfgPath, err := resolveConfigPath(*cfgPathFlag)
	if err != nil {
		return err
	}

	if len(wsFlags) == 0 {
		cwd, err := os.Getwd()
		if err != nil {
			return err
		}
		wsFlags = append(wsFlags, filepath.Base(cwd)+"="+cwd)
	}

	workspaces, err := parseWorkspaceSpecs(wsFlags)
	if err != nil {
		return err
	}

	cfg := &hands.Config{
		ServerURL:  strings.TrimRight(strings.TrimSpace(*serverURL), "/"),
		Workspaces: workspaces,
	}
	if err := hands.SaveConfig(cfgPath, cfg); err != nil {
		return err
	}

	fmt.Printf("Saved handsd config to %s\n", cfgPath)
	for _, ws := range workspaces {
		mode := "rw"
		if ws.ReadOnly {
			mode = "ro"
		}
		fmt.Printf("  - workspace %q -> %s (%s)\n", ws.RemoteID, ws.Root, mode)
	}
	fmt.Println("Next step: run `handsd pair` to bind this machine to your cloud account.")
	return nil
}

func parseWorkspaceSpecs(specs []string) ([]hands.WorkspaceConfig, error) {
	workspaces := make([]hands.WorkspaceConfig, 0, len(specs))
	for _, spec := range specs {
		parts := strings.SplitN(spec, "=", 2)
		if len(parts) != 2 || strings.TrimSpace(parts[0]) == "" || strings.TrimSpace(parts[1]) == "" {
			return nil, fmt.Errorf("invalid workspace spec %q (expected <alias>=<path>)", spec)
		}
		alias := strings.TrimSpace(parts[0])
		rawPath := strings.TrimSpace(parts[1])
		readOnly := false
		if strings.HasSuffix(rawPath, ":ro") {
			readOnly = true
			rawPath = strings.TrimSuffix(rawPath, ":ro")
		}
		absPath, err := filepath.Abs(rawPath)
		if err != nil {
			return nil, fmt.Errorf("resolve workspace %q: %w", alias, err)
		}
		info, err := os.Stat(absPath)
		if err != nil || !info.IsDir() {
			return nil, fmt.Errorf("workspace path %q must be an existing directory", absPath)
		}
		workspaces = append(workspaces, hands.WorkspaceConfig{
			RemoteID: alias,
			Alias:    alias,
			Root:     absPath,
			ReadOnly: readOnly,
		})
	}
	return workspaces, nil
}

func runPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	serverFlag := fs.String("server", "", "Override Cloud Agent Server base URL")
	cfgPathFlag := fs.String("config", "", "Path to handsd config.yaml")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfgPath, err := resolveConfigPath(*cfgPathFlag)
	if err != nil {
		return err
	}
	cfg, err := hands.LoadConfig(cfgPath)
	if err != nil {
		return fmt.Errorf("load config %s (run `handsd init` first): %w", cfgPath, err)
	}
	if strings.TrimSpace(*serverFlag) != "" {
		cfg.ServerURL = strings.TrimRight(strings.TrimSpace(*serverFlag), "/")
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	startRes, err := hands.StartPairing(ctx, nil, cfg.ServerURL, cfg.Announcements())
	if err != nil {
		return err
	}

	fmt.Println("========================================")
	fmt.Printf("Pairing Code: %s\n", startRes.UserCode)
	fmt.Printf("Server:       %s\n", cfg.ServerURL)
	fmt.Printf("Expires At:   %s\n", startRes.ExpiresAt.Local().Format(time.RFC3339))
	fmt.Println("========================================")
	fmt.Println("Approve this code via POST /api/v1/nodes/pair/approve (or in the web console)...")

	interval := time.Duration(startRes.IntervalSeconds) * time.Second
	if interval < time.Second {
		interval = 2 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return errors.New("pairing cancelled")
		case <-ticker.C:
			pollRes, err := hands.PollPairing(ctx, nil, cfg.ServerURL, startRes.DeviceCode)
			if err != nil {
				return err
			}
			switch pollRes.Status {
			case "pending":
				continue
			case "expired":
				return errors.New("pairing code expired before approval")
			case "approved":
				cfg.NodeID = pollRes.NodeID
				cfg.DeviceToken = pollRes.DeviceToken
				if err := hands.SaveConfig(cfgPath, cfg); err != nil {
					return fmt.Errorf("save paired credentials: %w", err)
				}
				fmt.Printf("Paired successfully! Node ID: %s\n", cfg.NodeID)
				fmt.Println("Next step: run `handsd run` to connect to the cloud control plane.")
				return nil
			}
		}
	}
}

func runDaemon(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	cfgPathFlag := fs.String("config", "", "Path to handsd config.yaml")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var (
		cfg *hands.Config
		err error
	)
	if envToken := strings.TrimSpace(os.Getenv("HANDSD_DEVICE_TOKEN")); envToken != "" {
		serverURL := strings.TrimRight(strings.TrimSpace(os.Getenv("HANDSD_SERVER_URL")), "/")
		if serverURL == "" {
			serverURL = "http://127.0.0.1:8080"
		}
		var wsSpecs []string
		for _, item := range strings.Split(os.Getenv("HANDSD_WORKSPACES"), ",") {
			if s := strings.TrimSpace(item); s != "" {
				wsSpecs = append(wsSpecs, s)
			}
		}
		workspaces, wsErr := parseWorkspaceSpecs(wsSpecs)
		if wsErr != nil {
			return wsErr
		}
		cfg = &hands.Config{
			ServerURL:   serverURL,
			DeviceToken: envToken,
			Workspaces:  workspaces,
		}
	} else {
		cfgPath, pathErr := resolveConfigPath(*cfgPathFlag)
		if pathErr != nil {
			return pathErr
		}
		cfg, err = hands.LoadConfig(cfgPath)
		if err != nil {
			return fmt.Errorf("load config %s: %w", cfgPath, err)
		}
	}
	if strings.TrimSpace(cfg.DeviceToken) == "" {
		return errors.New("node is not paired yet (missing device_token); run `handsd pair` first or set HANDSD_DEVICE_TOKEN")
	}

	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	exec := hands.NewExecutor(cfg.Workspaces, cfg.EnvAllowlist)
	client := hands.NewTunnelClient(cfg, exec, log, daemonVersion)

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	log.Info("starting handsd daemon (press Ctrl+C for immediate emergency stop)",
		slog.String("version", daemonVersion),
		slog.String("server", cfg.ServerURL),
		slog.Int("workspaces", len(cfg.Workspaces)),
		slog.Bool("has_ripgrep", exec.HasRipgrep()),
	)

	err = client.Run(ctx)
	if errors.Is(err, context.Canceled) {
		log.Info("handsd stopped cleanly")
		return nil
	}
	return err
}
