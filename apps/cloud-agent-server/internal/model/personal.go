package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// PersonalMessage is an entry in the user's Alfi personal assistant timeline.
type PersonalMessage struct {
	ID           string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID      string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Role         string    `gorm:"type:varchar(16);not null" json:"role"` // user | assistant | notice
	Content      string    `gorm:"type:text;not null;default:''" json:"content"`
	Kind         string    `gorm:"type:varchar(32);not null;default:'text'" json:"kind"`
	MetadataJSON string    `gorm:"type:text;not null;default:'{}'" json:"metadata_json,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

func (m *PersonalMessage) BeforeCreate(_ *gorm.DB) error {
	if m.ID == "" {
		m.ID = uuid.NewString()
	}
	if m.Kind == "" {
		m.Kind = "text"
	}
	if m.MetadataJSON == "" {
		m.MetadataJSON = "{}"
	}
	return nil
}

// PersonalTask represents a background orchestrated task spawned by Alfi or a Schedule.
type PersonalTask struct {
	ID                 string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID            string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	ShortID            string    `gorm:"type:varchar(16);not null" json:"short_id"`
	Title              string    `gorm:"type:varchar(255);not null" json:"title"`
	Goal               string    `gorm:"type:text;not null;default:''" json:"goal"`
	Kind               string    `gorm:"type:varchar(32);not null;default:'research'" json:"kind"` // personal_doc | research | coding
	WorkspaceID        *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	SessionID          *string   `gorm:"type:varchar(36)" json:"session_id,omitempty"`
	RunID              *string   `gorm:"type:varchar(36)" json:"run_id,omitempty"`
	Status             string    `gorm:"type:varchar(32);not null;default:'queued'" json:"status"` // queued | running | awaiting_confirm | completed | failed | cancelled
	PendingConfirmJSON string    `gorm:"type:text;not null;default:''" json:"pending_confirm_json,omitempty"`
	ResultSummary      string    `gorm:"type:text;not null;default:''" json:"result_summary,omitempty"`
	OutputRef          string    `gorm:"type:text;not null;default:''" json:"output_ref,omitempty"`
	LastActivityAt     time.Time `json:"last_activity_at"`
	CreatedAt          time.Time `json:"created_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

func (t *PersonalTask) BeforeCreate(_ *gorm.DB) error {
	if t.ID == "" {
		t.ID = uuid.NewString()
	}
	if t.ShortID == "" {
		t.ShortID = t.ID[:8]
	}
	if t.Kind == "" {
		t.Kind = "research"
	}
	if t.Status == "" {
		t.Status = "queued"
	}
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = time.Now().UTC()
	}
	return nil
}

// PersonalConnector represents an external service integration (github, notion, linear, webhook, mcp_http).
type PersonalConnector struct {
	ID            string     `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID       string     `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Type          string     `gorm:"type:varchar(32);not null" json:"type"`
	Name          string     `gorm:"type:varchar(128);not null" json:"name"`
	Enabled       bool       `gorm:"not null;default:true" json:"enabled"`
	ConfigJSON    string     `gorm:"type:text;not null;default:'{}'" json:"config_json"`
	SecretValue   string     `gorm:"type:text;not null;default:''" json:"-"`
	Status        string     `gorm:"type:varchar(32);not null;default:'configured'" json:"status"`
	StatusMessage string     `gorm:"type:text;not null;default:''" json:"status_message,omitempty"`
	LastCheckedAt *time.Time `json:"last_checked_at,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

func (c *PersonalConnector) BeforeCreate(_ *gorm.DB) error {
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	if c.ConfigJSON == "" {
		c.ConfigJSON = "{}"
	}
	if c.Status == "" {
		c.Status = "configured"
	}
	return nil
}

// PersonalSchedule defines a recurring cron or interval prompt execution.
type PersonalSchedule struct {
	ID                 string     `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID            string     `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Name               string     `gorm:"type:varchar(128);not null" json:"name"`
	Prompt             string     `gorm:"type:text;not null" json:"prompt"`
	WorkspaceID        *string    `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	Expression         string     `gorm:"type:varchar(128);not null" json:"expression"`
	AutoArchiveNoop    bool       `gorm:"not null;default:false" json:"auto_archive_noop"`
	Enabled            bool       `gorm:"not null;default:true" json:"enabled"`
	SourceSessionID    string     `gorm:"type:varchar(36);not null;default:''" json:"source_session_id,omitempty"`
	SourceSessionTitle string     `gorm:"type:varchar(255);not null;default:''" json:"source_session_title,omitempty"`
	LastRunAt          *time.Time `json:"last_run_at,omitempty"`
	LastRunStatus      string     `gorm:"type:varchar(32);not null;default:''" json:"last_run_status,omitempty"`
	NextRunAt          *time.Time `json:"next_run_at,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
	UpdatedAt          time.Time  `json:"updated_at"`
}

func (s *PersonalSchedule) BeforeCreate(_ *gorm.DB) error {
	if s.ID == "" {
		s.ID = uuid.NewString()
	}
	return nil
}

// PersonalScheduleRun records an individual firing of a PersonalSchedule.
type PersonalScheduleRun struct {
	ID         string     `gorm:"type:varchar(36);primaryKey" json:"id"`
	ScheduleID string     `gorm:"type:varchar(36);not null;index" json:"schedule_id"`
	OwnerID    string     `gorm:"type:varchar(36);not null" json:"owner_id"`
	TaskID     string     `gorm:"type:varchar(36);not null;default:''" json:"task_id,omitempty"`
	Status     string     `gorm:"type:varchar(32);not null;default:'running'" json:"status"`
	Summary    string     `gorm:"type:text;not null;default:''" json:"summary,omitempty"`
	Noop       bool       `gorm:"not null;default:false" json:"noop"`
	StartedAt  time.Time  `json:"started_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
}

func (r *PersonalScheduleRun) BeforeCreate(_ *gorm.DB) error {
	if r.ID == "" {
		r.ID = uuid.NewString()
	}
	if r.Status == "" {
		r.Status = "running"
	}
	return nil
}
