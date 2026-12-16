package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// UserSettings stores per-user global preferences, default model/provider, instructions, memory, skills, and voice settings.
type UserSettings struct {
	OwnerID             string    `gorm:"type:varchar(36);primaryKey" json:"owner_id"`
	Language            string    `gorm:"type:varchar(16);not null;default:'zh-CN'" json:"language"`
	DefaultModelID      string    `gorm:"type:varchar(128);not null;default:''" json:"default_model_id"`
	DefaultProviderID   string    `gorm:"type:varchar(128);not null;default:''" json:"default_provider_id"`
	OnboardingDismissed bool      `gorm:"not null;default:false" json:"onboarding_dismissed"`
	GlobalInstructions  string    `gorm:"type:text;not null;default:''" json:"global_instructions"`
	MemorySettingsJSON  string    `gorm:"type:text;not null;default:'{\"enabled\":true,\"autoExtract\":true,\"autoDream\":true}'" json:"memory_settings_json"`
	SkillsSettingsJSON  string    `gorm:"type:text;not null;default:'{\"sharedDirectories\":true,\"claudeDirectories\":true,\"disabledNames\":[],\"trustedProjects\":[]}'" json:"skills_settings_json"`
	VoiceSettingsJSON   string    `gorm:"type:text;not null;default:'{\"ttsModelId\":\"cloud-tts\",\"asrModelId\":\"cloud-asr\",\"speakerId\":\"alloy\",\"speed\":1.0,\"autoSpeakNotices\":false}'" json:"voice_settings_json"`
	UpdatedAt           time.Time `json:"updated_at"`
}

// UserProvider stores a tenant-configured custom LLM provider and its model catalog.
type UserProvider struct {
	ID           string    `gorm:"type:varchar(128);primaryKey" json:"id"`
	OwnerID      string    `gorm:"type:varchar(36);primaryKey" json:"owner_id"`
	Name         string    `gorm:"type:varchar(128);not null" json:"name"`
	Adapter      string    `gorm:"type:varchar(32);not null;default:'openai-completions'" json:"adapter"`
	BaseURL      string    `gorm:"type:text;not null" json:"base_url"`
	AuthKind     string    `gorm:"type:varchar(16);not null;default:'stored'" json:"auth_kind"`
	APIKeyEnv    string    `gorm:"type:varchar(128);not null;default:''" json:"api_key_env,omitempty"`
	StoredAPIKey string    `gorm:"type:text;not null;default:''" json:"-"`
	ModelsJSON   string    `gorm:"type:text;not null;default:'[]'" json:"models_json"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// PermissionRule stores a fine-grained allow/ask/deny tool rule.
type PermissionRule struct {
	ID          string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID     string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	WorkspaceID *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Bucket      string    `gorm:"type:varchar(16);not null" json:"bucket"` // allow | ask | deny
	Rule        string    `gorm:"type:text;not null" json:"rule"`
	CreatedAt   time.Time `json:"created_at"`
}

func (p *PermissionRule) BeforeCreate(_ *gorm.DB) error {
	if p.ID == "" {
		p.ID = uuid.NewString()
	}
	return nil
}

// LifecycleHook stores a PreToolUse/PostToolUse/Stop hook configuration.
type LifecycleHook struct {
	ID          string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID     string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	WorkspaceID *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Event       string    `gorm:"type:varchar(32);not null" json:"event"` // PreToolUse | PostToolUse | Stop
	Matcher     string    `gorm:"type:text;not null;default:'*'" json:"matcher"`
	Command     string    `gorm:"type:text;not null" json:"command"`
	TimeoutMs   int       `gorm:"not null;default:10000" json:"timeout_ms"`
	FailClosed  bool      `gorm:"not null;default:false" json:"fail_closed"`
	Enabled     bool      `gorm:"not null;default:true" json:"enabled"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

func (h *LifecycleHook) BeforeCreate(_ *gorm.DB) error {
	if h.ID == "" {
		h.ID = uuid.NewString()
	}
	if h.Matcher == "" {
		h.Matcher = "*"
	}
	if h.TimeoutMs <= 0 {
		h.TimeoutMs = 10000
	}
	return nil
}

// MCPServer stores an MCP server configuration (HTTP or stdio).
type MCPServer struct {
	ID          string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID     string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	WorkspaceID *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Name        string    `gorm:"type:varchar(128);not null" json:"name"`
	Transport   string    `gorm:"type:varchar(16);not null;default:'http'" json:"transport"` // http | stdio
	URL         string    `gorm:"type:text;not null;default:''" json:"url,omitempty"`
	Command     string    `gorm:"type:text;not null;default:''" json:"command,omitempty"`
	ArgsJSON    string    `gorm:"type:text;not null;default:'[]'" json:"args_json"`
	HeadersJSON string    `gorm:"type:text;not null;default:'{}'" json:"-"`
	EnvJSON     string    `gorm:"type:text;not null;default:'{}'" json:"-"`
	Enabled     bool      `gorm:"not null;default:true" json:"enabled"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

func (m *MCPServer) BeforeCreate(_ *gorm.DB) error {
	if m.ID == "" {
		m.ID = uuid.NewString()
	}
	if m.Transport == "" {
		m.Transport = "http"
	}
	if m.ArgsJSON == "" {
		m.ArgsJSON = "[]"
	}
	if m.HeadersJSON == "" {
		m.HeadersJSON = "{}"
	}
	if m.EnvJSON == "" {
		m.EnvJSON = "{}"
	}
	return nil
}

// UserSkill stores a cloud-persisted skill definition and its supporting files.
type UserSkill struct {
	ID                     string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID                string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	WorkspaceID            *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Name                   string    `gorm:"type:varchar(128);not null" json:"name"`
	Description            string    `gorm:"type:text;not null;default:''" json:"description"`
	ArgumentHint           string    `gorm:"type:varchar(255);not null;default:''" json:"argument_hint,omitempty"`
	UserInvocable          bool      `gorm:"not null;default:true" json:"user_invocable"`
	DisableModelInvocation bool      `gorm:"not null;default:false" json:"disable_model_invocation"`
	Content                string    `gorm:"type:text;not null;default:''" json:"content"`
	FilesJSON              string    `gorm:"type:text;not null;default:'{}'" json:"files_json"`
	Source                 string    `gorm:"type:varchar(64);not null;default:'user-cloud'" json:"source"`
	Enabled                bool      `gorm:"not null;default:true" json:"enabled"`
	CreatedAt              time.Time `json:"created_at"`
	UpdatedAt              time.Time `json:"updated_at"`
}

func (s *UserSkill) BeforeCreate(_ *gorm.DB) error {
	if s.ID == "" {
		s.ID = uuid.NewString()
	}
	if s.FilesJSON == "" {
		s.FilesJSON = "{}"
	}
	if s.Source == "" {
		s.Source = "user-cloud"
	}
	return nil
}

// MemoryEntry stores a long-term memory topic or proposal in PostgreSQL.
type MemoryEntry struct {
	ID            string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID       string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	ScopeType     string    `gorm:"type:varchar(16);not null;default:'user'" json:"scope_type"` // user | project
	ScopeID       string    `gorm:"type:varchar(128);not null;default:'default'" json:"scope_id"`
	Slug          string    `gorm:"type:varchar(128);not null" json:"slug"`
	Kind          string    `gorm:"type:varchar(32);not null;default:'topic'" json:"kind"`
	MemType       string    `gorm:"type:varchar(32);not null;default:'reference'" json:"mem_type"`
	Name          string    `gorm:"type:varchar(255);not null;default:''" json:"name"`
	Description   string    `gorm:"type:text;not null;default:''" json:"description"`
	Body          string    `gorm:"type:text;not null;default:''" json:"body"`
	LockedByUser  bool      `gorm:"not null;default:false" json:"locked_by_user"`
	Status        string    `gorm:"type:varchar(16);not null;default:'active'" json:"status"` // active | pending | rejected
	ProposedBy    string    `gorm:"type:varchar(64);not null;default:''" json:"proposed_by,omitempty"`
	ContentSHA256 string    `gorm:"type:varchar(64);not null;default:''" json:"content_sha256"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

func (m *MemoryEntry) BeforeCreate(_ *gorm.DB) error {
	if m.ID == "" {
		m.ID = uuid.NewString()
	}
	if m.ScopeType == "" {
		m.ScopeType = "user"
	}
	if m.ScopeID == "" {
		m.ScopeID = "default"
	}
	if m.Kind == "" {
		m.Kind = "topic"
	}
	if m.MemType == "" {
		m.MemType = "reference"
	}
	if m.Status == "" {
		m.Status = "active"
	}
	return nil
}

// MemoryRollout stores Stage 1 session takeaways queued for Stage 2 Auto-Dream consolidation.
type MemoryRollout struct {
	ID                string     `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID           string     `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	ScopeKey          string     `gorm:"type:varchar(160);not null" json:"scope_key"`
	SessionID         string     `gorm:"type:varchar(36);not null;default:''" json:"session_id"`
	RawTakeaways      string     `gorm:"type:text;not null;default:''" json:"raw_takeaways"`
	ConsumedByDreamAt *time.Time `json:"consumed_by_dream_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
}

func (r *MemoryRollout) BeforeCreate(_ *gorm.DB) error {
	if r.ID == "" {
		r.ID = uuid.NewString()
	}
	return nil
}
