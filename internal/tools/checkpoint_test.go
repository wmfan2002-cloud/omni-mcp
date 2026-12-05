package tools

import (
	"strings"
	"testing"
)

func TestCheckpointSaveLoadListDeleteAndBudgetGate(t *testing.T) {
	d, _ := newTestDeps(t)
	cp := &checkpointTool{d: d}

	// 1. 保存结构化检查点
	out, isErr := call(t, cp, map[string]any{
		"action":     "save",
		"key":        "auth-refactor",
		"project":    "local:/home/wmxs/gemini-mcp/omni-mcp",
		"goal":       "拆分 OAuth 令牌存储并保持现有 YAML 兼容",
		"done":       "已完成 store.go 接口抽象并通过单测",
		"decisions":  "遵循 AGENTS.md 不新增破坏性必填字段",
		"next_steps": "继续迁移 refresh token 清理逻辑",
		"files":      []any{"internal/auth/store.go", "internal/auth/oauth.go"},
	})
	if isErr || !strings.Contains(out, "auth-refactor") {
		t.Fatalf("save checkpoint failed: isErr=%v out=%s", isErr, out)
	}

	// 2. 省略 key 时自动加载最新一条检查点
	loaded, isErr := call(t, cp, map[string]any{"action": "load"})
	if isErr {
		t.Fatalf("load latest checkpoint failed: %s", loaded)
	}
	for _, want := range []string{
		"拆分 OAuth 令牌存储",
		"已完成 store.go 接口抽象",
		"继续迁移 refresh token 清理逻辑",
		"`internal/auth/store.go`",
	} {
		if !strings.Contains(loaded, want) {
			t.Errorf("loaded checkpoint missing %q:\n%s", want, loaded)
		}
	}

	// 3. 超出 16KB 预算的日志倾倒应被拦截并给出精简提示
	bloated, isErr := call(t, cp, map[string]any{
		"action":  "save",
		"key":     "too-big",
		"goal":    "dump raw logs",
		"summary": strings.Repeat("raw build output line\n", 1000),
	})
	if !isErr || !strings.Contains(bloated, "上下文省流预算") {
		t.Fatalf("expected budget gate error, got isErr=%v out=%s", isErr, bloated)
	}

	// 4. list 与 delete
	listed, isErr := call(t, cp, map[string]any{"action": "list"})
	if isErr || !strings.Contains(listed, "auth-refactor") {
		t.Fatalf("list failed: isErr=%v out=%s", isErr, listed)
	}
	deleted, isErr := call(t, cp, map[string]any{"action": "delete", "key": "auth-refactor"})
	if isErr || !strings.Contains(deleted, "已删除") {
		t.Fatalf("delete failed: isErr=%v out=%s", isErr, deleted)
	}

	// 5. workspace_path 支持同步读写项目本地目录交接 Markdown 文件
	wsOut, isErr := call(t, cp, map[string]any{
		"action":         "save",
		"key":            "ws-sync",
		"workspace_path": ".omni-checkpoint.md",
		"goal":           "验证本地项目交接笔记同步",
		"next_steps":     "直接从项目目录恢复上下文",
	})
	if isErr || !strings.Contains(wsOut, ".omni-checkpoint.md") {
		t.Fatalf("workspace_path sync save failed: isErr=%v out=%s", isErr, wsOut)
	}
	wsLoaded, isErr := call(t, cp, map[string]any{
		"action":         "load",
		"workspace_path": ".omni-checkpoint.md",
	})
	if isErr || !strings.Contains(wsLoaded, "验证本地项目交接笔记同步") {
		t.Fatalf("workspace_path load failed: isErr=%v out=%s", isErr, wsLoaded)
	}
}
