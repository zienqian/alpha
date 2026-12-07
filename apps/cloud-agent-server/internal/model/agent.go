package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type AgentStatus string

const (
	AgentStatusIdle    AgentStatus = "idle"
	AgentStatusRunning AgentStatus = "running"
	AgentStatusPaused  AgentStatus = "paused"
	AgentStatusError   AgentStatus = "error"
)

// Agent represents a tenant-scoped cloud agent definition stored in the database.
type Agent struct {
	ID             string         `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID        string         `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Name           string         `gorm:"type:varchar(128);not null;index" json:"name"`
	Description    string         `gorm:"type:text;not null;default:''" json:"description"`
	Model          string         `gorm:"type:varchar(128);not null" json:"model"`
	SystemPrompt   string         `gorm:"type:text;not null;default:''" json:"system_prompt"`
	MaxSteps       int            `gorm:"not null;default:24" json:"max_steps"`
	ToolPolicyJSON string         `gorm:"type:text;not null;default:'{}'" json:"tool_policy_json"`
	Status         AgentStatus    `gorm:"type:varchar(32);not null;default:'idle';index" json:"status"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      time.Time      `json:"updated_at"`
	DeletedAt      gorm.DeletedAt `gorm:"index" json:"-"`
}

func (a *Agent) BeforeCreate(_ *gorm.DB) error {
	if a.ID == "" {
		a.ID = uuid.NewString()
	}
	if a.Status == "" {
		a.Status = AgentStatusIdle
	}
	if a.MaxSteps <= 0 {
		a.MaxSteps = 24
	}
	if a.ToolPolicyJSON == "" {
		a.ToolPolicyJSON = "{}"
	}
	return nil
}
