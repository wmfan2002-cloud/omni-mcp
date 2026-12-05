package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"omni-mcp/internal/fleet"
	"omni-mcp/internal/mcp"
)

var validGitRefRE = regexp.MustCompile(`^[A-Za-z0-9._/~^@][A-Za-z0-9._/~^@:-]{0,127}$`)

type gitInspectTool struct{ d *Deps }

type gitInspectArgs struct {
	Target   string `json:"target"`
	Action   string `json:"action"`
	Path     string `json:"path"`
	Ref      string `json:"ref"`
	FilePath string `json:"file_path"`
	Staged   bool   `json:"staged"`
	MaxCount int    `json:"max_count"`
}

func (t *gitInspectTool) Definition() mcp.ToolDef {
	return t.DefinitionFor(mcp.Principal{})
}

func (t *gitInspectTool) DefinitionFor(p mcp.Principal) mcp.ToolDef {
	return mcp.ToolDef{
		Name:        "git_inspect",
		Title:       "只读检查与审查 Git 仓库",
		Description: `只读查看目标机器 Git 状态、变更差异、提交历史或生成提交代码审查上下文（在未开启 --allow-exec 的桌面 Agent 上也可安全使用，禁用外部钩子与网络操作）。`,
		InputSchema: t.d.schemaWithTargetFor(p, map[string]any{
			"action":    enumProp("操作：status | diff | log | show | review（提交代码审查数据包）", "status", "diff", "log", "show", "review"),
			"path":      strProp("Git 仓库目录路径（默认当前工作目录）"),
			"ref":       strProp("分支、Tag、提交 SHA 或区间（如 HEAD、HEAD~2..HEAD；show/review 默认 HEAD）"),
			"file_path": strProp("仅限定查看仓库内某个相对文件路径"),
			"staged":    boolProp("action=diff 时仅查看暂存区（--staged）"),
			"max_count": intProp("action=log 时返回条数（默认 20，最大 100）", 1, 100),
		}, "action"),
		Annotations: &mcp.ToolAnnotations{
			Title:           "只读 Git 检查与提交审查",
			ReadOnlyHint:    mcp.Ptr(true),
			IdempotentHint:  mcp.Ptr(true),
			DestructiveHint: mcp.Ptr(false),
		},
	}
}

func (t *gitInspectTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a gitInspectArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	action := strings.ToLower(strings.TrimSpace(a.Action))
	switch action {
	case "status", "diff", "log", "show", "review":
	default:
		return mcp.ToolError("不支持的 action %q；可选 status、diff、log、show、review", a.Action), nil
	}
	ref := strings.TrimSpace(a.Ref)
	if ref != "" && (strings.HasPrefix(ref, "-") || !validGitRefRE.MatchString(ref)) {
		return mcp.ToolError("非法的 ref %q（不能以 - 开头，仅允许分支名、SHA 或 A..B 区间）", a.Ref), nil
	}
	fileFilter := strings.TrimSpace(a.FilePath)
	if fileFilter != "" && (strings.HasPrefix(fileFilter, "-") || strings.Contains(fileFilter, "..")) {
		return mcp.ToolError("非法的 file_path %q（须为仓库内相对路径且不含 ..）", a.FilePath), nil
	}

	target, err := t.d.resolveTargetFor(cc.Principal, a.Target)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	root := strings.TrimSpace(a.Path)
	if root == "" {
		if target.remote {
			root = t.d.remoteWorkdir(target)
		} else {
			root = t.d.Cfg.Tools.Shell.DefaultWorkdir
		}
	}
	_, guard := t.d.fsFor(target)
	abs, err := resolveReadPath(t.d, target, guard, root)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}

	ctx, cancel := context.WithTimeout(cc.Ctx, 30*time.Second)
	defer cancel()

	var rawOut string
	var truncated bool
	if target.remote && target.host.Agent {
		afs := &fleet.AgentFS{Control: t.d.Fleet, Target: target.name}
		res, err := afs.GitInspect(ctx, fleet.AgentGitRequest{
			Path: abs, Action: action, Ref: ref, FilePath: fileFilter,
			Staged: a.Staged, MaxCount: a.MaxCount,
		})
		if err != nil {
			if strings.Contains(err.Error(), "unknown Agent operation") {
				return mcp.ToolError("[%s] 当前 Agent 版本较旧，尚未内置只读 git.inspect；请升级 Agent 二进制或开启 --allow-exec 后用 shell", target.name), nil
			}
			return mcp.ToolError("[%s] Git 检查失败：%v", target.name, err), nil
		}
		rawOut, truncated = res.Output, res.Truncated
	} else {
		rawOut, truncated, err = t.runGitOnHost(ctx, target, abs, action, ref, fileFilter, a.Staged, a.MaxCount)
		if err != nil {
			return mcp.ToolError("%sGit 检查失败：%v", label(target), err), nil
		}
	}

	compacted, stats := compactTerminalOutput(strings.TrimRight(rawOut, "\n"), CompactOptions{Mode: CompactAuto})
	if strings.TrimSpace(compacted) == "" {
		compacted = "(无差异或输出为空)"
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "%sGit %s @ %s", label(target), action, abs)
	if notice := formatCompactNotice(stats); notice != "" {
		sb.WriteString("\n" + notice)
	}
	if action == "review" {
		sb.WriteString("\n提示：请基于下方真实 diff 按严重程度（P0–P3）逐条指出缺陷与行号依据，证据不足处标为待核实，未经用户明确确认前不要直接改文件。")
	}
	sb.WriteString("\n\n" + compacted)

	meta := map[string]any{
		"action":    action,
		"path":      abs,
		"truncated": truncated || stats.BudgetTrimmed,
		"compacted": stats.Compacted,
	}
	if target.labeled {
		meta["target"] = target.name
	}
	return mcp.Text(sb.String()).WithStructured(meta), nil
}

func (t *gitInspectTool) runGitOnHost(
	ctx context.Context,
	target targetInfo,
	repoDir, action, ref, fileFilter string,
	staged bool,
	maxCount int,
) (string, bool, error) {
	baseArgs := []string{
		"--no-pager",
		"-c", "core.fsmonitor=false",
		"-c", "protocol.allow=never",
		"-c", "diff.external=",
		"-c", "color.ui=never",
	}
	withFilter := func(args []string) []string {
		if fileFilter != "" {
			args = append(args, "--", fileFilter)
		}
		return args
	}

	execSub := func(subArgs []string) (string, bool, error) {
		argv := append([]string{"git"}, baseArgs...)
		argv = append(argv, subArgs...)
		if target.remote {
			res, err := t.d.fleetOrLocal().Run(ctx, fleet.Spec{
				Target:         target.name,
				Command:        quoteArgv(argv),
				Workdir:        repoDir,
				Env:            map[string]string{"GIT_TERMINAL_PROMPT": "0"},
				MaxOutputBytes: 200_000,
			})
			if err != nil {
				return "", false, err
			}
			if res.ExitCode != 0 {
				msg := strings.TrimSpace(res.Stderr)
				if msg == "" {
					msg = strings.TrimSpace(res.Stdout)
				}
				return "", false, fmt.Errorf("%s", msg)
			}
			return res.Stdout, res.Truncated, nil
		}
		gitBin, err := exec.LookPath("git")
		if err != nil {
			return "", false, fmt.Errorf("本机未安装 git")
		}
		cmd := exec.CommandContext(ctx, gitBin, argv[1:]...)
		cmd.Dir = repoDir
		out := newCapWriter(200_000)
		errOut := newCapWriter(32_000)
		cmd.Stdout, cmd.Stderr = out, errOut
		if err := cmd.Run(); err != nil {
			msg := strings.TrimSpace(errOut.String())
			if msg == "" {
				msg = err.Error()
			}
			return "", false, fmt.Errorf("%s", msg)
		}
		return out.String(), out.Truncated(), nil
	}

	switch action {
	case "status":
		return execSub(withFilter([]string{"status", "--short", "--branch"}))
	case "diff":
		args := []string{"diff", "--no-ext-diff", "--no-textconv"}
		if staged {
			args = append(args, "--staged")
		}
		if ref != "" {
			args = append(args, ref)
		}
		return execSub(withFilter(args))
	case "log":
		if maxCount <= 0 || maxCount > 100 {
			maxCount = 20
		}
		args := []string{"log", "--oneline", "--decorate", fmt.Sprintf("-n%d", maxCount)}
		if ref != "" {
			args = append(args, ref)
		}
		return execSub(withFilter(args))
	case "show":
		if ref == "" {
			ref = "HEAD"
		}
		return execSub(withFilter([]string{"show", "--no-ext-diff", "--no-textconv", "--stat", "--patch", ref}))
	case "review":
		if ref == "" {
			ref = "HEAD"
		}
		st, _, _ := execSub([]string{"status", "--short", "--branch"})
		sh, trunc, err := execSub(withFilter([]string{"show", "--no-ext-diff", "--no-textconv", "--stat", "--patch", ref}))
		if err != nil {
			return "", false, err
		}
		return "=== Repository Status ===\n" + strings.TrimSpace(st) + "\n\n=== Commit Review Target (" + ref + ") ===\n" + sh, trunc, nil
	default:
		return "", false, fmt.Errorf("未知操作 %q", action)
	}
}
