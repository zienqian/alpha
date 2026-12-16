package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// TeamEmployee represents a virtual AI teammate (HR, PM, Coder, QA, or hired specialists).
type TeamEmployee struct {
	ID                string     `gorm:"type:varchar(64);primaryKey" json:"id"`
	OwnerID           string     `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Slug              string     `gorm:"type:varchar(64);not null" json:"slug"`
	Name              string     `gorm:"type:varchar(128);not null" json:"name"`
	Initial           string     `gorm:"type:varchar(8);not null;default:'A'" json:"initial"`
	Role              string     `gorm:"type:varchar(128);not null;default:''" json:"role"`
	AvatarTone        string     `gorm:"type:varchar(32);not null;default:'indigo'" json:"avatar_tone"`
	Bio               string     `gorm:"type:text;not null;default:''" json:"bio"`
	IsHR              bool       `gorm:"not null;default:false" json:"is_hr"`
	IsCore            bool       `gorm:"not null;default:false" json:"is_core"`
	Status            string     `gorm:"type:varchar(24);not null;default:'active'" json:"status"` // active | dormant
	ModelTier         string     `gorm:"type:varchar(32);not null;default:'coding'" json:"model_tier"` // fast | reasoning | coding
	ToolPolicy        string     `gorm:"type:varchar(32);not null;default:'coding_worktree'" json:"tool_policy"`
	MountedSkillsJSON string     `gorm:"type:text;not null;default:'[]'" json:"mounted_skills_json"`
	DMRoomID          string     `gorm:"type:varchar(36);not null;default:''" json:"dm_room_id"`
	WorklogJSON       string     `gorm:"type:text;not null;default:'[]'" json:"worklog_json"`
	LastActiveAt      *time.Time `json:"last_active_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
}

func (e *TeamEmployee) BeforeCreate(_ *gorm.DB) error {
	if e.ID == "" {
		e.ID = uuid.NewString()
	}
	if e.MountedSkillsJSON == "" {
		e.MountedSkillsJSON = "[]"
	}
	if e.WorklogJSON == "" {
		e.WorklogJSON = "[]"
	}
	if e.Status == "" {
		e.Status = "active"
	}
	return nil
}

// TeamRoom represents a team channel, employee DM, or side chat.
type TeamRoom struct {
	ID             string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID        string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Kind           string    `gorm:"type:varchar(24);not null;default:'channel'" json:"kind"` // channel | dm | side_chat
	ParentRoomID   *string   `gorm:"type:varchar(36)" json:"parent_room_id,omitempty"`
	Title          string    `gorm:"type:varchar(255);not null" json:"title"`
	Goal           string    `gorm:"type:text;not null;default:''" json:"goal"`
	Mode           string    `gorm:"type:varchar(24);not null;default:'standard'" json:"mode"` // standard | race
	Origin         string    `gorm:"type:varchar(32);not null;default:'user'" json:"origin"`
	ProposerID     string    `gorm:"type:varchar(64);not null;default:''" json:"proposer_id,omitempty"`
	WorkspaceID    *string   `gorm:"type:varchar(36)" json:"workspace_id,omitempty"`
	ProjectName    string    `gorm:"type:varchar(128);not null;default:''" json:"project_name,omitempty"`
	WorktreeJSON   string    `gorm:"type:text;not null;default:''" json:"worktree_json,omitempty"`
	GHRepo         string    `gorm:"column:gh_repo;type:varchar(255);not null;default:''" json:"gh_repo,omitempty"`
	GHIssueNumber  int       `gorm:"column:gh_issue_number;not null;default:0" json:"gh_issue_number,omitempty"`
	GHIssueURL     string    `gorm:"column:gh_issue_url;type:text;not null;default:''" json:"gh_issue_url,omitempty"`
	GHPRNumber     int       `gorm:"column:gh_pr_number;not null;default:0" json:"gh_pr_number,omitempty"`
	GHPRURL        string    `gorm:"column:gh_pr_url;type:text;not null;default:''" json:"gh_pr_url,omitempty"`
	GHPRState      string    `gorm:"column:gh_pr_state;type:varchar(32);not null;default:''" json:"gh_pr_state,omitempty"`
	Status         string    `gorm:"type:varchar(32);not null;default:'active'" json:"status"` // active | running | awaiting_review | merged | closed | cancelled
	MemberIDsJSON  string    `gorm:"type:text;not null;default:'[]'" json:"member_ids_json"`
	ArtifactsJSON  string    `gorm:"type:text;not null;default:'[]'" json:"artifacts_json"`
	WriteLockOwner string    `gorm:"type:varchar(64);not null;default:''" json:"write_lock_owner,omitempty"`
	TurnsUsed      int       `gorm:"not null;default:0" json:"turns_used"`
	MaxTurns       int       `gorm:"not null;default:24" json:"max_turns"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

func (r *TeamRoom) BeforeCreate(_ *gorm.DB) error {
	if r.ID == "" {
		r.ID = uuid.NewString()
	}
	if r.Kind == "" {
		r.Kind = "channel"
	}
	if r.Mode == "" {
		r.Mode = "standard"
	}
	if r.Origin == "" {
		r.Origin = "user"
	}
	if r.Status == "" {
		r.Status = "active"
	}
	if r.MemberIDsJSON == "" {
		r.MemberIDsJSON = "[]"
	}
	if r.ArtifactsJSON == "" {
		r.ArtifactsJSON = "[]"
	}
	if r.MaxTurns <= 0 {
		r.MaxTurns = 24
	}
	return nil
}

// TeamMessage represents a message posted in a TeamRoom.
type TeamMessage struct {
	ID               string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	RoomID           string    `gorm:"type:varchar(36);not null;index" json:"room_id"`
	OwnerID          string    `gorm:"type:varchar(36);not null" json:"owner_id"`
	AuthorKind       string    `gorm:"type:varchar(24);not null;default:'user'" json:"author_kind"` // user | employee | system
	AuthorID         string    `gorm:"type:varchar(64);not null;default:''" json:"author_id"`
	Content          string    `gorm:"type:text;not null;default:''" json:"content"`
	Kind             string    `gorm:"type:varchar(32);not null;default:'message'" json:"kind"`
	ReplyToMessageID string    `gorm:"type:varchar(36);not null;default:''" json:"reply_to_message_id,omitempty"`
	SideChatRoomID   string    `gorm:"type:varchar(36);not null;default:''" json:"side_chat_room_id,omitempty"`
	DeliverMetaJSON  string    `gorm:"type:text;not null;default:''" json:"deliver_meta_json,omitempty"`
	TraceSummary     string    `gorm:"type:text;not null;default:''" json:"trace_summary,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
}

func (m *TeamMessage) BeforeCreate(_ *gorm.DB) error {
	if m.ID == "" {
		m.ID = uuid.NewString()
	}
	if m.Kind == "" {
		m.Kind = "message"
	}
	return nil
}

// TeamCultureRule stores a distilled team engineering taste / culture guideline.
type TeamCultureRule struct {
	ID           string    `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID      string    `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Rule         string    `gorm:"type:text;not null" json:"rule"`
	SourceRoomID string    `gorm:"type:varchar(36);not null;default:''" json:"source_room_id,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

func (c *TeamCultureRule) BeforeCreate(_ *gorm.DB) error {
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	return nil
}

// TeamAutonomyConfig governs proactive team patrol proposals per user.
type TeamAutonomyConfig struct {
	OwnerID           string     `gorm:"type:varchar(36);primaryKey" json:"owner_id"`
	Enabled           bool       `gorm:"not null;default:false" json:"enabled"`
	DailyMaxProposals int        `gorm:"not null;default:3" json:"daily_max_proposals"`
	QuietHoursOnly    bool       `gorm:"not null;default:false" json:"quiet_hours_only"`
	WorkspaceIDsJSON  string     `gorm:"type:text;not null;default:'[]'" json:"workspace_ids_json"`
	ProposalsToday    int        `gorm:"not null;default:0" json:"proposals_today"`
	ProposalsDateUTC  string     `gorm:"type:varchar(16);not null;default:''" json:"proposals_date_utc"`
	LastPatrolAt      *time.Time `json:"last_patrol_at,omitempty"`
	UpdatedAt         time.Time  `json:"updated_at"`
}
