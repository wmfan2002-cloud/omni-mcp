package tools

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"omni-mcp/internal/idgen"
)

const (
	CompactAuto       = "auto"
	CompactAggressive = "aggressive"
	CompactNone       = "none"

	defaultAutoBudgetBytes       = 48_000
	defaultAggressiveBudgetBytes = 16_000
)

// CompactOptions 控制终端输出的智能降噪与头尾预算截断。
type CompactOptions struct {
	Mode           string // auto（默认）| aggressive | none
	MaxOutputChars int    // 单次返回给模型的最大字节预算；<=0 时按 Mode 取默认值
}

// CompactStats 记录一次输出精简前后的统计数据。
type CompactStats struct {
	Mode          string `json:"mode"`
	RawBytes      int    `json:"raw_bytes"`
	ReturnedBytes int    `json:"returned_bytes"`
	SavedBytes    int    `json:"saved_bytes"`
	SavedPercent  int    `json:"saved_percent"`
	FoldedLines   int    `json:"folded_lines"`
	BudgetTrimmed bool   `json:"budget_trimmed"`
	Compacted     bool   `json:"compacted"`
}

var (
	// 匹配常见 ANSI CSI / OSC / 单字符转义控制序列。
	ansiEscapeRE = regexp.MustCompile(`\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][AB012]|[=>c78MDEH])`)

	// 高价值信号行：报错、告警、断言、堆栈、编译器行列定位，任何模式下都绝不折叠。
	highSignalLineRE = regexp.MustCompile(
		`(?i)(?:\b(?:error|err|warn|warning|fail|failed|failure|fatal|panic|exception|traceback|assert|assertion|denied|invalid|undefined|unresolved|mismatch|conflict|timeout|timed out)\b|` +
			`^\s*(?:FAIL|ERROR|WARN|PANIC)\b|` +
			`^---\s*FAIL:|` +
			`^Caused by:|` +
			`\S+:\d+:\d+:)`,
	)

	// 构建、单测与包管理器的高频低信息量通过/进度行（借鉴 RTK 降噪规则）。
	lowSignalBoilerplateRE = regexp.MustCompile(
		`^(?:` +
			`\s*=== (?:RUN|PAUSE|CONT)\s+\S+.*|` +
			`\s*---\s*PASS:\s+\S+.*|` +
			`(?:ok|\?)\s+\S+\s+(?:\[[^\]]+\]|\d+(?:\.\d+)?s\b).*|` +
			`\s*(?:PASS|✓|✔)\s+\S+.*|` +
			`\s*(?:Compiling|Downloading|Downloaded|Fetching|Installing|Unpacking|Preparing|Resolving|Linking)\s+\S+.*|` +
			`\s*npm\s+(?:http|timing|silly|verb|info)\b.*|` +
			`\s*(?:Progress|Receiving objects|Resolving deltas|Counting objects):\s+\d+%.*` +
			`)$`,
	)
)

func normalizeCompactMode(mode string) (string, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" {
		return CompactAuto, nil
	}
	switch m {
	case CompactAuto, CompactAggressive, CompactNone:
		return m, nil
	default:
		return "", fmt.Errorf("不支持的 compact 模式 %q；可选 auto、aggressive、none", mode)
	}
}

// compactTerminalOutput 对终端输出执行无损控制符清洗、重复行折叠、测试/构建刷屏降噪与 1/3 头 + 2/3 尾预算裁剪。
func compactTerminalOutput(raw string, opts CompactOptions) (string, CompactStats) {
	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" {
		mode = CompactAuto
	}
	rawBytes := len(raw)
	stats := CompactStats{
		Mode:          mode,
		RawBytes:      rawBytes,
		ReturnedBytes: rawBytes,
	}
	if raw == "" || mode == CompactNone {
		if opts.MaxOutputChars > 0 && len(raw) > opts.MaxOutputChars {
			trimmed, didTrim := trimAsymmetricHeadTail(raw, opts.MaxOutputChars)
			stats.BudgetTrimmed = didTrim
			stats.Compacted = didTrim
			stats.ReturnedBytes = len(trimmed)
			if rawBytes > len(trimmed) {
				stats.SavedBytes = rawBytes - len(trimmed)
				stats.SavedPercent = stats.SavedBytes * 100 / rawBytes
			}
			return trimmed, stats
		}
		return raw, stats
	}

	// 1. 清洗回车覆盖进度条与 ANSI 颜色控制序列。
	cleaned := collapseCarriageReturns(raw)
	cleaned = ansiEscapeRE.ReplaceAllString(cleaned, "")

	// 2. 折叠连续完全重复行与多余连续空行。
	lines := strings.Split(cleaned, "\n")
	lines, dupFolded := foldDuplicateLines(lines)
	stats.FoldedLines += dupFolded

	// 3. 折叠长输出中的单测通过 / 下载编译进度噪音（保留全部报错、告警与汇总行）。
	minLinesForNoise := 60
	minNoiseRun := 6
	if mode == CompactAggressive {
		minLinesForNoise = 15
		minNoiseRun = 3
	}
	if len(lines) >= minLinesForNoise {
		var noiseFolded int
		lines, noiseFolded = foldBoilerplateRuns(lines, minNoiseRun)
		stats.FoldedLines += noiseFolded
	}

	out := strings.Join(lines, "\n")

	// 4. 非对称 1/3 头 + 2/3 尾上下文预算保护（保留开头启动信息和末尾更密集的报错与结论）。
	budget := opts.MaxOutputChars
	if budget <= 0 {
		if mode == CompactAggressive {
			budget = defaultAggressiveBudgetBytes
		} else {
			budget = defaultAutoBudgetBytes
		}
	}
	if budget > 0 && len(out) > budget {
		var didTrim bool
		out, didTrim = trimAsymmetricHeadTail(out, budget)
		stats.BudgetTrimmed = didTrim
	}

	stats.ReturnedBytes = len(out)
	if rawBytes > len(out) {
		stats.SavedBytes = rawBytes - len(out)
		stats.SavedPercent = stats.SavedBytes * 100 / rawBytes
	}
	stats.Compacted = stats.FoldedLines > 0 || stats.BudgetTrimmed || stats.SavedBytes >= 64
	return out, stats
}

// collapseCarriageReturns 模拟终端同行回车（\r）覆盖效果，保留每行最后一次刷新的文本，同时不破坏 \r\n。
func collapseCarriageReturns(s string) string {
	if !strings.Contains(s, "\r") {
		return s
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if !strings.Contains(s, "\r") {
		return s
	}
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		if !strings.Contains(line, "\r") {
			continue
		}
		parts := strings.Split(line, "\r")
		// 取最后一个非空分段；若末尾只有 \r（如行尾光标复位），保留前一段实际可见文本。
		chosen := ""
		for j := len(parts) - 1; j >= 0; j-- {
			if parts[j] != "" {
				chosen = parts[j]
				break
			}
		}
		lines[i] = chosen
	}
	return strings.Join(lines, "\n")
}

// foldDuplicateLines 折叠连续重复 3 次及以上的相同非空行，并将连续空行限制为最多 1 行。
func foldDuplicateLines(lines []string) ([]string, int) {
	if len(lines) < 3 {
		return lines, 0
	}
	out := make([]string, 0, len(lines))
	folded := 0
	blankRun := 0

	for i := 0; i < len(lines); {
		line := lines[i]
		if strings.TrimSpace(line) == "" {
			blankRun++
			if blankRun <= 1 {
				out = append(out, "")
			} else {
				folded++
			}
			i++
			continue
		}
		blankRun = 0

		j := i + 1
		for j < len(lines) && lines[j] == line {
			j++
		}
		count := j - i
		if count >= 3 {
			out = append(out, line)
			out = append(out, fmt.Sprintf("  …（上述相同内容重复 %d 行已折叠）…", count-1))
			folded += count - 1
		} else {
			for k := i; k < j; k++ {
				out = append(out, lines[k])
			}
		}
		i = j
	}
	return out, folded
}

// foldBoilerplateRuns 折叠连续大段低价值通过/进度行，完整保留所有高价值报错/告警与非模板行。
func foldBoilerplateRuns(lines []string, minRun int) ([]string, int) {
	isLowSignal := func(line string) bool {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			return false
		}
		if highSignalLineRE.MatchString(line) {
			return false
		}
		return lowSignalBoilerplateRE.MatchString(line)
	}

	out := make([]string, 0, len(lines))
	folded := 0
	for i := 0; i < len(lines); {
		if !isLowSignal(lines[i]) {
			out = append(out, lines[i])
			i++
			continue
		}
		j := i + 1
		for j < len(lines) && isLowSignal(lines[j]) {
			j++
		}
		runLen := j - i
		if runLen >= minRun && runLen > 3 {
			// 保留前 2 行与最后 1 行作为样本，折叠中间段。
			out = append(out, lines[i], lines[i+1])
			omitted := runLen - 3
			out = append(out, fmt.Sprintf("  …（已折叠 %d 行常规通过/进度输出；需看完整原文可传 compact=%q）…", omitted, CompactNone))
			out = append(out, lines[j-1])
			folded += omitted
		} else {
			out = append(out, lines[i:j]...)
		}
		i = j
	}
	return out, folded
}

// trimAsymmetricHeadTail 按 1/3 开头 + 2/3 结尾（对齐换行与 UTF-8 边界）裁剪超长文本。
func trimAsymmetricHeadTail(s string, budget int) (string, bool) {
	if budget <= 0 || len(s) <= budget {
		return s, false
	}
	headQuota := budget / 3
	if headQuota < 256 && budget >= 768 {
		headQuota = 256
	}
	tailQuota := budget - headQuota

	for headQuota > 0 && !utf8.RuneStart(s[headQuota]) {
		headQuota--
	}
	// 优先对齐到最近换行，避免把一行切成两半。
	if nl := strings.LastIndexByte(s[:headQuota], '\n'); nl >= headQuota/2 {
		headQuota = nl
	}

	tailStart := len(s) - tailQuota
	if tailStart < headQuota {
		tailStart = headQuota
	}
	for tailStart < len(s) && !utf8.RuneStart(s[tailStart]) {
		tailStart++
	}
	if nl := strings.IndexByte(s[tailStart:], '\n'); nl >= 0 && nl <= tailQuota/3 {
		tailStart += nl + 1
	}

	if tailStart <= headQuota {
		return s, false
	}
	omitted := tailStart - headQuota
	return fmt.Sprintf(
		"%s\n\n…（上下文省流：已保留前 %d 字节与后 %d 字节，中间省略 %d 字节；如需更多可调大 max_output_chars 或传 compact=%q）…\n\n%s",
		strings.TrimRight(s[:headQuota], "\n"),
		headQuota,
		len(s)-tailStart,
		omitted,
		CompactNone,
		strings.TrimLeft(s[tailStart:], "\n"),
	), true
}

func formatCompactNotice(st CompactStats) string {
	if !st.Compacted {
		return ""
	}
	var parts []string
	if st.FoldedLines > 0 {
		parts = append(parts, fmt.Sprintf("折叠 %d 行重复/常规进度输出", st.FoldedLines))
	}
	if st.BudgetTrimmed {
		parts = append(parts, "按 1/3 头 + 2/3 尾裁剪超长中间段")
	}
	if st.SavedPercent > 0 {
		parts = append(parts, fmt.Sprintf("省流 %d%%（%d → %d B）", st.SavedPercent, st.RawBytes, st.ReturnedBytes))
	}
	if len(parts) == 0 {
		return ""
	}
	return "✨ 输出已智能降噪：" + strings.Join(parts, "，")
}

const (
	maxSavedShellLogs = 64
	shellLogTTL       = 6 * time.Hour
)

// saveRawShellLog 在命令输出发生折叠或截断时将原始完整输出落盘，返回 log_id 与绝对路径。
func saveRawShellLog(dataDir, targetName, command, workdir string, exitCode int, stdout, stderr string) (string, string, error) {
	base := strings.TrimSpace(dataDir)
	if base == "" {
		base = os.TempDir()
	}
	dir := filepath.Join(base, "shell-logs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", "", err
	}
	logID := idgen.New("log")
	fullPath := filepath.Join(dir, logID+".log")

	var b strings.Builder
	fmt.Fprintf(&b, "# omni-mcp raw shell log (%s)\n# target: %s | exit_code: %d | workdir: %s | time: %s\n# command: %s\n\n",
		logID, targetName, exitCode, workdir, time.Now().UTC().Format(time.RFC3339), strings.ReplaceAll(command, "\n", " "))
	b.WriteString("--- stdout ---\n")
	b.WriteString(stdout)
	if !strings.HasSuffix(stdout, "\n") {
		b.WriteString("\n")
	}
	if strings.TrimSpace(stderr) != "" {
		b.WriteString("\n--- stderr ---\n")
		b.WriteString(stderr)
		if !strings.HasSuffix(stderr, "\n") {
			b.WriteString("\n")
		}
	}
	if err := atomicWrite(fullPath, []byte(b.String()), 0o600); err != nil {
		return "", "", err
	}
	pruneOldShellLogs(dir)
	return logID, fullPath, nil
}

func readSavedShellLog(dataDir, logID string) (string, string, error) {
	clean := strings.TrimSpace(logID)
	if !strings.HasPrefix(clean, "log_") || strings.ContainsAny(clean, `/\..`) {
		return "", "", fmt.Errorf("非法的日志 ID %q", logID)
	}
	base := strings.TrimSpace(dataDir)
	if base == "" {
		base = os.TempDir()
	}
	fullPath := filepath.Join(base, "shell-logs", clean+".log")
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return "", "", err
	}
	return string(raw), fullPath, nil
}

func pruneOldShellLogs(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type item struct {
		name  string
		mtime time.Time
	}
	cutoff := time.Now().Add(-shellLogTTL)
	var kept []item
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".log") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
			continue
		}
		kept = append(kept, item{name: e.Name(), mtime: info.ModTime()})
	}
	if len(kept) <= maxSavedShellLogs {
		return
	}
	slices.SortFunc(kept, func(a, b item) int {
		if a.mtime.Equal(b.mtime) {
			return strings.Compare(a.name, b.name)
		}
		if b.mtime.After(a.mtime) {
			return 1
		}
		return -1
	})
	for _, old := range kept[maxSavedShellLogs:] {
		_ = os.Remove(filepath.Join(dir, old.name))
	}
}
