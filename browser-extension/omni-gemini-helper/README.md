# Omni-MCP Gemini Parallel Helper (v2.3.0)

`omni-mcp` 官方配套浏览器插件（基于 [KenEasy Gemini MCP Auto Helper v2.2](https://github.com/ngiken/KenEasy-Gemini-MCP-Auto-Helper) MIT 开源基础升级，融合了 [MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G) 的富文本/回复轮次门控与 [Web2Term](https://github.com/naledao/Web2Term) 的未发草稿保护与队列协议）。

它让你的**本地 Coding Agent（Claude Code / Codex / OpenCode / Cursor 等）**直接通过 `omni-mcp` 的 `gemini_web` 工具并行调度 **1～N 个真实浏览器中的 Gemini 网页标签页**：

- **自动 `@MCP` 标签唤起**：在 Gemini 网页富文本输入框开头自动输入 `@m2f`（或 `@omni-mcp`）并点选 Connected App 标签芯片（弹窗未出现时自动回退 `@mcp_app` 文本前缀），确保网页版 Gemini 100% 路由到本地工具集。
- **全自动放行「始终允许」与后台防休眠**：完整保留 KenEasy v2.2 的 MCP 权限穿透、默认模型锁定、6 层防刷额度熔断、切屏/最小化 `MAIN` 世界穿透点击与 19.5s MV3 Service Worker 保活。
- **零风控特征 + 草稿防误伤**：运行于日常真实已登录 Chrome 扩展沙箱（不开启 `--remote-debugging-port`、无 CDP `Runtime.enable` 指纹），遇到你正在手打草稿或挂了附件的标签页会自动跳过并在后台新建独立 `/app` 标签页，多任务并发自动按 650ms 拟人错峰投递。
- **免改 Nginx 一键配对**：复用 `omni-mcp` 现有的 `/agent/ws?role=browser` WebSocket 升级通道与 `/agents` 设备审批中心，点一下「一键配对 Hub」即可持久连接自建 Hub（如 `https://mcp.wmxs.cloud`）或本机独立网关（`http://127.0.0.1:8485`）。

## 快速上手（3 步跑通并行开发）

1. **加载插件**：打开 Chrome / Edge 访问 `chrome://extensions/`，开启右上角「开发者模式」，点击「加载已解压的扩展程序」，选择本目录 `browser-extension/omni-gemini-helper`。
2. **配对连接 `omni-mcp`**：
   - 点击浏览器右上角扩展图标，在 **「Omni-MCP 本地 Agent 并行桥接」** 卡片中确认 Hub 地址（如 `https://mcp.wmxs.cloud` 或本机网关 `http://127.0.0.1:8485`）与默认 `@MCP` 应用名（你在 Gemini Connected Apps 中给 `omni-mcp` 起的名字，如 `m2f` 或 `omni-mcp`）；
   - 点击 **「🔗 一键配对 Hub」**，在自动弹出的 Hub `/agents` 页面点击批准，状态徽标即变为绿色的 **`已连接 · N 页`**（也可直接粘贴静态 Bearer Token 点击「保存并重连」）。
3. **本地 Coding Agent 并发派单**：
   本地 Agent 先用 `git worktree` 切出隔离目录，随后调用 `omni-mcp` 内置的 `gemini_web` 工具即可一行并发派单：

{
  "action": "dispatch",
  "tasks": [
    {
      "label": "worker-ui",
      "mcp_app": "m2f",
      "workspace_path": "/srv/project-wt-ui",
      "checkpoint_key": "cp-ui",
      "prompt": "重构登录与表单校验组件，跑通前端单测后保存检查点"
    },
    {
      "label": "worker-api",
      "mcp_app": "m2f",
      "workspace_path": "/srv/project-wt-api",
      "checkpoint_key": "cp-api",
      "prompt": "实现 OAuth 刷新接口并补齐 Go 单元测试后保存检查点"
    }
  ]
}

派发后本地 Agent 可继续并行写主干代码，随后调用 `gemini_web(action="wait", task_ids=[...])` 与 `checkpoint(action="load", key="cp-ui")` 回收并合并各工作树分支。

## 运行自动化测试

node tests/run_all.js
