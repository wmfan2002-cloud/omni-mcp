package tools

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestReadMultiRangesMergesAndFormatsCleanly(t *testing.T) {
	d, dir := newTestDeps(t)
	target := filepath.Join(dir, "sample.go")
	var sb strings.Builder
	for i := 1; i <= 50; i++ {
		fmt.Fprintf(&sb, "line_%02d()\n", i)
	}
	if err := os.WriteFile(target, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	// ["5-8", "7-10", "30-32"] 应自动合并重叠区间为 5-10 与 30-32 两段
	out, isErr := call(t, &readTool{d: d}, map[string]any{
		"path":   target,
		"ranges": []any{"30-32", "5-8", "7-10"},
	})
	if isErr {
		t.Fatalf("ranges 读取不应失败: %s", out)
	}
	for _, want := range []string{
		"已合并读取 2 个区间",
		"--- 第 5-10 行 ---",
		"     5\tline_05()",
		"    10\tline_10()",
		"--- 第 30-32 行 ---",
		"    31\tline_31()",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("ranges 输出缺少 %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "line_20()") {
		t.Errorf("未请求的行不应出现在输出里:\n%s", out)
	}
}

func TestReadHeadBytesAllowsSafePreviewOfLargeFile(t *testing.T) {
	d, dir := newTestDeps(t)
	d.Cfg.Tools.FS.MaxReadBytes = 200
	large := filepath.Join(dir, "huge.log")
	var sb strings.Builder
	for i := 1; i <= 40; i++ {
		fmt.Fprintf(&sb, "2026-12-05 INFO entry-%02d: 数据库迁移记录\n", i)
	}
	if err := os.WriteFile(large, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	// 默认不传 head_bytes 时提示可用 head_bytes 预览
	errOut, isErr := call(t, &readTool{d: d}, map[string]any{"path": large})
	if !isErr || !strings.Contains(errOut, "超过单次读取上限") || !strings.Contains(errOut, "head_bytes=") {
		t.Fatalf("超限错误应提示 head_bytes 用法: isErr=%v out=%s", isErr, errOut)
	}

	// 传 head_bytes 即可安全读取前段合法 UTF-8 文本，无需调用 shell
	preview, isErr := call(t, &readTool{d: d}, map[string]any{"path": large, "head_bytes": 150})
	if isErr {
		t.Fatalf("head_bytes 预览不应失败: %s", preview)
	}
	if !utf8.ValidString(preview) || !strings.Contains(preview, "entry-01") || !strings.Contains(preview, "当前仅加载文件前") {
		t.Fatalf("head_bytes 预览输出不符合预期:\n%s", preview)
	}
}

func TestSearchClipsMinifiedLongLinesAroundMatch(t *testing.T) {
	d, dir := newTestDeps(t)
	d.Cfg.Tools.Search.UseRipgrep = false
	minified := filepath.Join(dir, "bundle.min.js")
	content := strings.Repeat("var a=1;", 400) + "SECRET_TOKEN_MARKER=42;" + strings.Repeat("var b=2;", 400) + "\n"
	if err := os.WriteFile(minified, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	out, isErr := call(t, &searchTool{d: d}, map[string]any{
		"path":    dir,
		"pattern": "SECRET_TOKEN_MARKER",
		"literal": true,
	})
	if isErr {
		t.Fatalf("搜索不应失败: %s", out)
	}
	if len(out) > 1500 {
		t.Fatalf("单行 minified 文件搜索输出应被裁剪，实际长度 %d:\n%s", len(out), out)
	}
	if !strings.Contains(out, "bundle.min.js:1:") || !strings.Contains(out, "SECRET_TOKEN_MARKER=42") {
		t.Fatalf("裁剪后必须保留文件路径行号与命中词窗口:\n%s", out)
	}
}
