package repository

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"

	"cloud-agent-server/internal/model"
)

type SessionRepository interface {
	Create(ctx context.Context, session *model.Session) error
	GetByID(ctx context.Context, ownerID, id string) (*model.Session, error)
	ListByOwner(ctx context.Context, ownerID string, limit, offset int) ([]model.Session, int64, error)
	Update(ctx context.Context, session *model.Session) error
	Search(ctx context.Context, ownerID, query string, limit int) ([]model.Session, error)
	Delete(ctx context.Context, ownerID, id string) error
}

type gormSessionRepository struct {
	db *gorm.DB
}

func NewSessionRepository(db *gorm.DB) SessionRepository {
	return &gormSessionRepository{db: db}
}

func (r *gormSessionRepository) Create(ctx context.Context, session *model.Session) error {
	return r.db.WithContext(ctx).Create(session).Error
}

func (r *gormSessionRepository) GetByID(ctx context.Context, ownerID, id string) (*model.Session, error) {
	var s model.Session
	err := r.db.WithContext(ctx).First(&s, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}

func (r *gormSessionRepository) ListByOwner(ctx context.Context, ownerID string, limit, offset int) ([]model.Session, int64, error) {
	var (
		list  []model.Session
		total int64
	)
	q := r.db.WithContext(ctx).Model(&model.Session{}).Where("owner_id = ?", ownerID)
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err := q.Order("updated_at DESC").Limit(limit).Offset(offset).Find(&list).Error; err != nil {
		return nil, 0, err
	}
	return list, total, nil
}

func (r *gormSessionRepository) Update(ctx context.Context, session *model.Session) error {
	session.UpdatedAt = time.Now().UTC()
	res := r.db.WithContext(ctx).
		Model(&model.Session{}).
		Where("id = ? AND owner_id = ?", session.ID, session.OwnerID).
		Updates(map[string]any{
			"title":              session.Title,
			"title_status":       session.TitleStatus,
			"status":             session.Status,
			"workspace_id":       session.WorkspaceID,
			"permission_mode":    session.PermissionMode,
			"interaction_mode":   session.InteractionMode,
			"reasoning_effort":   session.ReasoningEffort,
			"provider_id":        session.ProviderID,
			"model_id":           session.ModelID,
			"plan_json":          session.PlanJSON,
			"worktree_json":      session.WorktreeJSON,
			"context_usage_json": session.ContextUsageJSON,
			"session_usage_json": session.SessionUsageJSON,
			"updated_at":         session.UpdatedAt,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormSessionRepository) Search(ctx context.Context, ownerID, query string, limit int) ([]model.Session, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	pattern := "%" + query + "%"
	var list []model.Session
	err := r.db.WithContext(ctx).
		Where("owner_id = ? AND (title ILIKE ? OR id IN (SELECT DISTINCT session_id FROM messages WHERE content_json ILIKE ?))",
			ownerID, pattern, pattern).
		Order("updated_at DESC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormSessionRepository) Delete(ctx context.Context, ownerID, id string) error {
	res := r.db.WithContext(ctx).Delete(&model.Session{}, "id = ? AND owner_id = ?", id, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

type TokenTotals struct {
	InputTokens  int64
	OutputTokens int64
}

type RunRepository interface {
	Create(ctx context.Context, run *model.Run) error
	GetByID(ctx context.Context, ownerID, id string) (*model.Run, error)
	GetByRequestID(ctx context.Context, sessionID, requestID string) (*model.Run, error)
	ListBySession(ctx context.Context, sessionID string, limit int) ([]model.Run, error)
	HasActiveRun(ctx context.Context, sessionID string) (bool, error)
	GetActiveRun(ctx context.Context, sessionID string) (*model.Run, error)
	UpdateStatus(ctx context.Context, runID string, status model.RunStatus) error
	FinishRun(ctx context.Context, runID string, status model.RunStatus, inputTokens, outputTokens int, errCode, errMsg string) error
	SumUserTokensSince(ctx context.Context, ownerID string, since time.Time) (TokenTotals, error)
}

type gormRunRepository struct {
	db *gorm.DB
}

func NewRunRepository(db *gorm.DB) RunRepository {
	return &gormRunRepository{db: db}
}

func (r *gormRunRepository) Create(ctx context.Context, run *model.Run) error {
	if err := r.db.WithContext(ctx).Create(run).Error; err != nil {
		if isUniqueConstraintError(err) {
			return ErrConflict
		}
		return err
	}
	return nil
}

func (r *gormRunRepository) GetByID(ctx context.Context, ownerID, id string) (*model.Run, error) {
	var run model.Run
	err := r.db.WithContext(ctx).First(&run, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &run, nil
}

func (r *gormRunRepository) GetByRequestID(ctx context.Context, sessionID, requestID string) (*model.Run, error) {
	var run model.Run
	err := r.db.WithContext(ctx).First(&run, "session_id = ? AND request_id = ?", sessionID, requestID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &run, nil
}

func (r *gormRunRepository) ListBySession(ctx context.Context, sessionID string, limit int) ([]model.Run, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	var list []model.Run
	err := r.db.WithContext(ctx).
		Where("session_id = ?", sessionID).
		Order("created_at DESC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormRunRepository) HasActiveRun(ctx context.Context, sessionID string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&model.Run{}).
		Where("session_id = ? AND status IN ?", sessionID, []model.RunStatus{
			model.RunStatusQueued,
			model.RunStatusRunning,
			model.RunStatusAwaitingApproval,
			model.RunStatusWaitingNode,
		}).
		Count(&count).Error
	return count > 0, err
}

func (r *gormRunRepository) GetActiveRun(ctx context.Context, sessionID string) (*model.Run, error) {
	var run model.Run
	err := r.db.WithContext(ctx).
		Where("session_id = ? AND status IN ?", sessionID, []model.RunStatus{
			model.RunStatusQueued,
			model.RunStatusRunning,
			model.RunStatusAwaitingApproval,
			model.RunStatusWaitingNode,
		}).
		Order("created_at DESC").
		First(&run).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &run, nil
}

func (r *gormRunRepository) UpdateStatus(ctx context.Context, runID string, status model.RunStatus) error {
	return r.db.WithContext(ctx).
		Model(&model.Run{}).
		Where("id = ?", runID).
		Updates(map[string]any{
			"status":     status,
			"updated_at": time.Now().UTC(),
		}).Error
}

func (r *gormRunRepository) FinishRun(ctx context.Context, runID string, status model.RunStatus, inputTokens, outputTokens int, errCode, errMsg string) error {
	now := time.Now().UTC()
	return r.db.WithContext(ctx).
		Model(&model.Run{}).
		Where("id = ?", runID).
		Updates(map[string]any{
			"status":        status,
			"input_tokens":  inputTokens,
			"output_tokens": outputTokens,
			"error_code":    errCode,
			"error_message": errMsg,
			"finished_at":   now,
			"updated_at":    now,
		}).Error
}

func (r *gormRunRepository) SumUserTokensSince(ctx context.Context, ownerID string, since time.Time) (TokenTotals, error) {
	var row struct {
		InputTokens  int64
		OutputTokens int64
	}
	err := r.db.WithContext(ctx).
		Model(&model.Run{}).
		Where("owner_id = ? AND created_at >= ?", ownerID, since).
		Select("COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens").
		Scan(&row).Error
	return TokenTotals{InputTokens: row.InputTokens, OutputTokens: row.OutputTokens}, err
}

type MessageRepository interface {
	ListBySession(ctx context.Context, sessionID string) ([]model.Message, error)
	AppendBatch(ctx context.Context, sessionID, runID string, msgs []model.Message) error
	TruncateAfterSeq(ctx context.Context, sessionID string, maxSeq int) error
}

type gormMessageRepository struct {
	db *gorm.DB
}

func NewMessageRepository(db *gorm.DB) MessageRepository {
	return &gormMessageRepository{db: db}
}

func (r *gormMessageRepository) ListBySession(ctx context.Context, sessionID string) ([]model.Message, error) {
	var list []model.Message
	if err := r.db.WithContext(ctx).
		Where("session_id = ?", sessionID).
		Order("seq ASC").
		Find(&list).Error; err != nil {
		return nil, err
	}
	return list, nil
}

func (r *gormMessageRepository) AppendBatch(ctx context.Context, sessionID, runID string, msgs []model.Message) error {
	if len(msgs) == 0 {
		return nil
	}
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var maxSeq int
		_ = tx.Model(&model.Message{}).
			Where("session_id = ?", sessionID).
			Select("COALESCE(MAX(seq), 0)").
			Scan(&maxSeq).Error

		now := time.Now().UTC()
		var runPtr *string
		if runID != "" {
			runPtr = &runID
		}
		for i := range msgs {
			maxSeq++
			msgs[i].SessionID = sessionID
			msgs[i].RunID = runPtr
			msgs[i].Seq = maxSeq
			if msgs[i].CreatedAt.IsZero() {
				msgs[i].CreatedAt = now
			}
			if err := tx.Create(&msgs[i]).Error; err != nil {
				return err
			}
		}
		return tx.Model(&model.Session{}).Where("id = ?", sessionID).Update("updated_at", now).Error
	})
}

func (r *gormMessageRepository) TruncateAfterSeq(ctx context.Context, sessionID string, maxSeq int) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("session_id = ? AND seq > ?", sessionID, maxSeq).Delete(&model.Message{}).Error; err != nil {
			return err
		}
		return tx.Model(&model.Session{}).Where("id = ?", sessionID).Update("updated_at", time.Now().UTC()).Error
	})
}

type ApprovalRepository interface {
	Create(ctx context.Context, approval *model.ToolApproval) error
	DecideCAS(ctx context.Context, runID, callID string, status model.ApprovalStatus) error
	ListPendingByRun(ctx context.Context, runID string) ([]model.ToolApproval, error)
}

type gormApprovalRepository struct {
	db *gorm.DB
}

func NewApprovalRepository(db *gorm.DB) ApprovalRepository {
	return &gormApprovalRepository{db: db}
}

func (r *gormApprovalRepository) Create(ctx context.Context, approval *model.ToolApproval) error {
	if err := r.db.WithContext(ctx).Create(approval).Error; err != nil {
		if isUniqueConstraintError(err) {
			return ErrConflict
		}
		return err
	}
	return nil
}

func (r *gormApprovalRepository) DecideCAS(ctx context.Context, runID, callID string, status model.ApprovalStatus) error {
	now := time.Now().UTC()
	res := r.db.WithContext(ctx).
		Model(&model.ToolApproval{}).
		Where("run_id = ? AND call_id = ? AND status = ?", runID, callID, model.ApprovalStatusPending).
		Updates(map[string]any{
			"status":     status,
			"decided_at": now,
			"updated_at": now,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrConflict
	}
	return nil
}

func (r *gormApprovalRepository) ListPendingByRun(ctx context.Context, runID string) ([]model.ToolApproval, error) {
	var list []model.ToolApproval
	err := r.db.WithContext(ctx).
		Where("run_id = ? AND status = ?", runID, model.ApprovalStatusPending).
		Order("created_at ASC").
		Find(&list).Error
	return list, err
}

type RunEventRepository interface {
	Append(ctx context.Context, event *model.RunEvent) error
	ListAfter(ctx context.Context, runID string, afterID int64) ([]model.RunEvent, error)
}

type gormRunEventRepository struct {
	db *gorm.DB
}

func NewRunEventRepository(db *gorm.DB) RunEventRepository {
	return &gormRunEventRepository{db: db}
}

func (r *gormRunEventRepository) Append(ctx context.Context, event *model.RunEvent) error {
	if event.CreatedAt.IsZero() {
		event.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Create(event).Error
}

func (r *gormRunEventRepository) ListAfter(ctx context.Context, runID string, afterID int64) ([]model.RunEvent, error) {
	var list []model.RunEvent
	if err := r.db.WithContext(ctx).
		Where("run_id = ? AND id > ?", runID, afterID).
		Order("id ASC").
		Find(&list).Error; err != nil {
		return nil, err
	}
	return list, nil
}
