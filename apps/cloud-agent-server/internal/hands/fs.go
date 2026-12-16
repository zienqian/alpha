package hands

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"cloud-agent-server/pkg/handsproto"
)

func (e *Executor) handleFSRead(ctx context.Context, ws WorkspaceConfig, req handsproto.FSReadRequest) (*handsproto.FSReadResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	if err := ctx.Err(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeCancelled, Message: err.Error()}
	}

	target, err := ResolvePath(ws.Root, req.Path, false, false)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeFileNotFound, Message: "file not found"}
		}
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}
	if info.IsDir() {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "path is a directory"}
	}

	maxBytes := req.MaxBytes
	if maxBytes <= 0 || maxBytes > handsproto.MaxReadBytes {
		maxBytes = handsproto.MaxReadBytes
	}

	f, err := os.Open(target)
	if err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}
	defer func() { _ = f.Close() }()

	// Read full file up to MaxReadBytes+1 to compute revision safely without unbounded memory use.
	raw, err := io.ReadAll(io.LimitReader(f, int64(handsproto.MaxReadBytes)+1))
	if err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}
	truncated := len(raw) > handsproto.MaxReadBytes
	if truncated {
		raw = raw[:handsproto.MaxReadBytes]
	}

	revision := sha256Hex(raw)
	content := string(raw)

	if req.OffsetLine > 0 || req.LimitLines > 0 {
		lines := strings.Split(content, "\n")
		start := 0
		if req.OffsetLine > 1 {
			start = req.OffsetLine - 1
		}
		if start > len(lines) {
			start = len(lines)
		}
		end := len(lines)
		if req.LimitLines > 0 && start+req.LimitLines < end {
			end = start + req.LimitLines
			truncated = true
		}
		content = strings.Join(lines[start:end], "\n")
	}

	if len(content) > maxBytes {
		content = content[:maxBytes]
		truncated = true
	}

	return &handsproto.FSReadResponse{
		Path:      filepath.ToSlash(req.Path),
		Content:   content,
		Revision:  revision,
		Size:      info.Size(),
		Truncated: truncated,
	}, nil
}

func (e *Executor) handleFSWrite(ctx context.Context, ws WorkspaceConfig, req handsproto.FSWriteRequest) (*handsproto.FSWriteResponse, error) {
	if ws.ReadOnly {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
	}
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	if err := ctx.Err(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeCancelled, Message: err.Error()}
	}

	target, err := ResolvePath(ws.Root, req.Path, true, false)
	if err != nil {
		return nil, err
	}

	existingData, readErr := os.ReadFile(target)
	fileExists := readErr == nil
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: readErr.Error()}
	}

	if req.ExpectedRevision == nil {
		// Create-only semantics.
		if fileExists {
			return &handsproto.FSWriteResponse{
				Status: "rejected",
				Code:   "FILE_ALREADY_EXISTS",
			}, nil
		}
	} else {
		if !fileExists {
			return &handsproto.FSWriteResponse{
				Status: "rejected",
				Code:   handsproto.ErrCodeFileNotFound,
			}, nil
		}
		if sha256Hex(existingData) != *req.ExpectedRevision {
			return &handsproto.FSWriteResponse{
				Status: "rejected",
				Code:   handsproto.ErrCodeRevisionConflict,
			}, nil
		}
	}

	newBytes := []byte(req.Content)
	if err := atomicWriteFile(target, newBytes); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}

	return &handsproto.FSWriteResponse{
		Status:   "applied",
		Revision: sha256Hex(newBytes),
	}, nil
}

func (e *Executor) handleFSEdit(ctx context.Context, ws WorkspaceConfig, req handsproto.FSEditRequest) (*handsproto.FSEditResponse, error) {
	if ws.ReadOnly {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
	}
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	if err := ctx.Err(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeCancelled, Message: err.Error()}
	}

	target, err := ResolvePath(ws.Root, req.Path, false, false)
	if err != nil {
		return nil, err
	}

	raw, err := os.ReadFile(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeFileNotFound, Message: "file not found"}
		}
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}

	if sha256Hex(raw) != req.ExpectedRevision {
		return &handsproto.FSEditResponse{
			Status: "rejected",
			Code:   handsproto.ErrCodeRevisionConflict,
		}, nil
	}

	src := string(raw)
	count := strings.Count(src, req.OldText)
	if count == 0 {
		return &handsproto.FSEditResponse{
			Status: "rejected",
			Code:   "TEXT_NOT_FOUND",
		}, nil
	}
	if count > 1 {
		return &handsproto.FSEditResponse{
			Status: "rejected",
			Code:   "TEXT_AMBIGUOUS",
		}, nil
	}

	updated := strings.Replace(src, req.OldText, req.NewText, 1)
	updatedBytes := []byte(updated)
	if err := atomicWriteFile(target, updatedBytes); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}

	diffPreview := fmt.Sprintf("- %s\n+ %s", truncatePreview(req.OldText, 300), truncatePreview(req.NewText, 300))
	return &handsproto.FSEditResponse{
		Status:      "applied",
		Revision:    sha256Hex(updatedBytes),
		DiffPreview: diffPreview,
	}, nil
}

func (e *Executor) handleFSDelete(ctx context.Context, ws WorkspaceConfig, req handsproto.FSDeleteRequest) (*handsproto.FSDeleteResponse, error) {
	if ws.ReadOnly {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "workspace is read-only"}
	}
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}
	if err := ctx.Err(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeCancelled, Message: err.Error()}
	}

	target, err := ResolvePath(ws.Root, req.Path, true, false)
	if err != nil {
		return nil, err
	}
	info, statErr := os.Lstat(target)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return &handsproto.FSDeleteResponse{Deleted: false}, nil
		}
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: statErr.Error()}
	}
	if info.IsDir() {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "refusing to delete directory"}
	}
	if err := os.Remove(target); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}
	return &handsproto.FSDeleteResponse{Deleted: true}, nil
}

func (e *Executor) handleFSList(ctx context.Context, ws WorkspaceConfig, req handsproto.FSListRequest) (*handsproto.FSListResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}

	baseDir, err := ResolvePath(ws.Root, req.Path, false, true)
	if err != nil {
		return nil, err
	}
	canonRoot, err := canonicalRoot(ws.Root)
	if err != nil {
		return nil, err
	}

	maxEntries := req.MaxEntries
	if maxEntries <= 0 {
		maxEntries = handsproto.DefaultListEntries
	}

	// Prefer ripgrep (--files) if available so .gitignore rules are respected automatically.
	if e.hasRipgrep {
		if entries, truncated, ok := listWithRipgrep(ctx, canonRoot, baseDir, maxEntries); ok {
			return &handsproto.FSListResponse{
				Entries:   entries,
				Truncated: truncated,
			}, nil
		}
	}

	entries := make([]handsproto.FSListEntry, 0, min(maxEntries, 64))
	truncated := false
	errStop := errors.New("limit reached")

	walkErr := filepath.WalkDir(baseDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if path == baseDir {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if d.IsDir() && shouldSkipDir(name) {
			return filepath.SkipDir
		}
		if _, blocked := blockedSegments[strings.ToLower(name)]; blocked {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if len(entries) >= maxEntries {
			truncated = true
			return errStop
		}

		rel, relErr := filepath.Rel(canonRoot, path)
		if relErr != nil {
			return nil
		}
		var size int64
		if !d.IsDir() {
			if info, statErr := d.Info(); statErr == nil {
				size = info.Size()
			}
		}
		entries = append(entries, handsproto.FSListEntry{
			Path:  filepath.ToSlash(rel),
			IsDir: d.IsDir(),
			Size:  size,
		})
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, errStop) {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: walkErr.Error()}
	}

	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	return &handsproto.FSListResponse{
		Entries:   entries,
		Truncated: truncated,
	}, nil
}

func (e *Executor) handleFSSearch(ctx context.Context, ws WorkspaceConfig, req handsproto.FSSearchRequest) (*handsproto.FSSearchResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}

	baseDir, err := ResolvePath(ws.Root, req.Path, false, true)
	if err != nil {
		return nil, err
	}
	canonRoot, err := canonicalRoot(ws.Root)
	if err != nil {
		return nil, err
	}

	maxMatches := req.MaxMatches
	if maxMatches <= 0 {
		maxMatches = handsproto.DefaultSearchMatches
	}

	if e.hasRipgrep {
		if matches, truncated, ok := searchWithRipgrep(ctx, canonRoot, baseDir, req.Query, req.IsRegex, maxMatches); ok {
			return &handsproto.FSSearchResponse{
				Matches:   matches,
				Truncated: truncated,
			}, nil
		}
	}

	var rx *regexp.Regexp
	if req.IsRegex {
		rx, err = regexp.Compile(req.Query)
		if err != nil {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "invalid regex: " + err.Error()}
		}
	}

	matches := make([]handsproto.FSSearchMatch, 0, min(maxMatches, 32))
	truncated := false
	errStop := errors.New("limit reached")

	walkErr := filepath.WalkDir(baseDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || ctx.Err() != nil {
			return ctx.Err()
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if shouldSkipDir(d.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil || info.Size() > handsproto.MaxReadBytes {
			return nil
		}

		f, openErr := os.Open(path)
		if openErr != nil {
			return nil
		}
		defer func() { _ = f.Close() }()

		rel, _ := filepath.Rel(canonRoot, path)
		relSlash := filepath.ToSlash(rel)

		scanner := bufio.NewScanner(f)
		scanner.Buffer(make([]byte, 0, 64*1024), 512*1024)
		lineNo := 0
		for scanner.Scan() {
			lineNo++
			line := scanner.Text()
			if bytes.IndexByte([]byte(line), 0) >= 0 {
				// Skip binary files.
				return nil
			}
			matched := false
			if rx != nil {
				matched = rx.MatchString(line)
			} else {
				matched = strings.Contains(line, req.Query)
			}
			if matched {
				if len(matches) >= maxMatches {
					truncated = true
					return errStop
				}
				matches = append(matches, handsproto.FSSearchMatch{
					Path: relSlash,
					Line: lineNo,
					Text: truncatePreview(line, 512),
				})
			}
		}
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, errStop) {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: walkErr.Error()}
	}

	return &handsproto.FSSearchResponse{
		Matches:   matches,
		Truncated: truncated,
	}, nil
}

func listWithRipgrep(ctx context.Context, canonRoot, baseDir string, maxEntries int) ([]handsproto.FSListEntry, bool, bool) {
	cmd := exec.CommandContext(ctx, "rg", "--files", "--hidden", "--glob", "!.git")
	cmd.Dir = baseDir
	out, err := cmd.Output()
	if err != nil {
		return nil, false, false
	}

	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	entries := make([]handsproto.FSListEntry, 0, min(len(lines), maxEntries))
	truncated := false
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fullPath := filepath.Join(baseDir, filepath.FromSlash(line))
		info, statErr := os.Lstat(fullPath)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		rel, relErr := filepath.Rel(canonRoot, fullPath)
		if relErr != nil || !isInside(canonRoot, fullPath) {
			continue
		}
		if len(entries) >= maxEntries {
			truncated = true
			break
		}
		entries = append(entries, handsproto.FSListEntry{
			Path:  filepath.ToSlash(rel),
			IsDir: info.IsDir(),
			Size:  info.Size(),
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	return entries, truncated, true
}

func searchWithRipgrep(ctx context.Context, canonRoot, baseDir, query string, isRegex bool, maxMatches int) ([]handsproto.FSSearchMatch, bool, bool) {
	args := []string{"--json", "--glob", "!.git", "--max-filesize", "1M"}
	if !isRegex {
		args = append(args, "--fixed-strings")
	}
	args = append(args, "--", query, ".")

	cmd := exec.CommandContext(ctx, "rg", args...)
	cmd.Dir = baseDir
	out, err := cmd.Output()
	if err != nil {
		// ripgrep exits with status 1 when there are zero matches (not an error).
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
			return nil, false, false
		}
	}

	type rgLine struct {
		Type string `json:"type"`
		Data struct {
			Path struct {
				Text string `json:"text"`
			} `json:"path"`
			Lines struct {
				Text string `json:"text"`
			} `json:"lines"`
			LineNumber int `json:"line_number"`
		} `json:"data"`
	}

	matches := make([]handsproto.FSSearchMatch, 0, min(maxMatches, 32))
	truncated := false
	scanner := bufio.NewScanner(bytes.NewReader(out))
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		var row rgLine
		if json.Unmarshal(scanner.Bytes(), &row) != nil || row.Type != "match" {
			continue
		}
		fullPath := filepath.Join(baseDir, filepath.FromSlash(row.Data.Path.Text))
		if !isInside(canonRoot, fullPath) {
			continue
		}
		rel, err := filepath.Rel(canonRoot, fullPath)
		if err != nil {
			continue
		}
		if len(matches) >= maxMatches {
			truncated = true
			break
		}
		matches = append(matches, handsproto.FSSearchMatch{
			Path: filepath.ToSlash(rel),
			Line: row.Data.LineNumber,
			Text: truncatePreview(strings.TrimRight(row.Data.Lines.Text, "\r\n"), 512),
		})
	}
	return matches, truncated, true
}

func atomicWriteFile(target string, data []byte) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".alpha-hands-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func shouldSkipDir(name string) bool {
	switch name {
	case ".git", "node_modules", ".nx", "dist", "bin":
		return true
	default:
		return false
	}
}

func truncatePreview(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
