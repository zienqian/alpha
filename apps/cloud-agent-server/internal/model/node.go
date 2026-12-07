package model

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type NodeKind string

const (
	NodeKindLocal        NodeKind = "local"
	NodeKindCloudSandbox NodeKind = "cloud_sandbox"
)

type NodeStatus string

const (
	NodeStatusOnline  NodeStatus = "online"
	NodeStatusOffline NodeStatus = "offline"
	NodeStatusPaused  NodeStatus = "paused"
	NodeStatusRevoked NodeStatus = "revoked"
)

// Node represents a paired handsd execution node (either a user's local machine or a cloud sandbox).
type Node struct {
	ID               string         `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID          string         `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	Name             string         `gorm:"type:varchar(128);not null" json:"name"`
	Kind             NodeKind       `gorm:"type:varchar(32);not null;default:'local'" json:"kind"`
	OS               string         `gorm:"type:varchar(32);not null;default:''" json:"os"`
	Arch             string         `gorm:"type:varchar(32);not null;default:''" json:"arch"`
	Version          string         `gorm:"type:varchar(64);not null;default:''" json:"version"`
	TokenHash        string         `gorm:"type:varchar(64);not null;uniqueIndex" json:"-"`
	Status           NodeStatus     `gorm:"type:varchar(32);not null;default:'offline';index" json:"status"`
	CapabilitiesJSON string         `gorm:"type:text;not null;default:'{}'" json:"capabilities_json"`
	LastSeenAt       *time.Time     `json:"last_seen_at,omitempty"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
	DeletedAt        gorm.DeletedAt `gorm:"index" json:"-"`
}

func (n *Node) BeforeCreate(_ *gorm.DB) error {
	if n.ID == "" {
		n.ID = uuid.NewString()
	}
	if n.Kind == "" {
		n.Kind = NodeKindLocal
	}
	if n.Status == "" {
		n.Status = NodeStatusOffline
	}
	if n.CapabilitiesJSON == "" {
		n.CapabilitiesJSON = "{}"
	}
	return nil
}

type PairingStatus string

const (
	PairingStatusPending  PairingStatus = "pending"
	PairingStatusApproved PairingStatus = "approved"
	PairingStatusConsumed PairingStatus = "consumed"
	PairingStatusExpired  PairingStatus = "expired"
)

// NodePairing tracks an RFC-8628-style device pairing session.
type NodePairing struct {
	ID             string        `gorm:"type:varchar(36);primaryKey" json:"id"`
	DeviceCodeHash string        `gorm:"type:varchar(64);not null;uniqueIndex" json:"-"`
	UserCode       string        `gorm:"type:varchar(16);not null;uniqueIndex" json:"user_code"`
	Hostname       string        `gorm:"type:varchar(255);not null;default:''" json:"hostname"`
	OS             string        `gorm:"type:varchar(32);not null;default:''" json:"os"`
	Arch           string        `gorm:"type:varchar(32);not null;default:''" json:"arch"`
	WorkspacesJSON string        `gorm:"type:text;not null;default:'[]'" json:"workspaces_json"`
	Status         PairingStatus `gorm:"type:varchar(32);not null;default:'pending';index" json:"status"`
	ApprovedUserID *string       `gorm:"type:varchar(36)" json:"approved_user_id,omitempty"`
	NodeID         *string       `gorm:"type:varchar(36)" json:"node_id,omitempty"`
	IssuedToken    string        `gorm:"type:text;not null;default:''" json:"-"`
	ExpiresAt      time.Time     `gorm:"index" json:"expires_at"`
	CreatedAt      time.Time     `json:"created_at"`
	UpdatedAt      time.Time     `json:"updated_at"`
}

func (p *NodePairing) BeforeCreate(_ *gorm.DB) error {
	if p.ID == "" {
		p.ID = uuid.NewString()
	}
	if p.Status == "" {
		p.Status = PairingStatusPending
	}
	if p.WorkspacesJSON == "" {
		p.WorkspacesJSON = "[]"
	}
	return nil
}

type PermissionMode string

const (
	PermissionModeAsk  PermissionMode = "ask"
	PermissionModeAuto PermissionMode = "auto"
	PermissionModeFull PermissionMode = "full"
)

// Workspace maps a tenant-visible alias to a remote workspace ID registered on a Node.
type Workspace struct {
	ID             string         `gorm:"type:varchar(36);primaryKey" json:"id"`
	OwnerID        string         `gorm:"type:varchar(36);not null;index" json:"owner_id"`
	NodeID         string         `gorm:"type:varchar(36);not null;index" json:"node_id"`
	Alias          string         `gorm:"type:varchar(128);not null" json:"alias"`
	RemoteID       string         `gorm:"type:varchar(128);not null" json:"remote_id"`
	ReadOnly       bool           `gorm:"not null;default:false" json:"read_only"`
	PermissionMode PermissionMode `gorm:"type:varchar(16);not null;default:'ask'" json:"permission_mode"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      time.Time      `json:"updated_at"`
}

func (w *Workspace) BeforeCreate(_ *gorm.DB) error {
	if w.ID == "" {
		w.ID = uuid.NewString()
	}
	if w.PermissionMode == "" {
		w.PermissionMode = PermissionModeAsk
	}
	return nil
}
