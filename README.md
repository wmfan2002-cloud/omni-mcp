# omni-mcp

[简体中文文档 (README.zh.md)](./README.zh.md)

`omni-mcp` is a single-binary cross-platform MCP (Model Context Protocol) Hub, Zero-VPS Desktop Local Gateway, and Parallel Web Gemini 4 Orchestrator built in Go.

It connects both **local Coding Agents (Claude Code, OpenAI Codex CLI, Cursor, Windsurf, Gemini CLI)** and **Web AI Apps (Gemini, ChatGPT, Claude.ai)** to authorized folders across Windows, macOS, and Linux machines—and lets your local Coding Agent dispatch up to 8 parallel background **Gemini 4 Web** worker tabs through a companion Manifest V3 Chrome/Edge extension.

```text
Claude Code / Codex / Cursor / Web AI (Gemini · ChatGPT · Claude)
  │
  ▼  Streamable HTTP (/mcp · OAuth 2.1 PKCE or Static Bearer Token)
Omni-MCP (Desktop "Local Standalone Gateway" OR Linux VPS "Multi-Device Hub")
  ├──▶ os.Root Workstation Agents (Windows · macOS · Linux outbound WSS)
  └──▶ Chrome / Edge Extension (/agent/ws?role=browser) ──▶ 1–8 Background Gemini 4 Tabs
```

## Two Deployment Modes

1. **Zero-VPS Local Standalone Gateway (Desktop App)**: Launch `omni-mcp-desktop-windows-amd64.exe` on Windows or `Omni MCP.app` on macOS and switch to **Local Standalone Gateway**. Connect local CLI/IDE agents directly over `http://127.0.0.1:8485/mcp`, or publish an instant HTTPS `/mcp` URL for Web AI using the built-in zero-signup Cloudflare Quick Tunnel or embedded ngrok SDK.
2. **Multi-Device Self-Hosted VPS Hub**: Run `omni-mcp serve` behind HTTPS on a Linux VPS. Windows, macOS, and Linux workstations dial out over authenticated `wss://` (`/agent/ws`) with 1-click browser pairing at `/agents`—no inbound ports, public IPs, VPN, or static YAML device lists.

## Connecting Coding Agents & Web AI

Replace `https://mcp.example.com/mcp` below with your Hub endpoint, or use `http://127.0.0.1:8485/mcp` when running the Desktop Local Standalone Gateway.
- **Where to find your Static Bearer Token**: On the **Desktop Local Standalone Gateway**, copy it directly from the Gateway card in the console. On a **VPS Hub**, sign in as administrator at `https://mcp.example.com/agents` and open the **Static Bearer Token** card to view or 1-click copy your configured `auth.static_tokens` (plus ready-to-run Claude Code and MCP JSON snippets), or generate a new token with `omni-mcp gen-token`.

### 1. Claude Code (CLI & `.mcp.json`)

```bash
# Connect to a remote VPS Hub with a Static Bearer Token
claude mcp add --transport http omni-mcp https://mcp.example.com/mcp \
  --header "Authorization: Bearer <YOUR_STATIC_TOKEN>"

# Or connect directly to the Desktop Local Standalone Gateway on localhost
claude mcp add --transport http omni-mcp http://127.0.0.1:8485/mcp \
  --header "Authorization: Bearer <YOUR_LOCAL_GATEWAY_TOKEN>"
```

If OAuth 2.1 is enabled on your Hub, you can also omit `--header` and run `/mcp` inside Claude Code to authenticate in your browser. For repository-scoped `.mcp.json`:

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

### 2. OpenAI Codex CLI (`codex mcp add` & `~/.codex/config.toml`)

```bash
export OMNI_MCP_TOKEN="<YOUR_STATIC_TOKEN>"

codex mcp add omni-mcp \
  --url https://mcp.example.com/mcp \
  --bearer-token-env-var OMNI_MCP_TOKEN
```

Or add directly to `~/.codex/config.toml`:

```toml
[mcp_servers.omni_mcp]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "OMNI_MCP_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 1800
```

### 3. Cursor / Windsurf / Claude Desktop / Gemini CLI

Add to `~/.cursor/mcp.json` (or `~/.gemini/settings.json`):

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

### 4. Web AI Connectors (Gemini Web / ChatGPT / Claude.ai)

Add `https://mcp.example.com/mcp` as a custom MCP connector (for example named `omni-mcp`) and complete the OAuth 2.1 login prompt.
- **Gemini Web note**: Some Gemini Web builds send an unauthenticated `initialize` probe when validating custom connector URLs. Set `auth.allow_unauthenticated_initialize: true` in `config.yaml` if connector validation rejects `401` (`tools/list` and `tools/call` remain strictly authenticated).

## Parallel Web Gemini 4 Bridge (`gemini_web` + Chrome Extension v2.3.13)

You do **not** manually paste prompts into Gemini Web. Once the companion extension (`OmniMCP-Gemini-Extension.zip` / `browser-extension/omni-gemini-helper`) is loaded in Chrome or Edge and paired to your Hub or Local Gateway, any MCP-connected agent (Claude Code, Codex, Cursor) dispatches parallel workers directly via the built-in `gemini_web` tool:

1. **Load Extension**: Unzip `OmniMCP-Gemini-Extension.zip`, open `chrome://extensions/`, enable **Developer mode**, and click **Load unpacked** on `omni-gemini-helper`.
2. **1-Click Pair**: Open the extension popup, enter your Hub URL (`https://mcp.example.com`) or Local Gateway (`http://127.0.0.1:8485`), set **Default `@MCP` App Name** to your Gemini connector name (e.g. `omni-mcp`), and click **1-Click Pair Hub** (or paste your Local Gateway Static Bearer Token). Each browser profile generates a unique instance name (e.g. `chrome-win-a1b2`) so multiple PCs never collide.
3. **Dispatch Parallel Workers**: Create isolated `git worktree` directories and call `gemini_web`:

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
      "prompt": "Refactor the form validation components in /srv/project-wt-ui, run frontend tests, and save a summary to checkpoint."
    },
    {
      "label": "worker-api",
      "mcp_app": "omni-mcp",
      "new_tab": true,
      "mode": "chat",
      "model": "Hydrogen",
      "workspace_path": "/srv/project-wt-api",
      "checkpoint_key": "cp-api",
      "prompt": "Add OAuth refresh token validation and Go unit tests in /srv/project-wt-api, then save a summary to checkpoint."
    }
  ]
}
```

`timeout_sec` limits how long the MCP call waits and returns a progress snapshot when it expires; it does not stop the Gemini task. Only `action: "cancel"` requests cancellation. The extension's automatic stall recovery does not stop or resubmit turns managed by `gemini_web`.

### Supported Gemini 4 Controls

- **Mode (`mode`)**: `"chat"` or `"task"` (automatically selects or opens a fresh `/app` landing tab when mode switching is requested).
- **Model (`model`)**: `"Carbon"` (`"Pro"`), `"Neon"` (`"Thinking"`), `"Hydrogen"` (`"Fast"`), `"Auto"`, or compact composite strings such as `"Task/Carbon:High"`.
- **Thinking Level (`thinking_level`)**: `"low"` | `"medium"` | `"high"` (opens the `Thinking level` flyout on models that expose it such as `4 Carbon`, and skips cleanly on lightweight models such as `4 Hydrogen`).
- **Seamless Multi-Turn Continuation (`continue_task_id`)**: Pass `"continue_task_id": "<previous_task_id>"` to continue in the exact same Gemini conversation with a slim follow-up prompt (automatically re-opening the conversation URL in the background if the tab was closed).
- **Tab Lifecycle & Memory Cleanup (`action: "close_tab"`)**: Pass `{"action": "close_tab", "close_idle": true}` (or specific `"tab_id"` / `"tab_ids"`) after parallel waves to close finished idle conversation tabs while preserving blank `/app` landing tabs, active tasks, and unsent user drafts.
- **Zero-Config Anti-Recursion & Truthful `tool_changes`**: Using a single `/mcp` endpoint, `gemini_web` is automatically hidden from Web OAuth sessions so dispatched Gemini workers can never recursively spawn sub-tabs, while `wait` / `status` automatically attach live thinking step progress (`progress_text`) and ground-truth audited file/command mutations (`changed_files` & `tool_changes`).
- **Background Execution & Draft Protection**: Never overwrites tabs containing unsent user text or attachments, triggers `@omni-mcp` Connected App mention chips, auto-clicks MCP write approval cards with 6-layer circuit breakers, and detects completion in hidden background tabs without stealing window focus.

## Desktop Apps & CLI Agents

- **Windows Desktop**: Download `omni-mcp-desktop-windows-amd64.exe` from Releases and double-click (console-less native window, DPAPI token encryption, live SSE audit feed).
- **macOS Desktop**: Download `OmniMCP-Desktop-macos-arm64.zip` or `OmniMCP-Desktop-macos-amd64.zip`, move `Omni MCP.app` to `/Applications`, and run `xattr -cr "/Applications/Omni MCP.app"` once if Gatekeeper blocks unsigned open-source launch.
- **CLI Agent (Windows / Linux / macOS)**:

```powershell
.\omni-mcp-windows-amd64.exe agent `
  --hub https://mcp.example.com `
  --name office-pc `
  --allow-dir 'D:\Projects\App'
```

Shell execution (`shell` / `shell_output` / `shell_kill`) is **off by default**. Pass `--read-only` (or toggle **Read-Only Safety Mode** in `omni-mcp Console`) for zero-mutation code review and bug triage, or `--allow-exec` on standard non-admin accounts when trusted build/test execution is needed. File tools (`read`, `apply_patch`, `glob`, `search`) are confined to `--allow-dir` via Go `os.Root`, `omni-mcp Console` displays expandable Unified Diffs on every file write, and `git_inspect` provides read-only Git diffs/logs/commit reviews even when `--allow-exec` is disabled.

## Build & Test

Requires Go 1.25+ (and Node.js 18+ for browser extension tests):

```sh
go test ./... -count=1
node browser-extension/omni-gemini-helper/tests/run_all.js
make build
make build-all
```

## Community

- [LINUX DO](https://linux.do/): Welcome to share your experience, report issues, and suggest improvements.

## License

The Hub and Agent binaries are licensed under **GNU AGPL-3.0-or-later** (incorporating and modifying `runabout`, Copyright (C) 2026 noir017; set `server.source_url` to your corresponding source repository when operating a modified network service). The companion Chrome extension under `browser-extension/omni-gemini-helper` is licensed under the **MIT License**.
