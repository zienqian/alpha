package config

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/caarlos0/env/v11"
	"gopkg.in/yaml.v3"
)

const (
	DefaultConfigPath       = "config.yaml"
	defaultDevJWTSecret     = "dev-insecure-jwt-secret-change-me"
	defaultDevInternalToken = "dev-insecure-internal-token-change-me"
)

type Config struct {
	App      AppConfig      `yaml:"app"`
	Server   ServerConfig   `yaml:"server"`
	Database DatabaseConfig `yaml:"database"`
	Auth     AuthConfig     `yaml:"auth"`
	Brain    BrainConfig    `yaml:"brain"`
	Limits   LimitsConfig   `yaml:"limits"`
	Log      LogConfig      `yaml:"log"`
	CORS     CORSConfig     `yaml:"cors"`
}

type AppConfig struct {
	Name string `yaml:"name" env:"APP_NAME"`
	Env  string `yaml:"env"  env:"APP_ENV"`
}

func (a AppConfig) IsProduction() bool {
	return strings.EqualFold(a.Env, "production")
}

type ServerConfig struct {
	Host              string        `yaml:"host"                env:"SERVER_HOST"`
	Port              int           `yaml:"port"                env:"SERVER_PORT"`
	ReadHeaderTimeout time.Duration `yaml:"read_header_timeout" env:"SERVER_READ_HEADER_TIMEOUT"`
	ReadTimeout       time.Duration `yaml:"read_timeout"        env:"SERVER_READ_TIMEOUT"`
	// WriteTimeout defaults to 0 so long-lived SSE agent streams are not prematurely terminated.
	WriteTimeout    time.Duration `yaml:"write_timeout"    env:"SERVER_WRITE_TIMEOUT"`
	IdleTimeout     time.Duration `yaml:"idle_timeout"     env:"SERVER_IDLE_TIMEOUT"`
	ShutdownTimeout time.Duration `yaml:"shutdown_timeout" env:"SERVER_SHUTDOWN_TIMEOUT"`
}

func (s ServerConfig) Addr() string {
	return fmt.Sprintf("%s:%d", s.Host, s.Port)
}

type DatabaseConfig struct {
	DSN             string        `yaml:"dsn"               env:"DB_DSN"`
	MaxIdleConns    int           `yaml:"max_idle_conns"    env:"DB_MAX_IDLE_CONNS"`
	MaxOpenConns    int           `yaml:"max_open_conns"    env:"DB_MAX_OPEN_CONNS"`
	ConnMaxLifetime time.Duration `yaml:"conn_max_lifetime" env:"DB_CONN_MAX_LIFETIME"`
	AutoMigrate     bool          `yaml:"auto_migrate"      env:"DB_AUTO_MIGRATE"`
}

type AuthConfig struct {
	JWTSecret     string        `yaml:"jwt_secret"     env:"AUTH_JWT_SECRET"`
	JWTIssuer     string        `yaml:"jwt_issuer"     env:"AUTH_JWT_ISSUER"`
	JWTTTL        time.Duration `yaml:"jwt_ttl"        env:"AUTH_JWT_TTL"`
	InternalToken string        `yaml:"internal_token" env:"INTERNAL_TOKEN"`
}

type BrainConfig struct {
	URL string `yaml:"url" env:"BRAIN_URL"`
}

// LimitsConfig governs per-tenant request rate limiting and daily token budgets (0 disables a limit).
type LimitsConfig struct {
	RateLimitRPS     float64 `yaml:"rate_limit_rps"     env:"RATE_LIMIT_RPS"`
	RateLimitBurst   int     `yaml:"rate_limit_burst"   env:"RATE_LIMIT_BURST"`
	DailyTokenBudget int64   `yaml:"daily_token_budget" env:"DAILY_TOKEN_BUDGET"`
}

type LogConfig struct {
	Level string `yaml:"level" env:"LOG_LEVEL"`
}

type CORSConfig struct {
	AllowOrigins []string `yaml:"allow_origins" env:"CORS_ALLOW_ORIGINS" envSeparator:","`
}

// Default returns a Config populated with local development defaults.
func Default() Config {
	return Config{
		App: AppConfig{
			Name: "cloud-agent-server",
			Env:  "development",
		},
		Server: ServerConfig{
			Host:              "0.0.0.0",
			Port:              8080,
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       30 * time.Second,
			WriteTimeout:      0,
			IdleTimeout:       60 * time.Second,
			ShutdownTimeout:   10 * time.Second,
		},
		Database: DatabaseConfig{
			DSN:             "postgres://postgres:postgres@localhost:5432/cloud_agent?sslmode=disable",
			MaxIdleConns:    10,
			MaxOpenConns:    50,
			ConnMaxLifetime: time.Hour,
			AutoMigrate:     true,
		},
		Auth: AuthConfig{
			JWTSecret:     defaultDevJWTSecret,
			JWTIssuer:     "cloud-agent-server",
			JWTTTL:        24 * time.Hour,
			InternalToken: defaultDevInternalToken,
		},
		Brain: BrainConfig{
			URL: "http://127.0.0.1:8081",
		},
		Limits: LimitsConfig{
			RateLimitRPS:     20,
			RateLimitBurst:   40,
			DailyTokenBudget: 0,
		},
		Log: LogConfig{
			Level: "info",
		},
		CORS: CORSConfig{
			AllowOrigins: []string{"*"},
		},
	}
}

// Load builds Config from defaults, an optional YAML config file, and explicit process environment overrides.
// When path is empty, DefaultConfigPath ("config.yaml") is loaded if it exists in the current directory.
func Load(path string) (*Config, error) {
	cfg := Default()

	explicitPath := strings.TrimSpace(path)
	targetPath := explicitPath
	if targetPath == "" {
		targetPath = DefaultConfigPath
	}

	data, err := os.ReadFile(targetPath)
	if err != nil {
		if explicitPath != "" || !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("read config file %q: %w", targetPath, err)
		}
	} else {
		dec := yaml.NewDecoder(bytes.NewReader(data))
		dec.KnownFields(true)
		if err := dec.Decode(&cfg); err != nil && !errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("parse config file %q: %w", targetPath, err)
		}
	}

	if err := env.Parse(&cfg); err != nil {
		return nil, fmt.Errorf("parse environment overrides: %w", err)
	}

	if err := cfg.Validate(); err != nil {
		return nil, err
	}

	return &cfg, nil
}

// Validate checks configuration invariants and prevents insecure defaults in production.
func (c *Config) Validate() error {
	if strings.TrimSpace(c.Database.DSN) == "" {
		return errors.New("database.dsn must not be empty")
	}
	if c.Server.Port <= 0 || c.Server.Port > 65535 {
		return fmt.Errorf("invalid server.port %d", c.Server.Port)
	}
	if strings.TrimSpace(c.Auth.JWTSecret) == "" {
		return errors.New("auth.jwt_secret must not be empty")
	}
	if c.Auth.JWTTTL <= 0 {
		return errors.New("auth.jwt_ttl must be positive")
	}
	if strings.TrimSpace(c.Auth.InternalToken) == "" {
		return errors.New("auth.internal_token must not be empty")
	}
	if c.Limits.RateLimitRPS < 0 || c.Limits.RateLimitBurst < 0 || c.Limits.DailyTokenBudget < 0 {
		return errors.New("rate limit and token budget values must be non-negative")
	}
	if c.App.IsProduction() {
		if c.Auth.JWTSecret == defaultDevJWTSecret || len(c.Auth.JWTSecret) < 32 {
			return errors.New("production requires auth.jwt_secret with at least 32 characters")
		}
		if c.Auth.InternalToken == defaultDevInternalToken || len(c.Auth.InternalToken) < 32 {
			return errors.New("production requires auth.internal_token with at least 32 characters")
		}
	}
	return nil
}
