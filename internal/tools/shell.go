package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"omni-mcp/internal/audit"
	"omni-mcp/internal/fleet"
	"omni-mcp/internal/mcp"
	"omni-mcp/internal/policy"
)

type shellTool struct{ d *Deps }

type shellArgs struct {
	Target          string            `json:"target"`
	Command         string            `json:"command"`
	Workdir         string            `json:"workdir"`
	TimeoutMS       int               `json:"timeout_ms"`
	Stdin           string            `json:"stdin"`
	Env             map[string]string `json:"env"`
	RunInBackground bool              `json:"run_in_background"`
	Label           string            `json:"label"`
	ConfirmToken    string            `json:"confirm_token"`
	Compact         string            `json:"compact"`
	MaxOutputChars  int               `json:"max_output_chars"`
}

func (t *shellTool) Definition() mcp.ToolDef {
	return t.DefinitionFor(mcp.Principal{})
}

func (t *shellTool) DefinitionFor(p mcp.Principal) mcp.ToolDef {
	cfg := t.d.Cfg.Tools.Shell
	var head string
	if t.d.fleetEnabled() {
		switch def := t.d.defaultTargetFor(p); def {
		case fleet.LocalTarget:
			head = "\ntarget 决定在哪台机器上执行，默认 local（Omni MCP Hub 所在容器）。"
		case "":
			head = "\ntarget 必填，决定在哪台机器上执行。"
		default:
			head = fmt.Sprintf("\ntarget 决定在哪台机器上执行，默认 %s。", def)
		}
	}
	targetDoc := "\n本机使用 " + filepath.Base(cfg.Path) + " -c 执行命令。"
	if t.d.fleetEnabled() {
		targetDoc = head + t.shellGuidance(p)
	}
	workdirDoc := t.d.workdirDocFor(p)
	return mcp.ToolDef{
		Name:  "shell",
		Title: "执行 shell 命令",
		Description: fmt.Sprintf(`在目标机器执行命令并返回退出码、stdout 与 stderr（查真实状态优先调它或 servers）。%s

- 默认目录：%s（可用 workdir 指定）；默认超时 %s（上限 %s），长耗时任务设 run_in_background=true 配合 shell_output / shell_kill。
- stdin 默认立即闭合；默认 compact="auto" 自动降噪截断并将完整原文落盘（可免重跑按需查阅），需原始输出传 compact="none"。
%s`,
			targetDoc, workdirDoc, cfg.DefaultTimeout, cfg.MaxTimeout, t.securityGuidance(p)),
		InputSchema: t.d.schemaWithTargetFor(p, map[string]any{
			"command":           strProp("命令文本（按 target 对应 shell 语法编写）"),
			"workdir":           strProp("工作目录，默认 " + workdirDoc),
			"timeout_ms":        intProp("超时毫秒数，默认 "+cfg.DefaultTimeout.String(), 100, int(cfg.MaxTimeout.Milliseconds())),
			"stdin":             strProp("标准输入内容"),
			"env":               map[string]any{"type": "object", "description": "附加环境变量", "additionalProperties": map[string]any{"type": "string"}},
			"run_in_background": boolProp("后台运行并返回 process_id"),
			"label":             strProp("后台任务备注名"),
			"confirm_token":     strProp("高风险操作二次确认令牌"),
			"compact":           enumProp("降噪模式：auto（默认）| aggressive | none", CompactAuto, CompactAggressive, CompactNone),
			"max_output_chars":  intProp("单次返回最大字节预算（超出保留 1/3 头 + 2/3 尾）", 512, cfg.MaxOutputBytes),
		}, "command"),
		Annotations: &mcp.ToolAnnotations{
			Title:           "执行 shell 命令",
			DestructiveHint: mcp.Ptr(true),
			OpenWorldHint:   mcp.Ptr(true),
		},
	}
}

func (t *shellTool) shellGuidance(p mcp.Principal) string {
	hosts := t.d.allowedHosts(p)
	if len(hosts) == 0 {
		return "\n命令语法按目标机器的 shell 选择。"
	}
	lines := make([]string, 0, len(hosts))
	for _, host := range hosts {
		switch {
		case host.Agent && (host.Windows || host.OS == "windows"):
			lines = append(lines, fmt.Sprintf("target=%s 使用 PowerShell（优先 pwsh.exe，回退 Windows PowerShell 5.1；多命令用分号，不要使用 && 或 ||）。", host.Name))
		case host.Agent:
			lines = append(lines, fmt.Sprintf("target=%s 使用 Bash（缺少 bash 时使用 sh），请写 POSIX shell 兼容语法。", host.Name))
		case host.Local:
			lines = append(lines, fmt.Sprintf("target=%s 使用 %s -c 执行 Bash 命令。", host.Name, filepath.Base(t.d.Cfg.Tools.Shell.Path)))
		default:
			lines = append(lines, fmt.Sprintf("target=%s 使用目标机登录 shell，请写 POSIX sh 兼容语法。", host.Name))
		}
	}
	return "\n" + strings.Join(lines, "\n")
}

func (t *shellTool) securityGuidance(p mcp.Principal) string {
	hasWindowsAgent := false
	hasOtherTarget := false
	for _, host := range t.d.allowedHosts(p) {
		if host.Agent && (host.Windows || host.OS == "windows") {
			hasWindowsAgent = true
		} else {
			hasOtherTarget = true
		}
	}
	posix := `安全策略：高危破坏命令直接拒绝；敏感操作返回一次性 confirm_token，须先征得用户同意再用相同参数带 token 重调。`
	if !hasWindowsAgent {
		return posix
	}
	windows := "Windows Agent 需开启 --allow-exec 才可执行命令（等同本地登录用户权限）。"
	if hasOtherTarget {
		return posix + "\n" + windows
	}
	return windows
}

func (t *shellTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a shellArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	if strings.TrimSpace(a.Command) == "" {
		return mcp.ToolError("command 不能为空"), nil
	}
	compactMode, err := normalizeCompactMode(a.Compact)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	a.Compact = compactMode
	target, err := t.d.resolveTargetFor(cc.Principal, a.Target)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	cfg := t.d.Cfg.Tools.Shell

	workdir, err := t.resolveWorkdir(target, a.Workdir)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}

	// ---- 安全策略 ----
	if res := t.gate(cc, target, a.Command, workdir, a.ConfirmToken); res != nil {
		return res, nil
	}

	timeout := cfg.DefaultTimeout
	if a.TimeoutMS > 0 {
		timeout = time.Duration(a.TimeoutMS) * time.Millisecond
	}
	if timeout > cfg.MaxTimeout {
		timeout = cfg.MaxTimeout
	}

	if a.RunInBackground {
		return t.runBackground(cc, a, target, workdir)
	}
	return t.runForeground(cc, a, target, workdir, timeout)
}

// gate 执行策略判定与二次确认。返回非 nil 表示这次调用应当被拦下。
func (t *shellTool) gate(cc *mcp.CallContext, target targetInfo, command, workdir, token string) *mcp.CallToolResult {
	verdict := t.d.Shell.InspectForTarget(target.name, command)
	fp := policy.Fingerprint("shell", target.name, command, workdir)

	if token != "" {
		// 带了令牌：无论本次判定如何，都先校验令牌与命令、目标机器是否对得上。
		if err := t.d.Confirm.Redeem(token, fp, cc.Principal.Subject); err != nil {
			t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell", auditTarget(target), "confirm_rejected",
				firstRuleID(verdict), command, workdir, err.Error())
			return mcp.ToolError("二次确认失败：%s", err.Error())
		}
		if verdict.Action == policy.ActionDeny {
			t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell", auditTarget(target), "denied",
				firstRuleID(verdict), command, workdir, "deny 级规则不接受确认")
			return mcp.ToolError("该命令属于禁止执行的类别，确认令牌也无法放行。%s", verdict.Explain())
		}
		t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell", auditTarget(target), "confirmed",
			firstRuleID(verdict), command, workdir, "已通过二次确认")
		return nil
	}

	switch verdict.Action {
	case policy.ActionDeny:
		t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell", auditTarget(target), "denied",
			firstRuleID(verdict), command, workdir, "")
		return mcp.ToolError("%s\n\n这类命令不接受二次确认。如果确实需要，请人工登录服务器执行，"+
			"或在服务端配置 policy.downgrade_to_confirm 后重启服务。", verdict.Explain())
	case policy.ActionConfirm:
		tok, ttl := t.d.Confirm.Issue(fp, cc.Principal.Subject, firstRuleID(verdict))
		t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "shell", auditTarget(target), "confirm_required",
			firstRuleID(verdict), command, workdir, "")
		return mcp.ToolError("%s\n\n命令尚未执行。如果确认要继续，请用【完全相同的 command、workdir 和 target】"+
			"再调用一次 shell，并带上：\n  confirm_token = %s\n（有效期 %s，仅可使用一次）\n\n"+
			"如果不确定，请先向用户说明这条命令会做什么、影响哪些数据，得到同意后再执行。",
			verdict.Explain(), tok, ttl)
	}
	return nil
}

func firstRuleID(v policy.Verdict) string {
	if len(v.Findings) == 0 {
		return ""
	}
	return v.Findings[0].RuleID
}

func (t *shellTool) resolveWorkdir(target targetInfo, dir string) (string, error) {
	if target.remote {
		base := t.d.remoteWorkdir(target)
		if strings.TrimSpace(dir) == "" {
			if base == "~" {
				return "", nil // 不 cd，交给远端登录 shell 的家目录
			}
			return base, nil
		}
		return remoteJoin(base, dir), nil
	}
	if strings.TrimSpace(dir) == "" {
		dir = t.d.Cfg.Tools.Shell.DefaultWorkdir
	}
	abs, err := t.d.Paths.Resolve(dir)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("工作目录 %s 不可用: %v", abs, err)
	}
	if !st.IsDir() {
		return "", fmt.Errorf("workdir %s 不是目录", abs)
	}
	return abs, nil
}

func (t *shellTool) runForeground(cc *mcp.CallContext, a shellArgs, target targetInfo, workdir string, timeout time.Duration) (*mcp.CallToolResult, error) {
	ctx, cancel := context.WithTimeout(cc.Ctx, timeout)
	defer cancel()

	res, err := t.d.fleetOrLocal().Run(ctx, fleet.Spec{
		Target:         target.name,
		Command:        a.Command,
		Workdir:        workdir,
		Env:            a.Env,
		Stdin:          a.Stdin,
		MaxOutputBytes: t.d.Cfg.Tools.Shell.MaxOutputBytes,
	})
	if err != nil {
		if !target.labeled {
			return mcp.ToolError("启动命令失败: %v", err), nil
		}
		return mcp.ToolError("%s", targetError(target.name, err)), nil
	}
	exitCopy := res.ExitCode
	cleanCmd := truncate(strings.Join(strings.Fields(a.Command), " "), 220)
	t.d.Audit.RecordChange(audit.ActionChange{
		Tool:     "shell",
		Target:   auditTarget(target),
		Action:   "exec",
		Workdir:  workdir,
		Command:  cleanCmd,
		ExitCode: &exitCopy,
		Summary:  fmt.Sprintf("%s (exit=%d)", truncate(cleanCmd, 120), res.ExitCode),
	})

	var sb strings.Builder
	if target.labeled {
		sb.WriteString(resultHeader(target.name, res.ExitCode, res.Duration.Round(time.Millisecond).String(), workdir))
		if res.ExitCode != 0 {
			fmt.Fprintf(&sb, "\n⚠️ 命令以非零状态结束（exit_code: %d）", res.ExitCode)
		}
	} else {
		fmt.Fprintf(&sb, "exit_code: %d\n工作目录: %s\n耗时: %s", res.ExitCode, workdir, res.Duration.Round(time.Millisecond))
	}
	if res.TimedOut {
		fmt.Fprintf(&sb, "\n⚠️ 命令超时（%s）已被终止；下次可调大 timeout_ms 或改用 run_in_background=true", timeout)
	}
	if res.Truncated {
		sb.WriteString("\n⚠️ 输出过长，已省略中间部分")
	}
	stdoutText, outStats := compactTerminalOutput(res.Stdout, CompactOptions{
		Mode:           a.Compact,
		MaxOutputChars: a.MaxOutputChars,
	})
	stderrText, errStats := compactTerminalOutput(res.Stderr, CompactOptions{
		Mode:           a.Compact,
		MaxOutputChars: a.MaxOutputChars,
	})
	combinedStats := CompactStats{
		Mode:          a.Compact,
		RawBytes:      outStats.RawBytes + errStats.RawBytes,
		ReturnedBytes: outStats.ReturnedBytes + errStats.ReturnedBytes,
		FoldedLines:   outStats.FoldedLines + errStats.FoldedLines,
		BudgetTrimmed: outStats.BudgetTrimmed || errStats.BudgetTrimmed,
		Compacted:     outStats.Compacted || errStats.Compacted,
	}
	if combinedStats.RawBytes > combinedStats.ReturnedBytes {
		combinedStats.SavedBytes = combinedStats.RawBytes - combinedStats.ReturnedBytes
		combinedStats.SavedPercent = combinedStats.SavedBytes * 100 / combinedStats.RawBytes
	}
	if notice := formatCompactNotice(combinedStats); notice != "" {
		sb.WriteString("\n" + notice)
	}
	var savedLogID, savedLogPath string
	if combinedStats.Compacted || res.Truncated {
		if id, p, saveErr := saveRawShellLog(t.d.Cfg.Server.DataDir, target.name, a.Command, workdir, res.ExitCode, res.Stdout, res.Stderr); saveErr == nil {
			savedLogID, savedLogPath = id, p
			if !t.d.fleetEnabled() || t.d.localUsableFor(cc.Principal) {
				fmt.Fprintf(&sb, "\n📄 完整原始日志已落盘：%s（可用 read 分页查看或 shell_output(process_id=%q) 按行读取，无需重跑命令）", savedLogPath, savedLogID)
			} else {
				fmt.Fprintf(&sb, "\n📄 完整原始日志已缓存：可用 shell_output(process_id=%q, offset_line=1, limit_lines=200) 免重跑查看原文", savedLogID)
			}
		}
	}
	sb.WriteString("\n\n")
	sb.WriteString(section("stdout", stdoutText))
	if strings.TrimSpace(stderrText) != "" {
		sb.WriteString("\n")
		sb.WriteString(section("stderr", stderrText))
	}

	meta := map[string]any{
		"exit_code":   res.ExitCode,
		"duration_ms": res.Duration.Milliseconds(),
		"timed_out":   res.TimedOut,
		"workdir":     workdir,
		"truncated":   res.Truncated,
		"compacted":   combinedStats.Compacted,
	}
	if combinedStats.Compacted {
		meta["raw_bytes"] = combinedStats.RawBytes
		meta["returned_bytes"] = combinedStats.ReturnedBytes
		meta["saved_percent"] = combinedStats.SavedPercent
	}
	if savedLogID != "" {
		meta["log_id"] = savedLogID
		if !t.d.fleetEnabled() || t.d.localUsableFor(cc.Principal) {
			meta["log_path"] = savedLogPath
		}
	}
	if target.labeled {
		meta["target"] = target.name
	}
	return (&mcp.CallToolResult{
		Content: []mcp.Content{mcp.TextContent(sb.String())},
		IsError: res.ExitCode != 0 || res.TimedOut,
	}).WithStructured(meta), nil
}

func (t *shellTool) runBackground(cc *mcp.CallContext, a shellArgs, target targetInfo, workdir string) (*mcp.CallToolResult, error) {
	// 后台任务的生命周期不能绑在单次 HTTP 请求上，所以用独立的 context。
	ctx, cancel := context.WithCancel(context.Background())
	proc, err := t.d.fleetOrLocal().Start(ctx, fleet.Spec{
		Target:         target.name,
		Command:        a.Command,
		Workdir:        workdir,
		Env:            a.Env,
		Stdin:          a.Stdin,
		MaxOutputBytes: t.d.Cfg.Tools.Shell.MaxOutputBytes,
		MergeStderr:    true,
	})
	if err != nil {
		cancel()
		if !target.labeled {
			return mcp.ToolError("启动后台命令失败: %v", err), nil
		}
		return mcp.ToolError("%s", targetError(target.name, err)), nil
	}

	p := &Proc{
		ID: newProcID(), Target: target.name, Label: a.Label, Command: a.Command, Workdir: workdir,
		Started: time.Now(), proc: proc, out: proc.Out(), done: make(chan struct{}),
	}
	if err := t.d.Procs.Add(p); err != nil {
		cancel()
		_ = proc.Signal(fleet.SignalTERM)
		return mcp.ToolError("%s", err.Error()), nil
	}
	cleanCmd := truncate(strings.Join(strings.Fields(a.Command), " "), 220)
	t.d.Audit.RecordChange(audit.ActionChange{
		Tool:    "shell",
		Target:  auditTarget(target),
		Action:  "bg_start",
		Workdir: workdir,
		Command: cleanCmd,
		Summary: fmt.Sprintf("后台启动 %s (%s)", p.ID, truncate(cleanCmd, 110)),
	})
	go func() {
		defer cancel()
		code, waitErr := proc.Wait()
		p.markDone(code, waitErr)
		t.d.Log.Info("后台任务结束", "id", p.ID, "target", p.Target, "exit", code, "dur", time.Since(p.Started))
	}()

	var text string
	if target.labeled {
		text = fmt.Sprintf("已在 [%s] 后台启动，进程 id: %s\nPID: %d\n工作目录: %s\n命令: %s\n\n"+
			"用 shell_output 查看输出（支持只看新增部分），用 shell_kill 结束它。",
			target.name, p.ID, proc.Pid(), workdir, truncate(a.Command, 400))
	} else {
		text = fmt.Sprintf("已在后台启动，进程 id: %s\nPID: %d\n工作目录: %s\n命令: %s\n\n"+
			"用 shell_output 查看输出（支持只看新增部分），用 shell_kill 结束它。",
			p.ID, proc.Pid(), workdir, truncate(a.Command, 400))
	}
	meta := map[string]any{"process_id": p.ID, "pid": proc.Pid(), "workdir": workdir}
	if target.labeled {
		meta["target"] = target.name
	}
	return mcp.Text(text).WithStructured(meta), nil
}
