# Privacy Policy for Omni-MCP Gemini Parallel Helper

**Last updated:** 2026-12-09  
**Extension Version:** 2.3.11

## 1. Overview
Omni-MCP Gemini Parallel Helper ("the Extension", derived from the MIT-licensed KenEasy Gemini MCP Auto Helper v2.2) is an open-source browser extension for Google Gemini (`https://gemini.google.com/*`). It automates MCP (Model Context Protocol) tool permission approvals, continuation chips, default model locking, and—when explicitly configured by the user—bridges local Coding Agents to parallel Gemini Web tabs through the user's own `omni-mcp` Hub or Local Standalone Gateway.

This Extension operates locally inside your browser. **It includes zero third-party analytics or telemetry, and never transmits data to any server other than the user-configured `omni-mcp` Hub or Local Standalone Gateway (`127.0.0.1` / self-hosted HTTPS domain).**

## 2. Information Handled by the Extension
The Extension interacts with Google Gemini tabs (`https://gemini.google.com/*`) and user-configured `omni-mcp` endpoints:
- **Button Labels & Confirmation Dialogs**: The Extension inspects visible button and chip texts (e.g. "Always allow", "Continue", "↪ Yes") to perform automated clicks as configured by the user.
- **Optional Omni-MCP Parallel Bridge**: When enabled and paired by the user with a self-hosted `omni-mcp` Hub or Desktop Local Standalone Gateway, the Extension maintains an authenticated WebSocket connection (`/agent/ws?role=browser`) to receive user-dispatched prompts (`gemini_web`), report tab availability (busy / draft / mode / model), and return the resulting Gemini assistant text to the user's own `omni-mcp` instance. No Hub URL is preconfigured by default.
- **Local User Preferences & Per-Chat Overrides**: Global settings (such as cooldown delays, breaker limits, theme/language, HUD position coordinates, and custom keywords), daily click statistics, and per-conversation override flags / isolated emergency-stop states (`gmah_chat_overrides_v1`) are stored solely on your local device via Chrome's `chrome.storage.local` API (with `localStorage` fallback for HUD layout).
- **Zero Third-Party Telemetry**: No third-party SDKs, analytics services (such as Google Analytics or Mixpanel), advertising trackers, or telemetry beacons are embedded in this Extension.

## 3. Network Communications
- By default (with no Hub URL configured), the Extension makes **zero network connections**.
- When the user configures an `omni-mcp` Hub URL (e.g., `https://mcp.example.com` or `http://127.0.0.1:8485`) and pairs or enters a Bearer token, the Extension connects solely to that endpoint's `/agent/pair/*` and `/agent/ws?role=browser` routes.
- The Extension never loads or executes remote code.

## 4. Permissions Usage
- `storage`: Used solely to persist global user preferences, daily local click statistics, and per-conversation override / isolated emergency-stop settings (`gmah_chat_overrides_v1`) on your local device.
- `tabs`: Used to verify if the active tab is Google Gemini, read its conversation path for per-chat control matching, toggle `autoDiscardable` on background-enabled Gemini tabs to prevent premature discarding, and bring the tab to focus when clicking a desktop alert notification.
- `alarms`: Used to schedule periodic background heartbeat checks, minimized-window follow-up wakeups, and post-sleep/background continuation ticks in the Manifest V3 service worker so that tasks do not stall while the browser window is minimized, inactive, or waking from sleep.
- `scripting`: Used exclusively on `https://gemini.google.com/*` tabs to (1) inject bundled content scripts into already-open Gemini tabs upon install or update without requiring a browser restart, and (2) run a strictly local, self-contained `world: "MAIN"` click helper (`mainWorldClickByToken`) and lightweight renderer wake ping when background, minimized, or unfocused tab throttling affects isolated-world clicks on Shadow DOM or Angular Material chips. No remote code is fetched or executed.
- `notifications`: Used solely to display native operating system desktop alerts when an MCP tool execution or Gemini text generation hangs or stalls longer than the user-configured timeout threshold or when a safety circuit breaker trips.
- Host Permissions (`https://gemini.google.com/*`, `http://127.0.0.1/*`, `http://localhost/*`, `https://*/*`): DOM automation scripts run exclusively on `https://gemini.google.com/*`. Broader host permissions are used solely so the Manifest V3 service worker can initiate authenticated pairing and WebSocket connections to whichever self-hosted HTTPS domain or localhost port the user configures for `omni-mcp`.

## 5. Children's Privacy
The Extension does not knowingly collect or solicit any information from anyone under the age of 13.

## 6. Open Source & Auditability
The Extension is open source under the MIT License (incorporating KenEasy Gemini MCP Auto Helper v2.2, Copyright 2026 KenEasy Open Source Projects). Source code is available at:  
https://github.com/wmfan2002-cloud/omni-mcp/tree/main/browser-extension/omni-gemini-helper

## 7. Contact
If you have questions regarding this Privacy Policy or the Extension's security practices, please open an issue at:  
https://github.com/wmfan2002-cloud/omni-mcp/issues
