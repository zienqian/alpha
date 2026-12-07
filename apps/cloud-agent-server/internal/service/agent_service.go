package service

import (
	"context"
	"strings"

	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
)

type CreateAgentInput struct {
	Name           string
	Description    string
	Model          string
	SystemPrompt   string
	MaxSteps       int
	ToolPolicyJSON string
}

type UpdateAgentInput struct {
	Name           *string
	Description    *string
	Model          *string
	SystemPrompt   *string
	MaxSteps       *int
	ToolPolicyJSON *string
	Status         *model.AgentStatus
}

type ListAgentsResult struct {
	Items  []model.Agent `json:"items"`
	Total  int64         `json:"total"`
	Limit  int           `json:"limit"`
	Offset int           `json:"offset"`
}

type AgentService interface {
	Create(ctx context.Context, ownerID string, input CreateAgentInput) (*model.Agent, error)
	GetByID(ctx context.Context, ownerID, id string) (*model.Agent, error)
	List(ctx context.Context, ownerID string, limit, offset int) (*ListAgentsResult, error)
	Update(ctx context.Context, ownerID, id string, input UpdateAgentInput) (*model.Agent, error)
	Delete(ctx context.Context, ownerID, id string) error
}

type agentService struct {
	repo repository.AgentRepository
}

func NewAgentService(repo repository.AgentRepository) AgentService {
	return &agentService{repo: repo}
}

func (s *agentService) Create(ctx context.Context, ownerID string, input CreateAgentInput) (*model.Agent, error) {
	maxSteps := input.MaxSteps
	if maxSteps <= 0 {
		maxSteps = 24
	}
	policyJSON := strings.TrimSpace(input.ToolPolicyJSON)
	if policyJSON == "" {
		policyJSON = "{}"
	}

	agent := &model.Agent{
		OwnerID:        ownerID,
		Name:           strings.TrimSpace(input.Name),
		Description:    strings.TrimSpace(input.Description),
		Model:          strings.TrimSpace(input.Model),
		SystemPrompt:   input.SystemPrompt,
		MaxSteps:       maxSteps,
		ToolPolicyJSON: policyJSON,
		Status:         model.AgentStatusIdle,
	}
	if err := s.repo.Create(ctx, agent); err != nil {
		return nil, err
	}
	return agent, nil
}

func (s *agentService) GetByID(ctx context.Context, ownerID, id string) (*model.Agent, error) {
	return s.repo.GetByID(ctx, ownerID, id)
}

func (s *agentService) List(ctx context.Context, ownerID string, limit, offset int) (*ListAgentsResult, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}

	items, total, err := s.repo.List(ctx, ownerID, limit, offset)
	if err != nil {
		return nil, err
	}

	return &ListAgentsResult{
		Items:  items,
		Total:  total,
		Limit:  limit,
		Offset: offset,
	}, nil
}

func (s *agentService) Update(ctx context.Context, ownerID, id string, input UpdateAgentInput) (*model.Agent, error) {
	agent, err := s.repo.GetByID(ctx, ownerID, id)
	if err != nil {
		return nil, err
	}

	if input.Name != nil {
		agent.Name = strings.TrimSpace(*input.Name)
	}
	if input.Description != nil {
		agent.Description = strings.TrimSpace(*input.Description)
	}
	if input.Model != nil {
		agent.Model = strings.TrimSpace(*input.Model)
	}
	if input.SystemPrompt != nil {
		agent.SystemPrompt = *input.SystemPrompt
	}
	if input.MaxSteps != nil && *input.MaxSteps > 0 {
		agent.MaxSteps = *input.MaxSteps
	}
	if input.ToolPolicyJSON != nil {
		policyJSON := strings.TrimSpace(*input.ToolPolicyJSON)
		if policyJSON == "" {
			policyJSON = "{}"
		}
		agent.ToolPolicyJSON = policyJSON
	}
	if input.Status != nil {
		agent.Status = *input.Status
	}

	if err := s.repo.Update(ctx, agent); err != nil {
		return nil, err
	}
	return agent, nil
}

func (s *agentService) Delete(ctx context.Context, ownerID, id string) error {
	return s.repo.Delete(ctx, ownerID, id)
}
