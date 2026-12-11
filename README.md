# muse-vscode-bridge

**Muse Bridge for VS Code** — chat with your Muse personal assistant right inside VS Code: it reads your workspace and makes the edits you ask for, through a relay you control, while every write lands your way — approved one by one on a diff card in the panel, or applied automatically in auto-write mode — in one continuous conversation.

> Unofficial community project. Not affiliated with, endorsed by, or supported by Meta. "Muse" is a product of Meta Platforms, Inc.; this project only builds on publicly available Muse mechanisms (hooks, custom connectors / MCP, and the agent runtime).

📖 **User guide / 使用教程（网页版，中英双语）：** https://morijiu.github.io/muse-vscode-bridge/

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
| **Extension** | Your computer, inside VS Code | Provides basic agent operations (list/read files, diagnostics, and file writes that land under your local approval mode — per-change in-panel diff confirmation by default, or auto-write if you opt in; terminal commands are planned behind an allowlist plus local confirmation). Generates its own device identity and keeps an outbound long-lived connection to the relay — no public IP or open ports needed. |
| **Relay** | A server you control | Device registry, task inbox, and a message bus that forwards tool calls to the online extension and returns results. Forwards only; it does not store your code. |
| **Muse side** | Your Muse's computer | A hook script polls the relay task inbox and wakes your Muse only when a task arrives; a connector/helper lets the woken agent call the extension's tools. |

This mirrors two mechanisms that already work in production elsewhere: Muse **hooks** (a cheap polling script that stays silent until an event is worth waking the agent for — the same pattern used by WeChat iLink Muse bridges) and Muse **custom connectors / remote MCP** (the pattern used to connect Penpot to Muse).

## Status

🚀 **v0.6.5 — live and in daily use.** The bridge runs end-to-end against
real VS Code installs: tasks sent from the editor wake Muse, who reads
the workspace through the relay and streams the answer back into the
panel. See [docs/USAGE.md](docs/USAGE.md) for the user guide,
[docs/DESIGN.md](docs/DESIGN.md) for the architecture and
[docs/PROTOCOL.md](docs/PROTOCOL.md) for the wire protocol. Installers
for every version are on the
[Releases page](https://github.com/MoRijiu/muse-vscode-bridge/releases).

1. ✅ Extension + relay + Muse-side hook/helper: list files, read files,
   open editors, diagnostics, text search.
2. ✅ Sidebar conversation panel (Codex-style): chat bubbles, read
   receipts, chunked streaming answers, configurable relay URL.
3. ✅ Relay admin console at `/admin`; SQLite storage (`node:sqlite`).
4. ✅ Write support (`write_file` / `edit_file` / `delete_file`) with
   in-panel diff confirmation — open by default (the
   `museBridge.allowWrites` setting is the opt-out); you choose
   per-change approval in the panel (`ask`, the default) or
   immediate application with after-the-fact diff review (`auto`).
5. ✅ Terminal commands (`run_command`) behind a panel confirmation
   card — or, in the owner's `auto` mode, an allowlist: allowlisted
   commands run immediately, everything else still asks. Output and
   exit code return to Muse; commands are confined to a workspace
   working directory and a capped kill window.

## Security model (non-negotiable)

A leaked device key must never silently become remote code execution on your machine:

- One key per device; the relay stores only a hash of it; keys are revocable at any time.
- The extension initiates the connection outbound; nothing listens on your LAN.
- File writes show a diff in the panel; in the default ask mode they require a local click to apply, and auto-write is a local opt-in the relay cannot flip. Terminal commands require a local confirmation and an allowlist.
- The relay never persists code contents; logs never contain file contents or keys.
- Writes are open by default but land under the approval mode you chose locally; the relay cannot raise the extension's permissions or change that mode.

## Repository layout

```
extension/   VS Code extension (local agent operations + device key + relay client)
relay/       Relay service (device registry, task inbox, tool-call routing)
muse-side/   Muse-side assets: hook script template + connector docs/templates
docs/        Design documents
```

## Acknowledgements

This project stands on the shoulders of prior work. We study these
projects as design references (details and what we borrow from each:
[docs/REFERENCES.md](docs/REFERENCES.md)) and thank their authors:

- **[juehang/vscode-mcp-server](https://github.com/juehang/vscode-mcp-server)** by Juehang Qin — the original VS Code extension as an MCP server; our tool taxonomy and agent workflow guidance start here.
- **[Serena](https://github.com/oraios/serena)** by Oraios AI — symbol-level, agent-first tool design backed by LSP; the model for our later semantic tools.
- **[VSCodium MCP Server](https://socket.dev/openvsx/package/romixo.vscodium-mcp-server)** — the 88-tool fork of juehang's server; its read-only annotations and tool risk grading inform our permission modes.
- **[MCP Server for VS Code](https://marketplace.visualstudio.com/items?itemName=nabheet.vscode-ide-mcp)**, **[GG MCP for VSCode](https://marketplace.visualstudio.com/items?itemName=bugstan.gg-mcp-for-vscode)**, **[VSC as MCP](https://marketplace.visualstudio.com/items?itemName=CodingWithCalvin.VSC-MCPServer)** and **[VS Code IDE MCP Bridge](https://marketplace.visualstudio.com/items?itemName=RiccardoStatuto.vscode-ide-mcp-bridge)** — tool-inventory and architecture references for the extension side.
- **[VSC AgentBridge](https://marketplace.visualstudio.com/items?itemName=agentbridge.vsc-agentbridge)** and **[FlowDev MCP](https://marketplace.visualstudio.com/items?itemName=successO.flowdevmcp)** — proof that the tunnel / cloud-relay pattern works end to end, and references for pairing UX and read-only vs build modes.
- **[Model Context Protocol reference servers](https://github.com/modelcontextprotocol/servers)** and the official MCP SDKs — the protocol shape and boundary discipline (e.g. filesystem directory allowlisting) our relay and tools follow.
- **[wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge)** by gfydfhcf — the production Muse hook pattern (poll, persist-before-commit, at-least-once delivery, warm-wait) that our task inbox copies.
- **[Penpot](https://www.penpot.app/)** — its remote MCP integration with Muse is the working precedent for our connector side.

No code from these projects is included in this repository at this time.
If that ever changes, it will be under their respective licenses and
credited in place.

## License

MIT

---

## 简体中文

**Muse Bridge for VS Code** — 在 VS Code 里直接和你自己的 Muse 个人助理对话：它通过你可控的中继服务进入你本地的工作区，读代码、按你的要求改文件；写入由你掌控——在面板里逐次看 diff 点批准，或切到自动写入——对话连续不断。

Muse 住在云端：有长期记忆、有自己的电脑、能跑定时任务和 hook，但它碰不到你电脑上正打开的代码。这个项目用三件套把两边连起来：

- **VS Code 插件**：在本地提供读文件、查诊断等基础操作，以及按你本地选定的批准模式落盘的写文件（默认在面板里逐次看 diff 点批准，也可切自动写入；跑命令规划中，同样要白名单加本地确认）；自己生成设备身份，主动向外保持一条到中继的长连接——不需要公网 IP，不用开端口；
- **后端中继**：你自己可控的服务器，只做设备登记、任务收件箱和工具调用转发，代码只过路不落盘；
- **Muse 侧脚本**：一个 hook 每几秒瞄一眼任务收件箱，空就静默，有任务才唤醒 Muse；被唤醒的 Muse 通过连接器调用插件的工具干活。

设计细节见 [docs/DESIGN.md](docs/DESIGN.md)、线协议见 [docs/PROTOCOL.md](docs/PROTOCOL.md)、**使用说明见 [docs/USAGE.md](docs/USAGE.md)**，各版本安装包在 [Releases 页](https://github.com/MoRijiu/muse-vscode-bridge/releases)。**v0.6.5 已投入日常使用**：真实 VS Code 端到端联调通过，侧边栏对话面板（气泡、已读回执、分段流式、连续对话、中继地址可配置）、relay 管理网页与 SQLite 存储均已上线；写文件已落地（默认开启，批准写入/自动写入两档可选，设置里可关），跑命令仍在规划中（白名单 + 本地确认）。

> 非官方社区项目，与 Meta 无隶属、背书关系。

### 参考项目与鸣谢

本项目的设计参考了以下开源/公开项目，并向其作者致谢（逐个项目的借鉴点见 [docs/REFERENCES.md](docs/REFERENCES.md)）：

- [juehang/vscode-mcp-server](https://github.com/juehang/vscode-mcp-server)（Juehang Qin）— VS Code 插件做 MCP Server 的鼻祖，工具分类与 Agent 工作流的起点；
- [Serena](https://github.com/oraios/serena)（Oraios AI）— 符号级、Agent 优先的工具设计；
- [VSCodium MCP Server](https://socket.dev/openvsx/package/romixo.vscodium-mcp-server)、[MCP Server for VS Code](https://marketplace.visualstudio.com/items?itemName=nabheet.vscode-ide-mcp)、[GG MCP for VSCode](https://marketplace.visualstudio.com/items?itemName=bugstan.gg-mcp-for-vscode)、[VSC as MCP](https://marketplace.visualstudio.com/items?itemName=CodingWithCalvin.VSC-MCPServer)、[VS Code IDE MCP Bridge](https://marketplace.visualstudio.com/items?itemName=RiccardoStatuto.vscode-ide-mcp-bridge) — 插件侧的工具清单与架构参考；
- [VSC AgentBridge](https://marketplace.visualstudio.com/items?itemName=agentbridge.vsc-agentbridge)、[FlowDev MCP](https://marketplace.visualstudio.com/items?itemName=successO.flowdevmcp) — 隧道/云中继模式的先行验证与配对体验参考；
- [Model Context Protocol 官方参考实现](https://github.com/modelcontextprotocol/servers) 与官方 MCP SDK — 协议形态与边界纪律；
- [wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge)（gfydfhcf）— Muse hook 的生产级模式（轮询、先落盘后确认、至少一次投递），我们的任务收件箱即源于此；
- [Penpot](https://www.penpot.app/) — 其远程 MCP 与 Muse 的连接是本项目连接器侧的现成先例。

目前本仓库未包含上述项目的任何代码；将来若有引入，将遵循其各自许可证并在引入处标注出处。
