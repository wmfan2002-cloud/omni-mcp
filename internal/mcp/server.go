package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"time"
)

// Principal 描述一次调用背后的身份，由鉴权中间件注入请求上下文。
type Principal struct {
	Subject  string // 登录用户名，静态令牌时为 token 名
	ClientID string // OAuth 客户端 ID
	TokenID  string
	Method   string // oauth | static | disabled
	// AllowedTargets 限制当前身份可访问的机群 target 白名单；为空表示不限制。
	AllowedTargets []string
}

// AllowsTarget 报告当前身份是否允许访问指定的 target。
func (p Principal) AllowsTarget(target string) bool {
	if len(p.AllowedTargets) == 0 {
		return true
	}
	for _, t := range p.AllowedTargets {
		if t == target {
			return true
		}
	}
	return false
}

type principalKey struct{}

// WithPrincipal 把身份写入上下文。
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, principalKey{}, p)
}

// RequestWithPrincipal 返回携带身份的请求副本。
func RequestWithPrincipal(r *http.Request, p Principal) *http.Request {
	return r.WithContext(WithPrincipal(r.Context(), p))
}

// PrincipalFromContext 取回身份，不存在时返回零值。
func PrincipalFromContext(ctx context.Context) Principal {
	if p, ok := ctx.Value(principalKey{}).(Principal); ok {
		return p
	}
	return Principal{}
}

// CallContext 是工具执行时可见的调用环境。
type CallContext struct {
	Ctx             context.Context
	Principal       Principal
	SessionID       string
	ProtocolVersion string
}

// Handler 是一个可被 MCP 客户端调用的工具。
type Handler interface {
	Definition() ToolDef
	Call(cc *CallContext, args json.RawMessage) (*CallToolResult, error)
}

// ContextualHandler 允许工具按调用方身份动态生成工具定义（如按 allowed_targets 裁剪 target enum）。
type ContextualHandler interface {
	Handler
	DefinitionFor(p Principal) ToolDef
}

// VisibilityHandler 允许工具按调用方身份决定是否出现在 tools/list 及是否允许调用
// （例如默认对网页端 OAuth 会话自动隐藏子代理调度器 gemini_web，无需双端口即可杜绝递归派单）。
type VisibilityHandler interface {
	Handler
	VisibleTo(p Principal) bool
}

// Auditor 接收工具调用审计事件。
type Auditor interface {
	ToolCall(p Principal, session, tool string, args json.RawMessage, isError bool, errMsg string, dur time.Duration)
}

type nopAuditor struct{}

func (nopAuditor) ToolCall(Principal, string, string, json.RawMessage, bool, string, time.Duration) {}

// Server 持有工具注册表并负责 JSON-RPC 方法分发。
type Server struct {
	info Implementation
	// instructions 每次 initialize 时调用，便于把运行期才拿到说明的上游算进去。
	instructions func() string
	log          *slog.Logger
	auditor      Auditor

	mu    sync.RWMutex
	tools map[string]Handler
}

func NewServer(info Implementation, instructions func() string, log *slog.Logger) *Server {
	if log == nil {
		log = slog.Default()
	}
	return &Server{
		info:         info,
		instructions: instructions,
		log:          log,
		auditor:      nopAuditor{},
		tools:        map[string]Handler{},
	}
}

func (s *Server) SetAuditor(a Auditor) {
	if a != nil {
		s.auditor = a
	}
}

// Register 注册工具，重名会 panic（属于启动期编程错误）。
func (s *Server) Register(hs ...Handler) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, h := range hs {
		name := h.Definition().Name
		if _, dup := s.tools[name]; dup {
			panic("mcp: 工具重复注册: " + name)
		}
		s.tools[name] = h
	}
}

// ToolNames 返回已注册工具名（已排序）。
func (s *Server) ToolNames() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	names := make([]string, 0, len(s.tools))
	for n := range s.tools {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// ToolNamesFor 返回对指定身份可见的工具名列表（已排序）。
func (s *Server) ToolNamesFor(p Principal) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	names := make([]string, 0, len(s.tools))
	for n, h := range s.tools {
		if vh, ok := h.(VisibilityHandler); ok && !vh.VisibleTo(p) {
			continue
		}
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// Dispatch 处理单条消息；返回 nil 表示这是一条通知，无需回复。
func (s *Server) Dispatch(ctx context.Context, sessionID, protoVer string, msg *Message) *Response {
	if msg.JSONRPC != "" && msg.JSONRPC != jsonRPCVersion {
		return newErrorResponse(msg.ID, Errorf(CodeInvalidRequest, "jsonrpc 必须为 %q", jsonRPCVersion))
	}
	if msg.Method == "" {
		// 这是客户端对服务端请求的回复；本服务不发起请求，直接忽略。
		return nil
	}

	notify := msg.IsNotification()
	result, rpcErr := s.call(ctx, sessionID, protoVer, msg)
	if notify {
		if rpcErr != nil {
			s.log.Warn("通知处理失败", "method", msg.Method, "err", rpcErr.Message)
		}
		return nil
	}
	if rpcErr != nil {
		return newErrorResponse(msg.ID, rpcErr)
	}
	return newResponse(msg.ID, result)
}

func (s *Server) call(ctx context.Context, sessionID, protoVer string, msg *Message) (any, *RPCError) {
	switch msg.Method {
	case "initialize":
		return s.handleInitialize(msg.Params)

	case "notifications/initialized", "notifications/cancelled", "notifications/progress",
		"notifications/roots/list_changed":
		return map[string]any{}, nil

	case "ping":
		return map[string]any{}, nil

	case "logging/setLevel":
		return map[string]any{}, nil

	case "tools/list":
		return s.handleListTools(ctx), nil

	case "tools/call":
		return s.handleCallTool(ctx, sessionID, protoVer, msg.Params)

	// 未声明能力但部分客户端仍会探测，返回空列表比报错更省事。
	case "prompts/list":
		return map[string]any{"prompts": []any{}}, nil
	case "resources/list":
		return map[string]any{"resources": []any{}}, nil
	case "resources/templates/list":
		return map[string]any{"resourceTemplates": []any{}}, nil

	default:
		return nil, Errorf(CodeMethodNotFound, "未知方法 %q", msg.Method)
	}
}

func (s *Server) handleInitialize(raw json.RawMessage) (any, *RPCError) {
	var p InitializeParams
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, Errorf(CodeInvalidParams, "initialize 参数无法解析: %v", err)
		}
	}
	version := negotiate(p.ProtocolVersion)
	s.log.Info("MCP 初始化", "client", p.ClientInfo.Name, "client_version", p.ClientInfo.Version,
		"requested", p.ProtocolVersion, "negotiated", version)
	instructions := ""
	if s.instructions != nil {
		instructions = s.instructions()
	}
	return InitializeResult{
		ProtocolVersion: version,
		Capabilities: ServerCapabilities{
			Tools:   &ToolsCapability{},
			Logging: &struct{}{},
		},
		ServerInfo:   s.info,
		Instructions: instructions,
	}, nil
}

// negotiate 选出双方都支持的协议版本；客户端请求未知版本时回落到最新支持版本。
func negotiate(requested string) string {
	for _, v := range SupportedProtocols {
		if v == requested {
			return v
		}
	}
	return ProtocolLatest
}

func (s *Server) handleListTools(ctx context.Context) ListToolsResult {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p := PrincipalFromContext(ctx)
	defs := make([]ToolDef, 0, len(s.tools))
	for _, h := range s.tools {
		if vh, ok := h.(VisibilityHandler); ok && !vh.VisibleTo(p) {
			continue
		}
		if ch, ok := h.(ContextualHandler); ok {
			defs = append(defs, ch.DefinitionFor(p))
		} else {
			defs = append(defs, h.Definition())
		}
	}
	sort.Slice(defs, func(i, j int) bool { return defs[i].Name < defs[j].Name })
	return ListToolsResult{Tools: defs}
}

func (s *Server) handleCallTool(ctx context.Context, sessionID, protoVer string, raw json.RawMessage) (any, *RPCError) {
	var p CallToolParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, Errorf(CodeInvalidParams, "tools/call 参数无法解析: %v", err)
	}
	principal := PrincipalFromContext(ctx)
	resolvedName, h, ok := s.resolveToolHandler(p.Name)
	if !ok {
		available := s.ToolNamesFor(principal)
		guidance := buildUnknownToolGuidance(p.Name, available)
		s.auditor.ToolCall(principal, sessionID, p.Name, p.Arguments, true, truncate(guidance, 300), 0)
		s.log.Warn("拦截未知或幻觉工具调用并返回自愈指引", "requested", p.Name, "user", principal.Subject)
		return ToolError("%s", guidance), nil
	}
	p.Name = resolvedName
	if vh, visOK := h.(VisibilityHandler); visOK && !vh.VisibleTo(principal) {
		msg := fmt.Sprintf("当前网页端 OAuth 会话已自动隐藏子代理调度工具 %q 以防递归调用；请直接使用当前可用的基础工具（%s）完成任务。",
			p.Name, strings.Join(s.ToolNamesFor(principal), ", "))
		s.auditor.ToolCall(principal, sessionID, p.Name, p.Arguments, true, truncate(msg, 300), 0)
		s.log.Warn("拦截当前会话不可见的工具调用", "tool", p.Name, "user", principal.Subject, "auth", principal.Method)
		return ToolError("%s", msg), nil
	}

	cc := &CallContext{
		Ctx:             ctx,
		Principal:       principal,
		SessionID:       sessionID,
		ProtocolVersion: protoVer,
	}
	args := p.Arguments
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}

	start := time.Now()
	res, err := s.safeCall(h, cc, args)
	dur := time.Since(start)

	errMsg := ""
	if err != nil {
		errMsg = err.Error()
	} else if res != nil && res.IsError && len(res.Content) > 0 {
		errMsg = truncate(res.Content[0].Text, 300)
	}
	isErr := err != nil || (res != nil && res.IsError)
	s.auditor.ToolCall(cc.Principal, sessionID, p.Name, args, isErr, errMsg, dur)

	if err != nil {
		// 协议层错误（参数非法等）用 JSON-RPC error；其余按 isError 回给模型。
		var rpcErr *RPCError
		if asRPCError(err, &rpcErr) {
			return nil, rpcErr
		}
		s.log.Warn("工具执行出错", "tool", p.Name, "err", err, "dur", dur)
		return ToolError("%s 执行失败: %v", p.Name, err), nil
	}
	if res == nil {
		return ToolError("%s 未返回任何结果", p.Name), nil
	}
	s.log.Info("工具调用", "tool", p.Name, "user", cc.Principal.Subject,
		"dur_ms", dur.Milliseconds(), "is_error", res.IsError)
	return res, nil
}

// safeCall 拦截工具里的 panic，避免一个坏工具带崩整个服务。
func (s *Server) safeCall(h Handler, cc *CallContext, args json.RawMessage) (res *CallToolResult, err error) {
	defer func() {
		if r := recover(); r != nil {
			s.log.Error("工具 panic", "tool", h.Definition().Name, "panic", r,
				"stack", string(debug.Stack()))
			res, err = nil, fmt.Errorf("内部错误: %v", r)
		}
	}()
	return h.Call(cc, args)
}

func asRPCError(err error, out **RPCError) bool {
	if e, ok := err.(*RPCError); ok {
		*out = e
		return true
	}
	return false
}

// resolveToolHandler 先精确查找已注册工具；未命中时尝试剥离模型误加的命名空间前缀（如 omni:read、omni-mcp.search）。
func (s *Server) resolveToolHandler(rawName string) (string, Handler, bool) {
	name := strings.TrimSpace(rawName)
	s.mu.RLock()
	defer s.mu.RUnlock()
	if h, ok := s.tools[name]; ok {
		return name, h, true
	}
	for _, sep := range []string{":", ".", "/"} {
		if idx := strings.LastIndex(name, sep); idx >= 0 && idx+len(sep) < len(name) {
			candidate := name[idx+len(sep):]
			if h, ok := s.tools[candidate]; ok {
				return candidate, h, true
			}
		}
	}
	return name, nil, false
}

// buildUnknownToolGuidance 针对模型常见的幻觉工具名给出 1 对 1 替代指引，避免触发客户端协议报错中断对话。
func buildUnknownToolGuidance(requested string, available []string) string {
	norm := strings.ToLower(strings.TrimSpace(requested))
	for _, sep := range []string{":", ".", "/"} {
		if idx := strings.LastIndex(norm, sep); idx >= 0 && idx+len(sep) < len(norm) {
			norm = norm[idx+len(sep):]
		}
	}
	availSet := make(map[string]bool, len(available))
	for _, a := range available {
		availSet[a] = true
	}

	var hint string
	switch {
	case strings.Contains(norm, "write") || strings.Contains(norm, "edit") ||
		strings.Contains(norm, "create_file") || strings.Contains(norm, "replace") || strings.Contains(norm, "patch"):
		if availSet["apply_patch"] {
			hint = "建议替代：请直接改用 `apply_patch`（新建文件用 `*** Create File: 路径`，局部修改用 `*** Update File: 路径` 加 `@@` 上下文块，删除用 `*** Delete File: 路径`）。"
		}
	case norm == "ls" || strings.Contains(norm, "list_dir") || strings.Contains(norm, "listdir") ||
		strings.Contains(norm, "find") || strings.Contains(norm, "list_file"):
		if availSet["glob"] {
			hint = "建议替代：找文件或列目录请直接改用 `glob`（例如 `pattern=\"*\"` 或 `pattern=\"**/*.go\"`）。"
		}
	case strings.Contains(norm, "grep") || strings.Contains(norm, "rg") || strings.Contains(norm, "search"):
		if availSet["search"] {
			hint = "建议替代：按内容检索请直接改用 `search`（传 `pattern` 及可选 `path` / `glob` / `literal=true`）。"
		}
	case norm == "cat" || strings.Contains(norm, "read") || strings.Contains(norm, "view") || strings.Contains(norm, "open"):
		if availSet["read"] {
			hint = "建议替代：读取文件或图片请直接改用 `read`（支持 `offset`/`limit` 或 `ranges` 一次合并读取多个区间）。"
		}
	case norm == "bash" || norm == "sh" || norm == "cmd" || norm == "powershell" ||
		strings.Contains(norm, "shell") || strings.Contains(norm, "exec") || strings.Contains(norm, "command") || strings.Contains(norm, "terminal"):
		if availSet["shell"] {
			hint = "建议替代：执行命令请直接改用 `shell`（长耗时任务设 `run_in_background=true` 并配合 `shell_output`）。"
		}
	case strings.Contains(norm, "gemini") || strings.Contains(norm, "browser") || strings.Contains(norm, "dispatch"):
		if availSet["gemini_web"] {
			hint = "建议替代：查看或并行调度网页版 Gemini 标签页请直接改用 `gemini_web`（`action=\"status\" | \"dispatch\" | \"wait\" | \"cancel\"`）。"
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "Unknown tool %q（未知工具）。", requested)
	if hint != "" {
		b.WriteString("\n" + hint)
	}
	fmt.Fprintf(&b, "\n当前可用工具：%s。\n请直接改调上述可用工具继续完成任务，不要停下来要求用户刷新工具列表。", strings.Join(available, ", "))
	return b.String()
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
