package tools

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"omni-mcp/internal/fleet"
	"omni-mcp/internal/mcp"
)

// ---------- shell_list ----------

type shellListTool struct{ d *Deps }

func (t *shellListTool) Definition() mcp.ToolDef {
	return mcp.ToolDef{
		Name:        "shell_list",
		Title:       "列出后台任务",
		Description: "列出由 shell(run_in_background=true) 启动的后台进程及其状态。",
		InputSchema: schema(map[string]any{}),
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: mcp.Ptr(true)},
	}
}

func (t *shellListTool) Call(cc *mcp.CallContext, _ json.RawMessage) (*mcp.CallToolResult, error) {
	procs := t.d.Procs.List()
	if len(procs) == 0 {
		return mcp.Text("当前没有后台任务。"), nil
	}
	var sb strings.Builder
	items := make([]map[string]any, 0, len(procs))
	fmt.Fprintf(&sb, "共 %d 个后台任务：\n", len(procs))
	for _, p := range procs {
		running, code, runErr, ended := p.Status()
		state := "running"
		if !running {
			state = fmt.Sprintf("exited(%d)", code)
		}
		elapsed := time.Since(p.Started)
		if !running && !ended.IsZero() {
			elapsed = ended.Sub(p.Started)
		}
		label := p.Label
		if label != "" {
			label = " [" + label + "]"
		}
		targetPrefix := ""
		if t.d.fleetEnabled() {
			targetPrefix = "[" + p.Target + "] "
		}
		fmt.Fprintf(&sb, "\n· %s%s  %s%s  %s  已捕获 %d 字节\n  cwd=%s\n  cmd=%s",
			p.ID, label, targetPrefix, state, elapsed.Round(time.Second), p.out.Total(), p.Workdir, truncate(p.Command, 200))
		item := map[string]any{
			"process_id": p.ID, "label": p.Label, "state": state, "running": running,
			"command": p.Command, "workdir": p.Workdir,
			"started_at": p.Started.Format(time.RFC3339), "output_bytes": p.out.Total(),
		}
		if t.d.fleetEnabled() {
			item["target"] = p.Target
		}
		if !running {
			item["exit_code"] = code
			if runErr != nil {
				item["error"] = runErr.Error()
			}
		}
		items = append(items, item)
	}
	return mcp.Text(sb.String()).WithStructured(map[string]any{"processes": items}), nil
}

// ---------- shell_output ----------

type shellOutputTool struct{ d *Deps }

type shellOutputArgs struct {
	ProcessID  string `json:"process_id"`
	OnlyNew    bool   `json:"only_new"`
	TailLines  int    `json:"tail_lines"`
	OffsetLine int    `json:"offset_line"`
	LimitLines int    `json:"limit_lines"`
	WaitMS     int    `json:"wait_ms"`
	Compact    string `json:"compact"`
}

func (t *shellOutputTool) Definition() mcp.ToolDef {
	return mcp.ToolDef{
		Name:        "shell_output",
		Title:       "读取后台任务输出",
		Description: `读取后台进程输出（process_id="proc_..."）或已落盘的前台完整日志（process_id="log_..."）。支持 only_new 增量轮询、wait_ms 等待、offset_line/limit_lines 按行分页与 compact 降噪。`,
		InputSchema: schema(map[string]any{
			"process_id":  strProp("后台进程 id（proc_...）或落盘日志 id（log_...）"),
			"only_new":    boolProp("仅返回上次读取后的新增输出"),
			"tail_lines":  intProp("仅返回最后 N 行", 1, 10000),
			"offset_line": intProp("按行分页起始行号（从 1 开始，读 log_... 时常用）", 1, 0),
			"limit_lines": intProp("按行分页最多返回行数", 1, 5000),
			"wait_ms":     intProp("读取前等待毫秒数（上限 60000）", 0, 60000),
			"compact":     enumProp("降噪模式：auto（默认）| aggressive | none", CompactAuto, CompactAggressive, CompactNone),
		}, "process_id"),
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: mcp.Ptr(true)},
	}
}

func (t *shellOutputTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a shellOutputArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	compactMode, err := normalizeCompactMode(a.Compact)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	if strings.HasPrefix(strings.TrimSpace(a.ProcessID), "log_") {
		content, fullPath, err := readSavedShellLog(t.d.Cfg.Server.DataDir, a.ProcessID)
		if err != nil {
			return mcp.ToolError("读取落盘日志 %s 失败: %v", a.ProcessID, err), nil
		}
		if a.TailLines > 0 {
			content = tailLines(content, a.TailLines)
		}
		offset := a.OffsetLine
		if offset <= 0 {
			offset = 1
		}
		limit := a.LimitLines
		if limit <= 0 {
			limit = 300
		}
		paged, meta := formatLinesWithBudget(content, offset, limit, t.d.Cfg.Tools.FS.MaxLineChars, false, defaultAutoReadBytes)
		meta["log_id"] = strings.TrimSpace(a.ProcessID)
		if !t.d.fleetEnabled() || t.d.localUsableFor(cc.Principal) {
			meta["log_path"] = fullPath
		}
		header := fmt.Sprintf("落盘日志 %s（共 %v 行，当前显示第 %v-%v 行）", a.ProcessID, meta["total_lines"], meta["start_line"], meta["end_line"])
		if meta["truncated_lines"] == true {
			header += fmt.Sprintf("；继续查看请传 offset_line=%v", meta["next_offset"])
		}
		return mcp.Text(header + "\n\n" + paged).WithStructured(meta), nil
	}
	p, ok := t.d.Procs.Get(a.ProcessID)
	if !ok {
		return mcp.ToolError("找不到后台进程 %s（可能已被清理）；用 shell_list 看看还有哪些", a.ProcessID), nil
	}
	if a.WaitMS > 0 {
		p.Wait(time.Duration(a.WaitMS) * time.Millisecond)
	}

	out := p.Output()
	if a.OnlyNew {
		out = p.TakeNew()
	}
	if a.TailLines > 0 {
		out = tailLines(out, a.TailLines)
	}
	out, cstats := compactTerminalOutput(out, CompactOptions{Mode: compactMode})

	running, code, runErr, _ := p.Status()
	targetPrefix := ""
	if t.d.fleetEnabled() {
		targetPrefix = "[" + p.Target + "] "
	}
	var sb strings.Builder
	if running {
		fmt.Fprintf(&sb, "%s进程 %s 仍在运行（已 %s）\n", targetPrefix, p.ID, time.Since(p.Started).Round(time.Second))
	} else {
		fmt.Fprintf(&sb, "%s进程 %s 已结束，exit_code=%d\n", targetPrefix, p.ID, code)
		if runErr != nil {
			fmt.Fprintf(&sb, "错误: %v\n", runErr)
		}
	}
	if notice := formatCompactNotice(cstats); notice != "" {
		sb.WriteString(notice + "\n")
	}
	sb.WriteString("\n")
	sb.WriteString(section("output", out))

	meta := map[string]any{
		"process_id": p.ID, "running": running, "exit_code": code,
		"output": out, "total_bytes": p.out.Total(),
		"compacted": cstats.Compacted,
	}
	if t.d.fleetEnabled() {
		meta["target"] = p.Target
	}
	return mcp.Text(sb.String()).WithStructured(meta), nil
}

func tailLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) <= n {
		return s
	}
	return fmt.Sprintf("…（省略前 %d 行）…\n%s", len(lines)-n, strings.Join(lines[len(lines)-n:], "\n"))
}

// ---------- shell_kill ----------

type shellKillTool struct{ d *Deps }

type shellKillArgs struct {
	ProcessID string `json:"process_id"`
	Signal    string `json:"signal"`
}

func (t *shellKillTool) Definition() mcp.ToolDef {
	return mcp.ToolDef{
		Name:  "shell_kill",
		Title: "结束后台任务",
		Description: "给后台进程发信号并结束它。默认 TERM（留机会清理），必要时用 KILL 强杀。" +
			"信号发给整个进程组，子进程一起结束。",
		InputSchema: schema(map[string]any{
			"process_id": strProp("shell 返回的后台进程 id"),
			"signal":     enumProp("信号，默认 TERM", "TERM", "KILL", "INT", "HUP", "QUIT", "USR1", "USR2"),
		}, "process_id"),
		Annotations: &mcp.ToolAnnotations{DestructiveHint: mcp.Ptr(true)},
	}
}

var signalNames = map[string]fleet.Signal{
	"TERM": fleet.SignalTERM, "KILL": fleet.SignalKILL, "INT": fleet.SignalINT,
	"HUP": fleet.SignalHUP, "QUIT": fleet.SignalQUIT,
	"USR1": fleet.SignalUSR1, "USR2": fleet.SignalUSR2,
}

func (t *shellKillTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a shellKillArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	p, ok := t.d.Procs.Get(a.ProcessID)
	if !ok {
		return mcp.ToolError("找不到后台进程 %s；用 shell_list 看看还有哪些", a.ProcessID), nil
	}
	name := strings.ToUpper(strings.TrimPrefix(strings.TrimSpace(a.Signal), "SIG"))
	if name == "" {
		name = "TERM"
	}
	sig, ok := signalNames[name]
	if !ok {
		return mcp.ToolError("不支持的信号 %q", a.Signal), nil
	}
	if !p.Running() {
		_, code, _, _ := p.Status()
		return mcp.Textf("进程 %s 已经结束了（exit_code=%d），无需再发信号。", p.ID, code), nil
	}
	if err := p.Signal(sig); err != nil {
		return mcp.ToolError("发送信号失败: %v", err), nil
	}
	stopped := p.Wait(3 * time.Second)
	target := ""
	if t.d.fleetEnabled() {
		target = p.Target
	}
	t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell_kill", target, "signal", "",
		p.Command, p.Workdir, "SIG"+name)

	msg := fmt.Sprintf("已向进程 %s 发送 SIG%s。", p.ID, name)
	if stopped {
		_, code, _, _ := p.Status()
		msg += fmt.Sprintf("进程已退出，exit_code=%d。", code)
	} else {
		msg += "进程 3 秒内未退出；如需强制结束可再用 signal=KILL。"
	}
	return mcp.Textf("%s", msg), nil
}
