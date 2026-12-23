//go:build windows

package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// newProcessGroup starts the task child in its own process group without a
// console window (CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW).
func newProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000200 | 0x08000000}
}

// killTree ends the child and all its descendants with `taskkill /T /F`.
func killTree(pid int) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
	hideWindow(cmd)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		// Exit code 128 means the process was not found (already exited),
		// matching ESRCH on Unix.
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 128 {
			return nil
		}
		if ctx.Err() != nil {
			return fmt.Errorf("could not cancel process tree: %w", ctx.Err())
		}
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = err.Error()
		}
		return fmt.Errorf("could not cancel process tree: %s", detail)
	}
	return nil
}
