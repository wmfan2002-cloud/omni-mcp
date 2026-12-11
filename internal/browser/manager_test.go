package browser

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestBrowserManagerDispatchParallelAndWait(t *testing.T) {
	mgr := NewManager(Options{
		ServerVersion: "test-0.5",
		AuthVerifier: func(tok string) bool {
			return tok == "secret-omni-token"
		},
	})
	defer mgr.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/agent/ws", func(w http.ResponseWriter, r *http.Request) {
		if !IsBrowserWSRequest(r) {
			http.Error(w, "not browser ws", http.StatusBadRequest)
			return
		}
		mgr.ServeHTTP(w, r)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent/ws?role=browser"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. 错误 token 必须被拒绝
	badConn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial bad conn: %v", err)
	}
	_ = badConn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","name":"chrome-dev","token":"wrong"}`))
	_, rawReject, err := badConn.Read(ctx)
	if err != nil || !strings.Contains(string(rawReject), `"type":"reject"`) {
		t.Fatalf("expected reject frame, got err=%v msg=%s", err, string(rawReject))
	}
	_ = badConn.CloseNow()

	// 2. 模拟真实 Chrome MV3 扩展连接（携带 Origin: chrome-extension://...）
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"chrome-extension://abcdefghijklmnopabcdefghijklmnop"}},
	})
	if err != nil {
		t.Fatalf("dial good conn: %v", err)
	}
	defer conn.CloseNow()

	helloPayload := `{"type":"hello","name":"chrome-win","token":"secret-omni-token","version":"2.3.6","default_mcp_app":"omni-gateway","max_parallel_tabs":3,"tabs":[{"tab_id":11,"url":"https://gemini.google.com/app","busy":false,"has_draft":false},{"tab_id":12,"url":"https://gemini.google.com/app","busy":false,"has_draft":false}]}`
	if err := conn.Write(ctx, websocket.MessageText, []byte(helloPayload)); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	_, rawReady, err := conn.Read(ctx)
	if err != nil || !strings.Contains(string(rawReady), `"type":"ready"`) {
		t.Fatalf("expected ready frame, got err=%v msg=%s", err, string(rawReady))
	}

	// 启动模拟浏览器扩展后台循环：接单并异步推送 task_update -> completed
	go func() {
		nextTab := 100
		for {
			_, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return
			}
			var msg wsMessage
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			if msg.Type == "request" && msg.Method == "dispatch_task" {
				var p dispatchRPCParams
				_ = json.Unmarshal(msg.Params, &p)
				nextTab++
				assignedTab := nextTab
				resBytes, _ := json.Marshal(dispatchRPCResult{
					Accepted:        true,
					TabID:           assignedTab,
					ConversationURL: "https://gemini.google.com/app/chat_" + p.TaskID,
					State:           "running",
				})
				respBytes, _ := json.Marshal(wsMessage{
					Type:   "response",
					ID:     msg.ID,
					Result: resBytes,
				})
				_ = conn.Write(ctx, websocket.MessageText, respBytes)

				go func(taskID string, tabID int, prompt string, mcpApp string) {
					time.Sleep(80 * time.Millisecond)
					upd, _ := json.Marshal(wsMessage{
						Type:            "task_update",
						TaskID:          taskID,
						State:           "completed",
						TabID:           tabID,
						ConversationID:  "chat_" + taskID,
						ConversationURL: "https://gemini.google.com/app/chat_" + taskID,
						AllowClicks:     3,
						ContinueClicks:  1,
						ResponseText:    "Executed via @" + mcpApp + " -> " + prompt[:24] + "\n【任务完成】",
					})
					_ = conn.Write(ctx, websocket.MessageText, upd)
				}(p.TaskID, assignedTab, p.Prompt, p.MCPApp)
			}
		}
	}()

	browsers := mgr.Browsers()
	if len(browsers) != 1 || browsers[0].Name != "chrome-win" || len(browsers[0].Tabs) != 2 {
		t.Fatalf("unexpected browsers snapshot: %+v", browsers)
	}
	if online, detail := mgr.ProbeOnline("chrome-win"); !online || !strings.Contains(detail, "@omni-gateway") {
		t.Fatalf("expected ProbeOnline true with @omni-gateway, got online=%v detail=%q", online, detail)
	}

	// 3. 并行派发 2 个子任务并统一 Wait
	t1, err := mgr.Dispatch(ctx, DispatchSpec{
		Label:         "worker-ui",
		Prompt:        "重构前端表单组件并写入检查点",
		WorkspacePath: "/tmp/wt-ui",
		CheckpointKey: "cp-ui",
	})
	if err != nil {
		t.Fatalf("dispatch t1: %v", err)
	}
	t2, err := mgr.Dispatch(ctx, DispatchSpec{
		Label:         "worker-api",
		Prompt:        "补齐后端校验单测并写入检查点",
		MCPApp:        "@omni-mcp",
		WorkspacePath: "/tmp/wt-api",
		CheckpointKey: "cp-api",
	})
	if err != nil {
		t.Fatalf("dispatch t2: %v", err)
	}

	snaps, allDone, missing := mgr.Wait(ctx, []string{t1.TaskID, t2.TaskID})
	if !allDone || len(missing) != 0 || len(snaps) != 2 {
		t.Fatalf("Wait unexpected: allDone=%v missing=%v snaps=%+v", allDone, missing, snaps)
	}
	for i := 0; i < len(snaps); i++ {
		if snaps[i].State != "completed" || snaps[i].AllowClicks != 3 || !strings.Contains(snaps[i].ResponseText, "【任务完成】") {
			t.Fatalf("unexpected completed task[%d]: %+v", i, snaps[i])
		}
	}
	if !strings.Contains(snaps[0].ResponseText, "@omni-gateway") {
		t.Errorf("t1 should inherit browser default_mcp_app omni-gateway, got %q", snaps[0].ResponseText)
	}
	if !strings.Contains(snaps[1].ResponseText, "@omni-mcp") {
		t.Errorf("t2 should use explicit mcp_app omni-mcp, got %q", snaps[1].ResponseText)
	}
}

func TestBrowserManagerDefaultsToFiniteHeartbeatTimeout(t *testing.T) {
	mgr := NewManager(Options{})
	defer mgr.Close()
	if mgr.opts.HeartbeatTimeout <= 0 {
		t.Fatal("browser connection must have a finite heartbeat timeout")
	}
}

func TestBrowserManagerCloseTabs(t *testing.T) {
	mgr := NewManager(Options{ServerVersion: "test-2.3.12"})
	defer mgr.Close()

	srv := httptest.NewServer(mgr)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/browser/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	hello := `{"type":"hello","name":"chrome-clean","tabs":[{"tab_id":11,"url":"https://gemini.google.com/app/old1","busy":false},{"tab_id":12,"url":"https://gemini.google.com/app/run2","busy":true}]}`
	if err := conn.Write(ctx, websocket.MessageText, []byte(hello)); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	if _, _, err := conn.Read(ctx); err != nil {
		t.Fatalf("read ready: %v", err)
	}

	go func() {
		for {
			_, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return
			}
			var msg wsMessage
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			if msg.Type == "request" && msg.Method == "close_tabs" {
				resBytes, _ := json.Marshal(CloseTabsResult{
					Closed:        []int{11},
					Skipped:       []CloseTabSkipped{{TabID: 12, Reason: "tab_busy"}},
					RemainingTabs: 1,
				})
				respBytes, _ := json.Marshal(wsMessage{Type: "response", ID: msg.ID, Result: resBytes})
				_ = conn.Write(ctx, websocket.MessageText, respBytes)
			}
		}
	}()

	res, err := mgr.CloseTabs(ctx, "chrome-clean", []int{11, 12, 11}, false, false)
	if err != nil {
		t.Fatalf("CloseTabs error: %v", err)
	}
	if res.Browser != "chrome-clean" || len(res.Closed) != 1 || res.Closed[0] != 11 || len(res.Skipped) != 1 || res.RemainingTabs != 1 {
		t.Fatalf("unexpected CloseTabsResult: %+v", res)
	}
	browsers := mgr.Browsers()
	if len(browsers) != 1 || len(browsers[0].Tabs) != 1 || browsers[0].Tabs[0].TabID != 12 {
		t.Fatalf("expected tab cache to prune closed tab 11 immediately, got %+v", browsers)
	}
}
