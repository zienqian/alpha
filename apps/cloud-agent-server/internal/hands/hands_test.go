package hands_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"cloud-agent-server/internal/hands"
	"cloud-agent-server/pkg/handsproto"
)

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return b
}

func TestWorkspaceJailRejectsEscapesAndSensitiveDirs(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	// Attempt to create symlink inside root pointing outside (best-effort on Windows without dev mode).
	symlinkPath := filepath.Join(root, "escape-link")
	symlinkCreated := os.Symlink(outsideFile, symlinkPath) == nil

	exec := hands.NewExecutor([]hands.WorkspaceConfig{
		{RemoteID: "ws1", Alias: "ws1", Root: root},
	}, nil)

	escapePaths := []string{
		"../secret.txt",
		"sub/../../secret.txt",
		outsideFile,
		".ssh/id_rsa",
		"nested/.aws/credentials",
	}
	if symlinkCreated {
		escapePaths = append(escapePaths, "escape-link")
	}

	for _, p := range escapePaths {
		resp := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSRead, mustJSON(t, handsproto.FSReadRequest{Path: p}), nil)
		if resp.OK || resp.Error == nil {
			t.Fatalf("expected rejection for escape path %q, got OK", p)
		}
		if resp.Error.Code != handsproto.ErrCodePathEscape && resp.Error.Code != handsproto.ErrCodeSymlinkForbidden {
			t.Fatalf("unexpected error code for %q: %+v", p, resp.Error)
		}
	}
}

func TestFSCASWriteReadEditListSearch(t *testing.T) {
	root := t.TempDir()
	exec := hands.NewExecutor([]hands.WorkspaceConfig{
		{RemoteID: "ws1", Alias: "ws1", Root: root},
		{RemoteID: "ro", Alias: "ro", Root: root, ReadOnly: true},
	}, nil)

	// 1. Read-only workspace must reject write.
	roResp := exec.Dispatch(context.Background(), "ro", handsproto.MethodFSWrite, mustJSON(t, handsproto.FSWriteRequest{
		Path:    "hello.txt",
		Content: "nope",
	}), nil)
	if roResp.OK || roResp.Error == nil || roResp.Error.Code != handsproto.ErrCodeReadOnly {
		t.Fatalf("expected WORKSPACE_READ_ONLY, got %+v", roResp)
	}

	// 2. Create-only write succeeds.
	createResp := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSWrite, mustJSON(t, handsproto.FSWriteRequest{
		Path:    "src/app.txt",
		Content: "line1\nhello world\nline3\n",
	}), nil)
	if !createResp.OK {
		t.Fatalf("create write failed: %+v", createResp.Error)
	}
	var wRes handsproto.FSWriteResponse
	_ = json.Unmarshal(createResp.Result, &wRes)
	if wRes.Status != "applied" || wRes.Revision == "" {
		t.Fatalf("unexpected create write result: %+v", wRes)
	}

	// 3. Create-only write on existing file is rejected.
	dupCreate := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSWrite, mustJSON(t, handsproto.FSWriteRequest{
		Path:    "src/app.txt",
		Content: "overwrite",
	}), nil)
	var dupRes handsproto.FSWriteResponse
	_ = json.Unmarshal(dupCreate.Result, &dupRes)
	if dupRes.Status != "rejected" || dupRes.Code != "FILE_ALREADY_EXISTS" {
		t.Fatalf("expected FILE_ALREADY_EXISTS, got %+v", dupRes)
	}

	// 4. Read back and verify revision matches.
	readResp := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSRead, mustJSON(t, handsproto.FSReadRequest{
		Path: "src/app.txt",
	}), nil)
	if !readResp.OK {
		t.Fatalf("read failed: %+v", readResp.Error)
	}
	var rRes handsproto.FSReadResponse
	_ = json.Unmarshal(readResp.Result, &rRes)
	if rRes.Revision != wRes.Revision || !strings.Contains(rRes.Content, "hello world") {
		t.Fatalf("unexpected read result: %+v", rRes)
	}

	// 5. Edit with stale revision is rejected.
	staleEdit := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSEdit, mustJSON(t, handsproto.FSEditRequest{
		Path:             "src/app.txt",
		OldText:          "hello world",
		NewText:          "hello alpha",
		ExpectedRevision: "deadbeef",
	}), nil)
	var staleRes handsproto.FSEditResponse
	_ = json.Unmarshal(staleEdit.Result, &staleRes)
	if staleRes.Status != "rejected" || staleRes.Code != handsproto.ErrCodeRevisionConflict {
		t.Fatalf("expected REVISION_CONFLICT, got %+v", staleRes)
	}

	// 6. Edit with matching revision succeeds.
	goodEdit := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSEdit, mustJSON(t, handsproto.FSEditRequest{
		Path:             "src/app.txt",
		OldText:          "hello world",
		NewText:          "hello alpha",
		ExpectedRevision: rRes.Revision,
	}), nil)
	var editRes handsproto.FSEditResponse
	_ = json.Unmarshal(goodEdit.Result, &editRes)
	if !goodEdit.OK || editRes.Status != "applied" || editRes.Revision == rRes.Revision {
		t.Fatalf("expected edit applied with new revision, got %+v", editRes)
	}

	// 7. List files.
	listResp := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSList, mustJSON(t, handsproto.FSListRequest{}), nil)
	if !listResp.OK {
		t.Fatalf("list failed: %+v", listResp.Error)
	}
	var listRes handsproto.FSListResponse
	_ = json.Unmarshal(listResp.Result, &listRes)
	found := false
	for _, entry := range listRes.Entries {
		if entry.Path == "src/app.txt" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected src/app.txt in list entries: %+v", listRes.Entries)
	}

	// 8. Search updated text.
	searchResp := exec.Dispatch(context.Background(), "ws1", handsproto.MethodFSSearch, mustJSON(t, handsproto.FSSearchRequest{
		Query: "hello alpha",
	}), nil)
	if !searchResp.OK {
		t.Fatalf("search failed: %+v", searchResp.Error)
	}
	var searchRes handsproto.FSSearchResponse
	_ = json.Unmarshal(searchResp.Result, &searchRes)
	if len(searchRes.Matches) != 1 || searchRes.Matches[0].Path != "src/app.txt" || searchRes.Matches[0].Line != 2 {
		t.Fatalf("unexpected search matches: %+v", searchRes.Matches)
	}
}

func TestExecRunStreamsOutputAndCancelsCleanly(t *testing.T) {
	root := t.TempDir()
	exec := hands.NewExecutor([]hands.WorkspaceConfig{
		{RemoteID: "ws1", Alias: "ws1", Root: root},
	}, nil)

	// 1. Streaming command output.
	var (
		mu       sync.Mutex
		streamed strings.Builder
	)
	resp := exec.Dispatch(
		context.Background(),
		"ws1",
		handsproto.MethodExecRun,
		mustJSON(t, handsproto.ExecRunRequest{Command: "echo hello-handsd"}),
		func(chunk handsproto.RPCStreamPayload) {
			mu.Lock()
			streamed.WriteString(chunk.Data)
			mu.Unlock()
		},
	)
	if !resp.OK {
		t.Fatalf("exec echo failed: %+v", resp.Error)
	}
	var execRes handsproto.ExecRunResponse
	_ = json.Unmarshal(resp.Result, &execRes)
	if execRes.ExitCode != 0 || !strings.Contains(execRes.Stdout, "hello-handsd") {
		t.Fatalf("unexpected exec result: %+v", execRes)
	}
	if !strings.Contains(streamed.String(), "hello-handsd") {
		t.Fatalf("expected streamed output, got %q", streamed.String())
	}

	// 2. Mid-flight cancellation kills long-running child process quickly.
	sleepCmd := "sleep 15"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 15 127.0.0.1 > nul"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()

	start := time.Now()
	cancelResp := exec.Dispatch(ctx, "ws1", handsproto.MethodExecRun, mustJSON(t, handsproto.ExecRunRequest{
		Command: sleepCmd,
	}), nil)
	elapsed := time.Since(start)

	if cancelResp.OK || cancelResp.Error == nil || cancelResp.Error.Code != handsproto.ErrCodeCancelled {
		t.Fatalf("expected CANCELLED response, got %+v", cancelResp)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("expected quick cancellation, took %v", elapsed)
	}
}
