package config_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"cloud-agent-server/internal/config"
)

func TestConfigLoadDefaultsWhenNoFileExists(t *testing.T) {
	dir := t.TempDir()
	origDir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origDir) })

	cfg, err := config.Load("")
	if err != nil {
		t.Fatalf("expected default config, got error: %v", err)
	}
	if cfg.Server.Port != 8080 {
		t.Fatalf("expected default port 8080, got %d", cfg.Server.Port)
	}
	if cfg.Database.DSN == "" || !cfg.Database.AutoMigrate {
		t.Fatalf("unexpected database defaults: %+v", cfg.Database)
	}
	if cfg.Auth.JWTTTL != 24*time.Hour {
		t.Fatalf("expected default jwt_ttl 24h, got %v", cfg.Auth.JWTTTL)
	}
}

func TestConfigLoadFromYAMLAndEnvOverride(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "server.yaml")
	yamlContent := `
app:
  name: custom-agent
  env: development
server:
  host: 127.0.0.1
  port: 9090
  read_timeout: 45s
  write_timeout: 0s
database:
  dsn: postgres://user:pass@localhost:5432/custom?sslmode=disable
  auto_migrate: false
auth:
  jwt_ttl: 12h
brain:
  url: http://127.0.0.1:9091
limits:
  rate_limit_rps: 50
  daily_token_budget: 100000
cors:
  allow_origins:
    - https://app.example.com
    - https://admin.example.com
`
	if err := os.WriteFile(cfgPath, []byte(yamlContent), 0o600); err != nil {
		t.Fatal(err)
	}

	// Explicit process env overrides only the targeted key and preserves other YAML fields.
	t.Setenv("SERVER_PORT", "9191")

	cfg, err := config.Load(cfgPath)
	if err != nil {
		t.Fatalf("expected yaml config to load, got error: %v", err)
	}
	if cfg.App.Name != "custom-agent" {
		t.Fatalf("expected app.name custom-agent, got %q", cfg.App.Name)
	}
	if cfg.Server.Host != "127.0.0.1" {
		t.Fatalf("expected server.host 127.0.0.1, got %q", cfg.Server.Host)
	}
	if cfg.Server.Port != 9191 {
		t.Fatalf("expected env override SERVER_PORT=9191, got %d", cfg.Server.Port)
	}
	if cfg.Server.ReadTimeout != 45*time.Second {
		t.Fatalf("expected read_timeout 45s, got %v", cfg.Server.ReadTimeout)
	}
	if cfg.Server.IdleTimeout != 60*time.Second {
		t.Fatalf("expected omitted idle_timeout to keep default 60s, got %v", cfg.Server.IdleTimeout)
	}
	if cfg.Database.AutoMigrate {
		t.Fatalf("expected database.auto_migrate=false from YAML")
	}
	if cfg.Auth.JWTTTL != 12*time.Hour {
		t.Fatalf("expected auth.jwt_ttl 12h, got %v", cfg.Auth.JWTTTL)
	}
	if cfg.Brain.URL != "http://127.0.0.1:9091" {
		t.Fatalf("expected brain.url http://127.0.0.1:9091, got %q", cfg.Brain.URL)
	}
	if len(cfg.CORS.AllowOrigins) != 2 || cfg.CORS.AllowOrigins[0] != "https://app.example.com" {
		t.Fatalf("unexpected cors.allow_origins: %+v", cfg.CORS.AllowOrigins)
	}
}

func TestConfigLoadRejectsUnknownYAMLFieldAndMissingExplicitPath(t *testing.T) {
	dir := t.TempDir()
	badPath := filepath.Join(dir, "bad.yaml")
	if err := os.WriteFile(badPath, []byte("unknown_section:\n  foo: bar\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := config.Load(badPath); err == nil {
		t.Fatal("expected error for unknown YAML field")
	}
	if _, err := config.Load(filepath.Join(dir, "does-not-exist.yaml")); err == nil {
		t.Fatal("expected error for missing explicit config path")
	}
}

func TestConfigValidateRejectsInsecureProductionSecrets(t *testing.T) {
	cfg := config.Config{
		App: config.AppConfig{
			Name: "cloud-agent-server",
			Env:  "production",
		},
		Server: config.ServerConfig{
			Port: 8080,
		},
		Database: config.DatabaseConfig{
			DSN: "postgres://postgres:postgres@localhost:5432/cloud_agent?sslmode=disable",
		},
		Auth: config.AuthConfig{
			JWTSecret:     "dev-insecure-jwt-secret-change-me",
			JWTIssuer:     "cloud-agent-server",
			JWTTTL:        time.Hour,
			InternalToken: "dev-insecure-internal-token-change-me",
		},
	}

	if err := cfg.Validate(); err == nil {
		t.Fatal("expected production validation error when using default secrets")
	}

	cfg.Auth.JWTSecret = "prod-jwt-secret-with-at-least-32-bytes-entropy"
	cfg.Auth.InternalToken = "prod-internal-token-with-at-least-32-bytes-entropy"
	if err := cfg.Validate(); err != nil {
		t.Fatalf("expected valid production config, got %v", err)
	}
}
