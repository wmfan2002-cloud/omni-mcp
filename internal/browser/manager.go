// Package browser 管理 Gemini 网页端自动化浏览器扩展（MV3）的反向 WebSocket 连接、
// 多标签页状态同步与并行开发任务（dispatch / wait / cancel / close_tab）全生命周期。
package browser

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

const (
	maxWSMessageBytes       = 8 << 20
	maxStoredResponseLen    = 48_000
	maxRetainedTasks        = 200
	helloTimeout            = 12 * time.Second
	rpcDispatchTimeout      = 90 * time.Second
	defaultHeartbeatTimeout = 60 * time.Second
)

var validBrowserNameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

// TabInfo 描述单个已打开的 gemini.google.com 浏览器标签页快照。
type TabInfo struct {
	TabID          int    `json:"tab_id"`
	WindowID       int    `json:"window_id,omitempty"`
	ConversationID string `json:"conversation_id,omitempty"`
	URL            string `json:"url"`
	Title          string `json:"title,omitempty"`
	Active         bool   `json:"active,omitempty"`
	Busy           bool   `json:"busy"`
	HasDraft       bool   `json:"has_draft"`
	ActiveTaskID   string `json:"active_task_id,omitempty"`
	DetectedMode   string `json:"detected_mode,omitempty"`
	DetectedModel  string `json:"detected_model,omitempty"`
	ProgressText   string `json:"progress_text,omitempty"`
	BreakerTripped bool   `json:"breaker_tripped,omitempty"`
	BreakerReason  string `json:"breaker_reason,omitempty"`
}

// BrowserSnapshot 描述一个在线的浏览器扩展实例。
type BrowserSnapshot struct {
	Name            string    `json:"name"`
	Platform        string    `json:"platform,omitempty"`
	RemoteIP        string    `json:"remote_ip,omitempty"`
	Version         string    `json:"version,omitempty"`
	DefaultMCPApp   string    `json:"default_mcp_app,omitempty"`
	MaxParallelTabs int       `json:"max_parallel_tabs"`
	ConnectedAt     time.Time `json:"connected_at"`
	LastSeenAt      time.Time `json:"last_seen_at"`
	Tabs            []TabInfo `json:"tabs"`
}

// DispatchSpec 描述派发给网页版 Gemini 的单个子任务。
type DispatchSpec struct {
	Browser       string `json:"browser,omitempty"`
	Label         string `json:"label,omitempty"`
	Prompt        string `json:"prompt"`
	RawPrompt     bool   `json:"raw_prompt,omitempty"`
	MCPApp        string `json:"mcp_app,omitempty"`
	UseMention    *bool  `json:"use_mention,omitempty"`
	TabID         int    `json:"tab_id,omitempty"`
	NewTab        bool   `json:"new_tab,omitempty"`
	Mode          string `json:"mode,omitempty"`
	Model         string `json:"model,omitempty"`
	ThinkingLevel string `json:"thinking_level,omitempty"`
	CheckpointKey string `json:"checkpoint_key,omitempty"`
	WorkspacePath string `json:"workspace_path,omitempty"`
	// ContinueTaskID 可选：指定在某个已有子任务的同一对话中无感续接追问（自动继承标签页/会话 URL 与工作区并裁剪冗余契约头）。
	ContinueTaskID  string `json:"continue_task_id,omitempty"`
	ConversationURL string `json:"conversation_url,omitempty"`
}

// ToolChange 描述子任务执行期间由 Hub 审计层自动捕获的一条真实文件或命令变更。
type ToolChange struct {
	Time         string   `json:"ts"`
	Tool         string   `json:"tool"`
	Target       string   `json:"target,omitempty"`
	Summary      string   `json:"summary"`
	Files        []string `json:"files,omitempty"`
	Command      string   `json:"command,omitempty"`
	LinesAdded   int      `json:"lines_added,omitempty"`
	LinesRemoved int      `json:"lines_removed,omitempty"`
	ExitCode     *int     `json:"exit_code,omitempty"`
}

// TaskSnapshot 描述并行子任务的实时状态或最终结果。
type TaskSnapshot struct {
	TaskID          string       `json:"task_id"`
	ContinuedFrom   string       `json:"continued_from,omitempty"`
	Label           string       `json:"label,omitempty"`
	Browser         string       `json:"browser"`
	State           string       `json:"state"` // pending | running | completed | failed | cancelled
	TabID           int          `json:"tab_id,omitempty"`
	ConversationID  string       `json:"conversation_id,omitempty"`
	ConversationURL string       `json:"conversation_url,omitempty"`
	MCPApp          string       `json:"mcp_app,omitempty"`
	Mode            string       `json:"mode,omitempty"`
	Model           string       `json:"model,omitempty"`
	ThinkingLevel   string       `json:"thinking_level,omitempty"`
	CheckpointKey   string       `json:"checkpoint_key,omitempty"`
	WorkspacePath   string       `json:"workspace_path,omitempty"`
	PromptPreview   string       `json:"prompt_preview,omitempty"`
	ProgressText    string       `json:"progress_text,omitempty"`
	ResponseText    string       `json:"response_text,omitempty"`
	ChangedFiles    []string     `json:"changed_files,omitempty"`
	ToolChanges     []ToolChange `json:"tool_changes,omitempty"`
	Error           string       `json:"error,omitempty"`
	AllowClicks     int          `json:"allow_clicks"`
	ContinueClicks  int          `json:"continue_clicks"`
	CreatedAt       time.Time    `json:"created_at"`
	UpdatedAt       time.Time    `json:"updated_at"`
	FinishedAt      *time.Time   `json:"finished_at,omitempty"`
	DurationMS      int64        `json:"duration_ms"`
}

// IsTerminal 报告任务是否已进入终态。
func (t TaskSnapshot) IsTerminal() bool {
	return t.State == "completed" || t.State == "failed" || t.State == "cancelled"
}

// Options 配置浏览器桥接管理器。
type Options struct {
	ServerVersion    string
	HeartbeatTimeout time.Duration
	AuthVerifier     func(rawToken string) bool
	DeviceVerifier   func(name, rawToken string) bool
	OnDeviceSeen     func(name, osLabel string)
	Log              *slog.Logger
}

type wsMessage struct {
	Type            string          `json:"type"`
	ID              string          `json:"id,omitempty"`
	Role            string          `json:"role,omitempty"`
	Name            string          `json:"name,omitempty"`
	Platform        string          `json:"platform,omitempty"`
	Token           string          `json:"token,omitempty"`
	Version         string          `json:"version,omitempty"`
	ServerVersion   string          `json:"server_version,omitempty"`
	DefaultMCPApp   string          `json:"default_mcp_app,omitempty"`
	MaxParallelTabs int             `json:"max_parallel_tabs,omitempty"`
	Tabs            []TabInfo       `json:"tabs,omitempty"`
	Method          string          `json:"method,omitempty"`
	Params          json.RawMessage `json:"params,omitempty"`
	Result          json.RawMessage `json:"result,omitempty"`
	Error           string          `json:"error,omitempty"`

	// task_update 推送字段
	TaskID          string `json:"task_id,omitempty"`
	State           string `json:"state,omitempty"`
	TabID           int    `json:"tab_id,omitempty"`
	ConversationID  string `json:"conversation_id,omitempty"`
	ConversationURL string `json:"conversation_url,omitempty"`
	DetectedModel   string `json:"detected_model,omitempty"`
	ProgressText    string `json:"progress_text,omitempty"`
	AllowClicks     int    `json:"allow_clicks,omitempty"`
	ContinueClicks  int    `json:"continue_clicks,omitempty"`
	ResponseText    string `json:"response_text,omitempty"`
}

type dispatchRPCParams struct {
	TaskID          string `json:"task_id"`
	Label           string `json:"label,omitempty"`
	Prompt          string `json:"prompt"`
	MCPApp          string `json:"mcp_app,omitempty"`
	UseMention      bool   `json:"use_mention"`
	TabID           int    `json:"tab_id,omitempty"`
	NewTab          bool   `json:"new_tab,omitempty"`
	ConversationURL string `json:"conversation_url,omitempty"`
	Mode            string `json:"mode,omitempty"`
	Model           string `json:"model,omitempty"`
	ThinkingLevel   string `json:"thinking_level,omitempty"`
	CheckpointKey   string `json:"checkpoint_key,omitempty"`
	WorkspacePath   string `json:"workspace_path,omitempty"`
}

type dispatchRPCResult struct {
	Accepted        bool   `json:"accepted"`
	TabID           int    `json:"tab_id,omitempty"`
	ConversationID  string `json:"conversation_id,omitempty"`
	ConversationURL string `json:"conversation_url,omitempty"`
	State           string `json:"state,omitempty"`
	ResponseText    string `json:"response_text,omitempty"`
	Error           string `json:"error,omitempty"`
}

// CloseTabSkipped 描述在 close_tab 调用中被安全跳过的标签页及原因。
type CloseTabSkipped struct {
	TabID  int    `json:"tab_id"`
	Reason string `json:"reason"`
}

// CloseTabsResult 描述一次关闭 Gemini 标签页请求的结果。
type CloseTabsResult struct {
	Browser       string            `json:"browser"`
	Closed        []int             `json:"closed"`
	Skipped       []CloseTabSkipped `json:"skipped,omitempty"`
	RemainingTabs int               `json:"remaining_tabs"`
	Error         string            `json:"error,omitempty"`
}

type clientConn struct {
	name            string
	platform        string
	remoteIP        string
	version         string
	defaultMCPApp   string
	maxParallelTabs int
	connectedAt     time.Time
	lastSeenAt      time.Time
	tabs            []TabInfo

	conn       *websocket.Conn
	send       chan wsMessage
	closed     chan struct{}
	writes     sync.Mutex
	pendingMu  sync.Mutex
	pending    map[string]chan wsMessage
	closedOnce atomic.Bool
}

type taskEntry struct {
	snap TaskSnapshot
	done chan struct{}
}

// Manager 协调浏览器插件连接池与并行任务状态表。
type Manager struct {
	opts Options
	log  *slog.Logger

	mu        sync.RWMutex
	clients   map[string]*clientConn
	tasks     map[string]*taskEntry
	taskOrder []string
	closed    bool
}

// NewManager 构造浏览器桥接管理器。
func NewManager(opts Options) *Manager {
	log := opts.Log
	if log == nil {
		log = slog.Default()
	}
	if opts.HeartbeatTimeout <= 0 {
		opts.HeartbeatTimeout = defaultHeartbeatTimeout
	}
	return &Manager{
		opts:    opts,
		log:     log,
		clients: map[string]*clientConn{},
		tasks:   map[string]*taskEntry{},
	}
}

// IsBrowserWSRequest 判断一个 HTTP 请求是否是浏览器插件发起的 WebSocket 握手。
func IsBrowserWSRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.URL.Path == "/browser/ws" {
		return true
	}
	if r.URL.Path == "/agent/ws" && strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("role")), "browser") {
		return true
	}
	return false
}

// ProbeOnline 供 Hub /agents 设备中心探测已配对浏览器插件的实时在线状态。
func (m *Manager) ProbeOnline(name string) (bool, string) {
	m.mu.RLock()
	c := m.clients[strings.TrimSpace(name)]
	if c == nil {
		m.mu.RUnlock()
		return false, ""
	}
	tabCount := len(c.tabs)
	mcpApp := c.defaultMCPApp
	m.mu.RUnlock()
	detail := fmt.Sprintf("Gemini Web Bridge · %d 个标签页", tabCount)
	if mcpApp != "" {
		detail += " · @" + mcpApp
	}
	return true, detail
}

// Disconnect 主动断开指定名称的浏览器插件连接（如在 /agents 中吊销设备时）。
func (m *Manager) Disconnect(name string) {
	m.mu.Lock()
	c := m.clients[strings.TrimSpace(name)]
	if c != nil {
		delete(m.clients, c.name)
	}
	m.mu.Unlock()
	if c != nil {
		closeClient(c)
	}
}

// Close 关闭所有浏览器插件连接。
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	list := make([]*clientConn, 0, len(m.clients))
	for _, c := range m.clients {
		list = append(list, c)
	}
	m.clients = map[string]*clientConn{}
	m.mu.Unlock()
	for i := 0; i < len(list); i++ {
		closeClient(list[i])
	}
}

func closeClient(c *clientConn) {
	if c != nil && c.closedOnce.CompareAndSwap(false, true) {
		close(c.closed)
		_ = c.conn.CloseNow()
	}
}

// ServeHTTP 处理 /browser/ws 与 /agent/ws?role=browser 的 WebSocket 连接。
func (m *Manager) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "WebSocket upgrade required", http.StatusUpgradeRequired)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		// Chrome MV3 Service Worker 固定发送 Origin: chrome-extension://<id>；
		// 鉴权严格依赖 hello 帧中的高熵配对令牌或 Bearer 令牌。
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxWSMessageBytes)
	defer conn.Close(websocket.StatusNormalClosure, "")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	hello, err := m.readHello(ctx, conn, r.Header.Get("Authorization"))
	if err != nil {
		m.log.Warn("浏览器插件握手失败", "err", err)
		_ = writeWSJSON(ctx, conn, &sync.Mutex{}, wsMessage{Type: "reject", Error: err.Error()})
		return
	}

	now := time.Now().UTC()
	maxTabs := hello.MaxParallelTabs
	if maxTabs <= 0 {
		maxTabs = 3
	}
	if maxTabs > 12 {
		maxTabs = 12
	}
	client := &clientConn{
		name:            hello.Name,
		platform:        strings.TrimSpace(hello.Platform),
		remoteIP:        extractClientIP(r),
		version:         strings.TrimSpace(hello.Version),
		defaultMCPApp:   strings.TrimLeft(strings.TrimSpace(hello.DefaultMCPApp), "@"),
		maxParallelTabs: maxTabs,
		connectedAt:     now,
		lastSeenAt:      now,
		tabs:            cloneTabs(hello.Tabs),
		conn:            conn,
		send:            make(chan wsMessage, 32),
		closed:          make(chan struct{}),
		pending:         map[string]chan wsMessage{},
	}

	if err := m.registerClient(client); err != nil {
		_ = writeWSJSON(ctx, conn, &client.writes, wsMessage{Type: "reject", Error: err.Error()})
		return
	}
	defer m.unregisterClient(client)

	if m.opts.OnDeviceSeen != nil {
		m.opts.OnDeviceSeen(client.name, "chrome-extension")
	}
	if err := writeWSJSON(ctx, conn, &client.writes, wsMessage{
		Type:          "ready",
		Name:          client.name,
		ServerVersion: m.opts.ServerVersion,
	}); err != nil {
		return
	}
	go m.writeLoop(ctx, client)
	m.log.Info("Gemini 浏览器插件已连接", "name", client.name, "version", client.version,
		"tabs", len(client.tabs), "default_mcp", client.defaultMCPApp)

	for {
		readCtx, cancelRead := context.WithTimeout(ctx, m.opts.HeartbeatTimeout)
		_, payload, err := conn.Read(readCtx)
		cancelRead()
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				m.log.Warn("浏览器插件心跳超时，关闭失联连接", "name", client.name,
					"timeout", m.opts.HeartbeatTimeout)
			}
			if !errors.Is(err, context.Canceled) {
				m.log.Info("Gemini 浏览器插件已断开", "name", client.name, "err", err)
			}
			return
		}
		var incoming wsMessage
		if err := json.Unmarshal(payload, &incoming); err != nil {
			m.log.Warn("浏览器插件消息格式无效", "name", client.name, "err", err)
			return
		}
		m.touchClient(client, incoming.Tabs, incoming.Type == "tabs_sync" || incoming.Type == "heartbeat")

		switch incoming.Type {
		case "heartbeat", "tabs_sync":
			if incoming.DefaultMCPApp != "" || incoming.MaxParallelTabs > 0 {
				m.mu.Lock()
				if incoming.DefaultMCPApp != "" {
					client.defaultMCPApp = strings.TrimLeft(strings.TrimSpace(incoming.DefaultMCPApp), "@")
				}
				if incoming.MaxParallelTabs > 0 && incoming.MaxParallelTabs <= 12 {
					client.maxParallelTabs = incoming.MaxParallelTabs
				}
				m.mu.Unlock()
			}
		case "task_update":
			m.applyTaskUpdate(client.name, incoming)
		case "response":
			client.pendingMu.Lock()
			ch := client.pending[incoming.ID]
			if ch != nil {
				delete(client.pending, incoming.ID)
			}
			client.pendingMu.Unlock()
			if ch != nil {
				select {
				case ch <- incoming:
				default:
				}
			}
		default:
			m.log.Debug("忽略未知浏览器消息类型", "name", client.name, "type", incoming.Type)
		}
	}
}

func (m *Manager) readHello(ctx context.Context, conn *websocket.Conn, authHeader string) (wsMessage, error) {
	hCtx, cancel := context.WithTimeout(ctx, helloTimeout)
	defer cancel()
	_, payload, err := conn.Read(hCtx)
	if err != nil {
		return wsMessage{}, fmt.Errorf("读取握手超时或失败: %w", err)
	}
	var msg wsMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return wsMessage{}, fmt.Errorf("解析握手消息失败: %w", err)
	}
	if msg.Type != "hello" {
		return wsMessage{}, errors.New("首条消息必须为 hello")
	}
	name := strings.ToLower(strings.TrimSpace(msg.Name))
	if name == "" {
		name = "chrome-gemini"
	}
	if !validBrowserNameRE.MatchString(name) || name == "local" {
		return wsMessage{}, fmt.Errorf("浏览器标识名 %q 不合法（仅允许小写字母、数字和连字符，且不能为 local）", msg.Name)
	}
	msg.Name = name

	rawTok := strings.TrimSpace(msg.Token)
	if rawTok == "" && strings.TrimSpace(authHeader) != "" {
		rawTok = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(authHeader), "Bearer "))
	}
	if !m.verifyCredentials(name, rawTok) {
		return wsMessage{}, errors.New("鉴权未通过：请在扩展弹窗点击「一键配对 Hub」或填入有效的 Bearer 令牌")
	}
	return msg, nil
}

func (m *Manager) verifyCredentials(name, rawToken string) bool {
	if m.opts.AuthVerifier != nil && m.opts.AuthVerifier(rawToken) {
		return true
	}
	if m.opts.DeviceVerifier != nil && m.opts.DeviceVerifier(name, rawToken) {
		return true
	}
	if m.opts.AuthVerifier == nil && m.opts.DeviceVerifier == nil {
		return true
	}
	return false
}

func (m *Manager) registerClient(c *clientConn) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return errors.New("Omni MCP Hub 正在关闭")
	}
	// Chrome MV3 Service Worker 唤醒重连时旧连接可能尚未完成 TCP 半开超时，直接平滑接管同名旧连接。
	prev := m.clients[c.name]
	m.clients[c.name] = c
	m.mu.Unlock()
	if prev != nil && prev != c {
		closeClient(prev)
	}
	return nil
}

func (m *Manager) unregisterClient(c *clientConn) {
	m.mu.Lock()
	if m.clients[c.name] == c {
		delete(m.clients, c.name)
	}
	m.mu.Unlock()
	closeClient(c)
}

func (m *Manager) touchClient(c *clientConn, tabs []TabInfo, hasTabs bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c.lastSeenAt = time.Now().UTC()
	if hasTabs && tabs != nil {
		c.tabs = cloneTabs(tabs)
	}
}

func (m *Manager) writeLoop(ctx context.Context, c *clientConn) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.closed:
			return
		case out := <-c.send:
			if err := writeWSJSON(ctx, c.conn, &c.writes, out); err != nil {
				m.log.Warn("向浏览器插件发送指令失败", "name", c.name, "err", err)
				closeClient(c)
				return
			}
		}
	}
}

func (m *Manager) callClient(ctx context.Context, c *clientConn, method string, params any, out any) error {
	rawParams, err := json.Marshal(params)
	if err != nil {
		return err
	}
	reqID := newID("rpc_")
	ch := make(chan wsMessage, 1)
	c.pendingMu.Lock()
	c.pending[reqID] = ch
	c.pendingMu.Unlock()
	defer func() {
		c.pendingMu.Lock()
		delete(c.pending, reqID)
		c.pendingMu.Unlock()
	}()

	select {
	case c.send <- wsMessage{Type: "request", ID: reqID, Method: method, Params: rawParams}:
	case <-ctx.Done():
		return ctx.Err()
	case <-c.closed:
		return fmt.Errorf("浏览器插件 %q 连接已断开", c.name)
	}

	select {
	case reply := <-ch:
		if reply.Error != "" {
			return errors.New(reply.Error)
		}
		if out != nil && len(reply.Result) > 0 {
			if err := json.Unmarshal(reply.Result, out); err != nil {
				return fmt.Errorf("解析浏览器返回结果失败: %w", err)
			}
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-c.closed:
		return fmt.Errorf("浏览器插件 %q 在执行指令期间断开连接", c.name)
	}
}

// Browsers 返回当前已连接的全部浏览器扩展及其实时标签页快照。
func (m *Manager) Browsers() []BrowserSnapshot {
	m.mu.RLock()
	out := make([]BrowserSnapshot, 0, len(m.clients))
	for _, c := range m.clients {
		out = append(out, BrowserSnapshot{
			Name:            c.name,
			Platform:        c.platform,
			RemoteIP:        c.remoteIP,
			Version:         c.version,
			DefaultMCPApp:   c.defaultMCPApp,
			MaxParallelTabs: c.maxParallelTabs,
			ConnectedAt:     c.connectedAt,
			LastSeenAt:      c.lastSeenAt,
			Tabs:            cloneTabs(c.tabs),
		})
	}
	m.mu.RUnlock()
	slices.SortFunc(out, func(a, b BrowserSnapshot) int {
		return strings.Compare(a.Name, b.Name)
	})
	return out
}

// RefreshTabs 主动向浏览器插件请求一次最新标签页快照（若在线）。
func (m *Manager) RefreshTabs(ctx context.Context, browserName string) []BrowserSnapshot {
	m.mu.RLock()
	targets := make([]*clientConn, 0, len(m.clients))
	want := strings.TrimSpace(browserName)
	for _, c := range m.clients {
		if want == "" || c.name == want {
			targets = append(targets, c)
		}
	}
	m.mu.RUnlock()

	rCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	for i := 0; i < len(targets); i++ {
		var res struct {
			Tabs []TabInfo `json:"tabs"`
		}
		if err := m.callClient(rCtx, targets[i], "list_tabs", map[string]any{}, &res); err == nil && res.Tabs != nil {
			m.touchClient(targets[i], res.Tabs, true)
		}
	}
	return m.Browsers()
}

func (m *Manager) pickClientLocked(preferred string) (*clientConn, error) {
	if len(m.clients) == 0 {
		return nil, errors.New("当前没有已连接的 Gemini 浏览器插件；请确认 Chrome 已加载扩展并在扩展弹窗中连接 Omni-MCP Hub")
	}
	want := strings.TrimSpace(preferred)
	if want != "" {
		c := m.clients[want]
		if c == nil {
			names := make([]string, 0, len(m.clients))
			for k := range m.clients {
				names = append(names, k)
			}
			slices.SortFunc(names, strings.Compare)
			return nil, fmt.Errorf("未找到名为 %q 的在线浏览器插件（当前在线：%s）", want, strings.Join(names, ", "))
		}
		return c, nil
	}
	// 未指定时选择空闲标签页最多（或名字排序最前）的实例。
	var best *clientConn
	bestIdle := -1
	for _, c := range m.clients {
		idle := 0
		for i := 0; i < len(c.tabs); i++ {
			if !c.tabs[i].Busy && !c.tabs[i].HasDraft && !c.tabs[i].BreakerTripped {
				idle++
			}
		}
		if best == nil || idle > bestIdle || (idle == bestIdle && c.name < best.name) {
			best = c
			bestIdle = idle
		}
	}
	return best, nil
}

// Dispatch 向浏览器插件派发一个 Gemini Web 任务并立即登记跟踪记录。
func (m *Manager) Dispatch(ctx context.Context, spec DispatchSpec) (TaskSnapshot, error) {
	prompt := strings.TrimSpace(spec.Prompt)
	if prompt == "" {
		return TaskSnapshot{}, errors.New("任务 prompt 不能为空")
	}

	m.mu.Lock()
	continueID := strings.TrimSpace(spec.ContinueTaskID)
	targetConvURL := strings.TrimSpace(spec.ConversationURL)
	isContinuation := targetConvURL != ""
	if continueID != "" {
		prev := m.tasks[continueID]
		if prev == nil {
			m.mu.Unlock()
			return TaskSnapshot{}, fmt.Errorf("未找到要续接的前置任务 %q（可能已过期或不存在）", continueID)
		}
		if !prev.snap.IsTerminal() {
			m.mu.Unlock()
			return TaskSnapshot{}, fmt.Errorf("前置任务 %q 当前仍在运行中（状态 %s），请先调 wait 等待其完成后再续接追问", continueID, prev.snap.State)
		}
		isContinuation = true
		if strings.TrimSpace(spec.Browser) == "" && prev.snap.Browser != "" {
			spec.Browser = prev.snap.Browser
		}
		if spec.TabID <= 0 && !spec.NewTab && prev.snap.TabID > 0 {
			spec.TabID = prev.snap.TabID
		}
		if targetConvURL == "" && prev.snap.ConversationURL != "" {
			targetConvURL = prev.snap.ConversationURL
		}
		if strings.TrimSpace(spec.MCPApp) == "" && prev.snap.MCPApp != "" {
			spec.MCPApp = prev.snap.MCPApp
		}
		if strings.TrimSpace(spec.WorkspacePath) == "" && prev.snap.WorkspacePath != "" {
			spec.WorkspacePath = prev.snap.WorkspacePath
		}
		if strings.TrimSpace(spec.CheckpointKey) == "" && prev.snap.CheckpointKey != "" {
			spec.CheckpointKey = prev.snap.CheckpointKey
		}
		if strings.TrimSpace(spec.Label) == "" && prev.snap.Label != "" {
			spec.Label = prev.snap.Label
		}
	}

	client, err := m.pickClientLocked(spec.Browser)
	if err != nil {
		m.mu.Unlock()
		return TaskSnapshot{}, err
	}
	mcpApp := strings.TrimLeft(strings.TrimSpace(spec.MCPApp), "@")
	if mcpApp == "" {
		mcpApp = client.defaultMCPApp
	}
	useMention := true
	if spec.UseMention != nil {
		useMention = *spec.UseMention
	}
	if mcpApp == "" {
		useMention = false
	}

	taskID := newID("gwt_")
	now := time.Now().UTC()
	entry := &taskEntry{
		done: make(chan struct{}),
		snap: TaskSnapshot{
			TaskID:          taskID,
			ContinuedFrom:   continueID,
			Label:           strings.TrimSpace(spec.Label),
			Browser:         client.name,
			State:           "pending",
			TabID:           spec.TabID,
			ConversationURL: targetConvURL,
			MCPApp:          mcpApp,
			Mode:            strings.TrimSpace(spec.Mode),
			Model:           strings.TrimSpace(spec.Model),
			ThinkingLevel:   strings.TrimSpace(spec.ThinkingLevel),
			CheckpointKey:   strings.TrimSpace(spec.CheckpointKey),
			WorkspacePath:   strings.TrimSpace(spec.WorkspacePath),
			PromptPreview:   clipUTF8(oneLine(prompt), 180),
			CreatedAt:       now,
			UpdatedAt:       now,
		},
	}
	m.tasks[taskID] = entry
	m.taskOrder = append(m.taskOrder, taskID)
	m.pruneTasksLocked()
	m.mu.Unlock()

	finalPrompt := buildTaskPrompt(spec, mcpApp, isContinuation)
	dCtx, cancel := context.WithTimeout(ctx, rpcDispatchTimeout)
	defer cancel()

	var rpcRes dispatchRPCResult
	err = m.callClient(dCtx, client, "dispatch_task", dispatchRPCParams{
		TaskID:          taskID,
		Label:           strings.TrimSpace(spec.Label),
		Prompt:          finalPrompt,
		MCPApp:          mcpApp,
		UseMention:      useMention,
		TabID:           spec.TabID,
		NewTab:          spec.NewTab,
		ConversationURL: targetConvURL,
		Mode:            strings.TrimSpace(spec.Mode),
		Model:           strings.TrimSpace(spec.Model),
		ThinkingLevel:   strings.TrimSpace(spec.ThinkingLevel),
		CheckpointKey:   strings.TrimSpace(spec.CheckpointKey),
		WorkspacePath:   strings.TrimSpace(spec.WorkspacePath),
	}, &rpcRes)

	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil || !rpcRes.Accepted {
		errMsg := ""
		if err != nil {
			errMsg = err.Error()
		} else if rpcRes.Error != "" {
			errMsg = rpcRes.Error
		} else {
			errMsg = "浏览器插件拒绝了任务派发"
		}
		m.transitionLocked(entry, "failed", 0, "", "", "", errMsg)
		return entry.snap, errors.New(errMsg)
	}

	// 注意：异步 task_update 可能在 RPC 响应抵达前已先一步把任务推进到 completed！
	if !entry.snap.IsTerminal() {
		nextState := strings.TrimSpace(rpcRes.State)
		if nextState == "" {
			nextState = "running"
		}
		m.transitionLocked(entry, nextState, rpcRes.TabID, rpcRes.ConversationID, rpcRes.ConversationURL, rpcRes.ResponseText, rpcRes.Error)
	}
	return entry.snap, nil
}

func (m *Manager) applyTaskUpdate(browserName string, msg wsMessage) {
	taskID := strings.TrimSpace(msg.TaskID)
	if taskID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	entry := m.tasks[taskID]
	if entry == nil {
		// 若 Hub 重启后收到仍在运行的插件补发结果，自动建档接纳，绝不丢数据。
		now := time.Now().UTC()
		entry = &taskEntry{
			done: make(chan struct{}),
			snap: TaskSnapshot{
				TaskID:    taskID,
				Browser:   browserName,
				State:     "running",
				CreatedAt: now,
				UpdatedAt: now,
			},
		}
		m.tasks[taskID] = entry
		m.taskOrder = append(m.taskOrder, taskID)
	}
	if msg.AllowClicks > entry.snap.AllowClicks {
		entry.snap.AllowClicks = msg.AllowClicks
	}
	if msg.ContinueClicks > entry.snap.ContinueClicks {
		entry.snap.ContinueClicks = msg.ContinueClicks
	}
	if msg.DetectedModel != "" {
		entry.snap.Model = msg.DetectedModel
	}
	if msg.ProgressText != "" {
		entry.snap.ProgressText = clipUTF8(oneLine(msg.ProgressText), 240)
	}
	m.transitionLocked(
		entry,
		msg.State,
		msg.TabID,
		msg.ConversationID,
		msg.ConversationURL,
		msg.ResponseText,
		msg.Error,
	)
}

func (m *Manager) transitionLocked(
	entry *taskEntry,
	state string,
	tabID int,
	convID, convURL, respText, errMsg string,
) {
	now := time.Now().UTC()
	wasTerminal := entry.snap.IsTerminal()

	if tabID > 0 {
		entry.snap.TabID = tabID
	}
	if convID != "" {
		entry.snap.ConversationID = convID
	}
	if convURL != "" {
		entry.snap.ConversationURL = convURL
	}
	if respText != "" {
		entry.snap.ResponseText = clipUTF8(respText, maxStoredResponseLen)
	}
	if errMsg != "" {
		entry.snap.Error = clipUTF8(errMsg, 4000)
	}
	if state != "" && (!wasTerminal || entry.snap.ResponseText == "") {
		entry.snap.State = state
	}
	entry.snap.UpdatedAt = now
	entry.snap.DurationMS = now.Sub(entry.snap.CreatedAt).Milliseconds()
	if entry.snap.IsTerminal() {
		entry.snap.ProgressText = ""
	}
	if !wasTerminal && entry.snap.IsTerminal() {
		fin := now
		entry.snap.FinishedAt = &fin
		close(entry.done)
	}
}

func (m *Manager) pruneTasksLocked() {
	if len(m.taskOrder) <= maxRetainedTasks {
		return
	}
	kept := make([]string, 0, len(m.taskOrder))
	removed := 0
	excess := len(m.taskOrder) - maxRetainedTasks
	for i := 0; i < len(m.taskOrder); i++ {
		id := m.taskOrder[i]
		e := m.tasks[id]
		if e == nil {
			continue
		}
		if removed < excess && e.snap.IsTerminal() {
			delete(m.tasks, id)
			removed++
			continue
		}
		kept = append(kept, id)
	}
	m.taskOrder = kept
}

// Wait 阻塞等待指定的全部 taskIDs 进入终态，或在 ctx 超时时返回当前进度快照。
func (m *Manager) Wait(ctx context.Context, taskIDs []string) (snaps []TaskSnapshot, allDone bool, missing []string) {
	cleanIDs := dedupeStrings(taskIDs)
	m.mu.RLock()
	entries := make([]*taskEntry, 0, len(cleanIDs))
	for i := 0; i < len(cleanIDs); i++ {
		if e := m.tasks[cleanIDs[i]]; e != nil {
			entries = append(entries, e)
		} else {
			missing = append(missing, cleanIDs[i])
		}
	}
	m.mu.RUnlock()

	allDone = len(missing) == 0
	for i := 0; i < len(entries); i++ {
		select {
		case <-entries[i].done:
		case <-ctx.Done():
			allDone = false
		}
	}

	m.mu.RLock()
	snaps = make([]TaskSnapshot, 0, len(entries))
	for i := 0; i < len(entries); i++ {
		snap := entries[i].snap
		if !snap.IsTerminal() {
			snap.DurationMS = time.Now().UTC().Sub(snap.CreatedAt).Milliseconds()
			allDone = false
		}
		snaps = append(snaps, snap)
	}
	m.mu.RUnlock()
	return snaps, allDone, missing
}

// GetTasks 查询指定 taskIDs（为空时按最新优先返回最近 limit 条任务）。
func (m *Manager) GetTasks(taskIDs []string, limit int) []TaskSnapshot {
	if limit <= 0 {
		limit = 20
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	now := time.Now().UTC()

	if len(taskIDs) > 0 {
		ids := dedupeStrings(taskIDs)
		out := make([]TaskSnapshot, 0, len(ids))
		for i := 0; i < len(ids); i++ {
			if e := m.tasks[ids[i]]; e != nil {
				s := e.snap
				if !s.IsTerminal() {
					s.DurationMS = now.Sub(s.CreatedAt).Milliseconds()
				}
				out = append(out, s)
			}
		}
		return out
	}

	out := make([]TaskSnapshot, 0, min(limit, len(m.taskOrder)))
	for i := len(m.taskOrder) - 1; i >= 0 && len(out) < limit; i-- {
		if e := m.tasks[m.taskOrder[i]]; e != nil {
			s := e.snap
			if !s.IsTerminal() {
				s.DurationMS = now.Sub(s.CreatedAt).Milliseconds()
			}
			out = append(out, s)
		}
	}
	return out
}

// Cancel 请求终止一个或多个运行中的网页端任务。
func (m *Manager) Cancel(ctx context.Context, taskIDs []string) []TaskSnapshot {
	ids := dedupeStrings(taskIDs)
	type targetPair struct {
		client *clientConn
		taskID string
	}
	var toNotify []targetPair

	m.mu.Lock()
	for i := 0; i < len(ids); i++ {
		e := m.tasks[ids[i]]
		if e == nil || e.snap.IsTerminal() {
			continue
		}
		c := m.clients[e.snap.Browser]
		m.transitionLocked(e, "cancelled", 0, "", "", "", "任务已由本地主控 Agent 取消")
		if c != nil {
			toNotify = append(toNotify, targetPair{client: c, taskID: ids[i]})
		}
	}
	m.mu.Unlock()

	cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for i := 0; i < len(toNotify); i++ {
		_ = m.callClient(cCtx, toNotify[i].client, "cancel_task", map[string]string{
			"task_id": toNotify[i].taskID,
		}, nil)
	}
	return m.GetTasks(ids, len(ids))
}

// CloseTabs 请求浏览器扩展关闭指定的 Gemini 标签页（或全部空闲历史对话标签页）以释放内存。
func (m *Manager) CloseTabs(ctx context.Context, browserName string, tabIDs []int, closeIdle, force bool) (CloseTabsResult, error) {
	cleanIDs := make([]int, 0, len(tabIDs))
	seen := make(map[int]bool, len(tabIDs))
	for i := 0; i < len(tabIDs); i++ {
		if tabIDs[i] > 0 && !seen[tabIDs[i]] {
			seen[tabIDs[i]] = true
			cleanIDs = append(cleanIDs, tabIDs[i])
		}
	}
	if len(cleanIDs) == 0 && !closeIdle {
		return CloseTabsResult{}, errors.New("action=close_tab 必须提供 tab_id / tab_ids，或设置 close_idle=true")
	}

	m.mu.RLock()
	client, err := m.pickClientLocked(browserName)
	m.mu.RUnlock()
	if err != nil {
		return CloseTabsResult{}, err
	}

	cCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	var rpcRes CloseTabsResult
	err = m.callClient(cCtx, client, "close_tabs", map[string]any{
		"tab_ids":    cleanIDs,
		"close_idle": closeIdle,
		"force":      force,
	}, &rpcRes)
	if err != nil {
		return CloseTabsResult{}, err
	}
	if rpcRes.Error != "" {
		return CloseTabsResult{}, errors.New(rpcRes.Error)
	}
	rpcRes.Browser = client.name
	if rpcRes.Closed == nil {
		rpcRes.Closed = []int{}
	}

	if len(rpcRes.Closed) > 0 {
		closedSet := make(map[int]bool, len(rpcRes.Closed))
		for i := 0; i < len(rpcRes.Closed); i++ {
			closedSet[rpcRes.Closed[i]] = true
		}
		m.mu.Lock()
		kept := make([]TabInfo, 0, len(client.tabs))
		for i := 0; i < len(client.tabs); i++ {
			if !closedSet[client.tabs[i].TabID] {
				kept = append(kept, client.tabs[i])
			}
		}
		client.tabs = kept
		for _, entry := range m.tasks {
			if entry != nil && !entry.snap.IsTerminal() && entry.snap.Browser == client.name && closedSet[entry.snap.TabID] {
				m.transitionLocked(entry, "cancelled", 0, "", "", "", "执行该任务的 Gemini 浏览器标签页已被主控 Agent 关闭")
			}
		}
		m.mu.Unlock()
	}

	return rpcRes, nil
}

func buildTaskPrompt(spec DispatchSpec, mcpApp string, isContinuation bool) string {
	body := strings.TrimSpace(spec.Prompt)
	if spec.RawPrompt {
		return body
	}
	var sb strings.Builder
	if isContinuation {
		sb.WriteString("【Omni-MCP 会话续接】\n")
		sb.WriteString("- 请基于当前对话的已有上下文继续完成下方跟进要求（严禁递归调用 `gemini_web`）。\n")
		if wp := strings.TrimSpace(spec.WorkspacePath); wp != "" {
			fmt.Fprintf(&sb, "- 限定操作目录：`%s`\n", wp)
		}
		if ck := strings.TrimSpace(spec.CheckpointKey); ck != "" {
			fmt.Fprintf(&sb, "- 完成后请更新检查点 `checkpoint(action=\"save\", key=%q)`。\n", ck)
		}
		sb.WriteString("- 全部工具调用与验证完成后，请在最终回复末尾单独附上一行 `【任务完成】`。\n\n")
		sb.WriteString("【跟进任务】\n")
		sb.WriteString(body)
		return sb.String()
	}
	sb.WriteString("【Omni-MCP 并行子任务契约】\n")
	if mcpApp != "" {
		fmt.Fprintf(&sb, "- 请直接使用已连接的 `%s` MCP 工具（如 `glob`、`search`、`read`、`apply_patch`、`git_inspect`、`shell`、`checkpoint`）操作本地代码完成下方任务。\n", mcpApp)
	}
	sb.WriteString("- 你当前处于被调度的并行 Worker 会话中，严禁递归调用 `gemini_web` 工具。\n")
	if wp := strings.TrimSpace(spec.WorkspacePath); wp != "" {
		fmt.Fprintf(&sb, "- 限定工作目录 / Worktree 路径：`%s`（请只在此目录范围内读写文件，避免与其他并行 Worker 冲突）。\n", wp)
	}
	if ck := strings.TrimSpace(spec.CheckpointKey); ck != "" {
		fmt.Fprintf(&sb, "- 完成后请调用 `checkpoint(action=\"save\", key=%q)` 保存修改摘要、关键文件列表与自测结论，供主控 Agent 验收。\n", ck)
	}
	sb.WriteString("- 全部工具调用与验证彻底完成后，请在最终回复末尾单独附上一行 `【任务完成】`。\n\n")
	sb.WriteString("【具体任务】\n")
	sb.WriteString(body)
	return sb.String()
}

func writeWSJSON(ctx context.Context, conn *websocket.Conn, gate *sync.Mutex, msg wsMessage) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	gate.Lock()
	defer gate.Unlock()
	return conn.Write(ctx, websocket.MessageText, raw)
}

func cloneTabs(in []TabInfo) []TabInfo {
	if len(in) == 0 {
		return []TabInfo{}
	}
	out := make([]TabInfo, len(in))
	copy(out, in)
	return out
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for i := 0; i < len(in); i++ {
		s := strings.TrimSpace(in[i])
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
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

func newID(prefix string) string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		panic("browser: crypto/rand unavailable: " + err.Error())
	}
	return prefix + hex.EncodeToString(buf)
}

func extractClientIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		first, _, _ := strings.Cut(xff, ",")
		if ip := strings.TrimSpace(first); ip != "" {
			return ip
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}
