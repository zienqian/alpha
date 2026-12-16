package repository

import (
	"context"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"cloud-agent-server/internal/model"
)

// --- UserSettings ---

type UserSettingsRepository interface {
	GetOrDefault(ctx context.Context, ownerID string) (*model.UserSettings, error)
	Upsert(ctx context.Context, s *model.UserSettings) error
}

type gormUserSettingsRepository struct{ db *gorm.DB }

func NewUserSettingsRepository(db *gorm.DB) UserSettingsRepository {
	return &gormUserSettingsRepository{db: db}
}

func (r *gormUserSettingsRepository) GetOrDefault(ctx context.Context, ownerID string) (*model.UserSettings, error) {
	var s model.UserSettings
	err := r.db.WithContext(ctx).First(&s, "owner_id = ?", ownerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return &model.UserSettings{
			OwnerID:            ownerID,
			Language:           "zh-CN",
			MemorySettingsJSON: `{"enabled":true,"autoExtract":true,"autoDream":true}`,
			SkillsSettingsJSON: `{"sharedDirectories":true,"claudeDirectories":true,"disabledNames":[],"trustedProjects":[]}`,
			VoiceSettingsJSON:  `{"ttsModelId":"cloud-tts","asrModelId":"cloud-asr","speakerId":"alloy","speed":1.0,"autoSpeakNotices":false}`,
			UpdatedAt:          time.Now().UTC(),
		}, nil
	}
	return &s, err
}

func (r *gormUserSettingsRepository) Upsert(ctx context.Context, s *model.UserSettings) error {
	s.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"language", "default_model_id", "default_provider_id", "onboarding_dismissed",
			"global_instructions", "memory_settings_json", "skills_settings_json",
			"voice_settings_json", "updated_at",
		}),
	}).Create(s).Error
}

// --- UserProviders ---

type UserProviderRepository interface {
	List(ctx context.Context, ownerID string) ([]model.UserProvider, error)
	Get(ctx context.Context, ownerID, providerID string) (*model.UserProvider, error)
	Upsert(ctx context.Context, p *model.UserProvider) error
	Delete(ctx context.Context, ownerID, providerID string) error
}

type gormUserProviderRepository struct{ db *gorm.DB }

func NewUserProviderRepository(db *gorm.DB) UserProviderRepository {
	return &gormUserProviderRepository{db: db}
}

func (r *gormUserProviderRepository) List(ctx context.Context, ownerID string) ([]model.UserProvider, error) {
	var list []model.UserProvider
	err := r.db.WithContext(ctx).Where("owner_id = ?", ownerID).Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormUserProviderRepository) Get(ctx context.Context, ownerID, providerID string) (*model.UserProvider, error) {
	var p model.UserProvider
	err := r.db.WithContext(ctx).First(&p, "owner_id = ? AND id = ?", ownerID, providerID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &p, err
}

func (r *gormUserProviderRepository) Upsert(ctx context.Context, p *model.UserProvider) error {
	now := time.Now().UTC()
	if p.CreatedAt.IsZero() {
		p.CreatedAt = now
	}
	p.UpdatedAt = now
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_id"}, {Name: "id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"name", "adapter", "base_url", "auth_kind", "api_key_env",
			"stored_api_key", "models_json", "updated_at",
		}),
	}).Create(p).Error
}

func (r *gormUserProviderRepository) Delete(ctx context.Context, ownerID, providerID string) error {
	res := r.db.WithContext(ctx).Delete(&model.UserProvider{}, "owner_id = ? AND id = ?", ownerID, providerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Governance: Permission Rules, Hooks, MCP Servers ---

type GovernanceRepository interface {
	ListPermissionRules(ctx context.Context, ownerID string, workspaceID *string) ([]model.PermissionRule, error)
	AddPermissionRule(ctx context.Context, rule *model.PermissionRule) (bool, error)
	RemovePermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (bool, error)

	ListHooks(ctx context.Context, ownerID string, workspaceID *string) ([]model.LifecycleHook, error)
	CreateHook(ctx context.Context, h *model.LifecycleHook) error
	DeleteHook(ctx context.Context, ownerID, hookID string) error

	ListMCPServers(ctx context.Context, ownerID string, workspaceID *string) ([]model.MCPServer, error)
	GetMCPServerByName(ctx context.Context, ownerID string, workspaceID *string, name string) (*model.MCPServer, error)
	UpsertMCPServer(ctx context.Context, srv *model.MCPServer) error
	DeleteMCPServer(ctx context.Context, ownerID, serverID string) error
}

type gormGovernanceRepository struct{ db *gorm.DB }

func NewGovernanceRepository(db *gorm.DB) GovernanceRepository {
	return &gormGovernanceRepository{db: db}
}

func (r *gormGovernanceRepository) ListPermissionRules(ctx context.Context, ownerID string, workspaceID *string) ([]model.PermissionRule, error) {
	var list []model.PermissionRule
	q := r.db.WithContext(ctx).Where("owner_id = ?", ownerID)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id IS NULL OR workspace_id = ?", *workspaceID)
	} else {
		q = q.Where("workspace_id IS NULL")
	}
	err := q.Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormGovernanceRepository) AddPermissionRule(ctx context.Context, rule *model.PermissionRule) (bool, error) {
	q := r.db.WithContext(ctx).Model(&model.PermissionRule{}).
		Where("owner_id = ? AND bucket = ? AND rule = ?", rule.OwnerID, rule.Bucket, rule.Rule)
	if rule.WorkspaceID != nil && *rule.WorkspaceID != "" {
		q = q.Where("workspace_id = ?", *rule.WorkspaceID)
	} else {
		q = q.Where("workspace_id IS NULL")
	}
	var count int64
	if err := q.Count(&count).Error; err != nil {
		return false, err
	}
	if count > 0 {
		return false, nil
	}
	if err := r.db.WithContext(ctx).Create(rule).Error; err != nil {
		return false, err
	}
	return true, nil
}

func (r *gormGovernanceRepository) RemovePermissionRule(ctx context.Context, ownerID string, workspaceID *string, bucket, rule string) (bool, error) {
	q := r.db.WithContext(ctx).Where("owner_id = ? AND bucket = ? AND rule = ?", ownerID, bucket, rule)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id = ?", *workspaceID)
	} else {
		q = q.Where("workspace_id IS NULL")
	}
	res := q.Delete(&model.PermissionRule{})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

func (r *gormGovernanceRepository) ListHooks(ctx context.Context, ownerID string, workspaceID *string) ([]model.LifecycleHook, error) {
	var list []model.LifecycleHook
	q := r.db.WithContext(ctx).Where("owner_id = ?", ownerID)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id IS NULL OR workspace_id = ?", *workspaceID)
	}
	err := q.Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormGovernanceRepository) CreateHook(ctx context.Context, h *model.LifecycleHook) error {
	return r.db.WithContext(ctx).Create(h).Error
}

func (r *gormGovernanceRepository) DeleteHook(ctx context.Context, ownerID, hookID string) error {
	res := r.db.WithContext(ctx).Delete(&model.LifecycleHook{}, "id = ? AND owner_id = ?", hookID, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormGovernanceRepository) ListMCPServers(ctx context.Context, ownerID string, workspaceID *string) ([]model.MCPServer, error) {
	var list []model.MCPServer
	q := r.db.WithContext(ctx).Where("owner_id = ?", ownerID)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id IS NULL OR workspace_id = ?", *workspaceID)
	}
	err := q.Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormGovernanceRepository) GetMCPServerByName(ctx context.Context, ownerID string, workspaceID *string, name string) (*model.MCPServer, error) {
	var srv model.MCPServer
	q := r.db.WithContext(ctx).Where("owner_id = ? AND name = ?", ownerID, name)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id IS NULL OR workspace_id = ?", *workspaceID)
	}
	err := q.Order("workspace_id DESC NULLS LAST").First(&srv).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &srv, err
}

func (r *gormGovernanceRepository) UpsertMCPServer(ctx context.Context, srv *model.MCPServer) error {
	var existing model.MCPServer
	q := r.db.WithContext(ctx).Where("owner_id = ? AND name = ?", srv.OwnerID, srv.Name)
	if srv.WorkspaceID != nil && *srv.WorkspaceID != "" {
		q = q.Where("workspace_id = ?", *srv.WorkspaceID)
	} else {
		q = q.Where("workspace_id IS NULL")
	}
	err := q.First(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return r.db.WithContext(ctx).Create(srv).Error
	}
	if err != nil {
		return err
	}
	srv.ID = existing.ID
	srv.CreatedAt = existing.CreatedAt
	srv.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Save(srv).Error
}

func (r *gormGovernanceRepository) DeleteMCPServer(ctx context.Context, ownerID, serverID string) error {
	res := r.db.WithContext(ctx).Delete(&model.MCPServer{}, "(id = ? OR name = ?) AND owner_id = ?", serverID, serverID, ownerID)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Skills ---

type SkillRepository interface {
	List(ctx context.Context, ownerID string, workspaceID *string) ([]model.UserSkill, error)
	GetByName(ctx context.Context, ownerID string, workspaceID *string, name string) (*model.UserSkill, error)
	Upsert(ctx context.Context, s *model.UserSkill) error
	DeleteByName(ctx context.Context, ownerID string, workspaceID *string, name string) error
}

type gormSkillRepository struct{ db *gorm.DB }

func NewSkillRepository(db *gorm.DB) SkillRepository {
	return &gormSkillRepository{db: db}
}

func (r *gormSkillRepository) List(ctx context.Context, ownerID string, workspaceID *string) ([]model.UserSkill, error) {
	var list []model.UserSkill
	q := r.db.WithContext(ctx).Where("owner_id = ?", ownerID)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id IS NULL OR workspace_id = ?", *workspaceID)
	}
	err := q.Order("name ASC").Find(&list).Error
	return list, err
}

func (r *gormSkillRepository) GetByName(ctx context.Context, ownerID string, workspaceID *string, name string) (*model.UserSkill, error) {
	var s model.UserSkill
	q := r.db.WithContext(ctx).Where("owner_id = ? AND name = ?", ownerID, name)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id = ? OR workspace_id IS NULL", *workspaceID)
	}
	err := q.Order("workspace_id DESC NULLS LAST").First(&s).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &s, err
}

func (r *gormSkillRepository) Upsert(ctx context.Context, s *model.UserSkill) error {
	var existing model.UserSkill
	q := r.db.WithContext(ctx).Where("owner_id = ? AND name = ?", s.OwnerID, s.Name)
	if s.WorkspaceID != nil && *s.WorkspaceID != "" {
		q = q.Where("workspace_id = ?", *s.WorkspaceID)
	} else {
		q = q.Where("workspace_id IS NULL")
	}
	err := q.First(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return r.db.WithContext(ctx).Create(s).Error
	}
	if err != nil {
		return err
	}
	s.ID = existing.ID
	s.CreatedAt = existing.CreatedAt
	s.UpdatedAt = time.Now().UTC()
	return r.db.WithContext(ctx).Save(s).Error
}

func (r *gormSkillRepository) DeleteByName(ctx context.Context, ownerID string, workspaceID *string, name string) error {
	q := r.db.WithContext(ctx).Where("owner_id = ? AND name = ?", ownerID, name)
	if workspaceID != nil && *workspaceID != "" {
		q = q.Where("workspace_id = ?", *workspaceID)
	}
	res := q.Delete(&model.UserSkill{})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Long-Term Memory ---

type MemoryRepository interface {
	List(ctx context.Context, ownerID, scopeType, scopeID, status string) ([]model.MemoryEntry, error)
	Search(ctx context.Context, ownerID, scopeType, scopeID, query string, limit int) ([]model.MemoryEntry, error)
	GetBySlug(ctx context.Context, ownerID, scopeType, scopeID, slug string) (*model.MemoryEntry, error)
	Upsert(ctx context.Context, entry *model.MemoryEntry) error
	UpdateStatus(ctx context.Context, ownerID, scopeType, scopeID, slug, status string) error
	DeleteBySlug(ctx context.Context, ownerID, scopeType, scopeID, slug string) error

	AppendRollout(ctx context.Context, rollout *model.MemoryRollout) error
	ListUnconsumedRollouts(ctx context.Context, ownerID, scopeKey string) ([]model.MemoryRollout, error)
	MarkRolloutsConsumed(ctx context.Context, ids []string) error
}

type gormMemoryRepository struct{ db *gorm.DB }

func NewMemoryRepository(db *gorm.DB) MemoryRepository {
	return &gormMemoryRepository{db: db}
}

func (r *gormMemoryRepository) List(ctx context.Context, ownerID, scopeType, scopeID, status string) ([]model.MemoryEntry, error) {
	var list []model.MemoryEntry
	q := r.db.WithContext(ctx).Where("owner_id = ?", ownerID)
	if scopeType != "" {
		q = q.Where("scope_type = ?", scopeType)
	}
	if scopeID != "" {
		q = q.Where("scope_id = ?", scopeID)
	}
	if status != "" {
		q = q.Where("status = ?", status)
	}
	err := q.Order("updated_at DESC").Find(&list).Error
	return list, err
}

func (r *gormMemoryRepository) Search(ctx context.Context, ownerID, scopeType, scopeID, query string, limit int) ([]model.MemoryEntry, error) {
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	pattern := "%" + strings.TrimSpace(query) + "%"
	var list []model.MemoryEntry
	q := r.db.WithContext(ctx).Where("owner_id = ? AND status = 'active'", ownerID)
	if scopeType != "" {
		q = q.Where("scope_type = ?", scopeType)
	}
	if scopeID != "" {
		q = q.Where("scope_id = ?", scopeID)
	}
	if strings.TrimSpace(query) != "" {
		q = q.Where("slug ILIKE ? OR name ILIKE ? OR description ILIKE ? OR body ILIKE ?", pattern, pattern, pattern, pattern)
	}
	err := q.Order("updated_at DESC").Limit(limit).Find(&list).Error
	return list, err
}

func (r *gormMemoryRepository) GetBySlug(ctx context.Context, ownerID, scopeType, scopeID, slug string) (*model.MemoryEntry, error) {
	var m model.MemoryEntry
	err := r.db.WithContext(ctx).
		First(&m, "owner_id = ? AND scope_type = ? AND scope_id = ? AND slug = ?", ownerID, scopeType, scopeID, slug).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	return &m, err
}

func (r *gormMemoryRepository) Upsert(ctx context.Context, entry *model.MemoryEntry) error {
	now := time.Now().UTC()
	if entry.CreatedAt.IsZero() {
		entry.CreatedAt = now
	}
	entry.UpdatedAt = now
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{
			{Name: "owner_id"}, {Name: "scope_type"}, {Name: "scope_id"}, {Name: "slug"},
		},
		DoUpdates: clause.AssignmentColumns([]string{
			"kind", "mem_type", "name", "description", "body",
			"locked_by_user", "status", "proposed_by", "content_sha256", "updated_at",
		}),
	}).Create(entry).Error
}

func (r *gormMemoryRepository) UpdateStatus(ctx context.Context, ownerID, scopeType, scopeID, slug, status string) error {
	res := r.db.WithContext(ctx).Model(&model.MemoryEntry{}).
		Where("owner_id = ? AND scope_type = ? AND scope_id = ? AND slug = ?", ownerID, scopeType, scopeID, slug).
		Updates(map[string]any{"status": status, "updated_at": time.Now().UTC()})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormMemoryRepository) DeleteBySlug(ctx context.Context, ownerID, scopeType, scopeID, slug string) error {
	res := r.db.WithContext(ctx).Delete(&model.MemoryEntry{}, "owner_id = ? AND scope_type = ? AND scope_id = ? AND slug = ?", ownerID, scopeType, scopeID, slug)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func (r *gormMemoryRepository) AppendRollout(ctx context.Context, rollout *model.MemoryRollout) error {
	if rollout.CreatedAt.IsZero() {
		rollout.CreatedAt = time.Now().UTC()
	}
	return r.db.WithContext(ctx).Create(rollout).Error
}

func (r *gormMemoryRepository) ListUnconsumedRollouts(ctx context.Context, ownerID, scopeKey string) ([]model.MemoryRollout, error) {
	var list []model.MemoryRollout
	q := r.db.WithContext(ctx).Where("owner_id = ? AND consumed_by_dream_at IS NULL", ownerID)
	if scopeKey != "" {
		q = q.Where("scope_key = ?", scopeKey)
	}
	err := q.Order("created_at ASC").Find(&list).Error
	return list, err
}

func (r *gormMemoryRepository) MarkRolloutsConsumed(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	now := time.Now().UTC()
	return r.db.WithContext(ctx).Model(&model.MemoryRollout{}).
		Where("id IN ?", ids).
		Update("consumed_by_dream_at", now).Error
}
