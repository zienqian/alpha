package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"cloud-agent-server/internal/brainclient"
	"cloud-agent-server/internal/model"
	"cloud-agent-server/internal/repository"
	"cloud-agent-server/pkg/handsproto"
)

const maxCheckpointFileBytes = 2 << 20 // 2 MiB

var secretRedactRegex = regexp.MustCompile(`(?i)(sk-[a-z0-9_-]{16,}|ak_[a-f0-9]{16,}|dt_[a-f0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})`)

func (s *sessionService) handleFileChangedEvent(ownerID, sessionID, runID string, evt brainclient.BrainEvent) {
	ctx := context.Background()
	if s.checkpoints != nil && evt.Path != "" {
		var beforeBytes []byte
		beforeExisted := evt.BeforeRevision != nil && *evt.BeforeRevision != ""
		if evt.BeforeContent != nil && len(*evt.BeforeContent) <= maxCheckpointFileBytes {
			beforeBytes = []byte(*evt.BeforeContent)
		}
		beforeSHA := ""
		if evt.BeforeRevision != nil {
			beforeSHA = *evt.BeforeRevision
		}
		_ = s.checkpoints.Upsert(ctx, &model.FileCheckpoint{
			SessionID:     sessionID,
			OwnerID:       ownerID,
			TurnIndex:     max(evt.TurnIndex, 1),
			Path:          evt.Path,
			BeforeExisted: beforeExisted,
			BeforeContent: beforeBytes,
			BeforeSHA256:  beforeSHA,
			AfterSHA256:   evt.AfterRevision,
			Bytes:         int64(len(beforeBytes)),
		})
	}
	if s.artifacts != nil && evt.AfterContent != nil && len(*evt.AfterContent) <= maxCheckpointFileBytes {
		content := []byte(*evt.AfterContent)
		sum := sha256.Sum256(content)
		hexSum := hex.EncodeToString(sum[:])
		meta, _ := json.Marshal(map[string]any{"path": evt.Path, "callId": evt.CallID, "runId": runID})
		_ = s.artifacts.Create(ctx, &model.SessionArtifact{
			ID:           fmt.Sprintf("art_%s_%s", runID[:8], hexSum[:16]),
			SessionID:    sessionID,
			OwnerID:      ownerID,
			ReplyID:      runID,
			Path:         evt.Path,
			SHA256:       hexSum,
			Bytes:        int64(len(content)),
			MetadataJSON: string(meta),
			Content:      content,
		})
	}
}

func (s *sessionService) handleMemoryActionEvent(ownerID string, session *model.Session, runID string, evt brainclient.BrainEvent) {
	if s.settings == nil {
		return
	}
	ctx := context.Background()
	scopeType := evt.ScopeType
	scopeID := "default"
	if scopeType == "project" && session.WorkspaceID != nil {
		scopeID = *session.WorkspaceID
	} else {
		scopeType = "user"
	}
	switch evt.Action {
	case "remember":
		_, _ = s.settings.Remember(ctx, ownerID, scopeType, scopeID, evt.Content, true)
	case "approve":
		_ = s.settings.DecideMemoryProposal(ctx, ownerID, scopeType, scopeID, evt.Slug, true)
	case "reject":
		_ = s.settings.DecideMemoryProposal(ctx, ownerID, scopeType, scopeID, evt.Slug, false)
	case "rollout":
		_ = s.settings.RecordMemoryRollout(ctx, ownerID, scopeType+":"+scopeID, session.ID, evt.Content)
	}
}

func (s *sessionService) SearchSessions(ctx context.Context, ownerID, query string) ([]SessionSearchHit, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return []SessionSearchHit{}, nil
	}
	sessions, err := s.sessions.Search(ctx, ownerID, q, 30)
	if err != nil {
		return nil, err
	}
	lower := strings.ToLower(q)
	hits := make([]SessionSearchHit, 0, len(sessions))
	for _, sess := range sessions {
		msgs, _ := s.messages.ListBySession(ctx, sess.ID)
		var snippets []any
		count := 0
		if strings.Contains(strings.ToLower(sess.Title), lower) {
			count++
		}
		for _, m := range msgs {
			txt := extractMessagePlainText(m.ContentJSON)
			if strings.Contains(strings.ToLower(txt), lower) {
				count++
				if len(snippets) < 3 {
					preview := txt
					if len(preview) > 200 {
						preview = preview[:200] + "..."
					}
					snippets = append(snippets, map[string]any{
						"messageId": m.ID,
						"role":      m.Role,
						"text":      preview,
					})
				}
			}
		}
		if count == 0 {
			count = 1
		}
		hits = append(hits, SessionSearchHit{
			Session:    sess,
			MatchCount: count,
			Snippets:   snippets,
		})
	}
	return hits, nil
}

func extractMessagePlainText(contentJSON string) string {
	var parsed map[string]any
	if err := json.Unmarshal([]byte(contentJSON), &parsed); err != nil {
		return contentJSON
	}
	if t, ok := parsed["text"].(string); ok && t != "" {
		return t
	}
	if c, ok := parsed["content"].(string); ok && c != "" {
		return c
	}
	return contentJSON
}

// --- Queue ---

func (s *sessionService) ListQueue(ctx context.Context, ownerID, sessionID string) ([]model.SessionQueueItem, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	if s.queue == nil {
		return []model.SessionQueueItem{}, nil
	}
	return s.queue.ListQueued(ctx, sessionID)
}

func (s *sessionService) ManageQueue(ctx context.Context, ownerID, sessionID, requestID, action, input, expectedInput, beforeRequestID string) error {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return err
	}
	if s.queue == nil {
		return errors.New("queue not configured")
	}
	switch action {
	case "edit":
		return s.queue.Edit(ctx, sessionID, requestID, input, expectedInput)
	case "move":
		return s.queue.Move(ctx, sessionID, requestID, beforeRequestID)
	case "steer":
		item, err := s.queue.MarkSteering(ctx, sessionID, requestID)
		if err != nil {
			return err
		}
		if activeRun, err := s.runs.GetActiveRun(ctx, sessionID); err == nil {
			_, _ = s.brain.SteerRun(ctx, activeRun.ID, item.InputText)
		}
		s.notifyOwner(ownerID, "session:"+sessionID)
		return nil
	default:
		return errors.New("action must be edit, move, or steer")
	}
}

func (s *sessionService) CancelQueued(ctx context.Context, ownerID, sessionID, requestID string) error {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return err
	}
	if s.queue == nil {
		return repository.ErrNotFound
	}
	err := s.queue.Cancel(ctx, sessionID, requestID)
	if err == nil {
		s.notifyOwner(ownerID, "session:"+sessionID)
	}
	return err
}

// --- Fork & Export ---

func (s *sessionService) ForkSession(ctx context.Context, ownerID, sessionID string, turnCount int, title string) (*model.Session, error) {
	src, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	msgs, err := s.messages.ListBySession(ctx, sessionID)
	if err != nil {
		return nil, err
	}

	forkTitle := strings.TrimSpace(title)
	if forkTitle == "" {
		if src.Title != "" {
			forkTitle = src.Title + " (Fork)"
		} else {
			forkTitle = "Forked Session"
		}
	}

	fork := &model.Session{
		OwnerID:         ownerID,
		AgentID:         src.AgentID,
		WorkspaceID:     src.WorkspaceID,
		Title:           forkTitle,
		TitleStatus:     "ready",
		Status:          model.SessionStatusActive,
		PermissionMode:  src.PermissionMode,
		InteractionMode: src.InteractionMode,
		ReasoningEffort: src.ReasoningEffort,
		ProviderID:      src.ProviderID,
		ModelID:         src.ModelID,
		PlanJSON:        src.PlanJSON,
		ParentSessionID: &src.ID,
	}
	if err := s.sessions.Create(ctx, fork); err != nil {
		return nil, err
	}

	var copied []model.Message
	seenTurns := 0
	for _, m := range msgs {
		if m.Role == "user" {
			seenTurns++
			if turnCount > 0 && seenTurns > turnCount {
				break
			}
		}
		copied = append(copied, model.Message{
			Role:        m.Role,
			ContentJSON: m.ContentJSON,
			CreatedAt:   m.CreatedAt,
		})
	}
	if len(copied) > 0 {
		if err := s.messages.AppendBatch(ctx, fork.ID, "", copied); err != nil {
			return nil, err
		}
	}
	s.notifyOwner(ownerID, "sessions")
	return fork, nil
}

func (s *sessionService) ExportSession(ctx context.Context, ownerID, sessionID, format string, includeTools, includeOutputs, redactSecrets bool) (string, string, int, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return "", "", 0, err
	}
	msgs, err := s.messages.ListBySession(ctx, sessionID)
	if err != nil {
		return "", "", 0, err
	}

	redactedCount := 0
	clean := func(text string) string {
		if !redactSecrets {
			return text
		}
		matches := secretRedactRegex.FindAllString(text, -1)
		redactedCount += len(matches)
		return secretRedactRegex.ReplaceAllString(text, "[REDACTED]")
	}

	if strings.EqualFold(format, "json") {
		payload := map[string]any{
			"session":  sess,
			"messages": msgs,
		}
		b, _ := json.MarshalIndent(payload, "", "  ")
		return clean(string(b)), "application/json; charset=utf-8", redactedCount, nil
	}

	var b strings.Builder
	title := sess.Title
	if title == "" {
		title = "AlphaCode Cloud Session"
	}
	b.WriteString("# " + title + "\n\n")
	b.WriteString(fmt.Sprintf("- Session ID: `%s`\n- Created: %s\n\n---\n\n", sess.ID, sess.CreatedAt.Format(time.RFC3339)))

	for _, m := range msgs {
		if m.Role == "toolResult" || m.Role == "tool" {
			if !includeTools {
				continue
			}
			txt := extractMessagePlainText(m.ContentJSON)
			if !includeOutputs && len(txt) > 120 {
				txt = txt[:120] + "..."
			}
			b.WriteString("### Tool Result\n```\n" + clean(txt) + "\n```\n\n")
			continue
		}
		label := "User"
		if m.Role == "assistant" {
			label = "Assistant"
		}
		b.WriteString("### " + label + "\n\n" + clean(extractMessagePlainText(m.ContentJSON)) + "\n\n")
	}

	return b.String(), "text/markdown; charset=utf-8", redactedCount, nil
}

// --- Checkpoints & Rewind ---

func (s *sessionService) GetCheckpoints(ctx context.Context, ownerID, sessionID string, targetTurn int) (map[string]any, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	if s.checkpoints == nil {
		return map[string]any{"turns": []any{}, "totalCheckpointedFiles": 0}, nil
	}
	rows, err := s.checkpoints.ListBySession(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	byTurn := make(map[int][]model.FileCheckpoint)
	uniqueFiles := make(map[string]struct{})
	for _, r := range rows {
		byTurn[r.TurnIndex] = append(byTurn[r.TurnIndex], r)
		uniqueFiles[r.Path] = struct{}{}
	}
	turnNums := make([]int, 0, len(byTurn))
	for t := range byTurn {
		turnNums = append(turnNums, t)
	}
	sort.Ints(turnNums)

	turns := make([]map[string]any, 0, len(turnNums))
	for _, t := range turnNums {
		items := byTurn[t]
		files := make([]string, 0, len(items))
		edits := 0
		var updated time.Time
		for _, it := range items {
			files = append(files, it.Path)
			edits += it.EditCount
			if it.UpdatedAt.After(updated) {
				updated = it.UpdatedAt
			}
		}
		turns = append(turns, map[string]any{
			"turnIndex": t,
			"files":     files,
			"fileCount": len(files),
			"editCount": edits,
			"updatedAt": updated.Format(time.RFC3339),
		})
	}

	res := map[string]any{
		"turns":                  turns,
		"totalCheckpointedFiles": len(uniqueFiles),
	}

	if targetTurn > 0 {
		affected, _ := s.checkpoints.ListFromTurn(ctx, sessionID, targetTurn)
		earliestByPath := make(map[string]model.FileCheckpoint)
		for _, cp := range affected {
			if _, ok := earliestByPath[cp.Path]; !ok {
				earliestByPath[cp.Path] = cp
			}
		}
		previewFiles := make([]map[string]any, 0, len(earliestByPath))
		for p, cp := range earliestByPath {
			action := "delete"
			if cp.BeforeExisted {
				action = "restore"
			}
			previewFiles = append(previewFiles, map[string]any{
				"path":               p,
				"action":             action,
				"editCount":          cp.EditCount,
				"externallyModified": false,
				"alreadyAtTarget":    false,
			})
		}
		res["preview"] = map[string]any{
			"targetTurnIndex":         targetTurn,
			"files":                   previewFiles,
			"totalFiles":              len(previewFiles),
			"externallyModifiedCount": 0,
		}
	}
	return res, nil
}

func (s *sessionService) RewindSession(ctx context.Context, ownerID, sessionID string, turnIndex int, mode string) (map[string]any, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	if mode == "" {
		mode = "both"
	}
	if turnIndex <= 0 {
		turnIndex = 1
	}

	rewoundPrompt := ""
	if mode == "conversation" || mode == "both" {
		msgs, _ := s.messages.ListBySession(ctx, sessionID)
		userTurn := 0
		cutoffSeq := 0
		for _, m := range msgs {
			if m.Role == "user" {
				userTurn++
				if userTurn == turnIndex {
					rewoundPrompt = extractMessagePlainText(m.ContentJSON)
					break
				}
			}
			cutoffSeq = m.Seq
		}
		if err := s.messages.TruncateAfterSeq(ctx, sessionID, cutoffSeq); err != nil {
			return nil, err
		}
		if s.contextCP != nil {
			_ = s.contextCP.ClearBySession(ctx, sessionID)
		}
	}

	fileRestore := map[string]any{
		"restored":  []string{},
		"deleted":   []string{},
		"unchanged": []string{},
		"skipped":   []any{},
	}

	if (mode == "code" || mode == "both") && s.checkpoints != nil && sess.WorkspaceID != nil && s.handsRPC != nil {
		ws, wErr := s.workspaces.GetByID(ctx, ownerID, *sess.WorkspaceID)
		if wErr == nil {
			affected, _ := s.checkpoints.ListFromTurn(ctx, sessionID, turnIndex)
			earliestByPath := make(map[string]model.FileCheckpoint)
			for _, cp := range affected {
				if _, ok := earliestByPath[cp.Path]; !ok {
					earliestByPath[cp.Path] = cp
				}
			}
			restored := []string{}
			deleted := []string{}
			skipped := []map[string]string{}
			for p, cp := range earliestByPath {
				if cp.BeforeExisted {
					// Read current revision so CAS write succeeds.
					readResp, rErr := s.handsRPC.Invoke(ctx, ws.NodeID, ws.RemoteID, handsproto.MethodFSRead, handsproto.FSReadRequest{Path: p})
					var expected *string
					if rErr == nil && readResp != nil && readResp.OK {
						var fr handsproto.FSReadResponse
						if json.Unmarshal(readResp.Result, &fr) == nil && fr.Revision != "" {
							expected = &fr.Revision
						}
					}
					wResp, wErr := s.handsRPC.Invoke(ctx, ws.NodeID, ws.RemoteID, handsproto.MethodFSWrite, handsproto.FSWriteRequest{
						Path:             p,
						Content:          string(cp.BeforeContent),
						ExpectedRevision: expected,
					})
					if wErr == nil && wResp != nil && wResp.OK {
						restored = append(restored, p)
					} else {
						skipped = append(skipped, map[string]string{"path": p, "reason": "restore_failed"})
					}
				} else {
					dResp, dErr := s.handsRPC.Invoke(ctx, ws.NodeID, ws.RemoteID, handsproto.MethodFSDelete, handsproto.FSDeleteRequest{Path: p})
					if dErr == nil && dResp != nil && dResp.OK {
						deleted = append(deleted, p)
					} else {
						skipped = append(skipped, map[string]string{"path": p, "reason": "delete_failed"})
					}
				}
			}
			fileRestore["restored"] = restored
			fileRestore["deleted"] = deleted
			fileRestore["skipped"] = skipped
			_ = s.checkpoints.PruneFromTurn(ctx, sessionID, turnIndex)
		}
	}

	s.notifyOwner(ownerID, "session:"+sessionID)
	return map[string]any{
		"rewoundPrompt": rewoundPrompt,
		"mode":          mode,
		"fileRestore":   fileRestore,
	}, nil
}

// --- Uploads & Artifacts ---

func (s *sessionService) UploadFile(ctx context.Context, ownerID, sessionID, name, mediaType string, data []byte) (*model.SessionUpload, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	if len(data) > 20<<20 {
		return nil, errors.New("file exceeds 20 MiB limit")
	}
	sum := sha256.Sum256(data)
	u := &model.SessionUpload{
		SessionID: sessionID,
		OwnerID:   ownerID,
		Name:      name,
		MediaType: mediaType,
		Size:      int64(len(data)),
		SHA256:    hex.EncodeToString(sum[:]),
		Data:      data,
	}
	if err := s.uploads.Create(ctx, u); err != nil {
		return nil, err
	}
	return u, nil
}

func (s *sessionService) GetUpload(ctx context.Context, ownerID, sessionID, uploadID string) (*model.SessionUpload, error) {
	return s.uploads.GetByID(ctx, ownerID, sessionID, uploadID)
}

func (s *sessionService) ListUploads(ctx context.Context, ownerID, sessionID string) ([]model.SessionUpload, error) {
	return s.uploads.ListBySession(ctx, ownerID, sessionID)
}

func (s *sessionService) DeleteUpload(ctx context.Context, ownerID, sessionID, uploadID string) error {
	return s.uploads.Delete(ctx, ownerID, sessionID, uploadID)
}

func (s *sessionService) GetArtifact(ctx context.Context, ownerID, sessionID, artifactID string) (*model.SessionArtifact, error) {
	return s.artifacts.GetByID(ctx, ownerID, sessionID, artifactID)
}

// --- Traces ---

func (s *sessionService) ListTraces(ctx context.Context, ownerID, sessionID string, limit int) ([]model.TraceRun, error) {
	if _, err := s.sessions.GetByID(ctx, ownerID, sessionID); err != nil {
		return nil, err
	}
	if s.traces == nil {
		return []model.TraceRun{}, nil
	}
	return s.traces.ListBySession(ctx, ownerID, sessionID, limit)
}

func (s *sessionService) GetTrace(ctx context.Context, ownerID, sessionID, traceID string) (*model.TraceRun, error) {
	if s.traces == nil {
		return nil, repository.ErrNotFound
	}
	return s.traces.GetByID(ctx, ownerID, sessionID, traceID)
}

func (s *sessionService) FindTraceByReply(ctx context.Context, ownerID, sessionID, replyID string) (*model.TraceRun, error) {
	if s.traces == nil {
		return nil, repository.ErrNotFound
	}
	return s.traces.FindByReplyID(ctx, ownerID, sessionID, replyID)
}

// --- Remote Workspace Operations via NodeHub ---

func (s *sessionService) resolveWorkspaceNode(ctx context.Context, ownerID, workspaceID string) (*model.Workspace, *model.Node, error) {
	ws, err := s.workspaces.GetByID(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, nil, err
	}
	node, err := s.nodes.GetByID(ctx, ownerID, ws.NodeID)
	if err != nil {
		return nil, nil, ErrWorkspaceNodeNA
	}
	if s.nodeChecker != nil && !s.nodeChecker.IsOnline(node.ID) {
		return nil, nil, ErrNodeOffline
	}
	if s.handsRPC == nil {
		return nil, nil, ErrNodeOffline
	}
	return ws, node, nil
}

func (s *sessionService) GetWorkspaceGitSnapshot(ctx context.Context, ownerID, workspaceID, subpath string) (*handsproto.GitSnapshotResponse, error) {
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitSnapshot, handsproto.GitSnapshotRequest{Subpath: subpath})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var snap handsproto.GitSnapshotResponse
	if err := json.Unmarshal(resp.Result, &snap); err != nil {
		return nil, err
	}
	return &snap, nil
}

func (s *sessionService) ApplyWorkspaceGitAction(ctx context.Context, ownerID, workspaceID, action, path, subpath string) (*handsproto.GitSnapshotResponse, error) {
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitAction, handsproto.GitActionRequest{
		Action:  action,
		Path:    path,
		Subpath: subpath,
	})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var snap handsproto.GitSnapshotResponse
	if err := json.Unmarshal(resp.Result, &snap); err != nil {
		return nil, err
	}
	return &snap, nil
}

func (s *sessionService) SearchWorkspaceFiles(ctx context.Context, ownerID, workspaceID, query string, limit int) ([]map[string]any, error) {
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodFSList, handsproto.FSListRequest{
		MaxEntries: handsproto.MaxListEntries,
	})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var listed handsproto.FSListResponse
	if err := json.Unmarshal(resp.Result, &listed); err != nil {
		return nil, err
	}
	qLower := strings.ToLower(strings.TrimSpace(query))
	out := make([]map[string]any, 0, min(limit, len(listed.Entries)))
	for _, entry := range listed.Entries {
		if entry.IsDir {
			continue
		}
		if qLower != "" && !strings.Contains(strings.ToLower(entry.Path), qLower) {
			continue
		}
		out = append(out, map[string]any{
			"path": entry.Path,
			"size": entry.Size,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (s *sessionService) ReadWorkspaceFile(ctx context.Context, ownerID, workspaceID, path string) (*handsproto.FSReadResponse, error) {
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, workspaceID)
	if err != nil {
		return nil, err
	}
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodFSRead, handsproto.FSReadRequest{Path: path})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var out handsproto.FSReadResponse
	if err := json.Unmarshal(resp.Result, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *sessionService) GetSessionWorktreeStatus(ctx context.Context, ownerID, sessionID string) (map[string]any, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	if sess.WorktreeJSON == "" || sess.WorkspaceID == nil {
		return nil, repository.ErrNotFound
	}
	var wt map[string]any
	_ = json.Unmarshal([]byte(sess.WorktreeJSON), &wt)
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, *sess.WorkspaceID)
	if err != nil {
		return map[string]any{"worktree": wt, "status": map[string]any{"exists": false}}, nil
	}
	branch, _ := wt["branch"].(string)
	baseBranch, _ := wt["baseBranch"].(string)
	wtPath, _ := wt["path"].(string)
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitWorktree, handsproto.GitWorktreeRequest{
		Op: "status", Path: wtPath, Branch: branch, BaseBranch: baseBranch,
	})
	if err != nil || !resp.OK {
		return map[string]any{"worktree": wt, "status": map[string]any{"exists": false}}, nil
	}
	var st handsproto.GitWorktreeResponse
	_ = json.Unmarshal(resp.Result, &st)
	return map[string]any{"worktree": wt, "status": st}, nil
}

func (s *sessionService) MergeSessionWorktree(ctx context.Context, ownerID, sessionID, commitMsg string, cleanup bool) (map[string]any, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	if sess.WorktreeJSON == "" || sess.WorkspaceID == nil {
		return nil, repository.ErrNotFound
	}
	var wt map[string]any
	_ = json.Unmarshal([]byte(sess.WorktreeJSON), &wt)
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, *sess.WorkspaceID)
	if err != nil {
		return nil, err
	}
	branch, _ := wt["branch"].(string)
	baseBranch, _ := wt["baseBranch"].(string)
	wtPath, _ := wt["path"].(string)
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitWorktree, handsproto.GitWorktreeRequest{
		Op: "merge", Path: wtPath, Branch: branch, BaseBranch: baseBranch, CommitMessage: commitMsg, Cleanup: cleanup,
	})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var res handsproto.GitWorktreeResponse
	_ = json.Unmarshal(resp.Result, &res)
	wt["mergedAt"] = time.Now().UTC().Format(time.RFC3339)
	if res.CleanedUp {
		wt["cleanedUpAt"] = time.Now().UTC().Format(time.RFC3339)
	}
	b, _ := json.Marshal(wt)
	sess.WorktreeJSON = string(b)
	_ = s.sessions.Update(ctx, sess)
	return map[string]any{"worktree": wt, "status": res, "result": res}, nil
}

func (s *sessionService) CleanupSessionWorktree(ctx context.Context, ownerID, sessionID string, deleteBranch bool) (map[string]any, error) {
	sess, err := s.sessions.GetByID(ctx, ownerID, sessionID)
	if err != nil {
		return nil, err
	}
	if sess.WorktreeJSON == "" || sess.WorkspaceID == nil {
		return nil, repository.ErrNotFound
	}
	var wt map[string]any
	_ = json.Unmarshal([]byte(sess.WorktreeJSON), &wt)
	ws, node, err := s.resolveWorkspaceNode(ctx, ownerID, *sess.WorkspaceID)
	if err != nil {
		return nil, err
	}
	branch, _ := wt["branch"].(string)
	wtPath, _ := wt["path"].(string)
	resp, err := s.handsRPC.Invoke(ctx, node.ID, ws.RemoteID, handsproto.MethodGitWorktree, handsproto.GitWorktreeRequest{
		Op: "cleanup", Path: wtPath, Branch: branch, DeleteBranch: deleteBranch,
	})
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error.Message)
	}
	var res handsproto.GitWorktreeResponse
	_ = json.Unmarshal(resp.Result, &res)
	wt["cleanedUpAt"] = time.Now().UTC().Format(time.RFC3339)
	b, _ := json.Marshal(wt)
	sess.WorktreeJSON = string(b)
	_ = s.sessions.Update(ctx, sess)
	return map[string]any{"worktree": wt, "status": res}, nil
}
