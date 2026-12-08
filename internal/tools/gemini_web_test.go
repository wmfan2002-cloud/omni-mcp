package tools

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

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
