package repository

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"

	"cloud-agent-server/internal/model"
)

type PersonalRepository interface {
	// Alfi timeline
	AppendMessage(ctx context.Context, msg *model.PersonalMessage) error
	ListMessages(ctx context.Context, ownerID string, limit int) ([]model.PersonalMessage, error)

	// Background tasks
	CreateTask(ctx context.Context, task *model.PersonalTask) error
	GetTask(ctx context.Context, ownerID, taskID string) (*model.PersonalTask, error)
	ListTasks(ctx context.Context, ownerID string, limit int) ([]model.PersonalTask, error)
	UpdateTask(ctx context.Context, task *model.PersonalTask) error

	// Connectors
	CreateConnector(ctx context.Context, c *model.PersonalConnector) error
	GetConnector(ctx context.Context, ownerID, id string) (*model.PersonalConnector, error)
	ListConnectors(ctx context.Context, ownerID string) ([]model.PersonalConnector, error)
	UpdateConnector(ctx context.Context, c *model.PersonalConnector) error
	DeleteConnector(ctx context.Context, ownerID, id string) error

	// Schedules
	CreateSchedule(ctx context.Context, s *model.PersonalSchedule) error
	GetSchedule(ctx context.Context, ownerID, id string) (*model.PersonalSchedule, error)
	ListSchedules(ctx context.Context, ownerID string) ([]model.PersonalSchedule, error)
	ListDueSchedules(ctx context.Context, now time.Time) ([]model.PersonalSchedule, error)
	UpdateSchedule(ctx context.Context, s *model.PersonalSchedule) error
	DeleteSchedule(ctx context.Context, ownerID, id string) error

	// Schedule Runs
	CreateScheduleRun(ctx context.Context, run *model.PersonalScheduleRun) error
	UpdateScheduleRun(ctx context.Context, run *model.PersonalScheduleRun) error
	ListScheduleRuns(ctx context.Context, scheduleID string, limit int) ([]model.PersonalScheduleRun, error)
}

type gormPersonalRepository struct{ db *gorm.DB }

func NewPersonalRepository(db *gorm.DB) PersonalRepository {
	return &gormPersonalRepository{db: db}
}

func (r *gormPersonalRepository) AppendMessage(ctx context.Context, msg *model.PersonalMessage) error {
	if msg.CreatedAt.IsZero() {
		msg.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Create(msg).Error
}

func (r *gormPersonalRepository) ListMessages(ctx context.Context, ownerID string, limit int) ([]model.PersonalMessage, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	var list []model.PersonalMessage
	err := r.db.WithContext(ctx).
		Where("owner_id = ?", ownerID).
		Order("created_at ASC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormPersonalRepository) CreateTask(ctx context.Context, task *model.PersonalTask) error {
	return r.db.WithContext(ctx).Create(task).Error
}

func (r *gormPersonalRepository) GetTask(ctx context.Context, ownerID, taskID string) (*model.PersonalTask, error) {
	var t model.PersonalTask
	err := r.db.WithContext(ctx).First(&t, "(id = ? OR short_id = ?) AND owner_id = ?", taskID, taskID, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &t, err
}

func (r *gormPersonalRepository) ListTasks(ctx context.Context, ownerID string, limit int) ([]model.PersonalTask, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	var list []model.PersonalTask
	err := r.db.WithContext(ctx).
		Where("owner_id = ?", ownerID).
		Order("created_at DESC").
		Limit(limit).
		Find(&list).Error
	return list, err
}

func (r *gormPersonalRepository) UpdateTask(ctx context.Context, task *model.PersonalTask) error {
	task.UpdatedAt = time.Now().UTC()
	task.LastActivityAt = task.UpdatedAt
	return r.db.WithContext(ctx).Save(task).Error
}

func (r *gormPersonalRepository) CreateConnector(ctx context.Context, c *model.PersonalConnector) error {
	return r.db.WithContext(ctx).Create(c).Error
}

func (r *gormPersonalRepository) GetConnector(ctx context.Context, ownerID, id string) (*model.PersonalConnector, error) {
	var c model.PersonalConnector
	err := r.db.WithContext(ctx).First(&c, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &c, err
}

func (r *gormPersonalRepository) ListConnectors(ctx context.Context, ownerID string) ([]model.PersonalConnector, error) {
	var list []model.PersonalConnector
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormPersonalRepository) UpdateConnector(ctx context.Context, c *model.PersonalConnector) error {
	c.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Save(c).Error
}

func (r *gormPersonalRepository) DeleteConnector(ctx context.Context, ownerID, id string) error {
	res := r.db.WithContext(ctx).Delete(&model.PersonalConnector{}, "id = ? AND owner_id = ?", id, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormPersonalRepository) CreateSchedule(ctx context.Context, s *model.PersonalSchedule) error {
	return r.db.WithContext(ctx).Create(s).Error
}

func (r *gormPersonalRepository) GetSchedule(ctx context.Context, ownerID, id string) (*model.PersonalSchedule, error) {
	var s model.PersonalSchedule
	err := r.db.WithContext(ctx).First(&s, "id = ? AND owner_id = ?", id, ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &s, err
}

func (r *gormPersonalRepository) ListSchedules(ctx context.Context, ownerID string) ([]model.PersonalSchedule, error) {
	var list []model.PersonalSchedule
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("created_at DESC").Find(&list).Error
	return list, err
}

func (r *gormPersonalRepository) ListDueSchedules(ctx context.Context, now time.Time) ([]model.PersonalSchedule, error) {
	var list []model.PersonalSchedule
	err := r.db.WithContext(ctx).
		Where("enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= ?", now).
		Order("next_run_at ASC").
		Limit(50).
		Find(&list).Error
	return list, err
}

func (r *gormPersonalRepository) UpdateSchedule(ctx context.Context, s *model.PersonalSchedule) error {
	s.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Save(s).Error
}

func (r *gormPersonalRepository) DeleteSchedule(ctx context.Context, ownerID, id string) error {
	res := r.db.WithContext(ctx).Delete(&model.PersonalSchedule{}, "id = ? AND owner_id = ?", id, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormPersonalRepository) CreateScheduleRun(ctx context.Context, run *model.PersonalScheduleRun) error {
	return r.db.WithContext(ctx).Create(run).Error
}

func (r *gormPersonalRepository) UpdateScheduleRun(ctx context.Context, run *model.PersonalScheduleRun) error {
	return r.db.WithContext(ctx).Save(run).Error
}

func (r *gormPersonalRepository) ListScheduleRuns(ctx context.Context, scheduleID string, limit int) ([]model.PersonalScheduleRun, error) {
	if limit <= 0 || limit > 50 {
		limit = 10
	}
	var list []model.PersonalScheduleRun
	err := r.db.WithContext(ctx).
		Where("schedule_id = ?", scheduleID).
		Order("started_at DESC").
		Limit(limit).
		Find(&list).Error
	return list, err
}
