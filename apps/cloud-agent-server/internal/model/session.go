package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type SessionStatus string

const (
	SessionStatusActive   SessionStatus = "active"
	SessionStatusArchived SessionStatus = "archived"
)

// Session is the durable multi-turn conversation container owned by the cloud control plane.
// A nil WorkspaceID denotes a pure cloud conversation with zero node dependency.
type Session struct {
	ID               string         `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID          string         `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	AgentID          string         `gorm:"type:varchar(36);not null;index" json:"agent_id"`
	WorkspaceID      *string        `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Title            string         `gorm:"type:varchar(255);not null;default:''" json:"title"`
	TitleStatus      string         `gorm:"type:varchar(16);not null;default:'ready'" json:"title_status"`
	Status           SessionStatus  `gorm:"type:varchar(32);not null;default:'active'" json:"status"`
	PermissionMode   string         `gorm:"type:varchar(16);not null;default:'ask'" json:"permission_mode"`
	InteractionMode  string         `gorm:"type:varchar(16);not null;default:'default'" json:"interaction_mode"`
	ReasoningEffort  string         `gorm:"type:varchar(16);not null;default:'off'" json:"reasoning_effort"`
	ProviderID       string         `gorm:"type:varchar(128);not null;default:''" json:"provider_id,omitempty"`
	ModelID          string         `gorm:"type:varchar(128);not null;default:''" json:"model_id,omitempty"`
	PlanJSON         string         `gorm:"type:text;not null;default:''" json:"plan_json,omitempty"`
	WorktreeJSON     string         `gorm:"type:text;not null;default:''" json:"worktree_json,omitempty"`
	ContextUsageJSON string         `gorm:"type:text;not null;default:''" json:"context_usage_json,omitempty"`
	SessionUsageJSON string         `gorm:"type:text;not null;default:''" json:"session_usage_json,omitempty"`
	ParentSessionID  *string        `gorm:"type:varchar(36)" json:"parent_session_id,omitempty"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
	DeletedAt        gorm.DeletedAt `gorm:"index" json:"-"`
}

func (s *Session) BeforeCreate(_ *gorm.DB) error {
	if s.ID == "" {
		s.ID = uuid.NewString()
	}
	if s.Status == "" {
		s.Status = SessionStatusActive
	}
	if s.PermissionMode == "" {
		s.PermissionMode = "ask"
	}
	if s.InteractionMode == "" {
		s.InteractionMode = "default"
	}
	if s.ReasoningEffort == "" {
		s.ReasoningEffort = "off"
	}
	if s.TitleStatus == "" {
		s.TitleStatus = "ready"
	}
	return nil
}

type RunStatus string

const (
	RunStatusQueued           RunStatus = "queued"
	RunStatusRunning          RunStatus = "running"
	RunStatusAwaitingApproval RunStatus = "awaiting_approval"
	RunStatusWaitingNode      RunStatus = "waiting_node"
	RunStatusCompleted        RunStatus = "completed"
	RunStatusCancelled        RunStatus = "cancelled"
	RunStatusFailed           RunStatus = "failed"
)

// Run tracks one asynchronous execution turn in a Session.
type Run struct {
	ID           string     `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID    string     `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID      string     `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	RequestID    string     `gorm:"type:varchar(128);not null" json:"request_id"`
	Status       RunStatus  `gorm:"type:varchar(32);not null;default:'queued';index" json:"status"`
	InputText    string     `gorm:"type:text;not null;default:''" json:"input_text"`
	StepCount    int        `gorm:"not null;default:0" json:"step_count"`
	InputTokens  int        `gorm:"not null;default:0" json:"input_tokens"`
	OutputTokens int        `gorm:"not null;default:0" json:"output_tokens"`
	ErrorCode    string     `gorm:"type:varchar(64);not null;default:''" json:"error_code,omitempty"`
	ErrorMessage string     `gorm:"type:text;not null;default:''" json:"error_message,omitempty"`
	StartedAt    *time.Time `json:"started_at,omitempty"`
	FinishedAt   *time.Time `json:"finished_at,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

func (r *Run) BeforeCreate(_ *gorm.DB) error {
	if r.ID == "" {
		r.ID = uuid.NewString()
	}
	if r.Status == "" {
		r.Status = RunStatusQueued
	}
	return nil
}

// Message is an archived conversation entry in a Session.
type Message struct {
	ID          string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID   string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	RunID       *string   `gorm:"type:varchar(36);index" json:"run_id,omitempty"`
	Seq         int       `gorm:"not null" json:"seq"`
	Role        string    `gorm:"type:varchar(32);not null" json:"role"`
	ContentJSON string    `gorm:"type:text;not null;default:'{}'" json:"content_json"`
	CreatedAt   time.Time `json:"created_at"`
}

func (m *Message) BeforeCreate(_ *gorm.DB) error {
	if m.ID == "" {
		m.ID = uuid.NewString()
	}
	if m.ContentJSON == "" {
		m.ContentJSON = "{}"
	}
	return nil
}

type ApprovalStatus string

const (
	ApprovalStatusPending  ApprovalStatus = "pending"
	ApprovalStatusApproved ApprovalStatus = "approved"
	ApprovalStatusDenied   ApprovalStatus = "denied"
	ApprovalStatusExpired  ApprovalStatus = "expired"
)

// ToolApproval records a human-in-the-loop decision bound to a specific call digest.
type ToolApproval struct {
	ID          string         `gorm:"type:varchar(36);primaryKey" json:"id"`
	RunID       string         `gorm:"type:varchar(36);not null;index" json:"run_id"`
	CallID      string         `gorm:"type:varchar(128);not null;uniqueIndex" json:"call_id"`
	ToolName    string         `gorm:"type:varchar(128);not null" json:"tool_name"`
	Digest      string         `gorm:"type:varchar(64);not null" json:"digest"`
	PreviewJSON string         `gorm:"type:text;not null;default:'{}'" json:"preview_json"`
	Status      ApprovalStatus `gorm:"type:varchar(32);not null;default:'pending';index" json:"status"`
	DecidedAt   *time.Time     `json:"decided_at,omitempty"`
	CreatedAt   time.Time      `json:"created_at"`
	UpdatedAt   time.Time      `json:"updated_at"`
}

func (a *ToolApproval) BeforeCreate(_ *gorm.DB) error {
	if a.ID == "" {
		a.ID = uuid.NewString()
	}
	if a.Status == "" {
		a.Status = ApprovalStatusPending
	}
	if a.PreviewJSON == "" {
		a.PreviewJSON = "{}"
	}
	return nil
}

// RunEvent is an append-only event record whose monotonic ID serves as SSE Last-Event-ID.
type RunEvent struct {
	ID          int64     `gorm:"primaryKey;autoIncrement" json:"id"`
	RunID       string    `gorm:"type:varchar(36);not null;index" json:"run_id"`
	SessionID   string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	Type        string    `gorm:"type:varchar(64);not null" json:"type"`
	PayloadJSON string    `gorm:"type:text;not null;default:'{}'" json:"payload_json"`
	CreatedAt   time.Time `json:"created_at"`
}
