package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"log/slog"
	"omni-mcp/internal/fleet"
)

func newExecutableClient(t *testing.T) *Client {
	t.Helper()
	client, err := NewClient(ClientOptions{
		Hub: "https://hub.example.com", Token: "test-token", Name: "test-agent",
		AllowDirs: []string{t.TempDir()}, AllowExec: true, Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return client
}

func TestCompletedBackgroundProcessIsCollectedAfterFinalPoll(t *testing.T) {
	client := newExecutableClient(t)
	command := "printf omni-done"
	if runtime.GOOS == "windows" {
		command = "Write-Output omni-done"
	}
	started, err := client.startCommand(context.Background(), fleet.AgentRunRequest{Command: command})
	if err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	proc := client.procs[started.ID]
	client.mu.Unlock()
	if proc == nil {
		t.Fatal("started process was not tracked")
	}
	select {
	case <-proc.done:
	case <-time.After(5 * time.Second):
		t.Fatal("background process did not finish")
	}
	result, err := client.pollProcess(started.ID)
	if err != nil || result.Running || !strings.Contains(result.Output, "omni-done") {
		t.Fatalf("final poll = %#v, err = %v", result, err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		client.mu.Lock()
		remaining := len(client.procs)
		client.mu.Unlock()
		if remaining == 0 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("completed process record was not removed")
}

func TestDisconnectedSessionCleanupStopsAndForgetsBackgroundProcesses(t *testing.T) {
	manager := NewManager(map[string]string{"test-agent": "test-token"}, slog.New(slog.DiscardHandler), nil)
	server := newHubTestServer(manager)
	defer server.Close()
	client, err := NewClient(ClientOptions{
		Hub: server.URL, Token: "test-token", Name: "test-agent", AllowDirs: []string{t.TempDir()},
		AllowExec: true, Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- client.runSession(ctx) }()
	deadline := time.Now().Add(3 * time.Second)
	for len(manager.Infos()) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(manager.Infos()) != 1 {
		cancel()
		t.Fatal("Agent session did not register")
	}
	command := "sleep 30"
	if runtime.GOOS == "windows" {
		command = "Start-Sleep -Seconds 30"
	}
	var started fleet.AgentStartResult
	requestCtx, cancelRequest := context.WithTimeout(ctx, 3*time.Second)
	err = manager.Call(requestCtx, "test-agent", "shell.start", fleet.AgentRunRequest{Command: command}, &started)
	cancelRequest()
	if err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	proc := client.procs[started.ID]
	client.mu.Unlock()
	cancel()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnected Agent session did not stop")
	}
	select {
	case <-proc.done:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnected Agent did not stop its child process")
	}
	client.mu.Lock()
	remaining := len(client.procs)
	client.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("disconnected Agent still tracks %d processes", remaining)
	}
}

func TestReadOnlyGuardAndUnifiedDiffOnWrite(t *testing.T) {
	dir := t.TempDir()
	samplePath := filepath.Join(dir, "service.go")
	if err := os.WriteFile(samplePath, []byte("package main\n\nfunc port() int {\n\treturn 8080\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Read-only mode blocks writes/removes/mkdir/shell while permitting reads and reporting read_only=true.
	roClient, err := NewClient(ClientOptions{
		Hub:       "https://hub.example.com",
		Token:     "test-token",
		Name:      "ro-agent",
		AllowDirs: []string{dir},
		AllowExec: true,
		ReadOnly:  true,
		Log:       slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer roClient.Close()

	info, err := roClient.systemInfo(context.Background())
	if err != nil || !info.ReadOnly || info.AllowExec {
		t.Fatalf("expected ReadOnly=true and AllowExec=false in systemInfo, got %+v err=%v", info, err)
	}
	if _, err := roClient.readFile("service.go", 4096, false); err != nil {
		t.Fatalf("read-only client must still read files, got: %v", err)
	}
	if err := roClient.writeFile(fleet.AgentFileWrite{
		Path: "service.go",
		Data: base64.StdEncoding.EncodeToString([]byte("overwritten")),
	}); err == nil || !strings.Contains(err.Error(), "read-only safety mode") {
		t.Fatalf("expected read-only write rejection, got: %v", err)
	}
	if err := roClient.remove("service.go"); err == nil || !strings.Contains(err.Error(), "read-only safety mode") {
		t.Fatalf("expected read-only remove rejection, got: %v", err)
	}
	if err := roClient.mkdir("sub"); err == nil || !strings.Contains(err.Error(), "read-only safety mode") {
		t.Fatalf("expected read-only mkdir rejection, got: %v", err)
	}
	if _, err := roClient.runCommand(context.Background(), fleet.AgentRunRequest{Command: "echo hi"}); err == nil || !strings.Contains(err.Error(), "read-only safety mode") {
		t.Fatalf("expected read-only shell rejection, got: %v", err)
	}

	// 2. Normal read-write client emits compact Unified Diff on fs.write operation events.
	var captured []Event
	rwClient, err := NewClient(ClientOptions{
		Hub:       "https://hub.example.com",
		Token:     "test-token",
		Name:      "rw-agent",
		AllowDirs: []string{dir},
		Log:       slog.New(slog.DiscardHandler),
		OnEvent: func(ev Event) {
			if ev.Kind == "operation" {
				captured = append(captured, ev)
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer rwClient.Close()

	params, _ := json.Marshal(fleet.AgentFileWrite{
		Path: "service.go",
		Data: base64.StdEncoding.EncodeToString([]byte("package main\n\nfunc port() int {\n\treturn 9090\n}\n")),
		Mode: 0o644,
	})
	resp := rwClient.handle(context.Background(), message{
		Type:   "request",
		ID:     "req-diff-1",
		Method: "fs.write",
		Params: params,
	})
	if resp.Error != "" {
		t.Fatalf("rw fs.write failed: %s", resp.Error)
	}
	if len(captured) != 1 {
		t.Fatalf("expected 1 operation event, got %d", len(captured))
	}
	ev := captured[0]
	if !strings.Contains(ev.Summary, "(+1/-1)") {
		t.Fatalf("expected (+1/-1) in event summary, got %q", ev.Summary)
	}
	if !strings.Contains(ev.Diff, "--- a/service.go") ||
		!strings.Contains(ev.Diff, "-\treturn 8080") ||
		!strings.Contains(ev.Diff, "+\treturn 9090") {
		t.Fatalf("expected unified diff lines, got:\n%s", ev.Diff)
	}
}
