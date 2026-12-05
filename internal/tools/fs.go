package tools

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"omni-mcp/internal/mcp"
)

const defaultAutoReadBytes = 32_000

// ---------- read ----------

type readTool struct {
	d   *Deps
	sem chan struct{}
}

type readArgs struct {
	Target string `json:"target"`
	Path   string `json:"path"`
	// Paths 支持一轮批量合并读取多个小文件（最多 10 个），减少网页端多轮工具往返。
	Paths  []string `json:"paths"`
	Offset int      `json:"offset"`
	Limit  int      `json:"limit"`
	// Ranges 支持一次读取同一文件的多个行号区间（如 ["10-35", "120-160"]），自动排序合并重叠段，省去多轮往返。
	Ranges []string `json:"ranges"`
	// HeadBytes 允许在超大文本文件超过 max_read_bytes 时仅拉取前 N 字节预览（兼容未开启 shell 的 Agent）。
	HeadBytes int  `json:"head_bytes"`
	Raw       bool `json:"raw"`
	// ImageURL 仅在服务端启用 tools.fs.image_url 时出现在 schema 里。
	ImageURL bool `json:"image_url"`
}

func (t *readTool) Definition() mcp.ToolDef {
	return t.DefinitionFor(mcp.Principal{})
}

func (t *readTool) DefinitionFor(p mcp.Principal) mcp.ToolDef {
	fs := t.d.Cfg.Tools.FS
	remoteDoc := ""
	if t.d.fleetEnabled() {
		remoteDoc = "远端图片同样直接返回。"
	}
	props := map[string]any{
		"path":       strProp("单个文件路径（与 paths 二选一）"),
		"paths":      arrProp("批量读取多个文本文件路径（最多 10 个，共享 48 KB 预算，省去多轮往返）", map[string]any{"type": "string"}),
		"offset":     intProp("起始行号（从 1 开始）", 1, 0),
		"limit":      intProp("读取行数上限", 1, 0),
		"ranges":     arrProp("合并读取多段行区间，如 [\"10-35\",\"120-160\"]", map[string]any{"type": "string"}),
		"head_bytes": intProp("仅预览文件前 N 字节（适合超大文件）", 1, fs.MaxReadBytes),
		"raw":        boolProp("不输出行号"),
	}
	urlDoc := ""
	if t.d.Media != nil {
		ttl, kind := humanTTL(t.d.Media.TTL()), linkKind(t.d.Cfg.Server.BaseURL)
		urlDoc = fmt.Sprintf("\n- 若当前客户端无法直接展示 MCP 图片块（看不到图片画面），可传 image_url=true："+
			"改为返回 %s内有效的 %s 临时下载链接（不再返回图像块），把它下载到本地后用本地看图能力查看。", ttl, kind)
		props["image_url"] = boolProp(fmt.Sprintf("仅对图片生效，默认 false（直接返回图像块）。"+
			"若当前客户端无法直接展示 MCP 图片块，传 true 改为返回 %s内有效的 %s 临时下载链接，"+
			"下载到本地后用本地文件/图片查看工具打开。", ttl, kind))
	}
	return mcp.ToolDef{
		Name:  "read",
		Title: "读取文件",
		Description: fmt.Sprintf(`读取文本文件（默认带行号，默认最多 %d 行 / 32 KB 自动分页）或图片（超 %dpx / %s 自动缩放转 JPEG）。%s%s
- 读同文件多处传 ranges 合并读取，读多个小文件传 paths 一次批量读取；大文件用 offset/limit 或 head_bytes 分段读。`,
			fs.DefaultLines, fs.ImageMaxEdge, humanBytes(int64(fs.MaxImageBytes)), remoteDoc, urlDoc),
		InputSchema: t.d.schemaWithTargetFor(p, props),
		Annotations: &mcp.ToolAnnotations{
			ReadOnlyHint:    mcp.Ptr(true),
			IdempotentHint:  mcp.Ptr(true),
			DestructiveHint: mcp.Ptr(false),
		},
	}
}

func (t *readTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a readArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	if a.ImageURL && t.d.Media == nil {
		return mcp.ToolError("服务端未启用临时图片链接（tools.fs.image_url.enabled），不支持 image_url=true；" +
			"去掉该参数即可按原生图像块读取图片"), nil
	}
	parsedRanges, err := parseLineRanges(a.Ranges)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	target, err := t.d.resolveTargetFor(cc.Principal, a.Target)
	if err != nil {
		return mcp.ToolError("%s", err.Error()), nil
	}
	if len(a.Paths) > 0 && strings.TrimSpace(a.Path) == "" {
		return t.readBatch(cc, target, a.Paths, a.Raw)
	}
	if strings.TrimSpace(a.Path) == "" {
		return mcp.ToolError("path 不能为空（读取单个文件传 path，批量读取多个文件传 paths）"), nil
	}
	fsys, guard := t.d.fsFor(target)
	abs, err := resolveReadPath(t.d, target, guard, a.Path)
	if err != nil {
		t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "read", auditTarget(target), "denied", "path-deny", a.Path, "", err.Error())
		return mcp.ToolError("%s", err.Error()), nil
	}
	st, err := fsys.Stat(cc.Ctx, abs)
	if err != nil {
		if isConnectError(err) {
			return mcp.ToolError("%s", targetError(target.name, err)), nil
		}
		return mcp.ToolError("%s无法访问 %s：%v", label(target), abs, err), nil
	}
	if st.IsDir {
		return mcp.ToolError("%s%s 是目录，请用 list_dir", label(target), abs), nil
	}
	fs := t.d.Cfg.Tools.FS
	head, headErr := fsys.ReadHead(cc.Ctx, abs, 512)
	mime, isImg := sniffImageMime(head)
	if headErr != nil {
		if isConnectError(headErr) {
			return mcp.ToolError("%s", targetError(target.name, headErr)), nil
		}
		isImg = false
	}
	if isImg {
		// 图片走单独的原始大小上限：几 MB 的截图要先能读进来，才有机会压缩。
		if st.Size > int64(fs.MaxImageSourceBytes) {
			return mcp.ToolError("%s图片 %s 有 %s，超过原始大小上限 %s；请先用 shell 里的图像工具缩小后再读",
				label(target), abs, humanBytes(st.Size), humanBytes(int64(fs.MaxImageSourceBytes))), nil
		}
	} else if st.Size > int64(fs.MaxReadBytes) && a.HeadBytes <= 0 {
		previewBytes := fs.MaxReadBytes
		if previewBytes > 256<<10 {
			previewBytes = 256 << 10
		}
		return mcp.ToolError("%s文件 %s 有 %s，超过单次读取上限 %s；可传 head_bytes=%d 安全预览文件前段，"+
			"或先用 search 定位关键词行号（开启命令执行时也可用 shell 的 sed -n / tail 按需查看）",
			label(target), abs, humanBytes(st.Size), humanBytes(int64(fs.MaxReadBytes)), previewBytes), nil
	}
	var data []byte
	partialBytes := 0
	if !isImg && a.HeadBytes > 0 {
		hb := a.HeadBytes
		if hb > fs.MaxReadBytes {
			hb = fs.MaxReadBytes
		}
		data, err = fsys.ReadHead(cc.Ctx, abs, hb)
		if err == nil && int64(len(data)) < st.Size {
			data = trimIncompleteUTF8Tail(data)
			partialBytes = len(data)
		}
	} else {
		data, err = fsys.ReadFile(cc.Ctx, abs)
	}
	if err != nil {
		if isConnectError(err) {
			return mcp.ToolError("%s", targetError(target.name, err)), nil
		}
		return mcp.ToolError("%s读取 %s 失败：%v", label(target), abs, err), nil
	}

	if isImg {
		return t.readImage(cc, label(target), abs, mime, data, auditTarget(target), a.ImageURL), nil
	}
	if isBinary(data) {
		return mcp.ToolError("%s%s 看起来是二进制文件（%s）。如需查看请用 shell：file %s / xxd %s | head",
			label(target), abs, humanBytes(st.Size), abs, abs), nil
	}

	if len(parsedRanges) > 0 {
		text, meta := formatLineRanges(string(data), parsedRanges, fs.MaxLineChars, a.Raw)
		meta["path"] = abs
		meta["size_bytes"] = st.Size
		if partialBytes > 0 {
			meta["partial_head_bytes"] = partialBytes
		}
		if target.labeled {
			meta["target"] = target.name
		}
		var header strings.Builder
		fmt.Fprintf(&header, "%s%s（%s，共 %d 行，已合并读取 %d 个区间）",
			label(target), abs, humanBytes(st.Size), meta["total_lines"], meta["range_count"])
		if partialBytes > 0 {
			fmt.Fprintf(&header, "\n⚠️ 当前仅加载文件前 %s 预览范围", humanBytes(int64(partialBytes)))
		}
		return mcp.Text(header.String() + "\n\n" + text).WithStructured(meta), nil
	}

	offset := a.Offset
	if offset <= 0 {
		offset = 1
	}
	limit := a.Limit
	byteBudget := 0
	if limit <= 0 {
		limit = fs.DefaultLines
		byteBudget = defaultAutoReadBytes
	}

	text, meta := formatLinesWithBudget(string(data), offset, limit, fs.MaxLineChars, a.Raw, byteBudget)
	meta["path"] = abs
	meta["size_bytes"] = st.Size
	if target.labeled {
		meta["target"] = target.name
	}

	var header strings.Builder
	fmt.Fprintf(&header, "%s%s（%s，共 %d 行）", label(target), abs, humanBytes(st.Size), meta["total_lines"])
	if partialBytes > 0 {
		meta["partial_head_bytes"] = partialBytes
		fmt.Fprintf(&header, "\n⚠️ 当前仅加载文件前 %s（共 %s），深层内容请优先用 search 定位",
			humanBytes(int64(partialBytes)), humanBytes(st.Size))
	}
	if meta["truncated_lines"] == true {
		fmt.Fprintf(&header, "\n显示第 %v-%v 行；还有内容未显示，可继续传 offset=%v 或 ranges=[\"%v-%v\"] 分页读取",
			meta["start_line"], meta["end_line"], meta["next_offset"], meta["next_offset"], minInt(meta["total_lines"].(int), meta["next_offset"].(int)+limit-1))
	}
	if a.ImageURL {
		header.WriteString("\n注意：image_url 只对图片生效，本次已忽略")
	}
	return mcp.Text(header.String() + "\n\n" + text).WithStructured(meta), nil
}

// formatLines 按行切片并可选加行号。
func formatLines(content string, offset, limit, maxLineChars int, raw bool) (string, map[string]any) {
	return formatLinesWithBudget(content, offset, limit, maxLineChars, raw, 0)
}

// formatLinesWithBudget 按行切片并支持未显式指定 limit 时的单次字节预算自动分页。
func formatLinesWithBudget(content string, offset, limit, maxLineChars int, raw bool, maxBytes int) (string, map[string]any) {
	lines := strings.Split(content, "\n")
	// 末尾换行会产生一个空元素，不算作一行。
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}
	total := len(lines)
	start := offset - 1
	if start > total {
		start = total
	}
	end := start + limit
	if end > total {
		end = total
	}
	selected := lines[start:end]

	var sb strings.Builder
	renderedCount := 0
	for i, ln := range selected {
		if maxLineChars > 0 && len(ln) > maxLineChars {
			origLen := len(ln)
			ln = truncate(ln, maxLineChars) + fmt.Sprintf("[本行共 %d 字符，已截断]", origLen)
		}
		var formatted string
		if raw {
			formatted = ln
		} else {
			formatted = fmt.Sprintf("%6d\t%s", start+i+1, ln)
		}
		if maxBytes > 0 && renderedCount > 0 && sb.Len()+len(formatted)+1 > maxBytes {
			break
		}
		sb.WriteString(formatted)
		sb.WriteString("\n")
		renderedCount++
	}
	actualEnd := start + renderedCount
	meta := map[string]any{
		"total_lines":     total,
		"start_line":      start + 1,
		"end_line":        actualEnd,
		"truncated_lines": actualEnd < total,
		"next_offset":     actualEnd + 1,
	}
	if total == 0 {
		return "(空文件)", meta
	}
	return strings.TrimRight(sb.String(), "\n"), meta
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

type lineRange struct {
	Start int
	End   int
}

// parseLineRanges 解析并合并形如 ["10-35", "28-50", "120"] 的 1-based 行号区间。
func parseLineRanges(specs []string) ([]lineRange, error) {
	if len(specs) == 0 {
		return nil, nil
	}
	if len(specs) > 32 {
		return nil, fmt.Errorf("ranges 最多支持 32 个区间（收到 %d 个）", len(specs))
	}
	raw := make([]lineRange, 0, len(specs))
	for _, s := range specs {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		var start, end int
		if before, after, ok := strings.Cut(s, "-"); ok {
			a, err1 := strconv.Atoi(strings.TrimSpace(before))
			b, err2 := strconv.Atoi(strings.TrimSpace(after))
			if err1 != nil || err2 != nil || a < 1 || b < a {
				return nil, fmt.Errorf("非法的行号区间 %q；格式应为 \"起始行-结束行\"（从 1 开始且结束行 >= 起始行），如 \"10-35\"", s)
			}
			start, end = a, b
		} else {
			n, err := strconv.Atoi(s)
			if err != nil || n < 1 {
				return nil, fmt.Errorf("非法的行号区间 %q；格式应为 \"10-35\" 或单行号 \"42\"", s)
			}
			start, end = n, n
		}
		raw = append(raw, lineRange{Start: start, End: end})
	}
	if len(raw) == 0 {
		return nil, nil
	}
	slices.SortFunc(raw, func(a, b lineRange) int {
		if a.Start != b.Start {
			return a.Start - b.Start
		}
		return a.End - b.End
	})
	// 自动合并重叠或相邻区间，减少重复行传输。
	var merged []lineRange
	for i := 0; i < len(raw); i++ {
		r := raw[i]
		if len(merged) == 0 || r.Start > merged[len(merged)-1].End+1 {
			merged = append(merged, r)
		} else if r.End > merged[len(merged)-1].End {
			merged[len(merged)-1].End = r.End
		}
	}
	return merged, nil
}

func formatLineRanges(content string, ranges []lineRange, maxLineChars int, raw bool) (string, map[string]any) {
	lines := strings.Split(content, "\n")
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}
	total := len(lines)
	if total == 0 {
		return "(空文件)", map[string]any{"total_lines": 0, "range_count": 0}
	}
	var sb strings.Builder
	renderedRanges := make([]map[string]int, 0, len(ranges))
	for idx, r := range ranges {
		if idx > 0 {
			sb.WriteString("\n\n")
		}
		if r.Start > total {
			fmt.Fprintf(&sb, "--- 第 %d-%d 行（超出文件末尾，文件共 %d 行） ---", r.Start, r.End, total)
			continue
		}
		end := r.End
		if end > total {
			end = total
		}
		fmt.Fprintf(&sb, "--- 第 %d-%d 行 ---\n", r.Start, end)
		for lineNo := r.Start; lineNo <= end; lineNo++ {
			ln := lines[lineNo-1]
			if maxLineChars > 0 && len(ln) > maxLineChars {
				origLen := len(ln)
				ln = truncate(ln, maxLineChars) + fmt.Sprintf("[本行共 %d 字符，已截断]", origLen)
			}
			if raw {
				sb.WriteString(ln)
			} else {
				fmt.Fprintf(&sb, "%6d\t%s", lineNo, ln)
			}
			if lineNo < end {
				sb.WriteString("\n")
			}
		}
		renderedRanges = append(renderedRanges, map[string]int{"start_line": r.Start, "end_line": end})
	}
	return sb.String(), map[string]any{
		"total_lines": total,
		"range_count": len(renderedRanges),
		"ranges":      renderedRanges,
	}
}

func trimIncompleteUTF8Tail(b []byte) []byte {
	for i := len(b) - 1; i >= 0 && i >= len(b)-utf8.UTFMax; i-- {
		if !utf8.RuneStart(b[i]) {
			continue
		}
		if utf8.FullRune(b[i:]) {
			return b
		}
		return b[:i]
	}
	return b
}

func (t *readTool) readBatch(cc *mcp.CallContext, target targetInfo, paths []string, rawMode bool) (*mcp.CallToolResult, error) {
	cleaned := cleanStringSlice(paths)
	if len(cleaned) == 0 {
		return mcp.ToolError("paths 不能为空"), nil
	}
	if len(cleaned) > 10 {
		return mcp.ToolError("paths 单次最多批量读取 10 个文件（收到 %d 个）", len(cleaned)), nil
	}
	const batchTotalBudget = 48_000
	fs := t.d.Cfg.Tools.FS
	fsys, guard := t.d.fsFor(target)

	var sb strings.Builder
	fmt.Fprintf(&sb, "%s批量读取 %d 个文件：\n", label(target), len(cleaned))
	filesMeta := make([]map[string]any, 0, len(cleaned))
	usedBytes := 0

	for _, p := range cleaned {
		abs, err := resolveReadPath(t.d, target, guard, p)
		if err != nil {
			fmt.Fprintf(&sb, "\n=== %s ===\n⚠️ 路径拒绝：%v\n", p, err)
			filesMeta = append(filesMeta, map[string]any{"path": p, "error": err.Error()})
			continue
		}
		st, err := fsys.Stat(cc.Ctx, abs)
		if err != nil || st.IsDir {
			fmt.Fprintf(&sb, "\n=== %s ===\n⚠️ 无法作为普通文件读取\n", abs)
			filesMeta = append(filesMeta, map[string]any{"path": abs, "error": "unavailable or directory"})
			continue
		}
		perFileCap := batchTotalBudget - usedBytes
		if perFileCap < 2048 {
			fmt.Fprintf(&sb, "\n=== %s ===\n⚠️ 已达本轮 48 KB 批量上下文预算，请单独调用 read(path=%q) 查看\n", abs, abs)
			filesMeta = append(filesMeta, map[string]any{"path": abs, "skipped_by_budget": true})
			continue
		}
		var data []byte
		partial := false
		if st.Size > int64(perFileCap) {
			data, err = fsys.ReadHead(cc.Ctx, abs, perFileCap)
			if err == nil {
				data = trimIncompleteUTF8Tail(data)
				partial = true
			}
		} else {
			data, err = fsys.ReadFile(cc.Ctx, abs)
		}
		if err != nil || isBinary(data) {
			fmt.Fprintf(&sb, "\n=== %s ===\n⚠️ 读取失败或为二进制/图片文件（图片请用单文件 read）\n", abs)
			continue
		}
		body, meta := formatLinesWithBudget(string(data), 1, fs.DefaultLines, fs.MaxLineChars, rawMode, perFileCap)
		usedBytes += len(body)
		fmt.Fprintf(&sb, "\n=== %s（%s，显示第 %v-%v 行） ===\n%s\n", abs, humanBytes(st.Size), meta["start_line"], meta["end_line"], body)
		if partial || meta["truncated_lines"] == true {
			fmt.Fprintf(&sb, "…（未完，续读请传 path=%q, offset=%v）\n", abs, meta["next_offset"])
		}
		filesMeta = append(filesMeta, map[string]any{"path": abs, "size_bytes": st.Size, "end_line": meta["end_line"]})
	}
	resMeta := map[string]any{"files": filesMeta, "count": len(filesMeta)}
	if target.labeled {
		resMeta["target"] = target.name
	}
	return mcp.Text(strings.TrimRight(sb.String(), "\n")).WithStructured(resMeta), nil
}

// isBinary 用"含 NUL 字节或大量非法 UTF-8"来判断二进制。
func isBinary(data []byte) bool {
	probe := data
	if len(probe) > 8192 {
		probe = probe[:8192]
	}
	if bytes.IndexByte(probe, 0) >= 0 {
		return true
	}
	invalid := 0
	for i := 0; i < len(probe); {
		r, size := utf8.DecodeRune(probe[i:])
		if r == utf8.RuneError && size <= 1 {
			invalid++
		}
		i += size
	}
	return len(probe) > 0 && invalid*100/len(probe) > 5
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	v := float64(n)
	for _, u := range units {
		v /= unit
		if v < unit {
			return fmt.Sprintf("%.1f %s", v, u)
		}
	}
	return fmt.Sprintf("%.1f PB", v/unit)
}

// ---------- write ----------

type writeTool struct{ d *Deps }

type writeArgs struct {
	Path       string `json:"path"`
	Content    string `json:"content"`
	Append     bool   `json:"append"`
	CreateDirs *bool  `json:"create_dirs"`
	Mode       string `json:"mode"`
}

func (t *writeTool) Definition() mcp.ToolDef {
	return mcp.ToolDef{
		Name:  "write",
		Title: "写入文件",
		Description: `把内容整体写入文件（不存在则创建，存在则覆盖）。

- 改动已有文件请优先用 apply_patch：它按上下文定位、只动该动的地方，不会把没读过的内容覆盖掉。
- write 适合新建文件、或明确要整体替换的场景。
- append=true 追加而不是覆盖。
- 写入采用"临时文件 + 原子替换"，中途失败不会留下半个文件。`,
		InputSchema: schema(map[string]any{
			"path":        strProp("目标文件路径"),
			"content":     strProp("要写入的完整内容"),
			"append":      boolProp("追加到文件末尾而不是覆盖"),
			"create_dirs": boolProp("父目录不存在时自动创建，默认 true"),
			"mode":        strProp("文件权限，八进制字符串如 \"0644\"；仅新建文件时生效"),
		}, "path", "content"),
		Annotations: &mcp.ToolAnnotations{DestructiveHint: mcp.Ptr(true)},
	}
}

func (t *writeTool) Call(cc *mcp.CallContext, raw json.RawMessage) (*mcp.CallToolResult, error) {
	var a writeArgs
	if err := decodeArgs(raw, &a); err != nil {
		return nil, mcp.Errorf(mcp.CodeInvalidParams, "%s", err.Error())
	}
	abs, err := t.d.Paths.CheckWrite(a.Path)
	if err != nil {
		t.d.Audit.PolicyTarget(cc.Principal, cc.SessionID, "write", "", "denied", "path-deny", a.Path, "", err.Error())
		return mcp.ToolError("%s", err.Error()), nil
	}
	if max := t.d.Cfg.Tools.FS.MaxWriteBytes; max > 0 && len(a.Content) > max {
		return mcp.ToolError("内容有 %s，超过单次写入上限 %s；请分批写或改用 shell",
			humanBytes(int64(len(a.Content))), humanBytes(int64(max))), nil
	}

	mode := os.FileMode(0o644)
	if a.Mode != "" {
		parsed, err := strconv.ParseUint(strings.TrimPrefix(a.Mode, "0o"), 8, 32)
		if err != nil {
			return mcp.ToolError("mode %q 不是合法的八进制权限，例如 \"0644\"", a.Mode), nil
		}
		mode = os.FileMode(parsed)
	}

	createDirs := a.CreateDirs == nil || *a.CreateDirs
	if createDirs {
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			return mcp.ToolError("创建父目录失败: %v", err), nil
		}
	}

	existed := false
	var oldSize int64
	if st, err := os.Stat(abs); err == nil {
		existed = true
		oldSize = st.Size()
		mode = st.Mode().Perm()
	}

	if a.Append {
		f, err := os.OpenFile(abs, os.O_APPEND|os.O_CREATE|os.O_WRONLY, mode)
		if err != nil {
			return mcp.ToolError("打开 %s 失败: %v", abs, err), nil
		}
		defer f.Close()
		if _, err := f.WriteString(a.Content); err != nil {
			return mcp.ToolError("追加写入失败: %v", err), nil
		}
	} else if err := atomicWrite(abs, []byte(a.Content), mode); err != nil {
		return mcp.ToolError("写入 %s 失败: %v", abs, err), nil
	}

	action := "创建"
	if existed {
		action = "覆盖"
		if a.Append {
			action = "追加"
		}
	}
	lines := strings.Count(a.Content, "\n")
	if len(a.Content) > 0 && !strings.HasSuffix(a.Content, "\n") {
		lines++
	}
	msg := fmt.Sprintf("已%s %s（%s，%d 行）", action, abs, humanBytes(int64(len(a.Content))), lines)
	if existed && !a.Append {
		msg += fmt.Sprintf("；原文件 %s 已被替换", humanBytes(oldSize))
	}
	return mcp.Text(msg).WithStructured(map[string]any{
		"path": abs, "bytes": len(a.Content), "lines": lines,
		"existed": existed, "old_size": oldSize, "append": a.Append,
	}), nil
}

// atomicWrite 先写同目录临时文件再 rename，避免写坏原文件。
func atomicWrite(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, mode); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
