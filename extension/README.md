# Muse Bridge for VS Code

**English** | [简体中文](#简体中文)

📖 **User guide (web, EN / 中文）:** https://morijiu.github.io/muse-vscode-bridge/

Chat with your Muse personal assistant right inside VS Code — in a
panel that streams its answers as they arrive and keeps the
conversation going from one message to the next. It works in the
workspace open on your own machine: listing and reading files,
checking diagnostics, searching code, and making the file edits you
ask for. You stay in control of every write — approve each one on its
confirmation card in the panel, or switch to auto-write and review
the diffs afterwards. Everything runs through a relay **you**
control; nothing listens on your machine and no port needs opening.

> **Unofficial community project.** Not affiliated with, endorsed by,
> or supported by Meta or Microsoft. "Muse" is a product of Meta
> Platforms, Inc.; this extension only builds on publicly available
> Muse mechanisms.

## How it works

Three parts:

| Part | Where it runs | What it does |
| --- | --- | --- |
| **This extension** | Your computer, inside VS Code | Answers your Muse's tool calls against the open workspace, and gives you a chat panel to send tasks and read streamed answers. |
| **Relay** | A server you control (a hosted test relay is the default) | Device registry, task inbox, and a message bus that forwards tool calls to the online extension and returns results. It forwards only — it never persists your code. |
| **Muse side** | Your Muse's computer | A small hook polls the task inbox and wakes your Muse only when a task arrives; the woken agent calls this extension's tools through the relay. |

Full architecture: [`docs/DESIGN.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/DESIGN.md) ·
wire protocol: [`docs/PROTOCOL.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/PROTOCOL.md) ·
user guide: [`docs/USAGE.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/USAGE.md)

## Pairing: no codes to type

There is nothing to fill in. The first time you connect, the extension
**generates its own device identity on your machine**:

1. It creates a device id and a device key locally and keeps the key in
   VS Code **SecretStorage** — it is never written to settings, files,
   or logs.
2. It registers the device with the relay, sending only the
   **SHA-256 hash** of the key. The relay never sees or stores the key
   itself.
3. A new device starts out **pending, with zero capabilities**: it
   cannot submit tasks and its connection is refused until the relay
   owner approves it (in the relay's admin console, or by asking their
   Muse to approve it).
4. The panel shows the device id (read-only) and a "waiting for
   approval" state; once approved, it connects automatically.

One key per device, and any device can be **revoked at any time** on
the relay — its key stops working immediately.

## Tools

Five read tools, always available:

| Tool | What it returns |
| --- | --- |
| `list_files` | Workspace files by glob (relative paths, capped at 500) |
| `read_file` | File contents by line range (capped at ~64 KB) |
| `get_open_editors` | Visible editors, the active file and current selections |
| `get_diagnostics` | Errors and warnings for the workspace or one file |
| `search_text` | Literal text matches across the workspace (capped at 100) |

Three write tools, **on by default**:

| Tool | What it does |
| --- | --- |
| `write_file` | Create a file or fully overwrite one |
| `edit_file` | Replace a string that must match exactly once |
| `delete_file` | Delete a file (trash first, permanent fallback) |

Write tools are open by default — the safety mechanism is not a
gate but how each change lands, which is your
`museBridge.writeApproval` setting (the selector in the panel's
composer footer, or Settings). In **ask** mode (the default) **every
single change first appears as a confirmation card with a rendered
diff inside the Muse Bridge panel** — never a native popup — and is
applied only when you click 批准 on the card (deletes show path +
size and the removed content as an all-deletions diff). No decision
within five minutes, or a rejection, writes nothing; there is no
session-wide blanket approval. In **auto** mode changes apply
immediately, and every applied write is recorded in the panel's
变更 (Changes) entry with +/− stats and the same diff viewer, so you
can review each change after the fact. If you want this device to
refuse writes entirely, set `museBridge.allowWrites: false` — write
calls then fail with `writes_disabled`. Writes are confined to the
open workspace folders, are text-only, capped at 512 KB, never touch
`.git`, and a file with unsaved editor changes is refused rather
than overwritten.

One execution tool, **on by default**:

| Tool | What it does |
| --- | --- |
| `run_command` | Run a shell command in the workspace and return its output and exit code |

Commands are gated by `museBridge.allowCommands` and land the way
your `museBridge.commandApproval` setting says (Settings only — no
panel selector, and a bridge task can never change it). In **ask**
mode (the default) every command first appears as a confirmation
card in the panel showing the exact command line, its working
directory and its time limit, and runs only when you click 批准运行
there; no decision within two minutes, or a rejection, runs
nothing. In **auto** mode, commands matching your
`museBridge.commandAllowlist` (case-insensitive prefix match) run
immediately and everything else still asks. Commands run in a
background shell (not the integrated terminal), confined to a
workspace working directory, with a default 120-second kill window
(180 max); output comes back capped per stream.

## The panel

The **Muse Bridge** activity-bar icon opens a chat panel: send a task
(instruction plus the active file/selection as context), watch the
answer stream in delivery by delivery, and read the history of this
device's tasks. Your messages render the Markdown you typed; Muse's
answers arrive as one card per streamed delivery (the paragraphs
inside one delivery stay together in its card, and the final result
is a card of its own), with safe Markdown rendering (tables, code
blocks with copy / wrap-toggle buttons, quotes, task lists).
**Enter** sends, **Shift+Enter** inserts a newline, and the composer
can be dragged taller and shows a live Markdown preview while you
type. A read receipt under your message tracks it: sent → read /
working → done. The conversation is continuous: follow-ups carry the
earlier turns, and the composer's **New conversation** button starts
a fresh context whenever you want one.

## Install

**Requirements:** VS Code `^1.95`, and a Muse personal assistant set
up on the other side of the relay.

1. **Install the extension** — from the Visual Studio Marketplace
   (search for "Muse Bridge for VS Code", publisher `morijiu`), or
   download the `.vsix` from the
   [GitHub Releases page](https://github.com/MoRijiu/muse-vscode-bridge/releases)
   and use **Extensions: Install from VSIX…**.
2. **Open the Muse Bridge panel** (activity-bar icon). It connects to
   the default hosted test relay and registers this device
   automatically — see [Pairing](#pairing-no-codes-to-type) above.
3. **Get the device approved** by the relay owner, and start sending
   tasks.

**Self-hosting the relay is optional.** The relay is a small Node.js
service in the same repository (`relay/`); deployment is covered in
the repo's [usage guide](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/USAGE.md).
Point the extension at your own relay with the `museBridge.relayUrl`
setting — it reconnects automatically.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `museBridge.relayUrl` | `https://bridge.test.morijiu.cn` | Base URL of the relay this device connects to. Change it to use your own relay; the change disconnects and reconnects automatically. |
| `museBridge.allowWrites` | `true` | Allow Muse to write files. On by default; how each change lands follows `museBridge.writeApproval`. Set to `false` to make this device refuse all writes. |
| `museBridge.writeApproval` | `ask` | How writes are approved. `ask`: every change appears as a confirmation card with a diff in the Muse Bridge panel and applies only when you approve it there. `auto`: changes apply immediately and are recorded in the panel's change log with diffs for review. |

(The `museBridge.deviceId` setting belongs to a legacy,
admin-provisioned pairing flow — leave it empty; self-registered
devices keep their id in SecretStorage. The `museBridge.mode`
setting is likewise deprecated and ignored: permissions are not
modal.)

## Security model

- **One key per device; only its SHA-256 hash ever leaves your
  machine.** The relay stores hashes, never keys, and keys are
  revocable at any time.
- **New devices have zero capabilities** until the owner approves
  them.
- **Outbound only.** The extension dials out over WebSocket; nothing
  listens on your machine.
- **The relay never persists code contents**, and logs contain only
  tool names, short argument summaries and outcomes — never file
  contents or keys.
- **The relay cannot raise this extension's permissions.** Reads run
  directly; writes land under the approval mode you chose locally —
  per-change panel approval by default, or immediate application if
  you opted into auto-write (and writes can be switched off entirely
  with a local setting) — so a compromised relay or a leaked
  Muse-side token cannot change that mode, and still cannot run
  commands through this extension.

## License

MIT

---

## 简体中文

**Muse Bridge for VS Code** —— 在 VS Code 里直接和你自己的 Muse
个人助理对话：答案在面板里一段段流式长出来，对话一轮接一轮不断
线。它在你本地打开的工作区里干活：列文件、读代码、查诊断、搜
文本，并按你的要求改文件。每一处写入都由你掌控——默认在面板的
确认卡片上逐次点批准才落盘，也可以切到自动写入、事后翻 diff
核对。所有流量都经过一台**由你掌控**的中继服务；你的机器上不
开任何监听端口。

> **非官方社区项目。** 与 Meta、微软均无隶属、背书或支持关系。
> “Muse”是 Meta Platforms, Inc. 的产品；本插件只使用 Muse 公开
> 提供的机制。

📖 **使用教程（网页版，中英双语）：** https://morijiu.github.io/muse-vscode-bridge/

### 它是怎么工作的

三件套：

| 组件 | 跑在哪 | 干什么 |
| --- | --- | --- |
| **本插件** | 你的电脑、VS Code 里 | 回答 Muse 对当前工作区的工具调用，并提供一个对话面板，让你发任务、看流式返回的答案。 |
| **中继（Relay）** | 你可控的服务器（默认带一个官方托管的测试中继） | 设备登记、任务收件箱、消息转发：把工具调用转发给在线的插件、把结果带回来。它只转发，代码只过路不落盘。 |
| **Muse 侧脚本** | 你的 Muse 所在的电脑 | 一个小 hook 轮询任务收件箱，有任务才唤醒 Muse；被唤醒的 Muse 经中继调用本插件的工具。 |

完整架构见仓库的
[`docs/DESIGN.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/DESIGN.md)，
线协议见
[`docs/PROTOCOL.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/PROTOCOL.md)，
使用说明见
[`docs/USAGE.md`](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/USAGE.md)。

### 配对：不用填任何码

没有任何要你填的东西。第一次连接时，插件**在你本机自己生成设备
身份**：

1. 在本地生成设备编号和设备密钥，密钥只存进 VS Code 的
   **SecretStorage**——绝不写进设置、文件或日志。
2. 向中继注册设备时，只发送密钥的 **SHA-256 哈希**。中继永远看不到、
   也存不到密钥本身。
3. 新设备初始状态是**待批准、零能力**：不能提交任务、连接也会被拒，
   直到中继的所有者在管理网页里批准它（或者让他的 Muse 代为批准）。
4. 面板里会只读显示设备编号和“等待批准”状态；批准后自动连上。

一台设备一把钥匙；任何设备都可以随时在中继侧**吊销**，吊销后密钥
立即失效。

### 工具清单

五个读工具，随时可用：

| 工具 | 返回什么 |
| --- | --- |
| `list_files` | 按 glob 列工作区文件（相对路径，上限 500） |
| `read_file` | 按行范围读文件内容（上限约 64 KB） |
| `get_open_editors` | 当前可见的编辑器、活动文件和选区 |
| `get_diagnostics` | 工作区或单个文件的错误与警告 |
| `search_text` | 在工作区内按字面量搜文本（上限 100 条） |

三个写工具，**默认开启**：

| 工具 | 做什么 |
| --- | --- |
| `write_file` | 新建文件或整文件覆写 |
| `edit_file` | 替换一处必须恰好出现一次的字符串 |
| `delete_file` | 删除文件（先进回收站，失败再永久删除） |

写工具默认开启——把关的不是开关，而是每处改动怎么落盘，这由你
的 `museBridge.writeApproval` 设置决定（面板输入区底部的选择器，
或设置里改）。**批准写入**模式（默认）下，**每一处改动先在
Muse Bridge 面板里出现一张带完整 diff 的确认卡片**——不是系统
弹窗——你点卡片上的批准才落盘（删除会显示路径、大小，并把被删
内容渲染成全删除的 diff）。五分钟内没决定、或你点了拒绝，就
什么都不写；没有“本会话全部同意”。**自动写入**模式下改动立即
落盘，每次已应用的写入都会记进面板的**变更**条目，带 +/− 行数
统计，展开就是同一个 diff 查看器，事后可逐行核对。如果你想让
这台设备彻底拒绝写入，把 `museBridge.allowWrites` 设为 `false`
即可——写调用会以 `writes_disabled` 失败。写入只许落在已打开的
工作区文件夹内、只许文本文件、上限 512 KB、永不碰 `.git`，且有
未保存改动的文件会被拒绝而不是覆盖。

一个执行工具，**默认开启**：

| 工具 | 做什么 |
| --- | --- |
| `run_command` | 在工作区里运行一条 shell 命令，返回输出与退出码 |

命令由 `museBridge.allowCommands` 把关，执行方式由你的
`museBridge.commandApproval` 设置决定（只在设置里改——面板里
没有选择器，桥上的任务也永远改不了它）。**先问**模式（默认）下
每条命令先在面板里出现一张确认卡片，命令原文、工作目录、时限
都写在上面，你点批准运行才执行；两分钟内没决定、或点了拒绝，
就什么都不跑。**自动**模式下，与你的 `museBridge.commandAllowlist`
（大小写不敏感的前缀匹配）命中的命令直接运行，其余命令仍旧先
问。命令在后台 shell 里运行（不是集成终端），工作目录限定在
工作区内，默认 120 秒超时强杀（最长 180 秒），输出按流封顶
返回。

### 对话面板

点活动栏的 **Muse Bridge** 图标打开对话面板：发任务（指令会带上
当前文件/选区作上下文），看答案一段段流式长出来，翻这台设备的
历史任务。你发的消息会按你打的 Markdown 渲染；Muse 的答案按
“一段投递一张卡片”呈现（同一段里的段落同在一张卡里，最终结果
单独成卡），安全渲染 Markdown（表格、带复制/自动换行按钮的代码
块、引用、任务列表等）。**Enter** 发送，**Shift+Enter** 换行；
输入框可以拖高，打字时上方有实时 Markdown 预览。你发的消息下方
有已读回执：已发送 → 已读 · 处理中 → 已完成。对话是连续的：
后续消息会带上前面的轮次；想换话题时点输入区的**新对话**按钮，
即可从一段全新的上下文开始。

### 安装

**要求：** VS Code `^1.95`，并且中继另一头有一位已接好的 Muse
个人助理。

1. **安装插件**——在 Visual Studio Marketplace 搜“Muse Bridge for
   VS Code”（发布者 `morijiu`），或从
   [GitHub Releases 页](https://github.com/MoRijiu/muse-vscode-bridge/releases)
   下载 `.vsix`，用 **Extensions: Install from VSIX…** 安装。
2. **打开 Muse Bridge 面板**（活动栏图标）。它会连上默认的官方
   托管测试中继并自动注册本设备——见上文[配对](#配对不用填任何码)。
3. **让中继所有者批准这台设备**，然后就可以发任务了。

**中继自托管是可选的。** 中继是同一仓库里一个小 Node.js 服务
（`relay/`），部署方法见仓库的
[使用说明](https://github.com/MoRijiu/muse-vscode-bridge/blob/main/docs/USAGE.md)。
把 `museBridge.relayUrl` 设置改成你自己的中继地址即可，插件会
自动断开并按新地址重连。

### 设置

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `museBridge.relayUrl` | `https://bridge.test.morijiu.cn` | 本设备要连接的中继地址。改成你自己的中继即可，改完自动断开重连。 |
| `museBridge.allowWrites` | `true` | 是否允许 Muse 写文件。默认开启；改动怎么落盘由 `museBridge.writeApproval` 决定。设为 `false` 可让这台设备拒绝一切写入。 |
| `museBridge.writeApproval` | `ask` | 写入怎么批准。`ask`：每处改动先在 Muse Bridge 面板里出确认卡片（带 diff），你在卡片上点批准才落盘。`auto`：改动立即落盘，并记入面板变更日志（带 diff）供事后核对。 |

（`museBridge.deviceId` 是旧版管理员预置配对流程的设置，留空即可；
自注册设备的编号存在 SecretStorage 里。`museBridge.mode` 同样已
弃用、会被忽略：权限不再分模式。）

### 安全模型

- **一设备一钥，且离开你机器的只有密钥的 SHA-256 哈希。** 中继只
  存哈希、永不存密钥；密钥可随时吊销。
- **新设备零能力**，所有者批准后才解锁。
- **只向外连。** 插件通过 WebSocket 主动拨出，你的机器上没有任何
  监听。
- **中继永不落盘代码内容**；日志只有工具名、简短参数摘要和结果，
  绝不含文件内容或密钥。
- **中继无法给插件提权。** 读取直接进行；写入按你本地选的批准
  模式落盘——默认逐次在面板里批准，或你主动选了自动写入才立即
  落盘（还可以用本地设置彻底关掉），所以即使中继被攻破、或
  Muse 侧令牌泄露，也改不了这个模式，更没法借这个插件跑命令。

### 许可证

MIT
