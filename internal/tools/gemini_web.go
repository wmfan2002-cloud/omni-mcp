package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"omni-mcp/internal/browser"
	"omni-mcp/internal/mcp"
)

const (
	maxParallelDispatchBatch = 8
	defaultWaitTimeoutSec    = 180
	maxWaitTimeoutSec        = 1800
	defaultTotalRespBudget   = 16_000
	maxTotalRespBudget       = 64_000
)

type geminiWebTool struct{ d *Deps }

type geminiWebTaskInput struct {
	Label          string `json:"label"`
	Prompt         string `json:"prompt"`
	RawPrompt      bool   `json:"raw_prompt"`
	MCPApp         string `json:"mcp_app"`
	UseMention     *bool  `json:"use_mention"`
	TabID          int    `json:"tab_id"`
	NewTab         bool   `json:"new_tab"`
	ContinueTaskID string `json:"continue_task_id"`
	Mode           string `json:"mode"`
	Model          string `json:"model"`
	ThinkingLevel  string `json:"thinking_level"`
	CheckpointKey  string `json:"checkpoint_key"`
	WorkspacePath  string `json:"workspace_path"`
}

type geminiWebArgs struct {
	Action           string               `json:"action"`
	Browser          string               `json:"browser"`
	Prompt           string               `json:"prompt"`
	Label            string               `json:"label"`
	RawPrompt        bool                 `json:"raw_prompt"`
	MCPApp           string               `json:"mcp_app"`
	UseMention       *bool                `json:"use_mention"`
	TabID            int                  `json:"tab_id"`
	TabIDs           []int                `json:"tab_ids"`
	CloseIdle        bool                 `json:"close_idle"`
	Force            bool                 `json:"force"`
	NewTab           bool                 `json:"new_tab"`
	ContinueTaskID   string               `json:"continue_task_id"`
	Mode             string               `json:"mode"`
	Model            string               `json:"model"`
	ThinkingLevel    string               `json:"thinking_level"`
	CheckpointKey    string               `json:"checkpoint_key"`
	WorkspacePath    string               `json:"workspace_path"`
	Tasks            []geminiWebTaskInput `json:"tasks"`
	TaskID           string               `json:"task_id"`
	TaskIDs          []string             `json:"task_ids"`
	Wait             bool                 `json:"wait"`
	TimeoutSec       int                  `json:"timeout_sec"`
	MaxResponseChars int                  `json:"max_response_chars"`
}

func (t *geminiWebTool) Definition() mcp.ToolDef {
	taskItemSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"label":            strProp("子任务简短标签（如 worker-ui、worker-api）"),
			"prompt":           strProp("派发给网页版 Gemini 的具体开发/调研/审查任务说明"),
			"mcp_app":          strProp("在网页输入框开头通过 @ 唤起的 MCP 连接器名（留空默认取插件配置名，如 omni-mcp）"),
			"use_mention":      boolProp("是否在开头自动输入并点选 @mcp_app 标签（默认 true）"),
			"workspace_path":   strProp("建议为该并行 Worker 分配的独立目录或 git worktree 路径"),
			"checkpoint_key":   strProp("可选：要求网页版 Gemini 完工后写入的 omni-mcp checkpoint key，便于结构化验收"),
			"tab_id":           intProp("可选：指定复用的浏览器 tab_id（留空自动分配空闲无草稿标签页或后台新建）", 0, 0),
			"new_tab":          boolProp("强制在后台新建独立 Gemini 对话标签页执行（多任务并行推荐 true）"),
			"continue_task_id": strProp("可选：在指定已有 task_id 的原对话中无感续接追问（自动复用或恢复原会话 URL 并精简提示词头）"),
			"mode":             enumProp("可选：切换网页端模式 chat（对话）| task（Agent 任务模式）", "chat", "task"),
			"model":            strProp("可选：切换目标模型（如 Carbon、Neon、Hydrogen、Auto、Pro、Thinking、Fast，也支持复合写法如 Task/Carbon:High）"),
			"thinking_level":   enumProp("可选：切换思考强度档位 low | medium | high", "low", "medium", "high"),
			"raw_prompt":       boolProp("为 true 时按原样发送 prompt，不包裹并行子任务契约头（默认 false）"),
		},
		"required":             []string{"prompt"},
		"additionalProperties": false,
	}

	return mcp.ToolDef{
		Name:  "gemini_web",
		Title: "调度网页版 Gemini 并行开发",
		Description: `供本地主控 Coding Agent 通过配套浏览器插件调度 1～N 个网页版 Gemini 会话进行并行开发、调研或代码审查（支持自动在输入框触发 @mcp_app 标签、后台自动点击「始终允许」并异步回收结果）。
注意：若你自身就是被调度的网页版 Gemini Worker，请直接调用 read/search/apply_patch/git_inspect/shell/checkpoint 完成任务，切勿递归调用本工具。`,
		InputSchema: schema(map[string]any{
			"action":             enumProp("操作：status（查看在线浏览器、标签页与任务状态）| dispatch（派发单个或批量并行任务）| wait（等待任务完成并取回结果）| cancel（终止运行中任务）| close_tab（关闭指定或空闲已完成的 Gemini 标签页以释放内存）", "status", "dispatch", "wait", "cancel", "close_tab"),
			"browser":            strProp("可选：指定目标浏览器实例名（仅连接单个 Chrome 时可省略）"),
			"prompt":             strProp("action=dispatch 单任务模式下的任务指令（批量并行请用 tasks 数组）"),
			"label":              strProp("单任务简短标签"),
			"mcp_app":            strProp("开头 @ 的 MCP 应用名称（留空默认取插件配置名，如 omni-mcp）"),
			"use_mention":        boolProp("是否在开头自动触发 @mcp_app 应用标签（默认 true）"),
			"workspace_path":     strProp("限定该任务操作的目录或 git worktree 路径"),
			"checkpoint_key":     strProp("要求网页版 Gemini 完工后保存进度的 checkpoint key"),
			"tab_id":             intProp("可选：指定浏览器 tab_id（dispatch 复用或 close_tab 关闭单个标签页）", 0, 0),
			"tab_ids":            arrProp("action=close_tab 时批量关闭的 Gemini 标签页 tab_id 列表", map[string]any{"type": "integer"}),
			"close_idle":         boolProp("action=close_tab 时关闭所有空闲无草稿的已完成历史对话标签页（保留 /app 空白页与运行中/有草稿标签页）"),
			"force":              boolProp("action=close_tab 时强制关闭（即使标签页正忙或有未发草稿；默认 false 安全跳过）"),
			"new_tab":            boolProp("强制在后台新建 Gemini 标签页"),
			"continue_task_id":   strProp("可选：在指定已有 task_id 的原对话中继续追问（若标签页已关闭会自动按原会话 URL 重新打开）"),
			"mode":               enumProp("可选：网页端对话模式 chat（对话）| task（Agent 任务模式）", "chat", "task"),
			"model":              strProp("可选：目标模型名（如 Carbon、Neon、Hydrogen、Auto、Pro、Thinking、Fast，或复合写法 Task/Carbon:High）"),
			"thinking_level":     enumProp("可选：思考强度档位 low | medium | high", "low", "medium", "high"),
			"raw_prompt":         boolProp("为 true 时不附加并行子任务契约说明"),
			"tasks":              arrProp("action=dispatch 批量并行模式：一次并发派发最多 8 个独立子任务到不同 Gemini 标签页", taskItemSchema),
			"task_id":            strProp("action=wait/cancel/status 时指定的单个任务 ID"),
			"task_ids":           arrProp("action=wait/cancel/status 时指定的多个并行任务 ID 列表", map[string]any{"type": "string"}),
			"wait":               boolProp("action=dispatch 时是否同步阻塞等待任务完成（默认 false 立即返回 task_ids 以便本地主控并行干活）"),
			"timeout_sec":        intProp("等待超时秒数（默认 180，范围 1-1800；超时不丢任务，可继续调 wait）", 1, maxWaitTimeoutSec),
			"max_response_chars": intProp("返回网页回复文本的总字符预算（默认 16000，上限 64000）", 512, maxTotalRespBudget),
		}, "action"),
		Annotations: &mcp.ToolAnnotations{
			Title:           "调度网页版 Gemini 并行任务",
			DestructiveHint: mcp.Ptr(false),
			OpenWorldHint:   mcp.Ptr(true),
		},
	}
}

// VisibleTo 默认仅向本地 CLI / IDE 静态 Bearer（及免鉴权调试）会话暴露 gemini_web，
// 对网页端 OAuth 会话自动隐藏，无需维护双端口即可在协议层杜绝网页版 Gemini 递归派单。
func (t *geminiWebTool) VisibleTo(p mcp.Principal) bool {
	if t.d != nil && t.d.Cfg != nil && t.d.Cfg.Auth.AllowOAuthGeminiWeb {
		return true
	}
	return p.Method != "oauth" && p.Method != "anon-handshake"
}

func (t *geminiWebTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a geminiWebArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	if t.d.Browser == nil {
		return mcp.ToolError("当前服务未初始化浏览器桥接管理器"), nil
	}

	switch strings.ToLower(strings.TrimSpace(a.Action)) {
	case "status":
		return t.handleStatus(cc.Ctx, a)
	case "dispatch":
		return t.handleDispatch(cc.Ctx, a)
	case "wait":
		return t.handleWait(cc.Ctx, a)
	case "cancel":
		return t.handleCancel(cc.Ctx, a)
	case "close_tab":
		return t.handleCloseTab(cc.Ctx, a)
	default:
		return mcp.ToolError("不支持的 action %q；可选 status、dispatch、wait、cancel、close_tab", a.Action), nil
	}
}

func (t *geminiWebTool) handleStatus(ctx context.Context, a geminiWebArgs) (*mcp.CallToolResult, error) {
	browsers := t.d.Browser.RefreshTabs(ctx, a.Browser)
	ids := collectTaskIDs(a.TaskID, a.TaskIDs)
	tasks := t.d.Browser.GetTasks(ids, 15)
	t.enrichTasksWithAudit(tasks)

	var sb strings.Builder
	if len(browsers) == 0 {
		sb.WriteString("当前没有在线的 Gemini 浏览器插件连接。\n")
		sb.WriteString("接入步骤：\n")
		sb.WriteString("1. 在 Chrome / Edge 打开 `chrome://extensions` 开启开发者模式，加载本仓库 `browser-extension/omni-gemini-helper` 目录；\n")
		sb.WriteString("2. 点击扩展图标，在「Omni-MCP 本地 Agent 并行桥接」卡片填入 Hub 地址，点击「一键配对 Hub」（或粘贴 Bearer 令牌）即可上线。\n")
	} else {
		fmt.Fprintf(&sb, "## 在线浏览器实例（%d）\n", len(browsers))
		for i := 0; i < len(browsers); i++ {
			b := browsers[i]
			mcpLabel := b.DefaultMCPApp
			if mcpLabel == "" {
				mcpLabel = "(未设置)"
			} else {
				mcpLabel = "@" + mcpLabel
			}
			idleCount := 0
			for j := 0; j < len(b.Tabs); j++ {
				tb := b.Tabs[j]
				if !tb.Busy && !tb.HasDraft && !tb.BreakerTripped {
					idleCount++
				}
			}
			hostMeta := ""
			if b.Platform != "" {
				hostMeta += b.Platform + " · "
			}
			if b.RemoteIP != "" {
				hostMeta += "IP " + b.RemoteIP + " · "
			}
			fmt.Fprintf(&sb, "- **%s**（%sv%s · 默认 %s · 并行上限 %d · 标签页 %d 个，其中空闲可用 %d 个）\n",
				b.Name, hostMeta, orStr(b.Version, "dev"), mcpLabel, b.MaxParallelTabs, len(b.Tabs), idleCount)
			for j := 0; j < len(b.Tabs); j++ {
				tb := b.Tabs[j]
				flags := make([]string, 0, 4)
				if tb.Busy {
					if tb.ActiveTaskID != "" {
						flags = append(flags, "忙碌:"+tb.ActiveTaskID)
					} else {
						flags = append(flags, "生成中")
					}
				} else {
					flags = append(flags, "空闲")
				}
				if tb.HasDraft {
					flags = append(flags, "有未发草稿[受保护]")
				}
				if tb.BreakerTripped {
					flags = append(flags, "已熔断")
				}
				if tb.DetectedMode != "" {
					flags = append(flags, "模式:"+strings.ToUpper(tb.DetectedMode[:1])+tb.DetectedMode[1:])
				}
				if tb.DetectedModel != "" {
					flags = append(flags, "模型:"+tb.DetectedModel)
				}
				if tb.Busy && tb.ProgressText != "" {
					flags = append(flags, "进度:"+truncate(tb.ProgressText, 80))
				}
				fmt.Fprintf(&sb, "  · tab#%d [%s] %s\n", tb.TabID, strings.Join(flags, " · "), tb.URL)
			}
		}
	}

	if len(tasks) > 0 {
		fmt.Fprintf(&sb, "\n## 最近并行任务（%d）\n", len(tasks))
		budget := normalizeRespBudget(a.MaxResponseChars)
		perTask := max(600, budget/max(1, len(tasks)))
		for i := 0; i < len(tasks); i++ {
			formatTaskSummary(&sb, tasks[i], len(ids) > 0, perTask)
		}
	}

	return mcp.Text(strings.TrimSpace(sb.String())).WithStructured(map[string]any{
		"online_browsers": len(browsers),
		"browsers":        browsers,
		"tasks":           tasks,
	}), nil
}

func (t *geminiWebTool) handleDispatch(ctx context.Context, a geminiWebArgs) (*mcp.CallToolResult, error) {
	specs := make([]browser.DispatchSpec, 0, max(1, len(a.Tasks)))
	if len(a.Tasks) > 0 {
		if strings.TrimSpace(a.Prompt) != "" {
			return mcp.ToolError("dispatch 请在单任务 prompt 与批量 tasks 数组之间二选一，不要同时传入"), nil
		}
		if len(a.Tasks) > maxParallelDispatchBatch {
			return mcp.ToolError("单次批量并行最多支持 %d 个子任务（收到 %d 个）", maxParallelDispatchBatch, len(a.Tasks)), nil
		}
		for i := 0; i < len(a.Tasks); i++ {
			item := a.Tasks[i]
			mcpApp := strings.TrimSpace(item.MCPApp)
			if mcpApp == "" {
				mcpApp = a.MCPApp
			}
			useMention := item.UseMention
			if useMention == nil {
				useMention = a.UseMention
			}
			model := strings.TrimSpace(item.Model)
			if model == "" {
				model = a.Model
			}
			mode := strings.TrimSpace(item.Mode)
			if mode == "" {
				mode = a.Mode
			}
			thinkingLevel := strings.TrimSpace(item.ThinkingLevel)
			if thinkingLevel == "" {
				thinkingLevel = a.ThinkingLevel
			}
			contID := strings.TrimSpace(item.ContinueTaskID)
			newTab := item.NewTab || a.NewTab || (len(a.Tasks) > 1 && item.TabID == 0 && contID == "")
			label := strings.TrimSpace(item.Label)
			if label == "" {
				label = fmt.Sprintf("worker-%d", i+1)
			}
			specs = append(specs, browser.DispatchSpec{
				Browser:        a.Browser,
				Label:          label,
				Prompt:         item.Prompt,
				RawPrompt:      item.RawPrompt || a.RawPrompt,
				MCPApp:         mcpApp,
				UseMention:     useMention,
				TabID:          item.TabID,
				NewTab:         newTab,
				ContinueTaskID: contID,
				Mode:           mode,
				Model:          model,
				ThinkingLevel:  thinkingLevel,
				CheckpointKey:  item.CheckpointKey,
				WorkspacePath:  item.WorkspacePath,
			})
		}
	} else {
		if strings.TrimSpace(a.Prompt) == "" {
			return mcp.ToolError("action=dispatch 必须提供 prompt（单任务）或非空的 tasks 数组（多任务并行）"), nil
		}
		specs = append(specs, browser.DispatchSpec{
			Browser:        a.Browser,
			Label:          a.Label,
			Prompt:         a.Prompt,
			RawPrompt:      a.RawPrompt,
			MCPApp:         a.MCPApp,
			UseMention:     a.UseMention,
			TabID:          a.TabID,
			NewTab:         a.NewTab,
			ContinueTaskID: strings.TrimSpace(a.ContinueTaskID),
			Mode:           a.Mode,
			Model:          a.Model,
			ThinkingLevel:  a.ThinkingLevel,
			CheckpointKey:  a.CheckpointKey,
			WorkspacePath:  a.WorkspacePath,
		})
	}

	type dispatchOutcome struct {
		snap browser.TaskSnapshot
		err  error
	}
	outcomes := make([]dispatchOutcome, len(specs))
	var wg sync.WaitGroup
	for i := 0; i < len(specs); i++ {
		wg.Add(1)
		go func(idx int, sp browser.DispatchSpec) {
			defer wg.Done()
			// 多任务同批并发派发时按索引微错峰 120ms，让扩展侧按序分配标签页更确定。
			if idx > 0 {
				select {
				case <-time.After(time.Duration(idx*120) * time.Millisecond):
				case <-ctx.Done():
					outcomes[idx] = dispatchOutcome{err: ctx.Err()}
					return
				}
			}
			snap, err := t.d.Browser.Dispatch(ctx, sp)
			outcomes[idx] = dispatchOutcome{snap: snap, err: err}
		}(i, specs[i])
	}
	wg.Wait()

	dispatchedIDs := make([]string, 0, len(outcomes))
	snaps := make([]browser.TaskSnapshot, 0, len(outcomes))
	errCount := 0
	var firstErr string
	for i := 0; i < len(outcomes); i++ {
		if outcomes[i].snap.TaskID != "" {
			snaps = append(snaps, outcomes[i].snap)
			if outcomes[i].err == nil {
				dispatchedIDs = append(dispatchedIDs, outcomes[i].snap.TaskID)
			}
		}
		if outcomes[i].err != nil {
			errCount++
			if firstErr == "" {
				firstErr = outcomes[i].err.Error()
			}
		}
	}
	if len(dispatchedIDs) == 0 {
		return mcp.ToolError("任务派发失败：%s", orStr(firstErr, "未知错误")), nil
	}

	if a.Wait {
		return t.waitAndFormat(ctx, dispatchedIDs, a.TimeoutSec, a.MaxResponseChars, snaps, errCount, firstErr)
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "✓ 已向网页版 Gemini 并发派发 %d/%d 个子任务（异步运行中）：\n", len(dispatchedIDs), len(specs))
	for i := 0; i < len(snaps); i++ {
		formatTaskSummary(&sb, snaps[i], false, 400)
	}
	if errCount > 0 {
		fmt.Fprintf(&sb, "\n注意：其中 %d 个任务派发未成功（%s）。\n", errCount, firstErr)
	}
	fmt.Fprintf(&sb, "\n下一步：你现在可以在本地并行执行其他任务，随后调用 `gemini_web(action=\"wait\", task_ids=%s)` 回收全部网页端执行结果。",
		mustJSON(dispatchedIDs))

	return mcp.Text(sb.String()).WithStructured(map[string]any{
		"task_ids": dispatchedIDs,
		"tasks":    snaps,
		"waiting":  false,
	}), nil
}

func (t *geminiWebTool) handleWait(ctx context.Context, a geminiWebArgs) (*mcp.CallToolResult, error) {
	ids := collectTaskIDs(a.TaskID, a.TaskIDs)
	if len(ids) == 0 {
		return mcp.ToolError("action=wait 必须提供 task_id 或 task_ids"), nil
	}
	return t.waitAndFormat(ctx, ids, a.TimeoutSec, a.MaxResponseChars, nil, 0, "")
}

func (t *geminiWebTool) waitAndFormat(
	ctx context.Context,
	ids []string,
	timeoutSec int,
	maxChars int,
	initialSnaps []browser.TaskSnapshot,
	dispatchErrs int,
	firstDispatchErr string,
) (*mcp.CallToolResult, error) {
	if timeoutSec <= 0 {
		timeoutSec = defaultWaitTimeoutSec
	}
	if timeoutSec > maxWaitTimeoutSec {
		timeoutSec = maxWaitTimeoutSec
	}
	wCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	snaps, allDone, missing := t.d.Browser.Wait(wCtx, ids)
	if len(snaps) == 0 && len(missing) > 0 {
		return mcp.ToolError("找不到指定的任务 ID：%s", strings.Join(missing, ", ")), nil
	}

	// 若存在派发阶段就失败的同批条目，也一并展示以免调用方漏看。
	if len(initialSnaps) > len(snaps) {
		seen := make(map[string]bool, len(snaps))
		for i := 0; i < len(snaps); i++ {
			seen[snaps[i].TaskID] = true
		}
		for i := 0; i < len(initialSnaps); i++ {
			if !seen[initialSnaps[i].TaskID] {
				snaps = append(snaps, initialSnaps[i])
			}
		}
	}
	t.enrichTasksWithAudit(snaps)

	budget := normalizeRespBudget(maxChars)
	perTask := max(1000, budget/max(1, len(snaps)))

	var sb strings.Builder
	if allDone {
		fmt.Fprintf(&sb, "✓ 全部 %d 个网页版 Gemini 子任务已结束：\n", len(snaps))
	} else {
		fmt.Fprintf(&sb, "⏳ 等待已达 %d 秒预算，当前任务进度快照（任务仍在后台继续运行，未中断）：\n", timeoutSec)
	}
	stillRunning := make([]string, 0, len(snaps))
	for i := 0; i < len(snaps); i++ {
		if !snaps[i].IsTerminal() {
			stillRunning = append(stillRunning, snaps[i].TaskID)
		}
		formatTaskSummary(&sb, snaps[i], true, perTask)
	}
	if len(missing) > 0 {
		fmt.Fprintf(&sb, "\n未找到的任务 ID：%s\n", strings.Join(missing, ", "))
	}
	if dispatchErrs > 0 && firstDispatchErr != "" {
		fmt.Fprintf(&sb, "\n同批另有 %d 个任务派发失败：%s\n", dispatchErrs, firstDispatchErr)
	}
	if len(stillRunning) > 0 {
		fmt.Fprintf(&sb, "\n提示：可继续调用 `gemini_web(action=\"wait\", task_ids=%s)` 等待剩余运行中任务完成。", mustJSON(stillRunning))
	}

	return mcp.Text(strings.TrimSpace(sb.String())).WithStructured(map[string]any{
		"all_done":      allDone,
		"still_running": stillRunning,
		"missing":       missing,
		"tasks":         snaps,
	}), nil
}

func (t *geminiWebTool) handleCancel(ctx context.Context, a geminiWebArgs) (*mcp.CallToolResult, error) {
	ids := collectTaskIDs(a.TaskID, a.TaskIDs)
	if len(ids) == 0 {
		return mcp.ToolError("action=cancel 必须提供 task_id 或 task_ids"), nil
	}
	snaps := t.d.Browser.Cancel(ctx, ids)
	if len(snaps) == 0 {
		return mcp.ToolError("未找到对应的任务记录：%s", strings.Join(ids, ", ")), nil
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "已请求取消 %d 个任务：\n", len(snaps))
	for i := 0; i < len(snaps); i++ {
		formatTaskSummary(&sb, snaps[i], false, 400)
	}
	return mcp.Text(strings.TrimSpace(sb.String())).WithStructured(map[string]any{
		"cancelled": ids,
		"tasks":     snaps,
	}), nil
}

func (t *geminiWebTool) handleCloseTab(ctx context.Context, a geminiWebArgs) (*mcp.CallToolResult, error) {
	tabIDs := make([]int, 0, len(a.TabIDs)+1)
	if a.TabID > 0 {
		tabIDs = append(tabIDs, a.TabID)
	}
	for i := 0; i < len(a.TabIDs); i++ {
		if a.TabIDs[i] > 0 {
			tabIDs = append(tabIDs, a.TabIDs[i])
		}
	}
	if len(tabIDs) == 0 && !a.CloseIdle {
		return mcp.ToolError("action=close_tab 必须提供 tab_id / tab_ids，或设置 close_idle=true"), nil
	}

	res, err := t.d.Browser.CloseTabs(ctx, a.Browser, tabIDs, a.CloseIdle, a.Force)
	if err != nil {
		return mcp.ToolError("关闭 Gemini 标签页失败：%s", err.Error()), nil
	}

	var sb strings.Builder
	if len(res.Closed) > 0 {
		closedLabels := make([]string, 0, len(res.Closed))
		for i := 0; i < len(res.Closed); i++ {
			closedLabels = append(closedLabels, fmt.Sprintf("tab#%d", res.Closed[i]))
		}
		fmt.Fprintf(&sb, "✓ 已在 **%s** 关闭 %d 个 Gemini 标签页：%s（剩余 %d 个标签页）。\n",
			res.Browser, len(res.Closed), strings.Join(closedLabels, ", "), res.RemainingTabs)
	} else {
		fmt.Fprintf(&sb, "未关闭任何标签页（**%s** 当前剩余 %d 个 Gemini 标签页）。\n", res.Browser, res.RemainingTabs)
	}
	if len(res.Skipped) > 0 {
		sb.WriteString("已跳过：\n")
		for i := 0; i < len(res.Skipped); i++ {
			sk := res.Skipped[i]
			fmt.Fprintf(&sb, "- tab#%d：%s\n", sk.TabID, sk.Reason)
		}
	}

	return mcp.Text(strings.TrimSpace(sb.String())).WithStructured(map[string]any{
		"browser":        res.Browser,
		"closed":         res.Closed,
		"skipped":        res.Skipped,
		"remaining_tabs": res.RemainingTabs,
	}), nil
}

func (t *geminiWebTool) enrichTasksWithAudit(snaps []browser.TaskSnapshot) {
	if t.d == nil || t.d.Audit == nil || len(snaps) == 0 {
		return
	}
	now := time.Now().UTC()
	for i := range snaps {
		s := &snaps[i]
		if s.CreatedAt.IsZero() {
			continue
		}
		until := now
		if s.FinishedAt != nil && !s.FinishedAt.IsZero() {
			until = *s.FinishedAt
		}
		records := t.d.Audit.RecentChanges(s.CreatedAt, until, s.WorkspacePath, s.CheckpointKey)
		if len(records) == 0 {
			continue
		}
		files := make([]string, 0, 8)
		if len(records) > 30 {
			records = records[len(records)-30:]
		}
		changes := make([]browser.ToolChange, 0, len(records))
		for _, r := range records {
			for _, f := range r.Files {
				if f != "" && !slices.Contains(files, f) {
					files = append(files, f)
				}
			}
			changes = append(changes, browser.ToolChange{
				Time:         r.Time.Format(time.RFC3339),
				Tool:         r.Tool,
				Target:       r.Target,
				Summary:      r.Summary,
				Files:        r.Files,
				Command:      r.Command,
				LinesAdded:   r.LinesAdded,
				LinesRemoved: r.LinesRemoved,
				ExitCode:     r.ExitCode,
			})
		}
		s.ChangedFiles = files
		s.ToolChanges = changes
	}
}

func formatTaskSummary(sb *strings.Builder, s browser.TaskSnapshot, includeBody bool, bodyLimit int) {
	label := ""
	if s.Label != "" {
		label = " (" + s.Label + ")"
	}
	mcpTag := ""
	if s.MCPApp != "" {
		mcpTag = " · @" + s.MCPApp
	}
	tabTag := ""
	if s.TabID > 0 {
		tabTag = fmt.Sprintf(" · tab#%d", s.TabID)
	}
	cpTag := ""
	if s.CheckpointKey != "" {
		cpTag = " · checkpoint:" + s.CheckpointKey
	}
	contTag := ""
	if s.ContinuedFrom != "" {
		contTag = " · 续接:" + s.ContinuedFrom
	}
	fmt.Fprintf(sb, "\n- **%s**%s — `%s`%s%s%s%s · %.1fs（自动允许 %d 次）\n",
		s.TaskID, label, s.State, mcpTag, tabTag, cpTag, contTag, float64(s.DurationMS)/1000.0, s.AllowClicks)
	if s.ConversationURL != "" {
		fmt.Fprintf(sb, "  会话：%s\n", s.ConversationURL)
	}
	if s.WorkspacePath != "" {
		fmt.Fprintf(sb, "  目录：`%s`\n", s.WorkspacePath)
	}
	if !s.IsTerminal() && s.ProgressText != "" {
		fmt.Fprintf(sb, "  进度：%s\n", s.ProgressText)
	}
	if len(s.ToolChanges) > 0 {
		if len(s.ChangedFiles) > 0 {
			preview := s.ChangedFiles
			suffix := ""
			if len(preview) > 5 {
				suffix = fmt.Sprintf(" 等共 %d 个文件", len(preview))
				preview = preview[:5]
			}
			fmt.Fprintf(sb, "  变更实录：修改文件 `%s`%s（共捕获 %d 次工具动作）\n",
				strings.Join(preview, "`, `"), suffix, len(s.ToolChanges))
		} else {
			fmt.Fprintf(sb, "  变更实录：捕获 %d 次工具动作（最新：%s）\n",
				len(s.ToolChanges), s.ToolChanges[len(s.ToolChanges)-1].Summary)
		}
	}
	if s.Error != "" {
		fmt.Fprintf(sb, "  错误：%s\n", s.Error)
	}
	if includeBody && s.ResponseText != "" {
		clipped, _ := truncateMiddle(strings.TrimSpace(s.ResponseText), bodyLimit)
		fmt.Fprintf(sb, "  --- 网页版 Gemini 回复摘要 ---\n%s\n", indentMultiline(clipped, "  "))
	} else if !includeBody && s.PromptPreview != "" {
		fmt.Fprintf(sb, "  目标：%s\n", s.PromptPreview)
	}
}

func indentMultiline(s, prefix string) string {
	lines := strings.Split(s, "\n")
	for i := 0; i < len(lines); i++ {
		lines[i] = prefix + lines[i]
	}
	return strings.Join(lines, "\n")
}

func collectTaskIDs(single string, list []string) []string {
	var out []string
	if strings.TrimSpace(single) != "" {
		out = append(out, strings.TrimSpace(single))
	}
	for i := 0; i < len(list); i++ {
		if v := strings.TrimSpace(list[i]); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func normalizeRespBudget(n int) int {
	if n <= 0 {
		return defaultTotalRespBudget
	}
	if n < 512 {
		return 512
	}
	if n > maxTotalRespBudget {
		return maxTotalRespBudget
	}
	return n
}

func orStr(v, fallback string) string {
	if strings.TrimSpace(v) != "" {
		return v
	}
	return fallback
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
