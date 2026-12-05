package tools

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"omni-mcp/internal/mcp"
)

const (
	maxCheckpointBytes   = 16_000
	maxCheckpointsPerUsr = 100
)

var validCheckpointKeyRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

type checkpointTool struct{ d *Deps }

type checkpointArgs struct {
	Action    string   `json:"action"`
	Key       string   `json:"key"`
	Project   string   `json:"project"`
	Goal      string   `json:"goal"`
	Done      string   `json:"done"`
	Decisions string   `json:"decisions"`
	NextSteps string   `json:"next_steps"`
	Files     []string `json:"files"`
	Summary   string   `json:"summary"`
}

type checkpointRecord struct {
	Key       string   `json:"key"`
	Project   string   `json:"project,omitempty"`
	Goal      string   `json:"goal,omitempty"`
	Done      string   `json:"done,omitempty"`
	Decisions string   `json:"decisions,omitempty"`
	NextSteps string   `json:"next_steps,omitempty"`
	Files     []string `json:"files,omitempty"`
	Summary   string   `json:"summary,omitempty"`
	Markdown  string   `json:"markdown"`
	UpdatedAt string   `json:"updated_at"`
	UpdatedMS int64    `json:"updated_ms"`
}

func (t *checkpointTool) Definition() mcp.ToolDef {
	return mcp.ToolDef{
		Name:  "checkpoint",
		Title: "任务进度检查点与跨会话交接",
		Description: `保存或恢复结构化任务检查点（用于长对话压缩重开、网页账号额度耗尽换号接力或跨客户端无缝续做）。

- action="save"：保存当前进度检查点（默认 key="latest"，严格限制 16 KB 上下文预算：只写结论、关键路径、避坑决定与下一步，禁止粘贴大段源码或原始日志）。
- action="load"：读取检查点恢复上下文（省略 key 时自动加载最近更新的一份）。
- action="list" / "delete"：列出或删除已保存的检查点。`,
		InputSchema: schema(map[string]any{
			"action":     enumProp("操作：save | load | list | delete", "save", "load", "list", "delete"),
			"key":        strProp("检查点标识（字母数字与 ._-，如 omni-refactor；save 默认 latest，load 留空取最新）"),
			"project":    strProp("关联机器与项目目录（如 local:/home/user/app 或 office-pc:D:\\Projects\\App）"),
			"goal":       strProp("当前任务核心目标与用户约束（save 时建议填写）"),
			"done":       strProp("已完成事项与测试验证结论"),
			"decisions":  strProp("关键设计决定、已排除的错误方案与注意事项"),
			"next_steps": strProp("未完成事项与接手后的第一步行动"),
			"files":      arrProp("关键文件路径列表", map[string]any{"type": "string"}),
			"summary":    strProp("补充说明或自由格式精简交接摘要"),
		}, "action"),
		Annotations: &mcp.ToolAnnotations{
			Title:           "任务检查点与交接",
			DestructiveHint: mcp.Ptr(false),
			IdempotentHint:  mcp.Ptr(true),
		},
	}
}

func (t *checkpointTool) userDir(p mcp.Principal) (string, error) {
	base := strings.TrimSpace(t.d.Cfg.Server.DataDir)
	if base == "" {
		base = os.TempDir()
	}
	sub := strings.TrimSpace(p.Subject)
	if sub == "" {
		sub = "default"
	}
	sum := sha256.Sum256([]byte(sub))
	bucket := hex.EncodeToString(sum[:12])
	dir := filepath.Join(base, "checkpoints", bucket)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("初始化检查点目录失败: %w", err)
	}
	return dir, nil
}

func (t *checkpointTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a checkpointArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	dir, err := t.userDir(cc.Principal)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}

	switch strings.ToLower(strings.TrimSpace(a.Action)) {
	case "save":
		return t.save(dir, a)
	case "load":
		return t.load(dir, a.Key)
	case "list":
		return t.list(dir)
	case "delete":
		return t.delete(dir, a.Key)
	default:
		return mcp.ToolError("不支持的 action %q；可选 save、load、list、delete", a.Action), nil
	}
}

func normalizeCheckpointKey(raw string, defaultKey string) (string, error) {
	k := strings.TrimSpace(raw)
	if k == "" {
		k = defaultKey
	}
	if k == "" {
		return "", nil
	}
	if !validCheckpointKeyRE.MatchString(k) {
		return "", fmt.Errorf("非法的 key %q（仅允许字母、数字及 ._-，长度 1-64）", raw)
	}
	return k, nil
}

func (t *checkpointTool) save(dir string, a checkpointArgs) (*mcp.CallToolResult, error) {
	key, err := normalizeCheckpointKey(a.Key, "latest")
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	md := renderCheckpointMarkdown(key, a)
	if strings.TrimSpace(a.Goal) == "" && strings.TrimSpace(a.Done) == "" &&
		strings.TrimSpace(a.NextSteps) == "" && strings.TrimSpace(a.Summary) == "" {
		return mcp.ToolError("save 至少需要填写 goal、done、next_steps 或 summary 之一"), nil
	}
	if len(md) > maxCheckpointBytes {
		return mcp.ToolError(
			"检查点内容有 %d 字节，超过 %d 字节上下文省流预算；请精简为结论、文件路径、关键报错与下一步待办，不要粘贴完整源码或长日志后重试",
			len(md), maxCheckpointBytes,
		), nil
	}

	now := time.Now().UTC()
	rec := checkpointRecord{
		Key:       key,
		Project:   strings.TrimSpace(a.Project),
		Goal:      strings.TrimSpace(a.Goal),
		Done:      strings.TrimSpace(a.Done),
		Decisions: strings.TrimSpace(a.Decisions),
		NextSteps: strings.TrimSpace(a.NextSteps),
		Files:     cleanStringSlice(a.Files),
		Summary:   strings.TrimSpace(a.Summary),
		Markdown:  md,
		UpdatedAt: now.Format(time.RFC3339),
		UpdatedMS: now.UnixMilli(),
	}
	payload, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return mcp.ToolError("序列化检查点失败: %v", err), nil
	}
	dst := filepath.Join(dir, key+".json")
	if err := atomicWrite(dst, payload, 0o600); err != nil {
		return mcp.ToolError("保存检查点失败: %v", err), nil
	}
	t.evictOldestIfNeeded(dir)

	msg := fmt.Sprintf("✓ 已保存检查点 %q（%d 字节，更新时间 %s）。\n新开对话或切换账号后，直接调用 checkpoint(action=\"load\", key=%q) 即可无损承接进度。",
		key, len(md), rec.UpdatedAt, key)
	return mcp.Text(msg).WithStructured(map[string]any{
		"key":        key,
		"bytes":      len(md),
		"updated_at": rec.UpdatedAt,
	}), nil
}

func (t *checkpointTool) load(dir, rawKey string) (*mcp.CallToolResult, error) {
	key, err := normalizeCheckpointKey(rawKey, "")
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	var rec checkpointRecord
	if key == "" {
		records, err := readAllCheckpoints(dir)
		if err != nil {
			return mcp.ToolError("%s", err.Error()), nil
		}
		if len(records) == 0 {
			return mcp.ToolError("当前没有任何已保存的检查点；可先用 checkpoint(action=\"save\", ...) 保存进度"), nil
		}
		rec = records[0]
	} else {
		data, err := os.ReadFile(filepath.Join(dir, key+".json"))
		if errors.Is(err, os.ErrNotExist) {
			return mcp.ToolError("找不到检查点 %q；可用 checkpoint(action=\"list\") 查看可用项", key), nil
		}
		if err != nil {
			return mcp.ToolError("读取检查点失败: %v", err), nil
		}
		if err := json.Unmarshal(data, &rec); err != nil {
			return mcp.ToolError("解析检查点 %q 失败: %v", key, err), nil
		}
	}
	return mcp.Text(rec.Markdown).WithStructured(map[string]any{
		"key":        rec.Key,
		"project":    rec.Project,
		"goal":       rec.Goal,
		"updated_at": rec.UpdatedAt,
		"files":      rec.Files,
	}), nil
}

func (t *checkpointTool) list(dir string) (*mcp.CallToolResult, error) {
	records, err := readAllCheckpoints(dir)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	if len(records) == 0 {
		return mcp.Text("当前没有已保存的检查点。").WithStructured(map[string]any{"checkpoints": []any{}, "count": 0}), nil
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "共 %d 个任务检查点（按更新时间从新到旧）：\n", len(records))
	items := make([]map[string]any, 0, len(records))
	for _, r := range records {
		headline := r.Goal
		if headline == "" {
			headline = firstLineStr(r.Summary)
		}
		proj := ""
		if r.Project != "" {
			proj = " · " + r.Project
		}
		fmt.Fprintf(&sb, "\n· %s%s（%d B · %s）", r.Key, proj, len(r.Markdown), r.UpdatedAt)
		if headline != "" {
			fmt.Fprintf(&sb, "\n  目标：%s", truncate(headline, 120))
		}
		items = append(items, map[string]any{
			"key":        r.Key,
			"project":    r.Project,
			"goal":       r.Goal,
			"bytes":      len(r.Markdown),
			"updated_at": r.UpdatedAt,
		})
	}
	return mcp.Text(sb.String()).WithStructured(map[string]any{"checkpoints": items, "count": len(items)}), nil
}

func (t *checkpointTool) delete(dir, rawKey string) (*mcp.CallToolResult, error) {
	key, err := normalizeCheckpointKey(rawKey, "")
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	if key == "" {
		return mcp.ToolError("delete 必须指定 key"), nil
	}
	target := filepath.Join(dir, key+".json")
	if err := os.Remove(target); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return mcp.ToolError("检查点 %q 不存在", key), nil
		}
		return mcp.ToolError("删除检查点失败: %v", err), nil
	}
	return mcp.Textf("已删除检查点 %q。", key).WithStructured(map[string]any{"deleted": key}), nil
}

func (t *checkpointTool) evictOldestIfNeeded(dir string) {
	records, err := readAllCheckpoints(dir)
	if err != nil || len(records) <= maxCheckpointsPerUsr {
		return
	}
	for _, old := range records[maxCheckpointsPerUsr:] {
		_ = os.Remove(filepath.Join(dir, old.Key+".json"))
	}
}

func readAllCheckpoints(dir string) ([]checkpointRecord, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("读取检查点列表失败: %v", err)
	}
	var out []checkpointRecord
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		var rec checkpointRecord
		if err := json.Unmarshal(data, &rec); err != nil || rec.Key == "" {
			continue
		}
		out = append(out, rec)
	}
	slices.SortFunc(out, func(a, b checkpointRecord) int {
		if a.UpdatedMS != b.UpdatedMS {
			if b.UpdatedMS > a.UpdatedMS {
				return 1
			}
			return -1
		}
		return strings.Compare(a.Key, b.Key)
	})
	return out, nil
}

func renderCheckpointMarkdown(key string, a checkpointArgs) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "# 任务交接检查点：%s\n", key)
	if p := strings.TrimSpace(a.Project); p != "" {
		fmt.Fprintf(&sb, "- **项目 / 节点**：%s\n", p)
	}
	fmt.Fprintf(&sb, "- **保存时间**：%s\n", time.Now().UTC().Format(time.RFC3339))

	writeSec := func(title, body string) {
		body = strings.TrimSpace(body)
		if body == "" {
			return
		}
		fmt.Fprintf(&sb, "\n## %s\n%s\n", title, body)
	}
	writeSec("当前目标与用户约束", a.Goal)
	writeSec("已完成事项与验证结果", a.Done)
	writeSec("关键决定与已排除方案", a.Decisions)
	if files := cleanStringSlice(a.Files); len(files) > 0 {
		sb.WriteString("\n## 关联文件\n")
		for _, f := range files {
			fmt.Fprintf(&sb, "- `%s`\n", f)
		}
	}
	writeSec("未完成事项与下一步", a.NextSteps)
	writeSec("补充说明", a.Summary)
	return strings.TrimSpace(sb.String()) + "\n"
}

func cleanStringSlice(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func firstLineStr(s string) string {
	s = strings.TrimSpace(s)
	if idx := strings.IndexByte(s, '\n'); idx >= 0 {
		return strings.TrimSpace(s[:idx])
	}
	return s
}
