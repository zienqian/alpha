//go:build !windows

package hands

import (
	"os/exec"
	"syscall"
	"time"
)

type procGroup struct {
	pgid int
}

func configureProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func attachProcGroup(cmd *exec.Cmd) (*procGroup, error) {
	if cmd.Process == nil {
		return &procGroup{}, nil
	}
	return &procGroup{pgid: cmd.Process.Pid}, nil
}

func (p *procGroup) Kill(cmd *exec.Cmd) {
	if p != nil && p.pgid > 0 {
		_ = syscall.Kill(-p.pgid, syscall.SIGTERM)
		time.AfterFunc(2*time.Second, func() {
			_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
		})
		return
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (p *procGroup) Close() {}
