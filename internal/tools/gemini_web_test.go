package tools

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"omni-mcp/internal/audit"
	"omni-mcp/internal/browser"
	"omni-mcp/internal/config"
	"omni-mcp/internal/mcp"
)

func TestGeminiWebToolParallelDispatchStatusWaitCancel(t *testing.T) {
	mgr := browser.NewManager(browser.Options{ServerVersion: "test"})
	defer mgr.Close()

	cfg := config.Default()
	_ = cfg.Normalize()
	tool := &geminiWebTool{d: &Deps{Cfg: cfg, Browser: mgr}}
	cc := &mcp.CallContext{Ctx: context.Background()}

	// 1. 离线状态下调 status 应给出清晰接入步骤，而非报错
	res0, err := tool.Call(cc, json.RawMessage(`{"action":"status"}`))
	if err != nil || res0.IsError || !strings.Contains(res0.Content[0].Text, "browser-extension/omni-gemini-helper") {
		t.Fatalf("expected offline setup guidance, got err=%v res=%+v", err, res0)
	}

	// 2. 启动模拟浏览器插件 WS 客户端
	srv := httptest.NewServer(mgr)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/browser/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial browser ws: %v", err)
	}
	defer conn.CloseNow()

	_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","name":"office-chrome","default_mcp_app":"omni-mcp","max_parallel_tabs":4,"tabs":[{"tab_id":21,"url":"https://gemini.google.com/app","busy":false,"has_draft":false}]}`))
	_, _, _ = conn.Read(ctx) // ready

	go func() {
		tabSeq := 30
		for {
			_, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return
			}
			var msg map[string]any
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			method, _ := msg["method"].(string)
			reqID, _ := msg["id"].(string)
			switch method {
			case "list_tabs":
				reply, _ := json.Marshal(map[string]any{
					"type": "response",
					"id":   reqID,
					"result": map[string]any{
						"tabs": []map[string]any{
							{"tab_id": 21, "url": "https://gemini.google.com/app", "busy": false, "has_draft": false, "detected_model": "2.5 Pro"},
						},
					},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)
			case "dispatch_task":
				params, _ := msg["params"].(map[string]any)
				taskID, _ := params["task_id"].(string)
				label, _ := params["label"].(string)
				tabSeq++
				tid := tabSeq
				reply, _ := json.Marshal(map[string]any{
					"type": "response",
					"id":   reqID,
					"result": map[string]any{
						"accepted":         true,
						"tab_id":           tid,
						"conversation_url": "https://gemini.google.com/app/c_" + taskID,
						"state":            "running",
					},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)

				// label == "slow-cancel" 保持 running 供 cancel 测试；其余自动完成
				if label != "slow-cancel" {
					go func(id string, lbl string, tab int) {
						time.Sleep(60 * time.Millisecond)
						upd, _ := json.Marshal(map[string]any{
							"type":             "task_update",
							"task_id":          id,
							"state":            "completed",
							"tab_id":           tab,
							"conversation_url": "https://gemini.google.com/app/c_" + id,
							"allow_clicks":     2,
							"response_text":    "已完成模块 " + lbl + "\n【任务完成】",
						})
						_ = conn.Write(ctx, websocket.MessageText, upd)
					}(taskID, label, tid)
				}
			case "cancel_task":
				reply, _ := json.Marshal(map[string]any{
					"type":   "response",
					"id":     reqID,
					"result": map[string]any{"cancelled": true},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)
			}
		}
	}()

	// 3. 批量异步派发 2 个并行任务 + 随后 wait 回收
	dispArgs, _ := json.Marshal(map[string]any{
		"action": "dispatch",
		"tasks": []map[string]any{
			{"label": "auth-ui", "prompt": "实现登录表单", "workspace_path": "/work/wt-ui", "checkpoint_key": "cp-ui"},
			{"label": "auth-api", "prompt": "实现登录接口", "workspace_path": "/work/wt-api", "checkpoint_key": "cp-api"},
		},
	})
	dispRes, err := tool.Call(cc, dispArgs)
	if err != nil || dispRes.IsError {
		t.Fatalf("batch dispatch failed: err=%v res=%+v", err, dispRes)
	}
	meta, _ := dispRes.StructuredContent.(map[string]any)
	rawIDs, _ := meta["task_ids"].([]string)
	if len(rawIDs) != 2 {
		t.Fatalf("expected 2 task_ids, got %+v", meta)
	}

	waitArgs, _ := json.Marshal(map[string]any{
		"action":   "wait",
		"task_ids": rawIDs,
	})
	waitRes, err := tool.Call(cc, waitArgs)
	if err != nil || waitRes.IsError {
		t.Fatalf("wait failed: err=%v res=%+v", err, waitRes)
	}
	txt := waitRes.Content[0].Text
	if !strings.Contains(txt, "已完成模块 auth-ui") || !strings.Contains(txt, "已完成模块 auth-api") {
		t.Fatalf("expected both parallel task outputs in wait summary, got:\n%s", txt)
	}

	// 4. 派发慢任务并调用 cancel
	slowRes, err := tool.Call(cc, json.RawMessage(`{"action":"dispatch","label":"slow-cancel","prompt":"长耗时任务"}`))
	if err != nil || slowRes.IsError {
		t.Fatalf("slow dispatch failed: err=%v res=%+v", err, slowRes)
	}
	slowIDs := slowRes.StructuredContent.(map[string]any)["task_ids"].([]string)
	cancelArgs, _ := json.Marshal(map[string]any{"action": "cancel", "task_id": slowIDs[0]})
	cancelRes, err := tool.Call(cc, cancelArgs)
	if err != nil || cancelRes.IsError || !strings.Contains(cancelRes.Content[0].Text, "cancelled") {
		t.Fatalf("cancel failed: err=%v res=%+v", err, cancelRes)
	}
}

func TestGeminiWebZeroConfigAntiRecursionIsolation(t *testing.T) {
	mgr := browser.NewManager(browser.Options{ServerVersion: "test"})
	defer mgr.Close()
	cfg := config.Default()
	cfg.Auth.StaticTokens = []config.StaticToken{{Name: "cli", Token: "tok-123"}}
	_ = cfg.Normalize()

	srv := mcp.NewServer(mcp.Implementation{Name: "omni-mcp", Version: "test"}, nil, slog.New(slog.DiscardHandler))
	srv.Register(&geminiWebTool{d: &Deps{Cfg: cfg, Browser: mgr}}, &checkpointTool{d: &Deps{Cfg: cfg}})

	// 1. Static Bearer session (Claude Code / Codex / Cursor) sees gemini_web
	staticCtx := mcp.WithPrincipal(context.Background(), mcp.Principal{Subject: "cli", Method: "static"})
	listStatic := srv.Dispatch(staticCtx, "s1", mcp.ProtocolLatest, &mcp.Message{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "tools/list"})
	rawStatic, _ := json.Marshal(listStatic.Result)
	if !strings.Contains(string(rawStatic), `"gemini_web"`) {
		t.Fatalf("expected static Bearer principal to see gemini_web, got: %s", string(rawStatic))
	}

	// 2. Web OAuth session (dispatched Gemini Web Worker) automatically hides gemini_web from tools/list AND blocks direct call
	oauthCtx := mcp.WithPrincipal(context.Background(), mcp.Principal{Subject: "web-user", Method: "oauth"})
	listOAuth := srv.Dispatch(oauthCtx, "s2", mcp.ProtocolLatest, &mcp.Message{JSONRPC: "2.0", ID: json.RawMessage(`2`), Method: "tools/list"})
	rawOAuth, _ := json.Marshal(listOAuth.Result)
	if strings.Contains(string(rawOAuth), `"gemini_web"`) {
		t.Fatalf("expected OAuth session to hide gemini_web by default, got: %s", string(rawOAuth))
	}
	callOAuth := srv.Dispatch(oauthCtx, "s2", mcp.ProtocolLatest, &mcp.Message{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`3`),
		Method:  "tools/call",
		Params:  json.RawMessage(`{"name":"gemini_web","arguments":{"action":"status"}}`),
	})
	rawCallOAuth, _ := json.Marshal(callOAuth.Result)
	if !strings.Contains(string(rawCallOAuth), `"isError":true`) || !strings.Contains(string(rawCallOAuth), "自动隐藏子代理调度工具") {
		t.Fatalf("expected OAuth direct call to gemini_web to be rejected with self-healing hint, got: %s", string(rawCallOAuth))
	}

	// 3. Opt-in AllowOAuthGeminiWeb=true exposes gemini_web to OAuth sessions
	cfg.Auth.AllowOAuthGeminiWeb = true
	listOptIn := srv.Dispatch(oauthCtx, "s2", mcp.ProtocolLatest, &mcp.Message{JSONRPC: "2.0", ID: json.RawMessage(`4`), Method: "tools/list"})
	rawOptIn, _ := json.Marshal(listOptIn.Result)
	if !strings.Contains(string(rawOptIn), `"gemini_web"`) {
		t.Fatalf("expected AllowOAuthGeminiWeb=true to expose gemini_web, got: %s", string(rawOptIn))
	}
}

func TestGeminiWebContinueTaskProgressAndAuditToolChanges(t *testing.T) {
	mgr := browser.NewManager(browser.Options{ServerVersion: "test"})
	defer mgr.Close()

	cfg := config.Default()
	cfg.Audit.Enabled = false
	_ = cfg.Normalize()
	aud, err := audit.New(cfg.Audit, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	tool := &geminiWebTool{d: &Deps{Cfg: cfg, Browser: mgr, Audit: aud}}
	cc := &mcp.CallContext{Ctx: context.Background(), Principal: mcp.Principal{Subject: "cli", Method: "static"}}

	srv := httptest.NewServer(mgr)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/browser/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()

	_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","name":"dev-chrome","default_mcp_app":"omni-mcp","max_parallel_tabs":3,"tabs":[]}`))
	_, _, _ = conn.Read(ctx)

	var lastDispatchParams map[string]any
	go func() {
		for {
			_, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return
			}
			var msg map[string]any
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			method, _ := msg["method"].(string)
			reqID, _ := msg["id"].(string)
			switch method {
			case "list_tabs":
				reply, _ := json.Marshal(map[string]any{
					"type": "response",
					"id":   reqID,
					"result": map[string]any{
						"tabs": []map[string]any{
							{"tab_id": 77, "url": "https://gemini.google.com/app/conv_first", "busy": true, "has_draft": false, "progress_text": "正在分析 auth.go 并执行补丁"},
						},
					},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)
			case "dispatch_task":
				params, _ := msg["params"].(map[string]any)
				lastDispatchParams = params
				taskID, _ := params["task_id"].(string)
				convURL, _ := params["conversation_url"].(string)
				if convURL == "" {
					convURL = "https://gemini.google.com/app/conv_first"
				}
				reply, _ := json.Marshal(map[string]any{
					"type": "response",
					"id":   reqID,
					"result": map[string]any{
						"accepted":         true,
						"tab_id":           77,
						"conversation_url": convURL,
						"state":            "running",
					},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)

				go func(id, cURL string) {
					time.Sleep(25 * time.Millisecond)
					prog, _ := json.Marshal(map[string]any{
						"type":          "task_update",
						"task_id":       id,
						"state":         "running",
						"tab_id":        77,
						"progress_text": "思考中：正在验证单元测试",
					})
					_ = conn.Write(ctx, websocket.MessageText, prog)

					// Simulate Gemini Web Worker calling apply_patch & shell against Hub during this task window
					aud.RecordChange(audit.ActionChange{
						Tool:         "apply_patch",
						Files:        []string{"/repo/wt-auth/login.go"},
						LinesAdded:   12,
						LinesRemoved: 3,
						Summary:      "修改 1 个文件 (+12/-3)",
					})
					exitZero := 0
					aud.RecordChange(audit.ActionChange{
						Tool:     "shell",
						Workdir:  "/repo/wt-auth",
						Command:  "go test ./...",
						ExitCode: &exitZero,
						Summary:  "go test ./... (exit=0)",
					})
					// Unrelated workspace mutation must be filtered out
					aud.RecordChange(audit.ActionChange{
						Tool:    "apply_patch",
						Files:   []string{"/repo/wt-other/unrelated.go"},
						Summary: "修改其他目录",
					})

					time.Sleep(35 * time.Millisecond)
					done, _ := json.Marshal(map[string]any{
						"type":             "task_update",
						"task_id":          id,
						"state":            "completed",
						"tab_id":           77,
						"conversation_url": cURL,
						"response_text":    "已完成修复并验证通过。\n【任务完成】",
					})
					_ = conn.Write(ctx, websocket.MessageText, done)
				}(taskID, convURL)
			}
		}
	}()

	// 1. Dispatch initial task with wait=true and verify automatic tool_changes aggregation
	res1, err := tool.Call(cc, json.RawMessage(`{"action":"dispatch","label":"auth-fix","prompt":"修复登录鉴权","workspace_path":"/repo/wt-auth","wait":true}`))
	if err != nil || res1.IsError {
		t.Fatalf("first dispatch failed: err=%v res=%+v", err, res1)
	}
	out1 := res1.Content[0].Text
	if !strings.Contains(out1, "变更实录：修改文件 `/repo/wt-auth/login.go`") || strings.Contains(out1, "unrelated.go") {
		t.Fatalf("expected scoped tool_changes in wait output without unrelated workspace files, got:\n%s", out1)
	}
	snaps1 := res1.StructuredContent.(map[string]any)["tasks"].([]browser.TaskSnapshot)
	firstID := snaps1[0].TaskID
	if len(snaps1[0].ToolChanges) != 2 || len(snaps1[0].ChangedFiles) != 1 {
		t.Fatalf("expected 2 scoped ToolChanges and 1 ChangedFile, got %+v", snaps1[0])
	}

	// 2. Dispatch follow-up via continue_task_id -> must inherit conversation_url & workspace_path and use slim continuation prompt
	contReq, _ := json.Marshal(map[string]any{
		"action":           "dispatch",
		"continue_task_id": firstID,
		"prompt":           "请再补充一个空密码单元测试",
		"wait":             true,
	})
	res2, err := tool.Call(cc, contReq)
	if err != nil || res2.IsError {
		t.Fatalf("continuation dispatch failed: err=%v res=%+v", err, res2)
	}
	sentPrompt, _ := lastDispatchParams["prompt"].(string)
	sentConvURL, _ := lastDispatchParams["conversation_url"].(string)
	if sentConvURL != "https://gemini.google.com/app/conv_first" {
		t.Fatalf("expected inherited conversation_url, got %q", sentConvURL)
	}
	if !strings.Contains(sentPrompt, "【Omni-MCP 会话续接】") || strings.Contains(sentPrompt, "【Omni-MCP 并行子任务契约】") {
		t.Fatalf("expected slim continuation prompt header, got:\n%s", sentPrompt)
	}
	if !strings.Contains(res2.Content[0].Text, "续接:"+firstID) {
		t.Fatalf("expected continuation badge in output, got:\n%s", res2.Content[0].Text)
	}

	// 3. Status renders live tab progress_text
	stRes, err := tool.Call(cc, json.RawMessage(`{"action":"status"}`))
	if err != nil || stRes.IsError || !strings.Contains(stRes.Content[0].Text, "进度:正在分析 auth.go 并执行补丁") {
		t.Fatalf("expected live progress_text in status output, got:\n%s", stRes.Content[0].Text)
	}
}

func TestGeminiWebToolCloseTab(t *testing.T) {
	mgr := browser.NewManager(browser.Options{ServerVersion: "test"})
	defer mgr.Close()
	cfg := config.Default()
	_ = cfg.Normalize()
	tool := &geminiWebTool{d: &Deps{Cfg: cfg, Browser: mgr}}
	cc := &mcp.CallContext{Ctx: context.Background()}

	// Missing tab_id / tab_ids / close_idle must return a tool error
	badRes, err := tool.Call(cc, json.RawMessage(`{"action":"close_tab"}`))
	if err != nil || !badRes.IsError {
		t.Fatalf("expected validation ToolError for empty close_tab, got err=%v res=%+v", err, badRes)
	}

	srv := httptest.NewServer(mgr)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/browser/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()

	_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","name":"win-chrome","tabs":[{"tab_id":41,"url":"https://gemini.google.com/app/done1","busy":false},{"tab_id":42,"url":"https://gemini.google.com/app/busy2","busy":true}]}`))
	_, _, _ = conn.Read(ctx)

	go func() {
		for {
			_, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return
			}
			var msg map[string]any
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			if msg["method"] == "close_tabs" {
				reqID, _ := msg["id"].(string)
				reply, _ := json.Marshal(map[string]any{
					"type": "response",
					"id":   reqID,
					"result": map[string]any{
						"closed":         []int{41},
						"skipped":        []map[string]any{{"tab_id": 42, "reason": "tab_busy"}},
						"remaining_tabs": 1,
					},
				})
				_ = conn.Write(ctx, websocket.MessageText, reply)
			}
		}
	}()

	res, err := tool.Call(cc, json.RawMessage(`{"action":"close_tab","tab_ids":[41,42]}`))
	if err != nil || res.IsError {
		t.Fatalf("close_tab call failed: err=%v res=%+v", err, res)
	}
	txt := res.Content[0].Text
	if !strings.Contains(txt, "tab#41") || !strings.Contains(txt, "tab_busy") {
		t.Fatalf("expected closed tab#41 and skipped tab_busy in output, got:\n%s", txt)
	}
}
