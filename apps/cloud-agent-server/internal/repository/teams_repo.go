package repository

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"cloud-agent-server/internal/model"
)

type TeamsRepository interface {
	// Employees
	ListEmployees(ctx context.Context, ownerID string) ([]model.TeamEmployee, error)
	GetEmployee(ctx context.Context, ownerID, idOrSlug string) (*model.TeamEmployee, error)
	UpsertEmployee(ctx context.Context, emp *model.TeamEmployee) error

	// Rooms
	CreateRoom(ctx context.Context, room *model.TeamRoom) error
	GetRoom(ctx context.Context, ownerID, roomID string) (*model.TeamRoom, error)
	ListRooms(ctx context.Context, ownerID string) ([]model.TeamRoom, error)
	UpdateRoom(ctx context.Context, room *model.TeamRoom) error
	DeleteRoom(ctx context.Context, ownerID, roomID string) error

	// Messages
	AppendMessage(ctx context.Context, msg *model.TeamMessage) error
	ListMessages(ctx context.Context, roomID string, limit int) ([]model.TeamMessage, error)

	// Culture rules
	AddCultureRule(ctx context.Context, rule *model.TeamCultureRule) error
	ListCultureRules(ctx context.Context, ownerID string, limit int) ([]model.TeamCultureRule, error)

	// Autonomy
	GetOrDefaultAutonomy(ctx context.Context, ownerID string) (*model.TeamAutonomyConfig, error)
	UpsertAutonomy(ctx context.Context, cfg *model.TeamAutonomyConfig) error
}

type gormTeamsRepository struct{ db *gorm.DB }

func NewTeamsRepository(db *gorm.DB) TeamsRepository {
	return &gormTeamsRepository{db: db}
}

func (r *gormTeamsRepository) ListEmployees(ctx context.Context, ownerID string) ([]model.TeamEmployee, error) {
	var list []model.TeamEmployee
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("is_core DESC, created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormTeamsRepository) GetEmployee(ctx context.Context, ownerID, idOrSlug string) (*model.TeamEmployee, error) {
	var e model.TeamEmployee
	err := r.db.WithContext(ctx).
		First(&e, "(id = ? OR slug = ?) AND owner_id = ?", idOrSlug, idOrSlug, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &e, err
}

func (r *gormTeamsRepository) UpsertEmployee(ctx context.Context, emp *model.TeamEmployee) error {
	if emp.CreatedAt.IsZero() {
		emp.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_id"}, {Name: "slug"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"name", "initial", "role", "avatar_tone", "bio", "is_hr", "is_core",
			"status", "model_tier", "tool_policy", "mounted_skills_json",
			"dm_room_id", "worklog_json", "last_active_at",
		}),
	}).Create(emp).Error
}

func (r *gormTeamsRepository) CreateRoom(ctx context.Context, room *model.TeamRoom) error {
	return r.db.WithContext(ctx).Create(room).Error
}

func (r *gormTeamsRepository) GetRoom(ctx context.Context, ownerID, roomID string) (*model.TeamRoom, error) {
	var room model.TeamRoom
	err := r.db.WithContext(ctx).First(&room, "id = ? AND owner_id = ?", roomID, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &room, err
}

func (r *gormTeamsRepository) ListRooms(ctx context.Context, ownerID string) ([]model.TeamRoom, error) {
	var list []model.TeamRoom
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("updated_at DESC").Find(&list).Error
	return list, err
}

func (r *gormTeamsRepository) UpdateRoom(ctx context.Context, room *model.TeamRoom) error {
	room.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Save(room).Error
}

func (r *gormTeamsRepository) DeleteRoom(ctx context.Context, ownerID, roomID string) error {
	res := r.db.WithContext(ctx).Delete(&model.TeamRoom{}, "id = ? AND owner_id = ?", roomID, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormTeamsRepository) AppendMessage(ctx context.Context, msg *model.TeamMessage) error {
	if msg.CreatedAt.IsZero() {
		msg.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(msg).Error; err != nil {
			return err
		}
		return tx.Model(&model.TeamRoom{}).Where("id = ?", msg.RoomID).Update("updated_at", msg.CreatedAt).Error
	})
}

func (r *gormTeamsRepository) ListMessages(ctx context.Context, roomID string, limit int) ([]model.TeamMessage, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	var list []model.TeamMessage
	err := r.db.WithContext(ctx).
		Where("room_id = ?", roomID).
		Order("created_at ASC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormTeamsRepository) AddCultureRule(ctx context.Context, rule *model.TeamCultureRule) error {
	if rule.CreatedAt.IsZero() {
		rule.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Create(rule).Error
}

func (r *gormTeamsRepository) ListCultureRules(ctx context.Context, ownerID string, limit int) ([]model.TeamCultureRule, error) {
	if limit <= 0 || limit > 80 {
		limit = 80
	}
	var list []model.TeamCultureRule
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("created_at DESC").Limit(limit).Find(&list).Error
	return list, err
}

func (r *gormTeamsRepository) GetOrDefaultAutonomy(ctx context.Context, ownerID string) (*model.TeamAutonomyConfig, error) {
	var cfg model.TeamAutonomyConfig
	err := r.db.WithContext(ctx).First(&cfg, "owner_id = ?", ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return &model.TeamAutonomyConfig{
			OwnerID:           ownerID,
			Enabled:           false,
			DailyMaxProposals: 3,
			QuietHoursOnly:    false,
			WorkspaceIDsJSON:  "[]",
			UpdatedAt:         time.Now().UTC(),
		}, nil
	}
	return &cfg, err
}

func (r *gormTeamsRepository) UpsertAutonomy(ctx context.Context, cfg *model.TeamAutonomyConfig) error {
	cfg.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"enabled", "daily_max_proposals", "quiet_hours_only", "workspace_ids_json",
			"proposals_today", "proposals_date_utc", "last_patrol_at", "updated_at",
		}),
	}).Create(cfg).Error
}
