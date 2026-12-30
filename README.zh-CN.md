# any-use

[![CI](https://github.com/JaggerH/any-use/actions/workflows/ci.yml/badge.svg)](https://github.com/JaggerH/any-use/actions/workflows/ci.yml)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0%20(MIT%20%2B%20NO%20CLAUDE)-black.svg)](./LICENSE)

**面向 AI Agent 的四端统一极简执行脚手架：Browser + Desktop + Android + iOS。**

零大脑、零收件箱、零网站 Recipe、零自研 Chrome 扩展、零手搓底层引擎。统一 6 个原子动词（`targets` / `snapshot` / `act` / `wait` / `screenshot` / `session`）、统一 Target URI、统一 JSON Envelope；主入口为 **CLI + 一页 `SKILL.md`**，并附带严格仅 6 个工具的 MCP Server（stdio + Streamable HTTP）。

```bash
any-use targets --json
any-use snapshot browser:chrome:1 -i --json
any-use act browser:chrome:1 click --ref @e1 --json
any-use wait browser:chrome:1 --text "Order placed" --timeout 5000 --json
```

## 核心特性

- **官方上游薄封装 —— 绝不手搓底层引擎**：Browser → Google `chrome-devtools-mcp`（默认热通道）或 Vercel `agent-browser` CLI（回退 / 显式覆盖）；Desktop → `agent-desktop` / `open-computer-use` / `orca computer`；Android + iOS → `@mobilenext/mobile-mcp`。不重写 CDP/AX、uiautomator XML、simctl 或 WDA，只把上游工具 I/O 极薄映射到六动词协议，并原样透传 `challenge_detected`。
- **CLI + `SKILL.md` 优先**：核心循环 `targets → snapshot → act → wait`，适配 Orca、Claude Code、Codex、OpenCode、Antigravity 等任意 Agent。
- **严格 6 工具 MCP**：`any_targets` / `any_snapshot` / `any_act` / `any_wait` / `any_screenshot` / `any_session`，支持 stdio 与 Streamable HTTP。
- **`@eN` 短引用 + 增量 `treeDiff`**：交互/查询过滤、`maxNodes`/`maxDepth` 截断提示、`~` 变更行与 `-` 移除区间；结构新增/重排自动回落全量树。
- **可机读错误码 + `sideEffectDelivered`**：16 个标准错误码，明确告诉 Agent 重试是否安全（`no` / `maybe` / `yes`）。
- **声明式 `wait`**：`--text` / `--gone` / `--enabled` + 超时；`SKILL.md` 严禁 `sleep` 轮询，严禁绕过登录与验证码。
- **跨 Agent 会话租约**：`session acquire / release / list / status`，防止多个 Agent 同时踩踏同一 target。
- **离线 MockDriver**：`--mock` 即可体验完整 Browser + Desktop 沙箱，零外部依赖，适合单测与 CI。

## 官方上游薄封装哲学（Thin Official Upstream Wrapper）

**原则：直接薄封装并内置官方/主流上游引擎，严禁手搓半成品底层引擎。**

**官方上游引擎已内置在 `any-use` 中**——只需安装 `any-use`，无需单独全局安装 `agent-browser`、`agent-desktop`、`chrome-devtools-mcp` 或 `mobile-mcp`。各驱动通过 `createRequire` 从 `node_modules` 解析内置 JS 入口，并用 `process.execPath` 启动（`node <entry> ...`），在 Windows / Linux / macOS 上行为一致，不依赖 PATH shim 或 `npx -y` 冷启动。显式 `options.bin` / `command` / 环境变量覆盖以及系统 PATH / `npx` 仍作为回退保留。

| 端 | 内置官方/主流上游引擎 | any-use 驱动 | 开启 / 可选回退 |
| --- | --- | --- | --- |
| Browser | Google `chrome-devtools-mcp`（`--autoConnect`，默认热通道）· Vercel `agent-browser` CLI（`--auto-connect` / `--cdp <url>`、`--session <id>`，回退 / 显式覆盖） | `@any-use/driver-browser` | 在 `chrome://inspect/#remote-debugging` 开启 Chrome/Edge 远程调试（或传 `--cdp-url`），无需全局安装（可选回退：`npm i -g agent-browser` / `npx -y chrome-devtools-mcp@latest --autoConnect`） |
| Desktop | `agent-desktop` · `open-computer-use`（`ocu`）· `orca computer` | `@any-use/driver-desktop` | 自动使用内置 `agent-desktop`；授予辅助功能 + 屏幕录制权限。可选备选：`npm i -g open-computer-use`（通过 `open-computer-use mcp` / `ocu mcp` 提供 stdio MCP）或已安装 `orca computer` 的 Orca |
| Android | `@mobilenext/mobile-mcp` | `@any-use/driver-android` | 已内置；安装 Android platform-tools（`adb`），并启动已开 USB 调试的模拟器/真机 |
| iOS | `@mobilenext/mobile-mcp` | `@any-use/driver-ios` | 已内置；安装 Xcode，并启动 iOS 模拟器或连接已配对设备 |

- 驱动只做极薄适配：调用官方 CLI / MCP 工具，再归一化为 Target URI、`@eN` 引用 + `treeDiff`（核心 `buildSnapshot`）、动作、等待、截图与统一错误码。
- `capabilities()` 自动探测并回报 `installed: true/false`、实际上游引擎与内置/PATH 状态；Chrome/Edge 需按提示开启 `chrome://inspect/#remote-debugging` 或传入 CDP URL。
- 上游缺失时明确返回 `unsupported_capability` 与一键配置指引，绝不悄悄退回半成品自研实现。
- 全部测试离线：可注入 `ExecCommandFn` / `McpToolCaller`，配合假本地子进程与 MCP `InMemoryTransport`，零真实浏览器/手机/外网依赖。

## 30 秒上手

需要 Node.js 20+（CI 使用 Node 22）与 pnpm。

```bash
git clone https://github.com/JaggerH/any-use.git
cd any-use
pnpm install
pnpm build

node packages/cli/dist/bin.js targets --mock --json
node packages/cli/dist/bin.js snapshot browser:chrome:1 --mock -i --json
node packages/cli/dist/bin.js act browser:chrome:1 click --ref @e1 --mock --json
node packages/cli/dist/bin.js wait browser:chrome:1 --text "Order placed" --timeout 5000 --mock --json
```

> 发布后可直接 `npx -y any-use ...`，二进制与源码构建完全一致。

## CLI 速查

```bash
any-use targets [--surface browser|desktop|android|ios] [--capabilities] [--json] [--mock]
any-use snapshot <target> [-i|--interactive] [--query <text>] [--max-nodes <n>] [--full-tree] [--json] [--mock]
any-use act <target> <kind> [--ref @e1] [--text "..."] [--url "..."] [--key Enter] [--direction down] [--expression <js>] [--file <path>]... [--selector <css>] [--foreground] [--json] [--mock]
any-use wait <target> [--text "..."] [--gone "..."] [--enabled @e1|"按钮名"] [--timeout <ms>] [--json] [--mock]
any-use screenshot <target> [--out <file>] [--full-page] [--format png|jpeg|webp] [--json] [--mock]
any-use session acquire|release|list|status [target] [--owner <name>] [--session <id>] [--ttl <ms>] [--json]
any-use doctor [--json]
any-use relay serve [--host 127.0.0.1] [--port 8766] [--token <secret>] [--allow-insecure-localhost] [--allow-eval] [--upload-dir <dir>]... [--mock]
any-use skills print
any-use skills install [--agent claude|codex|orca|generic] [--dir <path>]
any-use mcp [--transport stdio|http] [--host 127.0.0.1] [--port 8765] [--allow-eval] [--upload-dir <dir>]... [--mock]
```

- `--json` 始终输出单个 JSON Envelope；成功退出码 `0`，失败退出码 `1`。
- `targets` 不带 `--surface` 时容忍单端失败：返回可用端设备，失败端记录在 `data.unavailable`；显式 `--surface <name>` 仍会明确报错。
- Relay/MCP 默认安全：`eval` 默认拒绝，需 `--allow-eval` 或 `ANY_USE_ALLOW_EVAL=1` 开启；`upload` 默认拒绝，需 `--upload-dir <dir>`（可重复）或 `ANY_USE_UPLOAD_DIRS`（按路径分隔符拆分）配置允许目录。路径会解析符号链接与 `..` 并校验必须位于允许目录内。CLI `act` 同样支持 `--allow-eval` / `--upload-dir`。
- 动作类型：`click`、`right-click`、`type`（追加）、`fill`（覆盖）、`press`/`key`、`scroll`、`navigate`/`goto`/`open`、`focus`、`hover`、`tab-open`（`--url`）、`tab-close`、`eval`（`--expression <js>`）、`upload`（`--ref`/`--selector` + 可重复 `--file <path>`）。
- 目标命令支持 `--cdp-url <url>`（或 `ANY_USE_CDP_URL`）与 `ANY_USE_BROWSER_ENGINE=chrome-devtools-mcp|agent-browser`（默认优先常驻 `chrome-devtools-mcp` stdio MCP，`agent-browser` 为回退 / 显式覆盖）。
- 远端目标 `remote:<host>/<innerTarget>` 通过可重复的 `--relay <host>=<url>[,token=<secret>]` 或 `ANY_USE_RELAYS`（JSON 主机映射）转发；`--mock` 为离线演示驱动（Browser + Desktop），状态持久化在 `~/.any-use/`，多命令流程可连贯执行。
- 人机验证默认仍返回 `challenge_detected` 交给人处理；显式设置 `ANY_USE_CHALLENGE_POLICY=auto` 后启用可插拔解题链。浏览器端内置 ddddocr 插件（文字码 / 滑块缺口），可接 `ANY_USE_DDDDOCR_URL` 指向 `python -m ddddocr api` 侧车或设置 `ANY_USE_DDDDOCR_AUTOSTART=1` 自动启动；`ANY_USE_CHALLENGE_ARTIFACT_DIR` 保存 JSON 证据，`ANY_USE_CHALLENGE_MAX_ATTEMPTS` 限制尝试次数。副作用动作解题成功但未重放时返回 `challenge_resolved`。

## Target URI

| 端 | 形式 |
| --- | --- |
| Browser | `browser:chrome`、`browser:chrome:<tabId>`、`browser:edge`、`browser:edge:<tabId>` |
| Desktop | `desktop:app/<name>`、`desktop:window/<id>` |
| Android | `android:<serial>` |
| iOS | `ios:sim/<udid>`、`ios:device/<udid>` |
| 远端 | `remote:<host>/<innerTarget>`，如 `remote:cortana/browser:chrome:123` |

## `any-use doctor`

```bash
any-use doctor          # 可读状态表：Node 版本 + 四端（Ready / Not Installed、检测到的官方引擎、安装命令）+ 已配置 Relay
any-use doctor --json   # 输出标准 AnyEnvelope（node / surfaces / relays / allReady）
```

`doctor` 并行调用四端官方上游薄封装驱动的 `capabilities()`，报告检测到的引擎名；缺失时逐端给出精确 1 行官方安装/开启命令，并检查 `ANY_USE_RELAYS` 中每个 Relay 主机的 `GET /health`。

## `any-use relay serve`

```bash
any-use relay serve --host 127.0.0.1 --port 8766 --token $ANY_USE_RELAY_TOKEN
any-use relay serve --host 127.0.0.1 --port 8766 --allow-insecure-localhost --mock
```

启动 `@any-use/relay` HTTP Relay（120s keepAlive、Bearer 鉴权、`POST /v1/{targets,snapshot,act,wait,screenshot,session}` 与公开 `GET /health`，优雅处理 `SIGINT`/`SIGTERM`）。客户端随后可用 `--relay cortana=http://<host>:8766,token=...` 或 `ANY_USE_RELAYS='{"cortana":{"url":"http://<host>:8766","token":"..."}}'` 转发 `remote:<host>/<innerTarget>`：

```bash
node packages/cli/dist/bin.js snapshot remote:cortana/browser:chrome:1 --json
node packages/cli/dist/bin.js act remote:cortana/desktop:app/Notes right-click --ref @e1 --json
```

`--allow-insecure-localhost` 仅允许无 Token 绑定 `127.0.0.1`/`::1`，用于本地测试。

## `SKILL.md` 与 MCP 配置

```bash
any-use skills print
any-use skills install --agent claude   # ~/.claude/skills/any-use/SKILL.md
any-use skills install --agent codex    # ~/.codex/skills/any-use/SKILL.md
any-use skills install --agent orca     # ~/.orca/skills/any-use/SKILL.md
any-use skills install --dir ./skills   # ./skills/SKILL.md
```

MCP 仅注册 6 个工具，返回与 CLI 相同的 JSON Envelope：

- Claude Code：`claude mcp add any-use -- npx -y any-use mcp`
- Claude Desktop / `.mcp.json`：
  ```json
  { "mcpServers": { "any-use": { "command": "npx", "args": ["-y", "any-use", "mcp", "--mock"] } } }
  ```
- Codex（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.any-use]
  command = "npx"
  args = ["-y", "any-use", "mcp"]
  ```
- Orca / StreamLine：`any-use mcp --transport http --host 127.0.0.1 --port 8765`，端点 `http://127.0.0.1:8765/mcp`（显式设置 `keepAliveTimeout=120s` 与 `headersTimeout=125s`，避免 Go `net/http` 客户端 5s 空闲断连 EOF）。

## 架构分层

```
Orca · Claude Code · Codex · OpenCode · Antigravity · StreamLine
        │ CLI + SKILL.md              │ MCP stdio / Streamable HTTP
        ▼                              ▼
   any-use CLI                  @any-use/mcp（严格 6 工具）
        └──────────────┬───────────────┘
                       ▼
        @any-use/core：Target URI · Envelope · Errors
        Tree / treeDiff / @eN · Router · SessionLeaseManager
                       ▼
   AnyDriver：MockDriver · 官方上游薄封装
   Browser → agent-browser / chrome-devtools-mcp
   Desktop → agent-desktop / open-computer-use / orca computer
   Android + iOS → @mobilenext/mobile-mcp
```

完整设计见 [`docs/design/architecture.md`](docs/design/architecture.md)，分阶段 TDD 计划见 [`docs/plans/phase1-mvp.md`](docs/plans/phase1-mvp.md)。

## Roadmap

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| **M1** | 协议内核、MockDriver、CLI + `SKILL.md`、6 工具 MCP、CI、文档 | ✅ 本分支 |
| **M2** | Browser 官方上游薄封装：Vercel `agent-browser` CLI + 可选 Google `chrome-devtools-mcp`，零扩展、零自研 CDP | ✅ 薄封装完成 |
| **M3** | Desktop 官方上游薄封装（`agent-desktop` / `open-computer-use` / `orca computer`）+ `remote:<host>/...` Relay | ✅ 薄封装 + Relay 完成 |
| **M4** | Android + iOS 官方上游薄封装 `@mobilenext/mobile-mcp` | ✅ 薄封装完成 |
| **M5** | 8 包总装配：CLI 真实四端驱动、`any-use doctor`、`any-use relay serve`、`right-click`、lockfile 与 CI 100% 绿灯 | ✅ 本分支 |

## 包结构

```
packages/core           @any-use/core
packages/mcp            @any-use/mcp
packages/cli            any-use（含 SKILL.md + 真实驱动装配 + doctor + relay serve）
packages/driver-browser @any-use/driver-browser（agent-browser / chrome-devtools-mcp）
packages/driver-desktop @any-use/driver-desktop（agent-desktop / orca computer / open-computer-use）
packages/driver-android @any-use/driver-android（@mobilenext/mobile-mcp）
packages/driver-ios     @any-use/driver-ios（@mobilenext/mobile-mcp）
packages/relay          @any-use/relay（Bearer 鉴权 HTTP Relay + RemoteDriverProxy）
```

## 开发

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## 协议

**MITNC-1.0 (MIT + NO CLAUDE License, LicenseRef-MITNC-1.0)**，详见 [`LICENSE`](./LICENSE)。

本项目采用 MIT + NO CLAUDE License（MITNC-1.0）源码可用协议：明确排除 Anthropic, PBC 及其关联方的一切权利，并包含文本与数据挖掘（TDM）opt-out 条款。使用前请完整阅读 [`LICENSE`](./LICENSE)。
