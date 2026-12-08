package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// TestServerInstructionsEvaluatedPerInitialize 验证 instructions 不是构造时定死的，
// 每次 initialize 都会重新取值（上游可能刚连上）。
func TestServerInstructionsEvaluatedPerInitialize(t *testing.T) {
	calls := 0
	s := NewServer(Implementation{Name: "test", Version: "1"}, func() string {
		calls++
		return fmt.Sprintf("说明 %d", calls)
	}, nil)

	initialize := func() string {
		resp := s.Dispatch(context.Background(), "", "", &Message{
			JSONRPC: "2.0",
			ID:      json.RawMessage("1"),
			Method:  "initialize",
			Params:  json.RawMessage(`{"protocolVersion":"2025-06-18"}`),
		})
		if resp == nil || resp.Error != nil {
			t.Fatalf("initialize 失败: %+v", resp)
		}
		res, ok := resp.Result.(InitializeResult)
		if !ok {
			t.Fatalf("返回类型不对: %T", resp.Result)
		}
		return res.Instructions
	}

	if got := initialize(); got != "说明 1" {
		t.Errorf("第一次 initialize 应取新值，实际 %q", got)
	}
	if got := initialize(); got != "说明 2" {
		t.Errorf("第二次 initialize 应重新取值，实际 %q", got)
	}
}

func TestServerNilInstructions(t *testing.T) {
	s := NewServer(Implementation{Name: "test", Version: "1"}, nil, nil)
	resp := s.Dispatch(context.Background(), "", "", &Message{
		JSONRPC: "2.0",
		ID:      json.RawMessage("1"),
		Method:  "initialize",
		Params:  json.RawMessage(`{"protocolVersion":"2025-06-18"}`),
	})
	if resp == nil || resp.Error != nil {
		t.Fatalf("initialize 失败: %+v", resp)
	}
	if got := resp.Result.(InitializeResult).Instructions; got != "" {
		t.Errorf("没有 provider 时说明应为空，实际 %q", got)
	}
}

type dummyEchoHandler struct{ name string }

func (d dummyEchoHandler) Definition() ToolDef {
	return ToolDef{Name: d.name, Description: "dummy", InputSchema: map[string]any{"type": "object"}}
}

func (d dummyEchoHandler) Call(_ *CallContext, _ json.RawMessage) (*CallToolResult, error) {
	return Text("ok:" + d.name), nil
}

func TestServerNormalizesPrefixedToolAndGuidesHallucinatedTool(t *testing.T) {
	s := NewServer(Implementation{Name: "omni-mcp", Version: "1"}, nil, nil)
	s.Register(
		dummyEchoHandler{name: "read"},
		dummyEchoHandler{name: "apply_patch"},
		dummyEchoHandler{name: "glob"},
		dummyEchoHandler{name: "search"},
		dummyEchoHandler{name: "shell"},
	)

	// 1. 误带命名空间前缀（如 omni:read / omni-mcp.read）应自动归一化执行
	for _, prefixed := range []string{"omni:read", "omni-mcp.read", "mcp/read"} {
		resp := s.Dispatch(context.Background(), "sess", "2025-06-18", &Message{
			JSONRPC: "2.0",
			ID:      json.RawMessage("1"),
			Method:  "tools/call",
			Params:  json.RawMessage(fmt.Sprintf(`{"name":%q,"arguments":{}}`, prefixed)),
		})
		if resp == nil || resp.Error != nil {
			t.Fatalf("prefixed call %q failed: %+v", prefixed, resp)
		}
		res := resp.Result.(*CallToolResult)
		if res.IsError || res.Content[0].Text != "ok:read" {
			t.Fatalf("expected ok:read for %q, got %+v", prefixed, res)
		}
	}

	// 2. 编造不存在工具（如 edit_file）应返回可自愈的 CallToolResult{IsError:true}，而非 JSON-RPC -32601 中断
	resp := s.Dispatch(context.Background(), "sess", "2025-06-18", &Message{
		JSONRPC: "2.0",
		ID:      json.RawMessage("2"),
		Method:  "tools/call",
		Params:  json.RawMessage(`{"name":"edit_file","arguments":{}}`),
	})
	if resp == nil || resp.Error != nil {
		t.Fatalf("unknown tool should return structured tool error, got rpc error: %+v", resp)
	}
	res := resp.Result.(*CallToolResult)
	if !res.IsError || !strings.Contains(res.Content[0].Text, "apply_patch") || !strings.Contains(res.Content[0].Text, "不要停下来") {
		t.Fatalf("expected actionable self-healing hint pointing to apply_patch, got: %s", res.Content[0].Text)
	}
}
