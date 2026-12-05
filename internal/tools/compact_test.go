package tools

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestCompactStripsANSIAndProgressOverwrites(t *testing.T) {
	raw := "\x1b[32mDownloading\x1b[0m 10%\r\x1b[32mDownloading\x1b[0m 55%\r\x1b[32mDownloading\x1b[0m 100%\r\n\x1b[1;31mERROR: checksum mismatch\x1b[0m\r\n"
	out, stats := compactTerminalOutput(raw, CompactOptions{Mode: CompactAuto})
	if strings.Contains(out, "\x1b") {
		t.Fatalf("expected ANSI sequences stripped, got %q", out)
	}
	if strings.Contains(out, "10%") || strings.Contains(out, "55%") {
		t.Fatalf("expected carriage-return overwrites collapsed, got %q", out)
	}
	if !strings.Contains(out, "Downloading 100%") || !strings.Contains(out, "ERROR: checksum mismatch") {
		t.Fatalf("expected final frame and error preserved, got %q", out)
	}
	if !stats.Compacted {
		t.Fatalf("expected Compacted=true, got %+v", stats)
	}
}

func TestCompactFoldsTestPassBoilerplateWhileKeepingErrors(t *testing.T) {
	var b strings.Builder
	for i := 1; i <= 80; i++ {
		fmt.Fprintf(&b, "=== RUN   TestCase%03d\n--- PASS: TestCase%03d (0.01s)\n", i, i)
	}
	b.WriteString("=== RUN   TestBrokenAuth\n    auth_test.go:42:12: expected status 200, got 401\n--- FAIL: TestBrokenAuth (0.02s)\nFAIL\tomni-mcp/internal/auth\t0.85s\n")
	raw := b.String()

	out, stats := compactTerminalOutput(raw, CompactOptions{Mode: CompactAuto})
	if stats.FoldedLines < 100 {
		t.Fatalf("expected bulk PASS/RUN lines folded, got folded=%d\n%s", stats.FoldedLines, out)
	}
	if stats.SavedPercent < 50 {
		t.Fatalf("expected >=50%% token savings on noisy test run, got %d%%", stats.SavedPercent)
	}
	for _, mustKeep := range []string{
		"auth_test.go:42:12: expected status 200, got 401",
		"--- FAIL: TestBrokenAuth",
		"FAIL\tomni-mcp/internal/auth",
	} {
		if !strings.Contains(out, mustKeep) {
			t.Errorf("expected diagnostic line %q preserved in:\n%s", mustKeep, out)
		}
	}

	rawOut, rawStats := compactTerminalOutput(raw, CompactOptions{Mode: CompactNone})
	if rawOut != raw || rawStats.Compacted {
		t.Fatalf("compact=none must return untouched output")
	}
}

func TestCompactAsymmetricHeadTailPreservesUTF8AndTailBias(t *testing.T) {
	var b strings.Builder
	b.WriteString("HEADER_START: build started\n")
	for i := 0; i < 400; i++ {
		fmt.Fprintf(&b, "日志第 %04d 行：普通构建中间输出内容 —— 汉字边界检查\n", i)
	}
	b.WriteString("TAIL_SUMMARY: 1 error generated, exit 1\n")

	out, stats := compactTerminalOutput(b.String(), CompactOptions{
		Mode:           CompactAuto,
		MaxOutputChars: 1800,
	})
	if !utf8.ValidString(out) {
		t.Fatalf("output must remain valid UTF-8")
	}
	if !stats.BudgetTrimmed {
		t.Fatalf("expected BudgetTrimmed=true")
	}
	if !strings.Contains(out, "HEADER_START: build started") || !strings.Contains(out, "TAIL_SUMMARY: 1 error generated") {
		t.Fatalf("expected both header and tail summary preserved:\n%s", out)
	}
}

func TestShellSpillsFullRawLogToDiskOnCompaction(t *testing.T) {
	d, _ := newTestDeps(t)
	sh := &shellTool{d: d}
	cmd := `for i in $(seq 1 80); do printf "=== RUN   TestUnit%03d\n--- PASS: TestUnit%03d (0.01s)\n" "$i" "$i"; done; echo "FINAL_LINE_OK"`
	out, isErr := call(t, sh, map[string]any{"command": cmd})
	if isErr {
		t.Fatalf("shell command failed: %s", out)
	}
	if !strings.Contains(out, "完整原始日志已落盘") || !strings.Contains(out, "log_") {
		t.Fatalf("expected spilled raw log path & log_id in output:\n%s", out)
	}
	idx := strings.Index(out, "log_")
	rest := out[idx:]
	end := strings.IndexAny(rest, "\".) \n")
	logID := rest[:end]
	paged, isErr := call(t, &shellOutputTool{d: d}, map[string]any{
		"process_id":  logID,
		"offset_line": 10,
		"limit_lines": 15,
	})
	if isErr || !strings.Contains(paged, "TestUnit") {
		t.Fatalf("expected paged read from spilled log %q, got isErr=%v:\n%s", logID, isErr, paged)
	}
}
