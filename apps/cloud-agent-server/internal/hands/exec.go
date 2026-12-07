package hands

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"cloud-agent-server/pkg/handsproto"
)

type StreamEmitter func(chunk handsproto.RPCStreamPayload)

func (e *Executor) handleExecRun(
	ctx context.Context,
	ws WorkspaceConfig,
	req handsproto.ExecRunRequest,
	emit StreamEmitter,
) (*handsproto.ExecRunResponse, error) {
	if ws.ReadOnly {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeReadOnly, Message: "exec.run is disabled on read-only workspaces"}
	}
	if err := req.Validate(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: err.Error()}
	}

	workDir, err := ResolvePath(ws.Root, req.Cwd, false, true)
	if err != nil {
		return nil, err
	}

	timeoutMs := req.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = handsproto.DefaultExecTimeoutMs
	}
	execCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	shellPath, shellArgs := selectShell(req.Command)
	cmd := exec.Command(shellPath, shellArgs...)
	cmd.Dir = workDir
	cmd.Env = e.curatedEnv()
	configureProcAttr(cmd)

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
	}

	startedAt := time.Now()
	if err := cmd.Start(); err != nil {
		return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: "start command: " + err.Error()}
	}

	e.activeExecs.Add(1)
	defer e.activeExecs.Add(-1)

	pg, pgErr := attachProcGroup(cmd)
	if pgErr == nil && pg != nil {
		defer pg.Close()
	}

	var (
		stdoutBuf       bytes.Buffer
		stderrBuf       bytes.Buffer
		stdoutTruncated bool
		stderrTruncated bool
		wg              sync.WaitGroup
	)

	pump := func(r io.Reader, channel string, buf *bytes.Buffer, truncFlag *bool) {
		defer wg.Done()
		tmp := make([]byte, 8192)
		var total int64
		for {
			n, readErr := r.Read(tmp)
			if n > 0 {
				remaining := int64(handsproto.MaxExecStreamBytes) - total
				if remaining > 0 {
					toKeep := n
					hitCap := false
					if int64(toKeep) > remaining {
						toKeep = int(remaining)
						hitCap = true
						*truncFlag = true
					}
					chunk := string(tmp[:toKeep])
					buf.WriteString(chunk)
					total += int64(toKeep)
					if emit != nil {
						emit(handsproto.RPCStreamPayload{
							Channel:   channel,
							Data:      chunk,
							Truncated: hitCap,
						})
					}
				} else {
					*truncFlag = true
				}
			}
			if readErr != nil {
				return
			}
		}
	}

	wg.Add(2)
	go pump(stdoutPipe, "stdout", &stdoutBuf, &stdoutTruncated)
	go pump(stderrPipe, "stderr", &stderrBuf, &stderrTruncated)

	waitCh := make(chan error, 1)
	go func() {
		wg.Wait()
		waitCh <- cmd.Wait()
	}()

	var waitErr error
	killedByCtx := false
	select {
	case waitErr = <-waitCh:
	case <-execCtx.Done():
		killedByCtx = true
		if pg != nil {
			pg.Kill(cmd)
		} else if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		select {
		case waitErr = <-waitCh:
		case <-time.After(3 * time.Second):
		}
	}

	durationMs := time.Since(startedAt).Milliseconds()
	if killedByCtx {
		if errors.Is(execCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			return nil, &handsproto.RPCError{
				Code:    handsproto.ErrCodeCommandTimeout,
				Message: "command exceeded timeout",
			}
		}
		return nil, &handsproto.RPCError{
			Code:    handsproto.ErrCodeCancelled,
			Message: "command cancelled",
		}
	}

	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return nil, &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: waitErr.Error()}
		}
	}

	truncated := stdoutTruncated || stderrTruncated
	return &handsproto.ExecRunResponse{
		ExitCode:         exitCode,
		Stdout:           stdoutBuf.String(),
		Stderr:           stderrBuf.String(),
		Truncated:        truncated,
		OutputIncomplete: truncated,
		DurationMs:       durationMs,
	}, nil
}

func selectShell(command string) (string, []string) {
	if runtime.GOOS == "windows" {
		if comspec := os.Getenv("COMSPEC"); comspec != "" {
			return comspec, []string{"/C", command}
		}
		return "cmd.exe", []string{"/C", command}
	}
	if _, err := exec.LookPath("bash"); err == nil {
		return "bash", []string{"-lc", command}
	}
	return "sh", []string{"-c", command}
}

func (e *Executor) curatedEnv() []string {
	allowed := map[string]struct{}{
		"PATH":          {},
		"HOME":          {},
		"USER":          {},
		"USERNAME":      {},
		"USERPROFILE":   {},
		"HOMEDRIVE":     {},
		"HOMEPATH":      {},
		"SYSTEMROOT":    {},
		"COMSPEC":       {},
		"PATHEXT":       {},
		"TEMP":          {},
		"TMP":           {},
		"TMPDIR":        {},
		"LANG":          {},
		"LC_ALL":        {},
		"TERM":          {},
		"GOPATH":        {},
		"GOROOT":        {},
		"GOCACHE":       {},
		"GOMODCACHE":    {},
		"CARGO_HOME":    {},
		"RUSTUP_HOME":   {},
		"BUN_INSTALL":   {},
		"APPDATA":       {},
		"LOCALAPPDATA":  {},
		"PROGRAMFILES":  {},
		"WINDIR":        {},
	}
	for _, k := range e.envAllowlist {
		k = strings.ToUpper(strings.TrimSpace(k))
		if k != "" {
			allowed[k] = struct{}{}
		}
	}

	env := make([]string, 0, len(allowed))
	for _, kv := range os.Environ() {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		key := strings.ToUpper(kv[:idx])
		if _, ok := allowed[key]; ok {
			env = append(env, kv)
		}
	}
	return env
}
