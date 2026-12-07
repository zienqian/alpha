package repository

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"

	"cloud-agent-server/internal/model"
)

type NodeRepository interface {
	Create(ctx context.Context, node *model.Node) error
	GetByID(ctx context.Context, ownerID, id string) (*model.Node, error)
	GetByTokenHash(ctx context.Context, tokenHash string) (*model.Node, error)
	ListByOwner(ctx context.Context, ownerID string) ([]model.Node, error)
	UpdateStatus(ctx context.Context, id string, status model.NodeStatus, lastSeen *time.Time) error
	UpdateHelloInfo(ctx context.Context, id, osName, arch, version, capabilitiesJSON string, seenAt time.Time) error
	Revoke(ctx context.Context, ownerID, id string) error
}

type gormNodeRepository struct {
	db *gorm.DB
}

func NewNodeRepository(db *gorm.DB) NodeRepository {
	return &gormNodeRepository{db: db}
}

func (r *gormNodeRepository) Create(ctx context.Context, node *model.Node) error {
	if err := r.db.WithContext(ctx).Create(node).Error; err != nil {
		if isUniqueConstraintError(err) {
			return ErrConflict
		}
		return err
	}
	return nil
}

func (r *gormNodeRepository) GetByID(ctx context.Context, ownerID, id string) (*model.Node, error) {
	var node model.Node
	err := r.db.WithContext(ctx).First(&node, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &node, nil
}

func (r *gormNodeRepository) GetByTokenHash(ctx context.Context, tokenHash string) (*model.Node, error) {
	var node model.Node
	err := r.db.WithContext(ctx).First(&node, "token_hash = ?", tokenHash).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &node, nil
}

func (r *gormNodeRepository) ListByOwner(ctx context.Context, ownerID string) ([]model.Node, error) {
	var nodes []model.Node
	if err := r.db.WithContext(ctx).
		Where("owner_id = ?", ownerID).
		Order("created_at DESC").
		Find(&nodes).Error; err != nil {
		return nil, err
	}
	return nodes, nil
}

func (r *gormNodeRepository) UpdateStatus(ctx context.Context, id string, status model.NodeStatus, lastSeen *time.Time) error {
	updates := map[string]any{
		"status":     status,
		"updated_at": time.Now().UTC(),
	}
	if lastSeen != nil {
		updates["last_seen_at"] = *lastSeen
	}
	return r.db.WithContext(ctx).Model(&model.Node{}).Where("id = ?", id).Updates(updates).Error
}

func (r *gormNodeRepository) UpdateHelloInfo(ctx context.Context, id, osName, arch, version, capabilitiesJSON string, seenAt time.Time) error {
	updates := map[string]any{
		"os":                osName,
		"arch":              arch,
		"version":           version,
		"capabilities_json": capabilitiesJSON,
		"status":            model.NodeStatusOnline,
		"last_seen_at":      seenAt,
		"updated_at":        seenAt,
	}
	return r.db.WithContext(ctx).Model(&model.Node{}).Where("id = ?", id).Updates(updates).Error
}

func (r *gormNodeRepository) Revoke(ctx context.Context, ownerID, id string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		now := time.Now().UTC()
		res := tx.Model(&model.Node{}).
			Where("id = ? AND owner_id = ?", id, ownerID).
			Updates(map[string]any{
				"status":     model.NodeStatusRevoked,
				"updated_at": now,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrNotFound
		}
		return tx.Delete(&model.Node{}, "id = ? AND owner_id = ?", id, ownerID).Error
	})
}

type NodePairingRepository interface {
	Create(ctx context.Context, pairing *model.NodePairing) error
	GetByUserCode(ctx context.Context, userCode string) (*model.NodePairing, error)
	GetByDeviceCodeHash(ctx context.Context, deviceCodeHash string) (*model.NodePairing, error)
	ApproveAndCreateNode(ctx context.Context, pairingID, userID string, node *model.Node, workspaces []model.Workspace, issuedToken string) error
	ConsumeApproved(ctx context.Context, pairingID string) (nodeID string, issuedToken string, err error)
	MarkExpired(ctx context.Context, pairingID string) error
}

type gormNodePairingRepository struct {
	db *gorm.DB
}

func NewNodePairingRepository(db *gorm.DB) NodePairingRepository {
	return &gormNodePairingRepository{db: db}
}

func (r *gormNodePairingRepository) Create(ctx context.Context, pairing *model.NodePairing) error {
	if err := r.db.WithContext(ctx).Create(pairing).Error; err != nil {
		if isUniqueConstraintError(err) {
			return ErrConflict
		}
		return err
	}
	return nil
}

func (r *gormNodePairingRepository) GetByUserCode(ctx context.Context, userCode string) (*model.NodePairing, error) {
	var p model.NodePairing
	err := r.db.WithContext(ctx).First(&p, "user_code = ?", userCode).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &p, nil
}

func (r *gormNodePairingRepository) GetByDeviceCodeHash(ctx context.Context, deviceCodeHash string) (*model.NodePairing, error) {
	var p model.NodePairing
	err := r.db.WithContext(ctx).First(&p, "device_code_hash = ?", deviceCodeHash).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &p, nil
}

func (r *gormNodePairingRepository) ApproveAndCreateNode(
	ctx context.Context,
	pairingID, userID string,
	node *model.Node,
	workspaces []model.Workspace,
	issuedToken string,
) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		now := time.Now().UTC()
		if err := tx.Create(node).Error; err != nil {
			return err
		}
		for i := range workspaces {
			workspaces[i].NodeID = node.ID
			workspaces[i].OwnerID = userID
			if err := tx.Create(&workspaces[i]).Error; err != nil {
				return err
			}
		}

		res := tx.Model(&model.NodePairing{}).
			Where("id = ? AND status = ? AND expires_at > ?", pairingID, model.PairingStatusPending, now).
			Updates(map[string]any{
				"status":           model.PairingStatusApproved,
				"approved_user_id": userID,
				"node_id":          node.ID,
				"issued_token":     issuedToken,
				"updated_at":       now,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrConflict
		}
		return nil
	})
}

func (r *gormNodePairingRepository) ConsumeApproved(ctx context.Context, pairingID string) (string, string, error) {
	var (
		nodeID      string
		issuedToken string
	)
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var p model.NodePairing
		if err := tx.First(&p, "id = ?", pairingID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		if p.Status != model.PairingStatusApproved || p.NodeID == nil || p.IssuedToken == "" {
			return ErrConflict
		}
		nodeID = *p.NodeID
		issuedToken = p.IssuedToken

		res := tx.Model(&model.NodePairing{}).
			Where("id = ? AND status = ?", pairingID, model.PairingStatusApproved).
			Updates(map[string]any{
				"status":       model.PairingStatusConsumed,
				"issued_token": "",
				"updated_at":   time.Now().UTC(),
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrConflict
		}
		return nil
	})
	return nodeID, issuedToken, err
}

func (r *gormNodePairingRepository) MarkExpired(ctx context.Context, pairingID string) error {
	return r.db.WithContext(ctx).
		Model(&model.NodePairing{}).
		Where("id = ? AND status = ?", pairingID, model.PairingStatusPending).
		Updates(map[string]any{
			"status":     model.PairingStatusExpired,
			"updated_at": time.Now().UTC(),
		}).Error
}

type WorkspaceRepository interface {
	ListByOwner(ctx context.Context, ownerID string) ([]model.Workspace, error)
	ListByNode(ctx context.Context, nodeID string) ([]model.Workspace, error)
	GetByID(ctx context.Context, ownerID, id string) (*model.Workspace, error)
	SyncForNode(ctx context.Context, ownerID, nodeID string, announced []model.Workspace) ([]model.Workspace, error)
	UpdatePermissionMode(ctx context.Context, ownerID, id string, mode model.PermissionMode) (*model.Workspace, error)
}

type gormWorkspaceRepository struct {
	db *gorm.DB
}

func NewWorkspaceRepository(db *gorm.DB) WorkspaceRepository {
	return &gormWorkspaceRepository{db: db}
}

func (r *gormWorkspaceRepository) ListByOwner(ctx context.Context, ownerID string) ([]model.Workspace, error) {
	var list []model.Workspace
	if err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("created_at ASC").Find(&list).Error; err != nil {
		return nil, err
	}
	return list, nil
}

func (r *gormWorkspaceRepository) ListByNode(ctx context.Context, nodeID string) ([]model.Workspace, error) {
	var list []model.Workspace
	if err := r.db.WithContext(ctx).Where("node_id = ?", nodeID).Order("created_at ASC").Find(&list).Error; err != nil {
		return nil, err
	}
	return list, nil
}

func (r *gormWorkspaceRepository) GetByID(ctx context.Context, ownerID, id string) (*model.Workspace, error) {
	var ws model.Workspace
	err := r.db.WithContext(ctx).First(&ws, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &ws, nil
}

func (r *gormWorkspaceRepository) SyncForNode(ctx context.Context, ownerID, nodeID string, announced []model.Workspace) ([]model.Workspace, error) {
	var synced []model.Workspace
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var existing []model.Workspace
		if err := tx.Where("node_id = ?", nodeID).Find(&existing).Error; err != nil {
			return err
		}
		byRemote := make(map[string]model.Workspace, len(existing))
		for _, ws := range existing {
			byRemote[ws.RemoteID] = ws
		}

		seen := make(map[string]struct{}, len(announced))
		for _, item := range announced {
			seen[item.RemoteID] = struct{}{}
			if prev, ok := byRemote[item.RemoteID]; ok {
				prev.Alias = item.Alias
				prev.ReadOnly = item.ReadOnly
				if err := tx.Save(&prev).Error; err != nil {
					return err
				}
				synced = append(synced, prev)
			} else {
				ws := model.Workspace{
					OwnerID:        ownerID,
					NodeID:         nodeID,
					Alias:          item.Alias,
					RemoteID:       item.RemoteID,
					ReadOnly:       item.ReadOnly,
					PermissionMode: model.PermissionModeAsk,
				}
				if err := tx.Create(&ws).Error; err != nil {
					return err
				}
				synced = append(synced, ws)
			}
		}

		for remoteID, prev := range byRemote {
			if _, ok := seen[remoteID]; !ok {
				if err := tx.Delete(&model.Workspace{}, "id = ?", prev.ID).Error; err != nil {
					return err
				}
			}
		}
		return nil
	})
	return synced, err
}

func (r *gormWorkspaceRepository) UpdatePermissionMode(ctx context.Context, ownerID, id string, mode model.PermissionMode) (*model.Workspace, error) {
	ws, err := r.GetByID(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}
	ws.PermissionMode = mode
	if err := r.db.WithContext(ctx).Save(ws).Error; err != nil {
		return nil, err
	}
	return ws, nil
}
