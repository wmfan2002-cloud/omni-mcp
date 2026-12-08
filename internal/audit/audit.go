// Package audit 把所有工具调用与策略判定写成 JSONL 审计日志。
//
// 这个服务本质上是"把一台机器的 shell 交给远端模型"，所以留痕不是可选项：
// 出了问题要能回答"谁、什么时候、通过哪个客户端、执行了什么"。
package audit

import (
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"omni-mcp/internal/config"
	"omni-mcp/internal/mcp"
)

const maxRecentChanges = 512

// ActionChange 记录一次真实落盘的文件改动、终端命令执行或检查点保存（驻留内存环形缓冲，供子代理任务自动汇总真实变更）。
type ActionChange struct {
	Time          time.Time `json:"time"`
	Tool          string    `json:"tool"`
	Target        string    `json:"target,omitempty"`
	Action        string    `json:"action,omitempty"`
	Files         []string  `json:"files,omitempty"`
	Workdir       string    `json:"workdir,omitempty"`
	Command       string    `json:"command,omitempty"`
	CheckpointKey string    `json:"checkpoint_key,omitempty"`
	LinesAdded    int       `json:"lines_added,omitempty"`
	LinesRemoved  int       `json:"lines_removed,omitempty"`
	ExitCode      *int      `json:"exit_code,omitempty"`
	Summary       string    `json:"summary"`
	Diff          string    `json:"diff,omitempty"`
}

// Record 是一条审计记录。
type Record struct {
	Time     string          `json:"ts"`
	Event    string          `json:"event"`
	User     string          `json:"user,omitempty"`
	ClientID string          `json:"client_id,omitempty"`
	AuthMode string          `json:"auth,omitempty"`
	Session  string          `json:"session,omitempty"`
	Tool     string          `json:"tool,omitempty"`
	Target   string          `json:"target,omitempty"`
	Args     json.RawMessage `json:"args,omitempty"`
	ArgsLen  int             `json:"args_len,omitempty"`
	Decision string          `json:"decision,omitempty"`
	RuleID   string          `json:"rule_id,omitempty"`
	Command  string          `json:"command,omitempty"`
	Workdir  string          `json:"workdir,omitempty"`
	ExitCode *int            `json:"exit_code,omitempty"`
	IsError  bool            `json:"is_error,omitempty"`
	Message  string          `json:"message,omitempty"`
	DurMS    int64           `json:"dur_ms,omitempty"`
}

// Logger 是审计日志写入器，并发安全。
type Logger struct {
	cfg config.Audit
	log *slog.Logger

	mu      sync.Mutex
	w       io.WriteCloser
	changes []ActionChange
}

// New 打开审计日志文件。Enabled 为 false 时返回一个只走 slog 的实例。
func New(cfg config.Audit, log *slog.Logger) (*Logger, error) {
	l := &Logger{cfg: cfg, log: log}
	if !cfg.Enabled {
		return l, nil
	}
	if err := os.MkdirAll(filepath.Dir(cfg.File), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(cfg.File, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	l.w = f
	return l, nil
}

func (l *Logger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.w != nil {
		return l.w.Close()
	}
	return nil
}

// Write 落一条记录。写失败只记 warn，绝不影响正常调用。
func (l *Logger) Write(r Record) {
	if r.Time == "" {
		r.Time = time.Now().Format(time.RFC3339Nano)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.w == nil {
		return
	}
	b, err := json.Marshal(r)
	if err != nil {
		l.log.Warn("审计记录序列化失败", "err", err)
		return
	}
	if _, err := l.w.Write(append(b, '\n')); err != nil {
		l.log.Warn("审计日志写入失败", "err", err)
	}
}

// ToolCall 实现 mcp.Auditor。
func (l *Logger) ToolCall(p mcp.Principal, session, tool string, args json.RawMessage,
	isError bool, errMsg string, dur time.Duration) {
	r := Record{
		Event: "tool_call", User: p.Subject, ClientID: p.ClientID, AuthMode: p.Method,
		Session: session, Tool: tool, Target: targetFromArgs(args), ArgsLen: len(args),
		IsError: isError, Message: errMsg, DurMS: dur.Milliseconds(),
	}
	if l.cfg.LogArgs && len(args) > 0 {
		if l.cfg.MaxArgs > 0 && len(args) > l.cfg.MaxArgs {
			r.Args = json.RawMessage(`"<参数过长，已省略>"`)
		} else {
			r.Args = args
		}
	}
	l.Write(r)
}

// Policy 记录一次策略判定（拒绝、要求确认、确认通过）。
func (l *Logger) Policy(p mcp.Principal, session, tool, decision, ruleID, command, workdir, msg string) {
	l.PolicyTarget(p, session, tool, "", decision, ruleID, command, workdir, msg)
}

// PolicyTarget 是带目标机器的策略判定，机群模式下用。
func (l *Logger) PolicyTarget(p mcp.Principal, session, tool, target, decision, ruleID, command, workdir, msg string) {
	l.Write(Record{
		Event: "policy", User: p.Subject, ClientID: p.ClientID, AuthMode: p.Method,
		Session: session, Tool: tool, Target: target, Decision: decision, RuleID: ruleID,
		Command: command, Workdir: workdir, Message: msg,
	})
	l.log.Warn("策略判定", "tool", tool, "target", target, "decision", decision, "rule", ruleID,
		"user", p.Subject, "command", truncate(command, 200))
}

// targetFromArgs 从工具参数里取 target，单机模式没有这个字段时返回空。
func targetFromArgs(args json.RawMessage) string {
	var meta struct {
		Target string `json:"target"`
	}
	if len(args) == 0 {
		return ""
	}
	_ = json.Unmarshal(args, &meta)
	return meta.Target
}

// Auth 记录鉴权相关事件（登录成功/失败、发令牌、动态注册）。
func (l *Logger) Auth(event, user, clientID, msg string) {
	l.Write(Record{Event: event, User: user, ClientID: clientID, Message: msg})
}

// RecordChange 将一次文件补丁、命令执行或检查点写入内存环形缓冲区（即使磁盘审计未开启也可工作，对 nil Logger 安全）。
func (l *Logger) RecordChange(c ActionChange) {
	if l == nil {
		return
	}
	if c.Time.IsZero() {
		c.Time = time.Now().UTC()
	} else {
		c.Time = c.Time.UTC()
	}
	if len(c.Diff) > 16384 {
		c.Diff = clipUTF8(c.Diff, 16384)
	}
	l.mu.Lock()
	if len(l.changes) >= maxRecentChanges {
		copy(l.changes, l.changes[1:])
		l.changes[len(l.changes)-1] = c
	} else {
		l.changes = append(l.changes, c)
	}
	l.mu.Unlock()
}

// RecentChanges 查询 [since, until] 时间窗口内的真实变更记录；若指定了 workspaceHint 或 checkpointKey，则按工作目录/检查点归属过滤。
func (l *Logger) RecentChanges(since, until time.Time, workspaceHint, checkpointKey string) []ActionChange {
	if l == nil {
		return nil
	}
	if !since.IsZero() {
		// 留出 250ms 时钟抖动余量，避免同毫秒并发落盘漏记。
		since = since.UTC().Add(-250 * time.Millisecond)
	}
	if !until.IsZero() {
		until = until.UTC().Add(500 * time.Millisecond)
	}
	wsNorm := normalizePathHint(workspaceHint)
	cpNorm := strings.TrimSpace(checkpointKey)

	l.mu.Lock()
	snapshot := append([]ActionChange(nil), l.changes...)
	l.mu.Unlock()

	out := make([]ActionChange, 0, 8)
	for _, item := range snapshot {
		if !since.IsZero() && item.Time.Before(since) {
			continue
		}
		if !until.IsZero() && item.Time.After(until) {
			continue
		}
		if !matchesWorkspaceOrCheckpoint(item, wsNorm, cpNorm) {
			continue
		}
		cp := item
		if len(item.Files) > 0 {
			cp.Files = append([]string(nil), item.Files...)
		}
		if item.ExitCode != nil {
			v := *item.ExitCode
			cp.ExitCode = &v
		}
		out = append(out, cp)
	}
	return out
}

func normalizePathHint(p string) string {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	p = strings.TrimRight(p, "/")
	return strings.ToLower(p)
}

func matchesWorkspaceOrCheckpoint(item ActionChange, wsNorm, cpNorm string) bool {
	if item.Tool == "checkpoint" && cpNorm != "" {
		return strings.EqualFold(item.CheckpointKey, cpNorm)
	}
	if wsNorm == "" {
		return true
	}
	if wd := normalizePathHint(item.Workdir); wd != "" && (strings.Contains(wd, wsNorm) || strings.Contains(wsNorm, wd)) {
		return true
	}
	for _, f := range item.Files {
		fn := normalizePathHint(f)
		if fn != "" && strings.Contains(fn, wsNorm) {
			return true
		}
	}
	if cmd := normalizePathHint(item.Command); cmd != "" && strings.Contains(cmd, wsNorm) {
		return true
	}
	return false
}

func clipUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	for maxBytes > 0 && !utf8.RuneStart(s[maxBytes]) {
		maxBytes--
	}
	return s[:maxBytes] + "…"
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
