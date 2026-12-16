package hands

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"cloud-agent-server/pkg/handsproto"
)

const (
	maxGitSnapshotFiles     = 60
	maxGitDiffLinesPerFile  = 400
	maxUntrackedPreviewByte = 48 * 1024
)

func runGit(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return stdout.String(), fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return stdout.String(), nil
}

func (e *Executor) handleGitSnapshot(ctx context.Context, ws WorkspaceConfig, req handsproto.GitSnapshotRequest) (*handsproto.GitSnapshotResponse, error) {
	dir, err := ResolvePath(ws.Root, req.Subpath, false, true)
	if err != nil {
		return nil, err
	}

	if _, err := runGit(ctx, dir, "rev-parse", "--is-inside-work-tree"); err != nil {
		return &handsproto.GitSnapshotResponse{
			IsGitRepo: false,
			Clean:     true,
			Files:     []handsproto.GitChangedFile{},
		}, nil
	}

	branch, _ := runGit(ctx, dir, "rev-parse", "--abbrev-ref", "HEAD")
	headSha, _ := runGit(ctx, dir, "rev-parse", "--short", "HEAD")

	statusOut, err := runGit(ctx, dir, "status", "--porcelain=v1", "-uall")
	if err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}

	// Collect numstat for unstaged and staged changes.
	unstagedStats := parseGitNumstat(ctx, dir, false)
	stagedStats := parseGitNumstat(ctx, dir, true)

	lines := strings.Split(statusOut, "\n")
	files := make([]handsproto.GitChangedFile, 0, min(len(lines), maxGitSnapshotFiles))
	truncated := false

	for _, line := range lines {
		if len(line) < 4 {
			continue
		}
		x := line[0]
		y := line[1]
		rawPath := strings.TrimSpace(line[3:])
		if idx := strings.Index(rawPath, " -> "); idx >= 0 {
			rawPath = rawPath[idx+4:]
		}
		rawPath = strings.Trim(rawPath, `"`)
		if rawPath == "" {
			continue
		}
		if len(files) >= maxGitSnapshotFiles {
			truncated = true
			break
		}

		staged := x != ' ' && x != '?'
		unstaged := y != ' ' && y != '?'
		status := "modified"
		if x == '?' && y == '?' {
			status = "untracked"
			unstaged = true
		} else if x == 'A' || y == 'A' {
			status = "added"
		} else if x == 'D' || y == 'D' {
			status = "deleted"
		} else if x == 'R' || y == 'R' {
			status = "renamed"
		}

		add := stagedStats[rawPath][0] + unstagedStats[rawPath][0]
		del := stagedStats[rawPath][1] + unstagedStats[rawPath][1]

		var diff string
		var binary bool
		var fileTrunc bool

		if status == "untracked" {
			target, rErr := ResolvePath(dir, rawPath, false, false)
			if rErr == nil {
				if raw, readErr := os.ReadFile(target); readErr == nil {
					if bytes.IndexByte(raw[:min(len(raw), 4096)], 0) >= 0 {
						binary = true
					} else {
						if len(raw) > maxUntrackedPreviewByte {
							raw = raw[:maxUntrackedPreviewByte]
							fileTrunc = true
						}
						previewLines := strings.Split(string(raw), "\n")
						if len(previewLines) > maxGitDiffLinesPerFile {
							previewLines = previewLines[:maxGitDiffLinesPerFile]
							fileTrunc = true
						}
						add = len(previewLines)
						var b strings.Builder
						b.WriteString(fmt.Sprintf("--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", rawPath, len(previewLines)))
						for _, pl := range previewLines {
							b.WriteByte('+')
							b.WriteString(pl)
							b.WriteByte('\n')
						}
						diff = b.String()
					}
				}
			}
		} else {
			dOut, dErr := runGit(ctx, dir, "diff", "--no-ext-diff", "HEAD", "--", rawPath)
			if dErr != nil {
				dOut, _ = runGit(ctx, dir, "diff", "--no-ext-diff", "--", rawPath)
			}
			if strings.Contains(dOut, "Binary files ") {
				binary = true
			} else {
				diff, fileTrunc = capLines(dOut, maxGitDiffLinesPerFile)
			}
		}

		files = append(files, handsproto.GitChangedFile{
			Path:      filepath.ToSlash(rawPath),
			Status:    status,
			Staged:    staged,
			Unstaged:  unstaged,
			Additions: add,
			Deletions: del,
			Diff:      diff,
			Binary:    binary,
			Truncated: fileTrunc,
		})
	}

	return &handsproto.GitSnapshotResponse{
		IsGitRepo: true,
		Branch:    strings.TrimSpace(branch),
		HeadSha:   strings.TrimSpace(headSha),
		Clean:     len(files) == 0,
		Files:     files,
		Truncated: truncated,
	}, nil
}

func parseGitNumstat(ctx context.Context, dir string, cached bool) map[string][2]int {
	args := []string{"diff", "--numstat", "--no-ext-diff"}
	if cached {
		args = append(args, "--cached")
	}
	out, err := runGit(ctx, dir, args...)
	res := make(map[string][2]int)
	if err != nil {
		return res
	}
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		a, _ := strconv.Atoi(parts[0])
		d, _ := strconv.Atoi(parts[1])
		res[strings.TrimSpace(parts[2])] = [2]int{a, d}
	}
	return res
}

func capLines(s string, maxLines int) (string, bool) {
	lines := strings.Split(s, "\n")
	if len(lines) <= maxLines {
		return s, false
	}
	return strings.Join(lines[:maxLines], "\n") + "\n... (diff truncated)", true
}

func (e *Executor) handleGitAction(ctx context.Context, ws WorkspaceConfig, req handsproto.GitActionRequest) (*handsproto.GitSnapshotResponse, error) {
	if ws.ReadOnly {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
	}
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	dir, err := ResolvePath(ws.Root, req.Subpath, false, true)
	if err != nil {
		return nil, err
	}
	// Validate target stays inside workspace and never touches .git.
	cleanRel := filepath.ToSlash(strings.TrimSpace(req.Path))
	if strings.HasPrefix(cleanRel, ".git/") || cleanRel == ".git" || strings.Contains(cleanRel, "..") {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "invalid git target path"}
	}
	if _, err := ResolvePath(dir, cleanRel, true, false); err != nil {
		return nil, err
	}

	switch req.Action {
	case "stage":
		if _, err := runGit(ctx, dir, "add", "--", cleanRel); err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
	case "unstage":
		if _, err := runGit(ctx, dir, "restore", "--staged", "--", cleanRel); err != nil {
			_, _ = runGit(ctx, dir, "reset", "HEAD", "--", cleanRel)
		}
	case "discard":
		// If untracked, remove file; otherwise restore working tree.
		st, _ := runGit(ctx, dir, "status", "--porcelain=v1", "--", cleanRel)
		if strings.HasPrefix(st, "?? ") {
			if target, rErr := ResolvePath(dir, cleanRel, false, false); rErr == nil {
				_ = os.Remove(target)
			}
		} else {
			if _, err := runGit(ctx, dir, "checkout", "--", cleanRel); err != nil {
				return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
			}
		}
	}

	return e.handleGitSnapshot(ctx, ws, handsproto.GitSnapshotRequest{Subpath: req.Subpath})
}

func (e *Executor) handleGitWorktree(ctx context.Context, ws WorkspaceConfig, req handsproto.GitWorktreeRequest) (*handsproto.GitWorktreeResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	root, err := canonicalRoot(ws.Root)
	if err != nil {
		return nil, err
	}

	switch req.Op {
	case "create":
		if ws.ReadOnly {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
		}
		baseBranch, err := runGit(ctx, root, "rev-parse", "--abbrev-ref", "HEAD")
		if err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: "not a git repository: " + err.Error()}
		}
		baseCommit, err := runGit(ctx, root, "rev-parse", "HEAD")
		if err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
		slug := sanitizeBranchSlug(req.Name)
		if slug == "" {
			slug = fmt.Sprintf("session-%d", time.Now().Unix())
		}
		branch := "alphacode/" + slug
		wtRel := filepath.Join(".alphacode-worktrees", slug)
		wtAbs := filepath.Join(root, wtRel)
		if err := os.MkdirAll(filepath.Dir(wtAbs), 0o755); err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
		if _, err := runGit(ctx, root, "worktree", "add", "-b", branch, wtAbs, strings.TrimSpace(baseCommit)); err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
		return &handsproto.GitWorktreeResponse{
			Path:       filepath.ToSlash(wtRel),
			Branch:     branch,
			BaseBranch: strings.TrimSpace(baseBranch),
			BaseCommit: strings.TrimSpace(baseCommit),
			RepoRoot:   ws.RemoteID,
			Exists:     true,
		}, nil

	case "status":
		wtAbs, err := ResolvePath(root, req.Path, false, true)
		if err != nil {
			return &handsproto.GitWorktreeResponse{Branch: req.Branch, BaseBranch: req.BaseBranch, Exists: false}, nil
		}
		stOut, _ := runGit(ctx, wtAbs, "status", "--porcelain=v1")
		dirty := 0
		for _, l := range strings.Split(strings.TrimSpace(stOut), "\n") {
			if strings.TrimSpace(l) != "" {
				dirty++
			}
		}
		ahead := 0
		if req.BaseBranch != "" && req.Branch != "" {
			if cnt, err := runGit(ctx, root, "rev-list", "--count", req.BaseBranch+".."+req.Branch); err == nil {
				ahead, _ = strconv.Atoi(strings.TrimSpace(cnt))
			}
		}
		return &handsproto.GitWorktreeResponse{
			Path:       req.Path,
			Branch:     req.Branch,
			BaseBranch: req.BaseBranch,
			Exists:     true,
			DirtyFiles: dirty,
			AheadCount: ahead,
		}, nil

	case "merge":
		if ws.ReadOnly {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
		}
		wtAbs, err := ResolvePath(root, req.Path, false, true)
		if err != nil {
			return nil, err
		}
		autoCommitted := false
		stOut, _ := runGit(ctx, wtAbs, "status", "--porcelain=v1")
		if strings.TrimSpace(stOut) != "" {
			msg := strings.TrimSpace(req.CommitMessage)
			if msg == "" {
				msg = "AlphaCode cloud session worktree changes"
			}
			_, _ = runGit(ctx, wtAbs, "add", "-A")
			if _, err := runGit(ctx, wtAbs, "commit", "-m", msg); err == nil {
				autoCommitted = true
			}
		}
		target := strings.TrimSpace(req.BaseBranch)
		if target == "" {
			target, _ = runGit(ctx, root, "rev-parse", "--abbrev-ref", "HEAD")
			target = strings.TrimSpace(target)
		}
		if _, err := runGit(ctx, root, "merge", "--no-ff", req.Branch, "-m", "Merge "+req.Branch); err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
		mergeCommit, _ := runGit(ctx, root, "rev-parse", "--short", "HEAD")
		cleaned := false
		if req.Cleanup {
			if _, err := runGit(ctx, root, "worktree", "remove", "--force", wtAbs); err == nil {
				cleaned = true
			}
		}
		return &handsproto.GitWorktreeResponse{
			Path:          req.Path,
			Branch:        req.Branch,
			BaseBranch:    target,
			Exists:        !cleaned,
			Merged:        true,
			AutoCommitted: autoCommitted,
			CleanedUp:     cleaned,
			TargetBranch:  target,
			MergeCommit:   strings.TrimSpace(mergeCommit),
		}, nil

	case "cleanup":
		if ws.ReadOnly {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
		}
		if req.Path != "" {
			if wtAbs, err := ResolvePath(root, req.Path, false, true); err == nil {
				_, _ = runGit(ctx, root, "worktree", "remove", "--force", wtAbs)
			}
		}
		if req.DeleteBranch && req.Branch != "" {
			_, _ = runGit(ctx, root, "branch", "-D", req.Branch)
		}
		return &handsproto.GitWorktreeResponse{
			Path:      req.Path,
			Branch:    req.Branch,
			Exists:    false,
			CleanedUp: true,
		}, nil
	}
	return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "unknown worktree op"}
}

func sanitizeBranchSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '/' {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-")
}
