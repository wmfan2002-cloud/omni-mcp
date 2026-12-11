# omni-mcp

`omni-mcp` 是一个用单 Go 二进制构建的跨平台 MCP（Model Context Protocol）控制枢纽、免服务器桌面独立网关与网页版 Gemini 并行调度桥接器。

它解决两件核心事情：
1. **让任何 AI 客户端安全操作你的本地与远端电脑**：无论是终端里的 **Claude Code、OpenAI Codex、Cursor、Gemini CLI**，还是浏览器里的 **Gemini、ChatGPT、Claude 网页版**，只需连入一个 `/mcp` 地址，即可在 `os.Root` 目录沙箱保护下读写文件、搜索代码、只读审查 Git 提交、按需运行终端命令并在多台 Windows / macOS / Linux 设备间无缝切换。
2. **让本地主控 Agent 并行调度多个网页版 Gemini 会话（`gemini_web`）**：配套 Chrome / Edge MV3 扩展运行在你日常已登录的浏览器中，无需手动去网页端复制粘贴提示词——Claude Code 或 Codex 直接调用 `gemini_web` 工具即可在后台静默开启多个 Gemini 4 标签页，自动切换 `Chat` / `Task` 模式、`Carbon` / `Neon` / `Hydrogen` / `Auto` 模型与 `Thinking level`（`Low` / `Medium` / `High`），自动点选 `@omni-mcp` 连接器芯片并全程自动点击工具授权确认，完工后统一回收结果。

```text
Claude Code / Codex / Cursor / 网页端 Gemini · ChatGPT · Claude
  │
  ▼  Streamable HTTP (/mcp · OAuth 2.1 PKCE 或 Bearer Token)
Omni-MCP（桌面版「免服务器本机网关」 或 Linux VPS「自托管多机 Hub」）
  ├──▶ os.Root 本机 / 多设备 Agent（Windows · macOS · Linux 反向 WSS 长连接）
  └──▶ Chrome / Edge 扩展（/agent/ws?role=browser）──▶ 1～8 个后台 Gemini 4 并行标签页
```

## 两种运行架构（任选其一）

| 架构模式 | 适用场景 | 网络要求 | 启动方式 |
| :--- | :--- | :--- | :--- |
| **模式 A：免服务器本机独立网关** | 单台 Windows / macOS 电脑直接使用，不想买服务器或配 Nginx | 零 VPS；本机 Agent 直连 `127.0.0.1:8485`，网页端 AI 可一键开启内置 Cloudflare 零注册隧道或 ngrok 固定域名 | 双击桌面应用 `omni-mcp-desktop-windows-amd64.exe` 或 `Omni MCP.app`，左侧切到「本机独立网关」 |
| **模式 B：多设备自托管 VPS Hub** | 同时串联公司电脑、家里电脑与多台 Linux 服务器，随时跨网切换 `target` | 一台带 HTTPS 域名的轻量 Linux VPS；所有个人电脑主动向外发起 `wss://` 连接，无需公网 IP 或端口映射 | VPS 运行 `omni-mcp serve`，各电脑运行桌面版或 `omni-mcp agent` 一键配对 |

## 快速接入各类 Coding Agent 与网页端 AI

假设你的 MCP 地址与静态 Bearer 令牌如下：
- **哪里获取 Static Bearer Token**：桌面「本机独立网关」可直接在控制台卡片一键复制；自建 VPS Hub 管理员登录 `https://mcp.example.com/agents` 管理中心后，可在页面内的 **「静态 Bearer Token（CLI / IDE 直连凭证）」** 卡片直接查看并一键复制已配置的 `auth.static_tokens`、Claude Code 挂载命令与 MCP JSON 配置（新配置时可用 `omni-mcp gen-token` 生成写入 `config.yaml`）。

- **远程 Hub 地址示例**：`https://mcp.example.com/mcp`
- **本机独立网关地址**：`http://127.0.0.1:8485/mcp`

### 1. 接入 Claude Code（CLI 与项目 `.mcp.json`）

在终端一行命令挂载（全局或当前项目均可）：

```bash
# 连接远程 VPS Hub（携带 Bearer Token）
claude mcp add --transport http omni-mcp https://mcp.example.com/mcp \
  --header "Authorization: Bearer <YOUR_STATIC_TOKEN>"

# 或连接桌面版「本机独立网关」（数据全程不出本机）
claude mcp add --transport http omni-mcp http://127.0.0.1:8485/mcp \
  --header "Authorization: Bearer <YOUR_LOCAL_GATEWAY_TOKEN>"
```

若服务端已开启 OAuth 2.1（未配静态 Header），也可直接执行 `claude mcp add --transport http omni-mcp https://mcp.example.com/mcp`，随后在 Claude Code 内输入 `/mcp` 按提示完成浏览器 OAuth 授权。

如果希望跟随项目共享配置，可在仓库根目录新建 `.mcp.json`（使用环境变量传入密钥，避免将明文令牌提交到 Git）：

```json
{
  "mcpServers": {
    "omni-mcp": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${OMNI_MCP_TOKEN}"
      }
    }
  }
}
```

接入后验证：运行 `claude mcp list`，或在对话中输入 `调用 servers 查看当前在线的设备和工作区`。

### 2. 接入 OpenAI Codex CLI（命令行与 `~/.codex/config.toml`）

Codex 原生支持 Streamable HTTP MCP 服务器并通过环境变量注入 Bearer 令牌：

```bash
export OMNI_MCP_TOKEN="<YOUR_STATIC_TOKEN>"

# 一行命令注册到 Codex
codex mcp add omni-mcp \
  --url https://mcp.example.com/mcp \
  --bearer-token-env-var OMNI_MCP_TOKEN
```

或者直接编辑 `~/.codex/config.toml`（本机独立网关把 `url` 换成 `http://127.0.0.1:8485/mcp` 即可）：

```toml
[mcp_servers.omni_mcp]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "OMNI_MCP_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 1800
```

> 提示：若在 Codex 中使用 `gemini_web(..., wait=true)` 阻塞等待网页版 Gemini 执行长耗时子任务，建议将 `tool_timeout_sec` 设为 `900`～`1800`（或使用异步 `wait=false` + `action="wait"` 回收）。

### 3. 接入 Cursor / Windsurf / Claude Desktop / Gemini CLI

在客户端的 `mcp.json`（如 `~/.cursor/mcp.json`）或 Gemini CLI `~/.gemini/settings.json` 中添加：

```json
{
  "mcpServers": {
    "omni-mcp": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_STATIC_TOKEN>"
      }
    }
  }
}
```

### 4. 接入网页端 AI（Gemini / ChatGPT / Claude.ai）

网页端 AI 要求公网 `https://` 地址与 OAuth 2.1 动态注册（桌面本机独立网关开启内置 Cloudflare 快速隧道或 ngrok 即可自动满足；自建 VPS Hub 默认自带 OAuth 2.1）：

1. 在 Gemini Web（Connected Apps / 自定义连接器）、ChatGPT（Connectors）或 Claude.ai（Integrations）中添加自定义 MCP URL：`https://mcp.example.com/mcp`，并为其命名（例如 `omni-mcp`）。
2. 在跳转出的 OAuth 登录页输入管理员账号密码完成一次授权。
3. **Gemini Web 接入注意**：部分版本的 Gemini Web 在校验自定义 MCP URL 时会先发一次不带令牌的 `initialize` 探测请求；若校验报 401，请在 Hub `config.yaml` 中将 `auth.allow_unauthenticated_initialize` 设为 `true`（仅放行匿名读取 `serverInfo`，工具列表与调用依然强制鉴权）。

## 配套浏览器插件与多标签页 Gemini 4 并行开发（`gemini_web` · v2.3.13）

**无需人工把任务复制到网页版 Gemini**：只要浏览器加载并配对了 `Omni-MCP Gemini Parallel Helper` 扩展，任何接入同一 `omni-mcp` 的本地主控 Agent（Claude Code / Codex / Cursor）即可直接调用 `gemini_web` 工具全自动并发派单。

### 工作流程与安装配对

1. **加载插件**：从 [GitHub Releases](https://github.com/wmfan2002-cloud/omni-mcp/releases) 下载 `OmniMCP-Gemini-Extension.zip` 解压（或使用源码目录 `browser-extension/omni-gemini-helper`）→ 浏览器打开 `chrome://extensions/` → 开启「开发者模式」→ 点击「加载已解压的扩展程序」选择该目录。
2. **配对上线**：
   - 点击浏览器右上角扩展图标，在 **Omni-MCP 本地 Agent 并行桥接** 卡片填入你的 Hub 地址（如 `https://mcp.example.com`）或本机独立网关地址（`http://127.0.0.1:8485`）；
   - 将 **默认开头触发的 @MCP 应用名** 设为你在 Gemini 网页端挂载连接器时起的名字（默认 `omni-mcp`）；
   - 远程 Hub 点击 **一键配对 Hub** 并在弹出的 `/agents` 页面批准（即使登录审批超过 30 秒，MV3 Service Worker 也会持久恢复配对会话）；本机独立网关直接粘贴控制台的 Static Bearer Token 点击 **保存并重连**。
   - 多台电脑同时安装扩展时，每台浏览器首次启动都会自动生成独立的实例名（如 `chrome-win-a1b2`），主控 Agent 可通过 `gemini_web(action="status")` 查看每台电脑的平台、IP、在线标签页与当前模型，或用 `browser` 参数定向派单。
3. **从 Claude Code / Codex 并发派单**：
   你可以在 Claude Code 或 Codex 中直接用自然语言下达并行任务：
   > “先用 `git worktree` 在同级目录切出 `wt-ui` 和 `wt-api` 两个独立工作树，然后调用 `gemini_web` 开两个新后台标签页：一个用 `Task` 模式 + `Carbon` 模型 + `high` 思考强度重构前端表单，另一个用 `Hydrogen` 模型补齐后端接口单测，跑完把结果合并回来。”

   底层对应的 `gemini_web` 调用示例：

```json
{
  "action": "dispatch",
  "wait": true,
  "timeout_sec": 900,
  "tasks": [
    {
      "label": "worker-ui",
      "mcp_app": "omni-mcp",
      "new_tab": true,
      "mode": "task",
      "model": "Carbon",
      "thinking_level": "high",
      "workspace_path": "D:\\Projects\\App-wt-ui",
      "checkpoint_key": "feat-ui",
      "prompt": "在 target=\"office-pc\" 的 D:\\Projects\\App-wt-ui 目录中完成表单组件重构并运行单测，完工后把改动文件列表存入 checkpoint。"
    },
    {
      "label": "worker-api",
      "mcp_app": "omni-mcp",
      "new_tab": true,
      "mode": "chat",
      "model": "Hydrogen",
      "workspace_path": "D:\\Projects\\App-wt-api",
      "checkpoint_key": "feat-api",
      "prompt": "在 target=\"office-pc\" 的 D:\\Projects\\App-wt-api 目录中补齐 OAuth 刷新接口单测并验证通过，完工后存入 checkpoint。"
    }
  ]
}
```

`timeout_sec` 只限制 MCP 调用等待并在到时返回进度快照，不会停止 Gemini 任务；只有 `action="cancel"` 会请求取消。扩展自动停滞恢复不会停止或重发由 `gemini_web` 管理的任务。

### `gemini_web` 支持的模式、模型与思考档位参数

- `mode`：`"chat"`（常规对话）或 `"task"`（Agent 任务模式；仅在新建对话或 `/app` 首页生效，指定切换模式时扩展会自动优先分配或新建 `/app` 标签页）。
- `model`：原生支持 Gemini 4 模型与通用别名：
  - `"Carbon"` / `"4 Carbon"` / `"Pro"`（代码与复杂工作）
  - `"Neon"` / `"4 Neon"` / `"Thinking"`（深度分析）
  - `"Hydrogen"` / `"4 Hydrogen"` / `"Fast"`（日常快速响应）
  - `"Auto"`（自动适配）
  - 也支持在 `model` 中直接写紧凑复合表达式，如 `"Task/Carbon:High"`、`"Chat/Hydrogen"`。
- `thinking_level`：`"low"` | `"medium"` | `"high"`（对提供 `Thinking level` 子菜单的高阶模型如 `4 Carbon` 自动展开子菜单点选；对无此子菜单的轻量模型如 `4 Hydrogen` 自动安全跳过）。
- 也可在浏览器扩展弹窗中预设全局默认的派单模式、模型与思考档位，Agent 未显式传参时自动按预设执行。
- **无感多轮续接与自动智能护栏（零额外配置）**：
  - **同端口防递归隔离**：无需拆分双端口，同一个 `/mcp` 端点对本地 CLI/IDE（Static Bearer）暴露 `gemini_web`，对网页端 OAuth 会话自动隐藏 `gemini_web`，从协议层杜绝被调度的 Gemini Worker 递归派单。
  - **多轮会话续接（`continue_task_id`）**：传入 `continue_task_id` 即可在原任务同一对话中继续追问，系统自动精简前置提示词头以节省上下文；即便原标签页已被关闭，插件也会在后台按原会话 URL 自动恢复续写。
  - **已完成标签页一键清理（`action="close_tab"`）**：多轮并行波次跑完后，可调用 `{"action": "close_tab", "close_idle": true}`（或传入 `tab_id` / `tab_ids`）安全关闭已完工且无草稿的历史对话标签页释放浏览器内存，默认自动保护运行中任务、`/app` 空白待命页与未发草稿页。
  - **实时思考进度与真实变更对账**：运行中自动回传 Gemini 4 `<spark-thinking-steps>` 实时推理进度（`progress_text`），完工回收时由 Hub 审计层自动附上子任务期间真实修改的文件列表（`changed_files`）与工具动作流水（`tool_changes`）。

## Agent 电脑接入（桌面端与命令行）

### 方式一：原生桌面控制台（Windows & macOS 推荐，双击即用）

- **Windows 桌面版**：从 [GitHub Releases](https://github.com/wmfan2002-cloud/omni-mcp/releases) 下载 `omni-mcp-desktop-windows-amd64.exe` 双击运行（无命令行黑框，独立桌面窗口启动 `omni-mcp Console`）。
- **macOS 桌面版**：下载 `OmniMCP-Desktop-macos-arm64.zip`（Apple Silicon）或 `OmniMCP-Desktop-macos-amd64.zip`（Intel），解压后将 `Omni MCP.app` 拖入「应用程序」双击启动。
  > 开源构建未附带 Apple 商业公证，macOS 首次启动若提示无法验证开发者，在终端执行一次 `xattr -cr "/Applications/Omni MCP.app"` 即可正常打开。

桌面控制台支持左侧栏一键切换 **「本机独立网关」** 与 **「连接远程 Hub」** 双模式（Cloudflare 快速隧道内置边缘连接注册就绪等待与限流快检，避免 1033 竞态），凭据使用 **Windows DPAPI** / **macOS Keychain** 系统级加密存储，提供**一键只读安全模式（`--read-only`）**、**可展开 Unified Diff 代码变更审计流**与一键急停。

### 方式二：命令行启动（Windows / Linux / macOS）

Windows PowerShell（标准非管理员用户即可；默认仅开放 `--allow-dir` 文件沙箱与只读 `git_inspect`，需执行终端命令时再显式加 `--allow-exec`）：

```powershell
.\omni-mcp-windows-amd64.exe agent `
  --hub https://mcp.example.com `
  --name office-pc `
  --allow-dir 'D:\Projects\App'
```

Linux / macOS：

```sh
./omni-mcp-linux-amd64 agent \
  --hub https://mcp.example.com \
  --name build-linux \
  --allow-dir /srv/projects
```

未配置静态环境变量时，命令行可一键发起 `/agents` 八位配对码审批，或在终端无回显安全输入令牌；配置后台服务时可注入按设备名映射的 `OMNI_AGENT_TOKEN_<NAME>`（如 `office-pc` 对应 `OMNI_AGENT_TOKEN_OFFICE_PC`）。

## 自建 Linux VPS Hub 部署

裸机默认监听回环 `127.0.0.1:8485`，由外层 Nginx / Caddy / Cloudflare Tunnel 提供 HTTPS 并将 `/mcp` 与 `/agent/ws` 转发至 `127.0.0.1:8485`（Nginx WebSocket 配置可直接参考 `deploy/nginx-agent-ws.conf.example`，浏览器插件复用同一 `/agent/ws?role=browser` 路径，无需额外改 Nginx）。

```sh
# 1. 编译并安装二进制
make build
sudo install -m 0755 bin/omni-mcp /usr/local/bin/omni-mcp

# 2. 生成管理员密码哈希与静态令牌，编辑 /etc/omni-mcp/config.yaml
omni-mcp hash-password
omni-mcp gen-token
sudo install -d -m 0750 /etc/omni-mcp
sudo cp configs/config.example.yaml /etc/omni-mcp/config.yaml
sudoedit /etc/omni-mcp/config.yaml

# 3. 启动 systemd 服务并自检
sudo cp deploy/omni-mcp.service /etc/systemd/system/omni-mcp.service
sudo systemctl daemon-reload
sudo systemctl enable --now omni-mcp
curl http://127.0.0.1:8485/healthz
```

## 内置 11 项跨端工具与省流自愈机制

| 工具名 | 权限边界 | 说明 |
| :--- | :--- | :--- |
| `servers` | 默认启用 | 探测所有在线主机、工作区路径、命令开关状态，并自动发现项目内的 `AGENTS.md` / `CLAUDE.md` |
| `gemini_web` | 需配对浏览器扩展 | 并发调度 1～8 个后台网页版 Gemini 4 标签页（`status` / `dispatch` / `wait` / `cancel`），支持模式/模型/思考档位自动切换与结果回收 |
| `checkpoint` | 16 KB 省流门禁 | 读写结构化任务交接检查点（`save` / `load` / `list` / `delete`），支持跨会话、换号接力与工作区文件同步 |
| `glob` | `os.Root` 沙箱 | 按通配符高速枚举工作区文件（支持按修改时间、路径或大小排序） |
| `read` | `os.Root` 沙箱 | 支持单文件 `ranges` 多区间合并、单轮 `paths` 批量读 10 个文件、`head_bytes` 大日志预览及远端图片自动缩放读取 |
| `search` | `os.Root` 沙箱 | 高速正则/字面量检索，自动裁剪压缩单行并限制 48 KB 上下文预算 |
| `apply_patch` | `os.Root` 沙箱 | 按无行号上下文补丁原子级修改/新建/重命名/删除多文件，冲突时返回精确行号重读自愈提示 |
| `git_inspect` | 免 `--allow-exec` 只读 | 无需开放 Shell 权限即可安全查看 `status`、`diff`、`log`、`show` 及生成提交审查数据包（禁用外部 Git Hook） |
| `shell` | 默认关闭（需 `--allow-exec`） | 在目标机器执行命令；默认开启 `compact="auto"` 智能折叠编译测试刷屏噪音（头 1/3 + 尾 2/3 保错截断 + 原始日志落盘） |
| `shell_output` | 需 `--allow-exec` | 增量读取后台进程输出，或按行分页翻阅已落盘的完整原始日志 |
| `shell_kill` | 需 `--allow-exec` | 向后台进程组发送信号，干净清理整个子进程树 |

## 构建与测试

需要 Go 1.25+（浏览器扩展测试需 Node.js 18+）：

```sh
go test ./... -count=1
node browser-extension/omni-gemini-helper/tests/run_all.js
make build
make build-all
```

## 社区

- [LINUX DO](https://linux.do/)：欢迎在社区交流使用体验、反馈问题与提出改进建议。

## 安全边界与开源许可

- **目录沙箱 vs. 终端命令边界**：所有原生文件工具（`read` / `apply_patch` / `search` / `glob`）均通过 Go `os.Root` 严格限制在 `--allow-dir` 目录内，阻断 `../` 与符号链接/重解析点逃逸；但 `--allow-exec` 一旦开启，终端命令即拥有启动 Agent 的本地操作系统用户权限，请仅在非管理员账户下对可信客户端开启。
- **Windows Shell 语法约定**：Windows Agent 优先调用 `pwsh.exe`，未安装时回退至 Windows PowerShell 5.1；多条命令请使用分号 `;` 连接，不要使用 `&&` 或 `||`。
- **许可证**：服务端与客户端主程序采用 **GNU AGPL-3.0-or-later** 开源（包含并修改自 `runabout`, Copyright (C) 2026 noir017；公开部署修改后的网络服务时请通过 `server.source_url` 提供对应源码）；`browser-extension/omni-gemini-helper` 浏览器扩展目录采用 **MIT License**。
