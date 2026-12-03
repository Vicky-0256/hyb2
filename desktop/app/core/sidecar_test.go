package core

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const echoScript = `
import json, sys, time
for line in sys.stdin:
    msg = json.loads(line)
    req = msg["request"]
    if req.get("op") == "sleep":
        time.sleep(req["seconds"])
    if req.get("op") == "die":
        sys.stderr.write("boom\n"); sys.stderr.flush(); sys.exit(3)
    print("noise that is not json", flush=True)
    print(json.dumps({"id": msg["id"], "response": {"ok": True, "echo": req}}), flush=True)
`

// testPython uses the staged runtime, then HYB2_PYTHON, then Python on PATH.
func testPython(t *testing.T) string {
	t.Helper()
	staged := pythonIn(filepath.Join(repoRoot(t), "desktop", "resources", "native"))
	if isFile(staged) {
		return staged
	}
	if configured := os.Getenv("HYB2_PYTHON"); configured != "" {
		path, err := exec.LookPath(configured)
		if err == nil {
			path, err = filepath.Abs(path)
		}
		if err != nil {
			t.Fatalf("HYB2_PYTHON %q: %v", configured, err)
		}
		return path
	}
	for _, name := range []string{"python3", "python"} {
		if path, err := exec.LookPath(name); err == nil {
			return path
		}
	}
	t.Skip("python is not available")
	return ""
}

// TestBundledPythonIgnoresTheUsersPython: the bundled interpreter runs
// without the user's site-packages, PYTHONHOME and PYTHONPATH, in the
// sidecars and the task children; a development interpreter keeps them.
func TestBundledPythonIgnoresTheUsersPython(t *testing.T) {
	root := repoRoot(t)
	for python, isolated := range map[string]bool{pythonIn(root): true, "python3": false} {
		rt, err := NewRuntimeWith(Bridge{Root: root, Python: python}, t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		for name, env := range map[string][]string{"control": rt.control.spec.Env, "compute": rt.compute.spec.Env, "tasks": rt.ComputeEnv} {
			for _, v := range []string{"PYTHONNOUSERSITE=1", "PYTHONHOME=", "PYTHONPATH="} {
				if slices.Contains(env, v) != isolated {
					t.Fatalf("%s env of %s: has %s %v, want %v: %v", name, python, v, !isolated, isolated, env)
				}
			}
		}
	}
}

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func echo(t *testing.T, timeout time.Duration) *Sidecar {
	s := NewSidecar(SidecarSpec{Name: "test", Program: testPython(t), Args: []string{"-c", echoScript},
		Dir: os.TempDir(), Env: []string{"PYTHONDONTWRITEBYTECODE=1"}, Timeout: timeout})
	t.Cleanup(s.Shutdown)
	return s
}

func decode(t *testing.T, raw json.RawMessage) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestRoundtripReusesProcess(t *testing.T) {
	s := echo(t, 20*time.Second)
	first, err := s.Request(map[string]any{"op": "a", "n": 1})
	if err != nil {
		t.Fatal(err)
	}
	if decode(t, first)["echo"].(map[string]any)["n"] != float64(1) {
		t.Fatalf("unexpected %s", first)
	}
	pid := s.pid()
	second, err := s.Request(map[string]any{"op": "b"})
	if err != nil {
		t.Fatal(err)
	}
	if decode(t, second)["echo"].(map[string]any)["op"] != "b" || s.pid() != pid {
		t.Fatalf("second request %s, pid %d -> %d", second, pid, s.pid())
	}
}

func TestTimeoutKillsAndRestarts(t *testing.T) {
	s := echo(t, 1500*time.Millisecond)
	if _, err := s.Request(map[string]any{"op": "warm"}); err != nil {
		t.Fatal(err)
	}
	pid := s.pid()
	_, err := s.Request(map[string]any{"op": "sleep", "seconds": 30})
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("expected a timeout, got %v", err)
	}
	if s.pid() != 0 {
		t.Fatal("timed-out sidecar is still registered")
	}
	again, err := s.Request(map[string]any{"op": "after"})
	if err != nil {
		t.Fatal(err)
	}
	if decode(t, again)["echo"].(map[string]any)["op"] != "after" || s.pid() == pid {
		t.Fatalf("restart failed: %s", again)
	}
}

// A process that stops reading stdin blocks a request larger than the pipe
// buffer: the timeout still ends it, and Shutdown does not wait on it.
func TestTimeoutWhileWriteBlocks(t *testing.T) {
	s := NewSidecar(SidecarSpec{Name: "stuck", Program: testPython(t),
		Args: []string{"-c", "import time; time.sleep(60)"}, Dir: os.TempDir(),
		Env: []string{"PYTHONDONTWRITEBYTECODE=1"}, Timeout: time.Second})
	done := make(chan error, 1)
	go func() {
		_, err := s.Request(map[string]any{"op": "x", "blob": strings.Repeat("a", 1<<20)})
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, ErrSidecarTimeout) {
			t.Fatalf("expected a timeout, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the request outlived its 1 s timeout")
	}
	stopped := make(chan struct{})
	go func() { s.Shutdown(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("Shutdown hung")
	}
}

// A stdout line longer than the cap fails the request instead of growing
// without bound.
func TestOversizedLineFailsRequest(t *testing.T) {
	saved := maxResponseLine
	maxResponseLine = 1 << 20
	t.Cleanup(func() { maxResponseLine = saved })
	script := "import sys\nsys.stdin.readline()\nsys.stdout.write('x' * (4 << 20) + '\\n'); sys.stdout.flush()\nimport time; time.sleep(30)\n"
	s := NewSidecar(SidecarSpec{Name: "huge", Program: testPython(t), Args: []string{"-c", script},
		Dir: os.TempDir(), Env: []string{"PYTHONDONTWRITEBYTECODE=1"}, Timeout: 10 * time.Second})
	t.Cleanup(s.Shutdown)
	_, err := s.Request(map[string]any{"op": "x"})
	if err == nil || !strings.Contains(err.Error(), "longer than 1 MB") {
		t.Fatalf("expected an oversized-response error, got %v", err)
	}
}

func TestCrashReportsStderrAndRestarts(t *testing.T) {
	s := echo(t, 20*time.Second)
	_, err := s.Request(map[string]any{"op": "die"})
	if err == nil || !strings.Contains(err.Error(), "exited unexpectedly") || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("expected crash with stderr, got %v", err)
	}
	ok, err := s.Request(map[string]any{"op": "x"})
	if err != nil || decode(t, ok)["ok"] != true {
		t.Fatalf("restart after crash: %v %s", err, ok)
	}
	s.Shutdown()
	if _, err := s.Request(map[string]any{"op": "x"}); err == nil {
		t.Fatal("request after shutdown succeeded")
	}
}

// TestRealBridgeServeRoundtrip runs desktop.runtime.bridge --serve through Runtime.
func TestRealBridgeServeRoundtrip(t *testing.T) {
	root := repoRoot(t)
	if !isFile(filepath.Join(root, "desktop", "runtime", "bridge.py")) {
		t.Skip("repository layout not available")
	}
	r, err := NewRuntime(Bridge{Root: root, Python: testPython(t)}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Shutdown)
	if _, err := r.Call(Control, map[string]any{"operation": "nope"}); err == nil || !strings.Contains(err.Error(), "unsupported") {
		t.Fatalf("expected unsupported operation error, got %v", err)
	}
	detect, err := r.Call(Control, map[string]any{"operation": "detect"})
	if err != nil || detect["ok"] != true {
		t.Fatalf("detect: %v %v", err, detect)
	}
}

func TestResolveBridge(t *testing.T) {
	dir := t.TempDir()
	if b, err := BundledBridge(dir); b != nil || err != nil {
		t.Fatalf("empty resources: %v %v", b, err)
	}
	native := filepath.Join(dir, "native")
	if err := os.MkdirAll(filepath.Join(native, "desktop", "runtime"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(native, "desktop", "runtime", "bridge.py"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := BundledBridge(dir); err == nil || !strings.Contains(err.Error(), "Bundled Python is missing") {
		t.Fatalf("missing python: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(pythonIn(native)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pythonIn(native), nil, 0o755); err != nil {
		t.Fatal(err)
	}
	b, err := ResolveBridge(dir, false, "")
	if err != nil || b.Root != native {
		t.Fatalf("bundled: %v %v", b, err)
	}
	t.Setenv("HYB2_REPOSITORY_ROOT", "/elsewhere")
	if b, _ := ResolveBridge(dir, false, ""); b.Root != native {
		t.Fatal("packaged build honored HYB2_REPOSITORY_ROOT")
	}
	if b, _ := ResolveBridge(dir, true, ""); b.Root != "/elsewhere" {
		t.Fatal("dev build ignored HYB2_REPOSITORY_ROOT")
	}
	if _, err := ResolveBridge(t.TempDir(), false, ""); err == nil {
		t.Fatal("missing runtime accepted")
	}
}

func TestBridgeResult(t *testing.T) {
	if _, err := bridgeResult(json.RawMessage(`{"ok":false,"error":"bad thing"}`)); err == nil || err.Error() != "bad thing" {
		t.Fatalf("got %v", err)
	}
	if out, err := bridgeResult(json.RawMessage(`{"ok":false,"status":"unavailable"}`)); err != nil || out["status"] != "unavailable" {
		t.Fatalf("unavailable must pass through: %v", err)
	}
	if _, err := bridgeResult(json.RawMessage(`[1]`)); err == nil {
		t.Fatal("non-object accepted")
	}
}

// RequestIf checks allowed() after a Cancel can reach the request: false
// sends nothing, and a Cancel right after a true answer ends the request.
func TestRequestIfChecksAfterCancelCanReachIt(t *testing.T) {
	s := echo(t, 20*time.Second)
	if _, err := s.RequestIf(map[string]any{"op": "no"}, func() bool { return false }); !errors.Is(err, ErrSidecarCancelled) {
		t.Fatalf("not allowed: %v", err)
	}
	if s.pid() != 0 {
		t.Fatal("a process was started for a request that was not allowed")
	}
	_, err := s.RequestIf(map[string]any{"op": "late"}, func() bool { s.Cancel(); return true })
	if !errors.Is(err, ErrSidecarCancelled) {
		t.Fatalf("cancelled right after the check: %v", err)
	}
	if out, err := s.Request(map[string]any{"op": "after"}); err != nil || decode(t, out)["echo"].(map[string]any)["op"] != "after" {
		t.Fatalf("next request: %s %v", out, err)
	}
}
