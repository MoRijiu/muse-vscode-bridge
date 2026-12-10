# muse-vscode-bridge

**Muse Bridge for VS Code** — let your Muse personal assistant work inside your local VS Code workspace.

> Unofficial community project. Not affiliated with, endorsed by, or supported by Meta. "Muse" is a product of Meta Platforms, Inc.; this project only builds on publicly available Muse mechanisms (hooks, custom connectors / MCP, and the agent runtime).

[简体中文说明见下方](#简体中文)

## What is this?

Muse (Meta's personal AI agent) lives in the cloud: it has long-term memory, its own computer, scheduled jobs and hooks — but it cannot touch the code you have open in VS Code on your own machine.

`muse-vscode-bridge` connects the two sides:

```
You ──task──> VS Code extension ──> Relay service ──task inbox──> Muse hook (polls, wakes the agent)
                                                                      │
You <─diff──  VS Code extension <── Relay service <──tool calls──── Muse agent (connector / MCP)
```

Three parts:

| Part | Where it runs | What it does |
| --- | --- | --- |
| **Extension** | Your computer, inside VS Code | Provides basic agent operations (list/read files, diagnostics, later: apply patches and run commands with local confirmation). Generates a per-device key and keeps an outbound long-lived connection to the relay — no public IP or open ports needed. |
| **Relay** | A server you control | Device registry, task inbox, and a message bus that forwards tool calls to the online extension and returns results. Forwards only; it does not store your code. |
| **Muse side** | Your Muse's computer | A hook script polls the relay task inbox and wakes your Muse only when a task arrives; a connector/helper lets the woken agent call the extension's tools. |

This mirrors two mechanisms that already work in production elsewhere: Muse **hooks** (a cheap polling script that stays silent until an event is worth waking the agent for — the same pattern used by WeChat iLink Muse bridges) and Muse **custom connectors / remote MCP** (the pattern used to connect Penpot to Muse).

## Status

🚧 **Design / MVP stage.** The architecture is settled — see [docs/DESIGN.md](docs/DESIGN.md). The MVP is read-only first:

1. Extension + relay + Muse-side hook/connector: list files, read files, get diagnostics — end to end.
2. Write support behind a local diff confirmation in VS Code.
3. Terminal commands behind an allowlist and local confirmation.

## Security model (non-negotiable)

A leaked device key must never silently become remote code execution on your machine:

- One key per device; the relay stores only a hash of it; keys are revocable at any time.
- The extension initiates the connection outbound; nothing listens on your LAN.
- File writes show a diff and require a local click to apply. Terminal commands require a local confirmation and an allowlist.
- The relay never persists code contents; logs never contain file contents or keys.
- Read-only mode is the default until you explicitly enable writes.

## Repository layout

```
extension/   VS Code extension (local agent operations + device key + relay client)
relay/       Relay service (device registry, task inbox, tool-call routing)
muse-side/   Muse-side assets: hook script template + connector docs/templates
docs/        Design documents
```

## License

MIT

---

## 简体中文

**Muse Bridge for VS Code** — 让你的 Muse 个人助理能操作你本地 VS Code 里的工作区。

Muse 住在云端：有长期记忆、有自己的电脑、能跑定时任务和 hook，但它碰不到你电脑上正打开的代码。这个项目用三件套把两边连起来：

- **VS Code 插件**：在本地提供读文件、查诊断等基础操作（后续加带本地 diff 确认的写文件、带白名单的跑命令），生成设备密钥，主动向外保持一条到中继的长连接——不需要公网 IP，不用开端口；
- **后端中继**：你自己可控的服务器，只做设备登记、任务收件箱和工具调用转发，代码只过路不落盘；
- **Muse 侧脚本**：一个 hook 每几秒瞄一眼任务收件箱，空就静默，有任务才唤醒 Muse；被唤醒的 Muse 通过连接器调用插件的工具干活。

设计细节见 [docs/DESIGN.md](docs/DESIGN.md)。当前处于设计 / MVP 阶段，先跑通只读三件套，再加写与执行。

> 非官方社区项目，与 Meta 无隶属、背书关系。
