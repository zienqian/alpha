package hands

import (
	"fmt"
	"os"
	"path/filepath"

	"gopkg.in/yaml.v3"

	"cloud-agent-server/pkg/handsproto"
)

// WorkspaceConfig defines one user-authorized local directory exposed to the cloud control plane.
type WorkspaceConfig struct {
	RemoteID string `yaml:"remote_id"`
	Alias    string `yaml:"alias"`
	Root     string `yaml:"root"`
	ReadOnly bool   `yaml:"read_only,omitempty"`
}

// Config is persisted locally at ~/.alpha-hands/config.yaml (mode 0600).
type Config struct {
	ServerURL    string            `yaml:"server_url"`
	NodeID       string            `yaml:"node_id,omitempty"`
	DeviceToken  string            `yaml:"device_token,omitempty"`
	Workspaces   []WorkspaceConfig `yaml:"workspaces"`
	EnvAllowlist []string          `yaml:"env_allowlist,omitempty"`
}

func DefaultConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, ".alpha-hands", "config.yaml"), nil
}

func LoadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse handsd config: %w", err)
	}
	return &cfg, nil
}

func SaveConfig(path string, cfg *Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create config directory: %w", err)
	}
	data, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal handsd config: %w", err)
	}
	return os.WriteFile(path, data, 0o600)
}

func (c *Config) Announcements() []handsproto.WorkspaceAnnouncement {
	out := make([]handsproto.WorkspaceAnnouncement, 0, len(c.Workspaces))
	for _, ws := range c.Workspaces {
		alias := ws.Alias
		if alias == "" {
			alias = ws.RemoteID
		}
		out = append(out, handsproto.WorkspaceAnnouncement{
			RemoteID: ws.RemoteID,
			Alias:    alias,
			ReadOnly: ws.ReadOnly,
		})
	}
	return out
}
