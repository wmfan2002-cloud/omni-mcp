# Omni-MCP Gemini Parallel Helper (v2.3.13)

`omni-mcp` 官方配套 Chrome / Edge (Manifest V3) 浏览器扩展。基于 [KenEasy Gemini MCP Auto Helper v2.2](https://github.com/ngiken/KenEasy-Gemini-MCP-Auto-Helper) (MIT) 深度构建，融合 [MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G) 的富文本轮次门控与 [Web2Term](https://github.com/naledao/Web2Term) 的未发草稿保护协议。

## 核心作用：无需手动去网页端粘提示词

本插件**不需要人工把任务复制到网页版 Gemini**。它的完整工作链路是：

```text
Claude Code / Codex / Cursor（本地主控 Agent）
  ──▶ 调用 omni-mcp 内置的 gemini_web 工具
  ──▶ Omni-MCP Hub 或桌面本机独立网关（/agent/ws?role=browser）
  ──▶ 本浏览器扩展（真实登录态 Chrome / Edge，零 CDP 调试指纹）
  ──▶ 后台自动新建 / 复用 gemini.google.com 标签页
      · 自动切换 Chat / Task 模式、Gemini 4 模型（Carbon / Neon / Hydrogen / Auto）与 Thinking level（Low / Medium / High）
      · 自动键入并点选 @omni-mcp 连接器芯片，粘贴并提交子任务
      · 全程毫秒级自动点击 MCP 工具写入「始终允许 / 允许」确认卡片
      · 后台隐藏标签页免聚焦检测生成完毕，将精简回复回传给本地主控 Agent
```

## 关键特性

- **Gemini 4 全套控件自动驱动**：由 MV3 Service Worker 主世界无节流直驱，支持按任务参数或扩展默认项自动切换 `Chat` / `Task` 模式、`Carbon` (`Pro`) / `Neon` (`Thinking`) / `Hydrogen` (`Fast`) / `Auto` 模型，以及高阶推理模型下的 `Thinking level`（`Low` / `Medium` / `High`）。
- **后台发送按钮 DOM 直点与瞬时唤醒兜底**：主世界直连 Quill 实例与 `ClipboardEvent('paste')` 同步激活发送按钮，穿透后台 `opacity: 0` 冻结动画直接点击发送按钮 DOM；遇到极端节流后台页时自动瞬时激活点击发送按钮并毫秒级切回原标签页。
- **自动 `@MCP` 连接器芯片唤起**：自动在输入框开头输入 `@omni-mcp`（或自定义连接器名）并点选 Connected App 芯片，确保网页版 Gemini Worker 直接回调同一套本地工作区工具。
- **草稿保护与 6 层防烧额熔断**：自动跳过任何含未发送文字或附件草稿的标签页，空闲页不足时以 `active: false` 在后台静默新建 `/app` 标签页；内置单任务上限、每日上限与独立会话急停熔断。Omni 托管任务由主控 Agent 管理超时与续接，不会被通用停滞恢复计时器自动停止或重发。
- **低开销多波次并行与标签页内存回收（`close_tab`）**：消除多标签页高频 DOM/重排风暴，内置发送前异步历史会话跳转拦截与弯引号 `Don’t allow` 授权识别锁（防止等待授权期间误判完工），并支持通过 `gemini_web(action="close_tab", close_idle=true)` 一键清理已完工空闲标签页释放内存。
- **零 Nginx 改动一键配对**：复用 `omni-mcp` 现有的 `/agent/ws?role=browser` 升级通道与 `/agents` 设备审批页，每台电脑首次安装自动生成唯一浏览器实例名（如 `chrome-win-a1b2`），多机同时在线互不顶号。

## 三步配置流程

### 1. 在浏览器加载扩展

1. 从 GitHub Release 下载 `OmniMCP-Gemini-Extension.zip` 并解压到本地固定目录（或直接使用源码中的 `browser-extension/omni-gemini-helper` 目录）。
2. 打开 Chrome 或 Edge 访问 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击左上角 **加载已解压的扩展程序**，选定 `omni-gemini-helper` 文件夹。

### 2. 配对连接 Omni-MCP（二选一）

先在 `gemini.google.com` 的连接器（Connected Apps）中挂载你的 `omni-mcp` `/mcp` 地址，记下连接器名称（例如 `omni-mcp`）。随后点击浏览器工具栏中的扩展图标，在 **Omni-MCP 本地 Agent 并行桥接** 卡片中配置：

- **连接自建 VPS Hub**：
  1. `Omni-MCP Hub / 本机网关地址` 填入 `https://mcp.example.com`（替换为你的 Hub 域名）；
  2. `默认开头触发的 @MCP 应用名` 填入 `omni-mcp`（无需带 `@`）；
  3. 点击 **一键配对 Hub**，在自动弹出的 `/agents` 审批页点击批准，状态徽标即变为 **已连接 · N 页**。
- **连接桌面版免服务器本机独立网关**：
  1. 在 `omni-mcp` 桌面控制台启动「本机独立网关」；
  2. 扩展地址填入 `http://127.0.0.1:8485`，粘贴桌面控制台显示的 **Static Bearer Token**，点击 **保存并重连** 即可上线。

### 3. 从本地 Coding Agent 并行派单

在 Claude Code、Codex 或 Cursor 中挂载同一个 `omni-mcp` 服务后，本地主控 Agent 即可配合 `git worktree` 调用 `gemini_web` 并发调度最多 8 个网页版 Gemini 会话：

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
      "workspace_path": "/srv/project-wt-ui",
      "checkpoint_key": "cp-ui",
      "prompt": "重构登录与表单校验组件，跑通前端单测后将改动摘要写入 checkpoint"
    },
    {
      "label": "worker-api",
      "mcp_app": "omni-mcp",
      "new_tab": true,
      "mode": "chat",
      "model": "Hydrogen",
      "workspace_path": "/srv/project-wt-api",
      "checkpoint_key": "cp-api",
      "prompt": "补齐 OAuth 刷新接口参数校验与 Go 单元测试后将改动摘要写入 checkpoint"
    }
  ]
}
```

> `model` 字段同样支持紧凑复合写法，例如 `"Task/Carbon:High"` 或 `"Chat/Hydrogen"`。

## 运行自动化测试

```sh
node tests/run_all.js
```
