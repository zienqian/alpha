package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// SessionQueueItem represents a queued or steering user request waiting on an active session run.
type SessionQueueItem struct {
	ID                string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID         string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID           string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	RequestID         string    `gorm:"type:varchar(128);not null" json:"request_id"`
	InputText         string    `gorm:"type:text;not null;default:''" json:"input_text"`
	AttachmentIDsJSON string    `gorm:"type:text;not null;default:'[]'" json:"attachment_ids_json"`
	Steering          bool      `gorm:"not null;default:false" json:"steering"`
	Position          int       `gorm:"not null;default:0" json:"position"`
	Status            string    `gorm:"type:varchar(24);not null;default:'queued'" json:"status"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

func (q *SessionQueueItem) BeforeCreate(_ *gorm.DB) error {
	if q.ID == "" {
		q.ID = uuid.NewString()
	}
	if q.Status == "" {
		q.Status = "queued"
	}
	if q.AttachmentIDsJSON == "" {
		q.AttachmentIDsJSON = "[]"
	}
	return nil
}

// SessionUpload stores an uploaded file or image attachment in PostgreSQL.
type SessionUpload struct {
	ID        string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID   string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	Name      string    `gorm:"type:varchar(255);not null" json:"name"`
	MediaType string    `gorm:"type:varchar(128);not null;default:'application/octet-stream'" json:"media_type"`
	Size      int64     `gorm:"not null;default:0" json:"size"`
	SHA256    string    `gorm:"type:varchar(64);not null;default:''" json:"sha256"`
	Data      []byte    `gorm:"type:bytea;not null" json:"-"`
	CreatedAt time.Time `json:"created_at"`
}

func (u *SessionUpload) BeforeCreate(_ *gorm.DB) error {
	if u.ID == "" {
		u.ID = uuid.NewString()
	}
	if u.MediaType == "" {
		u.MediaType = "application/octet-stream"
	}
	return nil
}

// FileCheckpoint captures pre-edit file state for turn-level rewind.
type FileCheckpoint struct {
	ID            string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID     string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID       string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	TurnIndex     int       `gorm:"not null" json:"turn_index"`
	Path          string    `gorm:"type:text;not null" json:"path"`
	BeforeExisted bool      `gorm:"not null;default:false" json:"before_existed"`
	BeforeContent []byte    `gorm:"type:bytea" json:"-"`
	BeforeSHA256  string    `gorm:"type:varchar(64);not null;default:''" json:"before_sha256"`
	AfterSHA256   string    `gorm:"type:varchar(64);not null;default:''" json:"after_sha256"`
	EditCount     int       `gorm:"not null;default:1" json:"edit_count"`
	Bytes         int64     `gorm:"not null;default:0" json:"bytes"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

func (c *FileCheckpoint) BeforeCreate(_ *gorm.DB) error {
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	if c.EditCount <= 0 {
		c.EditCount = 1
	}
	return nil
}

// ContextCheckpoint persists compacted conversation context snapshots.
type ContextCheckpoint struct {
	ID          string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	SessionID   string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID     string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	PayloadJSON string    `gorm:"type:text;not null;default:'{}'" json:"payload_json"`
	CreatedAt   time.Time `json:"created_at"`
}

func (c *ContextCheckpoint) BeforeCreate(_ *gorm.DB) error {
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	if c.PayloadJSON == "" {
		c.PayloadJSON = "{}"
	}
	return nil
}

// SessionArtifact stores immutable content-addressed tool/file evidence.
type SessionArtifact struct {
	ID           string    `gorm:"type:varchar(128);primaryKey" json:"id"`
	SessionID    string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	OwnerID      string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	ReplyID      string    `gorm:"type:varchar(128);not null;default:''" json:"reply_id,omitempty"`
	Path         string    `gorm:"type:text;not null;default:''" json:"path,omitempty"`
	SHA256       string    `gorm:"type:varchar(64);not null;default:''" json:"sha256"`
	Bytes        int64     `gorm:"not null;default:0" json:"bytes"`
	MetadataJSON string    `gorm:"type:text;not null;default:'{}'" json:"metadata_json"`
	Content      []byte    `gorm:"type:bytea;not null" json:"-"`
	CreatedAt    time.Time `json:"created_at"`
}

func (a *SessionArtifact) BeforeCreate(_ *gorm.DB) error {
	if a.ID == "" {
		a.ID = uuid.NewString()
	}
	if a.MetadataJSON == "" {
		a.MetadataJSON = "{}"
	}
	return nil
}

// TraceRun persists structured execution traces (summary, timeline body, spans) in PostgreSQL.
type TraceRun struct {
	TraceID     string    `gorm:"column:trace_id;type:varchar(64);primaryKey" json:"trace_id"`
	OwnerID     string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	SessionID   string    `gorm:"type:varchar(36);not null;index" json:"session_id"`
	RunID       string    `gorm:"type:varchar(36);not null;default:''" json:"run_id"`
	ReplyID     string    `gorm:"type:varchar(128);not null;default:''" json:"reply_id,omitempty"`
	Status      string    `gorm:"type:varchar(32);not null;default:'running'" json:"status"`
	Revision    int       `gorm:"not null;default:1" json:"revision"`
	StartedAt   time.Time `json:"started_at"`
	SummaryJSON string    `gorm:"type:text;not null;default:'{}'" json:"summary_json"`
	BodyJSON    string    `gorm:"type:text;not null;default:'{}'" json:"body_json"`
	SpansJSON   string    `gorm:"type:text;not null;default:'[]'" json:"spans_json"`
	Bytes       int64     `gorm:"not null;default:0" json:"bytes"`
	UpdatedAt   time.Time `json:"updated_at"`
}

func (t *TraceRun) BeforeCreate(_ *gorm.DB) error {
	if t.TraceID == "" {
		t.TraceID = uuid.NewString()
	}
	if t.Revision <= 0 {
		t.Revision = 1
	}
	if t.SummaryJSON == "" {
		t.SummaryJSON = "{}"
	}
	if t.BodyJSON == "" {
		t.BodyJSON = "{}"
	}
	if t.SpansJSON == "" {
		t.SpansJSON = "[]"
	}
	return nil
}
