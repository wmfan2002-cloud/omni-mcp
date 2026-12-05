package tools

import (
	"log/slog"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"omni-mcp/internal/agent"
	"omni-mcp/internal/config"
	"omni-mcp/internal/fleet"
)

func initTestGitRepo(t *testing.T, dir string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	run := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=tester", "GIT_AUTHOR_EMAIL=t@example.com",
			"GIT_COMMITTER_NAME=tester", "GIT_COMMITTER_EMAIL=t@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}
	run("init")
	if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte("# Rules\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\nfunc Add(a, b int) int { return a + b }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "feat: initial app")
}

func TestGitInspectWorksOnAgentEvenWhenAllowExecDisabled(t *testing.T) {
	repoDir := t.TempDir()
	initTestGitRepo(t, repoDir)

	manager := agent.NewManager(map[string]string{"dev-box": "secret-tok"}, slog.New(slog.DiscardHandler), nil)
	srv := httptest.NewServer(manager)
	defer srv.Close()

	// AllowExec 显式设为 false：验证只读 git_inspect 仍可安全审查代码，无需开放任意 shell 执行权限
	agClient, err := agent.NewClient(agent.ClientOptions{
		Hub: srv.URL, Token: "secret-tok", Name: "dev-box",
		AllowDirs: []string{repoDir}, AllowExec: false, Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer agClient.Close()
	go func() { _ = agClient.Run(t.Context()) }()

	deadline := time.Now().Add(3 * time.Second)
	for len(manager.Infos()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if len(manager.Infos()) == 0 {
		t.Fatal("agent failed to connect")
	}

	d, _ := newTestDeps(t)
	d.Fleet = fleet.New(config.Default().Fleet, d.Cfg.Tools.Shell.Path, d.Cfg.Tools.Shell.Env)
	d.Fleet.SetAgentControl(manager)
	d.Fleet.SetAgentEnabled(true)
	d.Fleet.SetAgentHosts([]fleet.Host{{
		Name: "dev-box", Workdir: repoDir, Agent: true, AllowExec: false, OS: "linux",
	}})

	gt := &gitInspectTool{d: d}
	out, isErr := call(t, gt, map[string]any{
		"target": "dev-box",
		"action": "review",
		"ref":    "HEAD",
	})
	if isErr {
		t.Fatalf("git_inspect review on AllowExec=false agent failed: %s", out)
	}
	for _, want := range []string{"feat: initial app", "func Add", "P0–P3"} {
		if !strings.Contains(out, want) {
			t.Errorf("git_inspect review missing %q:\n%s", want, out)
		}
	}

	badOut, isErr := call(t, gt, map[string]any{
		"target": "dev-box",
		"action": "show",
		"ref":    "--output=/tmp/evil",
	})
	if !isErr {
		t.Fatalf("flag-like ref must be rejected: %s", badOut)
	}

	srvOut, isErr := call(t, &serversTool{d: d}, map[string]any{"target": "dev-box"})
	if isErr || !strings.Contains(srvOut, "AGENTS.md") {
		t.Fatalf("expected servers detail to discover AGENTS.md, got isErr=%v:\n%s", isErr, srvOut)
	}
}

func TestReadMultiplePathsBatchInSingleTurn(t *testing.T) {
	d, dir := newTestDeps(t)
	mustWrite(t, filepath.Join(dir, "one.txt"), "alpha\nbeta\n")
	mustWrite(t, filepath.Join(dir, "two.txt"), "gamma\ndelta\n")

	out, isErr := call(t, &readTool{d: d}, map[string]any{
		"paths": []any{"one.txt", "two.txt"},
	})
	if isErr {
		t.Fatalf("batch read paths failed: %s", out)
	}
	for _, want := range []string{"批量读取 2 个文件", "one.txt", "alpha", "two.txt", "gamma"} {
		if !strings.Contains(out, want) {
			t.Errorf("batch read output missing %q:\n%s", want, out)
		}
	}
}
