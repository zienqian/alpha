package repository

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"cloud-agent-server/internal/model"
)

// --- Session Queue ---

type SessionQueueRepository interface {
	Enqueue(ctx context.Context, item *model.SessionQueueItem) error
	ListQueued(ctx context.Context, sessionID string) ([]model.SessionQueueItem, error)
	PopNext(ctx context.Context, sessionID string) (*model.SessionQueueItem, error)
	Edit(ctx context.Context, sessionID, requestID, newInput, expectedInput string) error
	Move(ctx context.Context, sessionID, requestID, beforeRequestID string) error
	MarkSteering(ctx context.Context, sessionID, requestID string) (*model.SessionQueueItem, error)
	Cancel(ctx context.Context, sessionID, requestID string) error
	Clear(ctx context.Context, sessionID string) error
}

type gormSessionQueueRepository struct{ db *gorm.DB }

func NewSessionQueueRepository(db *gorm.DB) SessionQueueRepository {
	return &gormSessionQueueRepository{db: db}
}

func (r *gormSessionQueueRepository) Enqueue(ctx context.Context, item *model.SessionQueueItem) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var maxPos int
		_ = tx.Model(&model.SessionQueueItem{}).
			Where("session_id = ? AND status = 'queued'", item.SessionID).
			Select("COALESCE(MAX(position), 0)").
			Scan(&maxPos).Error
		item.Position = maxPos + 1
		if err := tx.Create(item).Error; err != nil {
			if isUniqueConstraintError(err) {
				return ErrConflict
			}
			return err
		}
		return nil
	})
}

func (r *gormSessionQueueRepository) ListQueued(ctx context.Context, sessionID string) ([]model.SessionQueueItem, error) {
	var items []model.SessionQueueItem
	err := r.db.WithContext(ctx).
		Where("session_id = ? AND status = 'queued'", sessionID).
		Order("position ASC, created_at ASC").
		Find(&items).Error
	return items, err
}

func (r *gormSessionQueueRepository) PopNext(ctx context.Context, sessionID string) (*model.SessionQueueItem, error) {
	var item model.SessionQueueItem
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("session_id = ? AND status = 'queued'", sessionID).
			Order("steering DESC, position ASC, created_at ASC").
			First(&item).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		return tx.Model(&item).Updates(map[string]any{
			"status":     "dispatched",
			"updated_at": time.Now().UTC(),
		}).Error
	})
	if err != nil {
		return nil, err
	}
	return &item, nil
}

func (r *gormSessionQueueRepository) Edit(ctx context.Context, sessionID, requestID, newInput, expectedInput string) error {
	q := r.db.WithContext(ctx).Model(&model.SessionQueueItem{}).
		Where("session_id = ? AND request_id = ? AND status = 'queued'", sessionID, requestID)
	if expectedInput != "" {
		q = q.Where("input_text = ?", expectedInput)
	}
	res := q.Updates(map[string]any{
		"input_text": newInput,
		"updated_at": time.Now().UTC(),
	})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrConflict
	}
	return nil
}

func (r *gormSessionQueueRepository) Move(ctx context.Context, sessionID, requestID, beforeRequestID string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var items []model.SessionQueueItem
		if err := tx.Where("session_id = ? AND status = 'queued'", sessionID).
			Order("position ASC, created_at ASC").
			Find(&items).Error; err != nil {
			return err
		}
		srcIdx := -1
		for i := range items {
			if items[i].RequestID == requestID {
				srcIdx = i
				break
			}
		}
		if srcIdx < 0 {
			return ErrNotFound
		}
		moved := items[srcIdx]
		rest := append(items[:srcIdx], items[srcIdx+1:]...)
		dstIdx := len(rest)
		if beforeRequestID != "" {
			for i := range rest {
				if rest[i].RequestID == beforeRequestID {
					dstIdx = i
					break
				}
			}
		}
		reordered := make([]model.SessionQueueItem, 0, len(items))
		reordered = append(reordered, rest[:dstIdx]...)
		reordered = append(reordered, moved)
		reordered = append(reordered, rest[dstIdx:]...)

		now := time.Now().UTC()
		for idx, it := range reordered {
			if err := tx.Model(&model.SessionQueueItem{}).Where("id = ?", it.ID).
				Updates(map[string]any{"position": idx + 1, "updated_at": now}).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (r *gormSessionQueueRepository) MarkSteering(ctx context.Context, sessionID, requestID string) (*model.SessionQueueItem, error) {
	var item model.SessionQueueItem
	err := r.db.WithContext(ctx).
		Where("session_id = ? AND request_id = ? AND status = 'queued'", sessionID, requestID).
		First(&item).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if err := r.db.WithContext(ctx).Model(&item).Updates(map[string]any{
		"steering":   true,
		"status":     "steered",
		"updated_at": time.Now().UTC(),
	}).Error; err != nil {
		return nil, err
	}
	item.Steering = true
	item.Status = "steered"
	return &item, nil
}

func (r *gormSessionQueueRepository) Cancel(ctx context.Context, sessionID, requestID string) error {
	res := r.db.WithContext(ctx).Model(&model.SessionQueueItem{}).
		Where("session_id = ? AND request_id = ? AND status = 'queued'", sessionID, requestID).
		Updates(map[string]any{"status": "cancelled", "updated_at": time.Now().UTC()})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormSessionQueueRepository) Clear(ctx context.Context, sessionID string) error {
	return r.db.WithContext(ctx).Where("session_id = ?", sessionID).Delete(&model.SessionQueueItem{}).Error
}

// --- Session Uploads ---

type SessionUploadRepository interface {
	Create(ctx context.Context, u *model.SessionUpload) error
	GetByID(ctx context.Context, ownerID, sessionID, uploadID string) (*model.SessionUpload, error)
	ListByIDs(ctx context.Context, ownerID, sessionID string, ids []string) ([]model.SessionUpload, error)
	ListBySession(ctx context.Context, ownerID, sessionID string) ([]model.SessionUpload, error)
	Delete(ctx context.Context, ownerID, sessionID, uploadID string) error
}

type gormSessionUploadRepository struct{ db *gorm.DB }

func NewSessionUploadRepository(db *gorm.DB) SessionUploadRepository {
	return &gormSessionUploadRepository{db: db}
}

func (r *gormSessionUploadRepository) Create(ctx context.Context, u *model.SessionUpload) error {
	return r.db.WithContext(ctx).Create(u).Error
}

func (r *gormSessionUploadRepository) GetByID(ctx context.Context, ownerID, sessionID, uploadID string) (*model.SessionUpload, error) {
	var u model.SessionUpload
	err := r.db.WithContext(ctx).First(&u, "id = ? AND session_id = ? AND owner_id = ?", uploadID, sessionID, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &u, err
}

func (r *gormSessionUploadRepository) ListByIDs(ctx context.Context, ownerID, sessionID string, ids []string) ([]model.SessionUpload, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var list []model.SessionUpload
	err := r.db.WithContext(ctx).Where("owner_id = ? AND session_id = ? AND id IN ?", ownerID, sessionID, ids).Find(&list).Error
	return list, err
}

func (r *gormSessionUploadRepository) ListBySession(ctx context.Context, ownerID, sessionID string) ([]model.SessionUpload, error) {
	var list []model.SessionUpload
	err := r.db.WithContext(ctx).
		Select("id", "session_id", "owner_id", "name", "media_type", "size", "sha256", "created_at").
		Where("owner_id = ? AND session_id = ?", ownerID, sessionID).
		Order("created_at ASC").
		Find(&list).Error
	return list, err
}

func (r *gormSessionUploadRepository) Delete(ctx context.Context, ownerID, sessionID, uploadID string) error {
	res := r.db.WithContext(ctx).Delete(&model.SessionUpload{}, "id = ? AND session_id = ? AND owner_id = ?", uploadID, sessionID, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// --- File Checkpoints ---

type FileCheckpointRepository interface {
	Upsert(ctx context.Context, cp *model.FileCheckpoint) error
	ListBySession(ctx context.Context, sessionID string) ([]model.FileCheckpoint, error)
	ListFromTurn(ctx context.Context, sessionID string, turnIndex int) ([]model.FileCheckpoint, error)
	PruneFromTurn(ctx context.Context, sessionID string, turnIndex int) error
}

type gormFileCheckpointRepository struct{ db *gorm.DB }

func NewFileCheckpointRepository(db *gorm.DB) FileCheckpointRepository {
	return &gormFileCheckpointRepository{db: db}
}

func (r *gormFileCheckpointRepository) Upsert(ctx context.Context, cp *model.FileCheckpoint) error {
	// Keep the earliest before_content for a (session_id, turn_index, path), increment edit_count and update after_sha256.
	var existing model.FileCheckpoint
	err := r.db.WithContext(ctx).
		Where("session_id = ? AND turn_index = ? AND path = ?", cp.SessionID, cp.TurnIndex, cp.Path).
		First(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return r.db.WithContext(ctx).Create(cp).Error
	}
	if err != nil {
		return err
	}
	return r.db.WithContext(ctx).Model(&existing).Updates(map[string]any{
		"after_sha256": cp.AfterSHA256,
		"edit_count":   existing.EditCount + 1,
		"updated_at":   time.Now().UTC(),
	}).Error
}

func (r *gormFileCheckpointRepository) ListBySession(ctx context.Context, sessionID string) ([]model.FileCheckpoint, error) {
	var list []model.FileCheckpoint
	err := r.db.WithContext(ctx).
		Where("session_id = ?", sessionID).
		Order("turn_index ASC, path ASC").
		Find(&list).Error
	return list, err
}

func (r *gormFileCheckpointRepository) ListFromTurn(ctx context.Context, sessionID string, turnIndex int) ([]model.FileCheckpoint, error) {
	var list []model.FileCheckpoint
	err := r.db.WithContext(ctx).
		Where("session_id = ? AND turn_index >= ?", sessionID, turnIndex).
		Order("turn_index ASC, path ASC").
		Find(&list).Error
	return list, err
}

func (r *gormFileCheckpointRepository) PruneFromTurn(ctx context.Context, sessionID string, turnIndex int) error {
	return r.db.WithContext(ctx).
		Where("session_id = ? AND turn_index >= ?", sessionID, turnIndex).
		Delete(&model.FileCheckpoint{}).Error
}

// --- Context Checkpoints ---

type ContextCheckpointRepository interface {
	Save(ctx context.Context, cp *model.ContextCheckpoint) error
	LatestBySession(ctx context.Context, sessionID string) (*model.ContextCheckpoint, error)
	ClearBySession(ctx context.Context, sessionID string) error
}

type gormContextCheckpointRepository struct{ db *gorm.DB }

func NewContextCheckpointRepository(db *gorm.DB) ContextCheckpointRepository {
	return &gormContextCheckpointRepository{db: db}
}

func (r *gormContextCheckpointRepository) Save(ctx context.Context, cp *model.ContextCheckpoint) error {
	return r.db.WithContext(ctx).Create(cp).Error
}

func (r *gormContextCheckpointRepository) LatestBySession(ctx context.Context, sessionID string) (*model.ContextCheckpoint, error) {
	var cp model.ContextCheckpoint
	err := r.db.WithContext(ctx).Where("session_id = ?", sessionID).Order("created_at DESC").First(&cp).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &cp, err
}

func (r *gormContextCheckpointRepository) ClearBySession(ctx context.Context, sessionID string) error {
	return r.db.WithContext(ctx).Where("session_id = ?", sessionID).Delete(&model.ContextCheckpoint{}).Error
}

// --- Session Artifacts ---

type SessionArtifactRepository interface {
	Create(ctx context.Context, art *model.SessionArtifact) error
	GetByID(ctx context.Context, ownerID, sessionID, artifactID string) (*model.SessionArtifact, error)
	FindByReplyAndPath(ctx context.Context, ownerID, sessionID, replyID, path string) (*model.SessionArtifact, error)
	ListBySession(ctx context.Context, ownerID, sessionID string) ([]model.SessionArtifact, error)
}

type gormSessionArtifactRepository struct{ db *gorm.DB }

func NewSessionArtifactRepository(db *gorm.DB) SessionArtifactRepository {
	return &gormSessionArtifactRepository{db: db}
}

func (r *gormSessionArtifactRepository) Create(ctx context.Context, art *model.SessionArtifact) error {
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(art).Error
}

func (r *gormSessionArtifactRepository) GetByID(ctx context.Context, ownerID, sessionID, artifactID string) (*model.SessionArtifact, error) {
	var a model.SessionArtifact
	err := r.db.WithContext(ctx).First(&a, "id = ? AND session_id = ? AND owner_id = ?", artifactID, sessionID, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &a, err
}

func (r *gormSessionArtifactRepository) FindByReplyAndPath(ctx context.Context, ownerID, sessionID, replyID, path string) (*model.SessionArtifact, error) {
	var a model.SessionArtifact
	err := r.db.WithContext(ctx).
		Where("owner_id = ? AND session_id = ? AND reply_id = ? AND path = ?", ownerID, sessionID, replyID, path).
		Order("created_at DESC").
		First(&a).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &a, err
}

func (r *gormSessionArtifactRepository) ListBySession(ctx context.Context, ownerID, sessionID string) ([]model.SessionArtifact, error) {
	var list []model.SessionArtifact
	err := r.db.WithContext(ctx).
		Select("id", "session_id", "owner_id", "reply_id", "path", "sha256", "bytes", "metadata_json", "created_at").
		Where("owner_id = ? AND session_id = ?", ownerID, sessionID).
		Order("created_at DESC").
		Find(&list).Error
	return list, err
}

// --- Trace Runs ---

type TraceRepository interface {
	Upsert(ctx context.Context, tr *model.TraceRun) error
	ListBySession(ctx context.Context, ownerID, sessionID string, limit int) ([]model.TraceRun, error)
	GetByID(ctx context.Context, ownerID, sessionID, traceID string) (*model.TraceRun, error)
	FindByReplyID(ctx context.Context, ownerID, sessionID, replyID string) (*model.TraceRun, error)
}

type gormTraceRepository struct{ db *gorm.DB }

func NewTraceRepository(db *gorm.DB) TraceRepository {
	return &gormTraceRepository{db: db}
}

func (r *gormTraceRepository) Upsert(ctx context.Context, tr *model.TraceRun) error {
	tr.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "trace_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"reply_id", "status", "revision", "summary_json", "body_json", "spans_json", "bytes", "updated_at"}),
	}).Create(tr).Error
}

func (r *gormTraceRepository) ListBySession(ctx context.Context, ownerID, sessionID string, limit int) ([]model.TraceRun, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	var list []model.TraceRun
	err := r.db.WithContext(ctx).
		Where("owner_id = ? AND session_id = ?", ownerID, sessionID).
		Order("started_at DESC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormTraceRepository) GetByID(ctx context.Context, ownerID, sessionID, traceID string) (*model.TraceRun, error) {
	var tr model.TraceRun
	err := r.db.WithContext(ctx).First(&tr, "trace_id = ? AND session_id = ? AND owner_id = ?", traceID, sessionID, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &tr, err
}

func (r *gormTraceRepository) FindByReplyID(ctx context.Context, ownerID, sessionID, replyID string) (*model.TraceRun, error) {
	var tr model.TraceRun
	err := r.db.WithContext(ctx).
		Where("owner_id = ? AND session_id = ? AND (reply_id = ? OR run_id = ?)", ownerID, sessionID, replyID, replyID).
		Order("started_at DESC").
		First(&tr).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &tr, err
}
