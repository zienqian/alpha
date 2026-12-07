package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"cloud-agent-server/internal/auth"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/pkg/handsproto"
)

const PairingTTL = 10 * time.Minute

var (
	ErrPairingExpired  = errors.New("pairing code expired")
	ErrPairingConsumed = errors.New("pairing code already used")
)

// NodeDisconnector terminates an active WSS tunnel when a node is revoked.
type NodeDisconnector interface {
	Disconnect(nodeID, reason string)
	IsOnline(nodeID string) bool
}

type StartPairingInput struct {
	Hostname   string
	OS         string
	Arch       string
	Workspaces []handsproto.WorkspaceAnnouncement
}

type StartPairingResult struct {
	DeviceCode      string    `json:"device_code"`
	UserCode        string    `json:"user_code"`
	ExpiresAt       time.Time `json:"expires_at"`
	IntervalSeconds int       `json:"interval_seconds"`
}

type ApprovePairingInput struct {
	UserCode string
	NodeName string
}

type ApprovePairingResult struct {
	Node       *model.Node       `json:"node"`
	Workspaces []model.Workspace `json:"workspaces"`
}

type PollPairingResult struct {
	Status      string `json:"status"` // "pending" | "approved" | "expired"
	NodeID      string `json:"node_id,omitempty"`
	DeviceToken string `json:"device_token,omitempty"`
}

type NodeWithWorkspaces struct {
	model.Node
	Workspaces []model.Workspace `json:"workspaces"`
}

type NodeService interface {
	StartPairing(ctx context.Context, input StartPairingInput) (*StartPairingResult, error)
	ApprovePairing(ctx context.Context, ownerID string, input ApprovePairingInput) (*ApprovePairingResult, error)
	PollPairing(ctx context.Context, deviceCode string) (*PollPairingResult, error)
	ListNodes(ctx context.Context, ownerID string) ([]NodeWithWorkspaces, error)
	RevokeNode(ctx context.Context, ownerID, nodeID string) error
	UpdateWorkspacePermission(ctx context.Context, ownerID, workspaceID string, mode model.PermissionMode) (*model.Workspace, error)

	// Used by NodeHub when handsd connects over WSS.
	AuthenticateNodeToken(ctx context.Context, rawToken string) (*model.Node, error)
	RecordNodeHello(ctx context.Context, node *model.Node, hello handsproto.HelloPayload) ([]model.Workspace, error)
	MarkNodeHeartbeat(ctx context.Context, nodeID string, paused bool) error
	MarkNodeOffline(ctx context.Context, nodeID string) error
}

type nodeService struct {
	nodes        repository.NodeRepository
	pairings     repository.NodePairingRepository
	workspaces   repository.WorkspaceRepository
	disconnector NodeDisconnector
}

func NewNodeService(
	nodes repository.NodeRepository,
	pairings repository.NodePairingRepository,
	workspaces repository.WorkspaceRepository,
	disconnector NodeDisconnector,
) NodeService {
	return &nodeService{
		nodes:        nodes,
		pairings:     pairings,
		workspaces:   workspaces,
		disconnector: disconnector,
	}
}

func (s *nodeService) StartPairing(ctx context.Context, input StartPairingInput) (*StartPairingResult, error) {
	deviceCode, deviceHash, err := auth.GenerateDeviceCode()
	if err != nil {
		return nil, err
	}
	userCode, err := auth.GenerateUserCode()
	if err != nil {
		return nil, err
	}

	wsJSON, err := json.Marshal(input.Workspaces)
	if err != nil {
		return nil, err
	}

	expiresAt := time.Now().UTC().Add(PairingTTL)
	pairing := &model.NodePairing{
		DeviceCodeHash: deviceHash,
		UserCode:       userCode,
		Hostname:       strings.TrimSpace(input.Hostname),
		OS:             strings.TrimSpace(input.OS),
		Arch:           strings.TrimSpace(input.Arch),
		WorkspacesJSON: string(wsJSON),
		Status:         model.PairingStatusPending,
		ExpiresAt:      expiresAt,
	}
	if err := s.pairings.Create(ctx, pairing); err != nil {
		return nil, err
	}

	return &StartPairingResult{
		DeviceCode:      deviceCode,
		UserCode:        userCode,
		ExpiresAt:       expiresAt,
		IntervalSeconds: 2,
	}, nil
}

func (s *nodeService) ApprovePairing(ctx context.Context, ownerID string, input ApprovePairingInput) (*ApprovePairingResult, error) {
	code := auth.NormalizeUserCode(input.UserCode)
	pairing, err := s.pairings.GetByUserCode(ctx, code)
	if err != nil {
		return nil, err
	}
	if time.Now().UTC().After(pairing.ExpiresAt) {
		_ = s.pairings.MarkExpired(ctx, pairing.ID)
		return nil, ErrPairingExpired
	}
	if pairing.Status != model.PairingStatusPending {
		return nil, ErrPairingConsumed
	}

	rawToken, tokenHash, err := auth.GenerateDeviceToken()
	if err != nil {
		return nil, err
	}

	nodeName := strings.TrimSpace(input.NodeName)
	if nodeName == "" {
		nodeName = pairing.Hostname
	}
	if nodeName == "" {
		nodeName = "local-node"
	}

	node := &model.Node{
		OwnerID:   ownerID,
		Name:      nodeName,
		Kind:      model.NodeKindLocal,
		OS:        pairing.OS,
		Arch:      pairing.Arch,
		TokenHash: tokenHash,
		Status:    model.NodeStatusOffline,
	}

	var announced []handsproto.WorkspaceAnnouncement
	_ = json.Unmarshal([]byte(pairing.WorkspacesJSON), &announced)

	wsModels := make([]model.Workspace, 0, len(announced))
	for _, a := range announced {
		remoteID := strings.TrimSpace(a.RemoteID)
		if remoteID == "" {
			continue
		}
		alias := strings.TrimSpace(a.Alias)
		if alias == "" {
			alias = remoteID
		}
		wsModels = append(wsModels, model.Workspace{
			Alias:          alias,
			RemoteID:       remoteID,
			ReadOnly:       a.ReadOnly,
			PermissionMode: model.PermissionModeAsk,
		})
	}

	if err := s.pairings.ApproveAndCreateNode(ctx, pairing.ID, ownerID, node, wsModels, rawToken); err != nil {
		if errors.Is(err, repository.ErrConflict) {
			return nil, ErrPairingConsumed
		}
		return nil, err
	}

	return &ApprovePairingResult{
		Node:       node,
		Workspaces: wsModels,
	}, nil
}

func (s *nodeService) PollPairing(ctx context.Context, deviceCode string) (*PollPairingResult, error) {
	pairing, err := s.pairings.GetByDeviceCodeHash(ctx, auth.HashSecret(deviceCode))
	if err != nil {
		return nil, err
	}

	switch pairing.Status {
	case model.PairingStatusPending:
		if time.Now().UTC().After(pairing.ExpiresAt) {
			_ = s.pairings.MarkExpired(ctx, pairing.ID)
			return &PollPairingResult{Status: "expired"}, nil
		}
		return &PollPairingResult{Status: "pending"}, nil
	case model.PairingStatusApproved:
		nodeID, token, err := s.pairings.ConsumeApproved(ctx, pairing.ID)
		if errors.Is(err, repository.ErrConflict) {
			return nil, ErrPairingConsumed
		}
		if err != nil {
			return nil, err
		}
		return &PollPairingResult{
			Status:      "approved",
			NodeID:      nodeID,
			DeviceToken: token,
		}, nil
	case model.PairingStatusExpired:
		return &PollPairingResult{Status: "expired"}, nil
	case model.PairingStatusConsumed:
		return nil, ErrPairingConsumed
	default:
		return &PollPairingResult{Status: "expired"}, nil
	}
}

func (s *nodeService) ListNodes(ctx context.Context, ownerID string) ([]NodeWithWorkspaces, error) {
	nodes, err := s.nodes.ListByOwner(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	workspaces, err := s.workspaces.ListByOwner(ctx, ownerID)
	if err != nil {
		return nil, err
	}

	wsByNode := make(map[string][]model.Workspace, len(nodes))
	for _, ws := range workspaces {
		wsByNode[ws.NodeID] = append(wsByNode[ws.NodeID], ws)
	}

	result := make([]NodeWithWorkspaces, 0, len(nodes))
	for _, n := range nodes {
		if s.disconnector != nil && s.disconnector.IsOnline(n.ID) && n.Status == model.NodeStatusOffline {
			n.Status = model.NodeStatusOnline
		}
		wsList := wsByNode[n.ID]
		if wsList == nil {
			wsList = []model.Workspace{}
		}
		result = append(result, NodeWithWorkspaces{
			Node:       n,
			Workspaces: wsList,
		})
	}
	return result, nil
}

func (s *nodeService) RevokeNode(ctx context.Context, ownerID, nodeID string) error {
	if err := s.nodes.Revoke(ctx, ownerID, nodeID); err != nil {
		return err
	}
	if s.disconnector != nil {
		s.disconnector.Disconnect(nodeID, "node revoked by owner")
	}
	return nil
}

func (s *nodeService) UpdateWorkspacePermission(ctx context.Context, ownerID, workspaceID string, mode model.PermissionMode) (*model.Workspace, error) {
	return s.workspaces.UpdatePermissionMode(ctx, ownerID, workspaceID, mode)
}

func (s *nodeService) AuthenticateNodeToken(ctx context.Context, rawToken string) (*model.Node, error) {
	if !strings.HasPrefix(rawToken, auth.DeviceTokenPrefix) {
		return nil, ErrUnauthorized
	}
	node, err := s.nodes.GetByTokenHash(ctx, auth.HashSecret(rawToken))
	if errors.Is(err, repository.ErrNotFound) {
		return nil, ErrUnauthorized
	}
	if err != nil {
		return nil, err
	}
	if node.Status == model.NodeStatusRevoked {
		return nil, ErrUnauthorized
	}
	return node, nil
}

func (s *nodeService) RecordNodeHello(ctx context.Context, node *model.Node, hello handsproto.HelloPayload) ([]model.Workspace, error) {
	capsBytes, _ := json.Marshal(map[string]any{
		"protocol_version": hello.ProtocolVersion,
		"has_ripgrep":      hello.HasRipgrep,
	})
	now := time.Now().UTC()
	if err := s.nodes.UpdateHelloInfo(ctx, node.ID, hello.OS, hello.Arch, hello.DaemonVersion, string(capsBytes), now); err != nil {
		return nil, err
	}

	announced := make([]model.Workspace, 0, len(hello.Workspaces))
	for _, a := range hello.Workspaces {
		remoteID := strings.TrimSpace(a.RemoteID)
		if remoteID == "" {
			continue
		}
		alias := strings.TrimSpace(a.Alias)
		if alias == "" {
			alias = remoteID
		}
		announced = append(announced, model.Workspace{
			Alias:    alias,
			RemoteID: remoteID,
			ReadOnly: a.ReadOnly,
		})
	}
	return s.workspaces.SyncForNode(ctx, node.OwnerID, node.ID, announced)
}

func (s *nodeService) MarkNodeHeartbeat(ctx context.Context, nodeID string, paused bool) error {
	now := time.Now().UTC()
	status := model.NodeStatusOnline
	if paused {
		status = model.NodeStatusPaused
	}
	return s.nodes.UpdateStatus(ctx, nodeID, status, &now)
}

func (s *nodeService) MarkNodeOffline(ctx context.Context, nodeID string) error {
	return s.nodes.UpdateStatus(ctx, nodeID, model.NodeStatusOffline, nil)
}
