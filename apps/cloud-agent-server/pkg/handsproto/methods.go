package handsproto

import "errors"

// Supported atomic Hands methods.
const (
	MethodFSRead      = "fs.read"
	MethodFSWrite     = "fs.write"
	MethodFSEdit      = "fs.edit"
	MethodFSDelete    = "fs.delete"
	MethodFSList      = "fs.list"
	MethodFSSearch    = "fs.search"
	MethodExecRun     = "exec.run"
	MethodGitSnapshot = "git.snapshot"
	MethodGitAction   = "git.action"
	MethodGitWorktree = "git.worktree"
)

const (
	MaxReadBytes         = 1 << 20        // 1 MiB
	MaxListEntries       = 1000
	DefaultListEntries   = 200
	MaxSearchMatches     = 200
	DefaultSearchMatches = 100
	DefaultExecTimeoutMs = 60_000         // 60 seconds
	MaxExecTimeoutMs     = 10 * 60 * 1000 // 10 minutes
	MaxExecStreamBytes   = 2 << 20        // 2 MiB per channel
)

// IsValidMethod reports whether method is one of the supported atomic Hands methods.
func IsValidMethod(method string) bool {
	switch method {
	case MethodFSRead, MethodFSWrite, MethodFSEdit, MethodFSDelete, MethodFSList, MethodFSSearch,
		MethodExecRun, MethodGitSnapshot, MethodGitAction, MethodGitWorktree:
		return true
	default:
		return false
	}
}

// FSReadRequest reads a workspace-relative file with optional line slicing.
type FSReadRequest struct {
	Path       string `json:"path"`
	OffsetLine int    `json:"offset_line,omitempty"`
	LimitLines int    `json:"limit_lines,omitempty"`
	MaxBytes   int    `json:"max_bytes,omitempty"`
}

func (r FSReadRequest) Validate() error {
	if r.Path == "" {
		return errors.New("path is required")
	}
	if r.OffsetLine < 0 || r.LimitLines < 0 {
		return errors.New("line bounds must be non-negative")
	}
	if r.MaxBytes < 0 || r.MaxBytes > MaxReadBytes {
		return errors.New("max_bytes out of bounds")
	}
	return nil
}

// FSReadResponse returns file content and its exact SHA-256 revision digest.
type FSReadResponse struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Revision  string `json:"revision"`
	Size      int64  `json:"size"`
	Truncated bool   `json:"truncated,omitempty"`
}

// FSWriteRequest creates or atomically replaces a file guarded by expected_revision CAS.
// A nil ExpectedRevision means "create only (fail if file already exists)".
type FSWriteRequest struct {
	Path             string  `json:"path"`
	Content          string  `json:"content"`
	ExpectedRevision *string `json:"expected_revision"`
}

func (r FSWriteRequest) Validate() error {
	if r.Path == "" {
		return errors.New("path is required")
	}
	return nil
}

// FSWriteResponse reports the atomic write outcome.
type FSWriteResponse struct {
	Status   string `json:"status"` // "applied" | "rejected"
	Revision string `json:"revision,omitempty"`
	Code     string `json:"code,omitempty"`
}

// FSEditRequest performs an exact-match text replacement guarded by expected_revision CAS.
type FSEditRequest struct {
	Path             string `json:"path"`
	OldText          string `json:"old_text"`
	NewText          string `json:"new_text"`
	ExpectedRevision string `json:"expected_revision"`
}

func (r FSEditRequest) Validate() error {
	if r.Path == "" {
		return errors.New("path is required")
	}
	if r.OldText == "" {
		return errors.New("old_text is required")
	}
	if r.ExpectedRevision == "" {
		return errors.New("expected_revision is required")
	}
	return nil
}

// FSEditResponse reports an atomic edit outcome and compact diff preview.
type FSEditResponse struct {
	Status      string `json:"status"` // "applied" | "rejected"
	Revision    string `json:"revision,omitempty"`
	DiffPreview string `json:"diff_preview,omitempty"`
	Code        string `json:"code,omitempty"`
}

// FSListRequest enumerates files under a workspace-relative path.
type FSListRequest struct {
	Path       string `json:"path,omitempty"`
	MaxEntries int    `json:"max_entries,omitempty"`
}

func (r FSListRequest) Validate() error {
	if r.MaxEntries < 0 || r.MaxEntries > MaxListEntries {
		return errors.New("max_entries out of bounds")
	}
	return nil
}

// FSListEntry describes a single entry returned by fs.list.
type FSListEntry struct {
	Path  string `json:"path"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size"`
}

// FSListResponse returns bounded workspace entries.
type FSListResponse struct {
	Entries   []FSListEntry `json:"entries"`
	Truncated bool          `json:"truncated,omitempty"`
}

// FSSearchRequest searches text or regex patterns inside a workspace.
type FSSearchRequest struct {
	Query      string `json:"query"`
	Path       string `json:"path,omitempty"`
	IsRegex    bool   `json:"is_regex,omitempty"`
	MaxMatches int    `json:"max_matches,omitempty"`
}

func (r FSSearchRequest) Validate() error {
	if r.Query == "" {
		return errors.New("query is required")
	}
	if r.MaxMatches < 0 || r.MaxMatches > MaxSearchMatches {
		return errors.New("max_matches out of bounds")
	}
	return nil
}

// FSSearchMatch represents one matching line.
type FSSearchMatch struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

// FSSearchResponse returns bounded search matches.
type FSSearchResponse struct {
	Matches   []FSSearchMatch `json:"matches"`
	Truncated bool            `json:"truncated,omitempty"`
}

// ExecRunRequest executes a shell command inside an isolated process group in the workspace.
type ExecRunRequest struct {
	Command   string `json:"command"`
	Cwd       string `json:"cwd,omitempty"`
	TimeoutMs int    `json:"timeout_ms,omitempty"`
}

func (r ExecRunRequest) Validate() error {
	if r.Command == "" {
		return errors.New("command is required")
	}
	if len(r.Command) > 16384 {
		return errors.New("command exceeds 16384 bytes")
	}
	if r.TimeoutMs < 0 || r.TimeoutMs > MaxExecTimeoutMs {
		return errors.New("timeout_ms out of bounds")
	}
	return nil
}

// ExecRunResponse summarizes the completed shell command.
type ExecRunResponse struct {
	ExitCode         int    `json:"exit_code"`
	Stdout           string `json:"stdout"`
	Stderr           string `json:"stderr"`
	Truncated        bool   `json:"truncated,omitempty"`
	OutputIncomplete bool   `json:"output_incomplete,omitempty"`
	DurationMs       int64  `json:"duration_ms"`
}

// FSDeleteRequest removes a workspace-relative file (used by checkpoint rewind).
type FSDeleteRequest struct {
	Path string `json:"path"`
}

func (r FSDeleteRequest) Validate() error {
	if r.Path == "" {
		return errors.New("path is required")
	}
	return nil
}

type FSDeleteResponse struct {
	Deleted bool `json:"deleted"`
}

// GitSnapshotRequest inspects git status and diffs for the workspace (or an optional relative worktree subpath).
type GitSnapshotRequest struct {
	Subpath string `json:"subpath,omitempty"`
}

type GitChangedFile struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // modified | added | deleted | renamed | untracked
	Staged    bool   `json:"staged"`
	Unstaged  bool   `json:"unstaged"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Diff      string `json:"diff,omitempty"`
	Binary    bool   `json:"binary,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

type GitSnapshotResponse struct {
	IsGitRepo bool             `json:"isGitRepo"`
	Branch    string           `json:"branch"`
	HeadSha   string           `json:"headSha,omitempty"`
	Clean     bool             `json:"clean"`
	Files     []GitChangedFile `json:"files"`
	Truncated bool             `json:"truncated,omitempty"`
}

// GitActionRequest runs stage, unstage, or discard on a workspace-relative file path.
type GitActionRequest struct {
	Action  string `json:"action"` // stage | unstage | discard
	Path    string `json:"path"`
	Subpath string `json:"subpath,omitempty"`
}

func (r GitActionRequest) Validate() error {
	switch r.Action {
	case "stage", "unstage", "discard":
	default:
		return errors.New("action must be stage, unstage, or discard")
	}
	if r.Path == "" {
		return errors.New("path is required")
	}
	return nil
}

// GitWorktreeRequest manages isolated git worktrees inside the workspace.
type GitWorktreeRequest struct {
	Op            string `json:"op"` // create | status | merge | cleanup
	Name          string `json:"name,omitempty"`
	Branch        string `json:"branch,omitempty"`
	Path          string `json:"path,omitempty"`
	BaseBranch    string `json:"base_branch,omitempty"`
	CommitMessage string `json:"commit_message,omitempty"`
	Cleanup       bool   `json:"cleanup,omitempty"`
	DeleteBranch  bool   `json:"delete_branch,omitempty"`
}

func (r GitWorktreeRequest) Validate() error {
	switch r.Op {
	case "create", "status", "merge", "cleanup":
		return nil
	default:
		return errors.New("op must be create, status, merge, or cleanup")
	}
}

type GitWorktreeResponse struct {
	Path            string `json:"path,omitempty"`
	Branch          string `json:"branch,omitempty"`
	BaseBranch      string `json:"baseBranch,omitempty"`
	BaseCommit      string `json:"baseCommit,omitempty"`
	RepoRoot        string `json:"repoRoot,omitempty"`
	Exists          bool   `json:"exists"`
	DirtyFiles      int    `json:"dirtyFiles"`
	AheadCount      int    `json:"aheadCount"`
	Merged          bool   `json:"merged"`
	AlreadyUpToDate bool   `json:"alreadyUpToDate,omitempty"`
	AutoCommitted   bool   `json:"autoCommitted,omitempty"`
	CleanedUp       bool   `json:"cleanedUp"`
	TargetBranch    string `json:"targetBranch,omitempty"`
	MergeCommit     string `json:"mergeCommit,omitempty"`
}
