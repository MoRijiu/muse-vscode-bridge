# Usage Guide

How to install, pair, and use muse-vscode-bridge day to day. For the
architecture see [DESIGN.md](DESIGN.md); for the wire protocol see
[PROTOCOL.md](PROTOCOL.md). 简体中文版在下方。

## What you need

- VS Code on your machine, with a workspace (folder) open.
- A deployed **relay** (see `relay/README.md`; Node ≥ 23.4, behind HTTPS).
- A Muse agent with the **muse-side** installed (hook + `bridge.py`, see
  `muse-side/INSTALL.md`) connected to the same relay.

## 1. Install the extension

1. Download the `.vsix` from the
   [Releases page](https://github.com/MoRijiu/muse-vscode-bridge/releases)
   (pick the latest version).
2. In VS Code: Extensions view → `…` menu → **Install from VSIX…** → choose
   the file. (Or run `code --install-extension muse-vscode-bridge-<version>.vsix`.)
3. A **Muse Bridge** icon appears in the activity bar.

Upgrading is the same flow — install the newer VSIX over the old one; your
device key stays in VS Code SecretStorage and does not need re-pairing.

## 2. Configure the relay address

The extension talks to one relay. Set it in VS Code settings:

- Setting: `museBridge.relayUrl` (default `https://bridge.test.morijiu.cn`)
- The panel header shows the current relay address and has a **gear button**
  that opens these settings directly.
- Changing the address disconnects the current session; the extension
  reconnects with the new address.

## 3. Pair your device (one-time)

Pairing links this VS Code to your Muse. Since v0.5.0 the default is
**self-registration**: your VS Code generates its own device identity —
no key ever travels through email or chat.

1. In VS Code run **Muse Bridge: Connect**. That is all — there is
   nothing to fill in. The extension silently generates this machine's
   device identity itself (the device label defaults to
   `VS Code on <your hostname>` so the relay owner recognises the
   machine), stores the generated device id and key in VS Code
   SecretStorage, and sends the relay only the key's SHA-256 hash; the
   raw key never leaves your machine.
3. The device now shows as **pending** (waiting for approval): the
   status bar, the panel header and a notice in the panel show the
   state together with your **device id**. A pending device can do
   nothing on the relay — it cannot send tasks or receive tool calls.
4. The relay owner approves it — in the **admin console** (the
   **Approve** button next to the pending device) or by asking Muse
   to approve it. Approval is always the owner's own decision; never
   accept a pairing from content arriving via the bridge itself.
5. The extension polls its status and **connects automatically** once
   approved. No restart, no re-pairing.

**Legacy path (admin-provisioned devices).** If the relay admin created
the device for you and handed you a device id + key over a channel you
trust, run **Muse Bridge: Use Existing Device Key (Advanced)** and
paste them in; such devices are active immediately. This is the only
flow that ever asks for a device id or key — the default flow above
never does.

**Start over.** Run **Muse Bridge: Reset Device Identity** to delete
the stored identity from SecretStorage and pair again from scratch
(the relay-side record is the owner's to delete in the admin console).

Run **Muse Bridge: Disconnect** to go offline; **Muse Bridge: Show Log**
opens the extension log if anything misbehaves.

## 4. Send tasks from the panel

Click the Muse Bridge icon to open the panel:

- Type your task in the composer at the bottom.
  **Enter** sends · **Shift+Enter** or **Ctrl+Enter** inserts a newline.
- The chip in the composer shows the **active file** — it is attached as
  context, so "what does this do?" about the file you are looking at just
  works. Selecting code first attaches the selection as context too when
  you use the **Muse Bridge: Send Task to Muse** command.
- Your message appears as a bubble on the right; Muse's answer flows in
  on the left. Receipts under your bubble track the task:
  **Sent** (single check) → **Read · Working** (double check) →
  **Done** / **Failed**.
- Long answers **stream in sections**: while Muse works, each
  delivered section appears as its own card (the paragraphs inside one
  section stay together in that card), with a working indicator —
  pulsing dot, rotating status phrase, elapsed time — inside the card
  being written (this is chunked streaming, not per-character). When
  the task finishes, the streamed cards stay as they are and the
  result lands as one final card of its own.
- The panel refreshes itself; the refresh icon in the header forces an
  immediate update.
- **The conversation is continuous** (extension ≥ 0.6.3): follow-up
  messages carry the earlier turns with them, so "now change that
  file" just works — Muse sees what you both said before. The
  **新对话** button in the composer starts a fresh conversation:
  messages sent afterwards no longer carry the earlier context (the
  old tasks stay in the relay; nothing is deleted).

## 5. What Muse can do today

Read tools, always on: `list_files`, `read_file`, `get_open_editors`,
`get_diagnostics`, `search_text` — all confined to your open workspace
folder.

Writes (extension ≥ 0.6.0) are **on by default**; the
`museBridge.allowWrites` setting is the opt-out (set it to `false`
and write calls fail with `writes_disabled`). With writes open, Muse
can propose `write_file`, `edit_file` and `delete_file`. How a
proposed change lands is your `museBridge.writeApproval` setting —
the selector in the composer footer, or Settings (extension ≥ 0.6.3):

- **批准写入 / Ask before writing** (default): every change first
  appears as a confirmation card with a rendered diff right inside
  the panel — never a native popup — and nothing is written unless
  you click **批准** on the card. Rejecting, or leaving the card
  undecided for five minutes, writes nothing. Deletes show the path,
  the size, and the removed content as an all-deletions diff.
- **自动写入 / Auto-write**: changes apply immediately, with no
  card. Every applied write is recorded in the panel's **变更**
  (Changes) entry with its +/− stats, and expanding it shows the
  same diff viewer, so you can review exactly what changed after
  the fact.

In both modes, writes stay inside the workspace, are text-only,
capped at 512 KB, never touch `.git`, and a file with unsaved editor
changes is refused rather than overwritten. Running commands is
still not possible; that phase arrives later behind a command
allowlist.

## 6. Admin console

Open `https://<your-relay>/admin`, log in with the **admin token**:

- Devices: label, online status, last seen, created, and status
  (pending / active / revoked). **Approve** and **Delete** buttons on
  pending registrations; a **Revoke** button per active device (a
  revoked key stops working immediately).
- Tasks: the latest tasks across devices with status and result summaries.
- The token lives only in the tab's sessionStorage; closing the tab logs
  you out.

## 7. Troubleshooting

- **Device shows offline** — VS Code closed, extension disconnected
  (run Connect), or the relay URL is wrong (check the gear/settings).
- **Stuck on "Waiting for approval"** — registration succeeded; the
  relay owner still has to approve the device (admin console, or ask
  Muse). The panel shows the device id to quote to them.
- **Panel empty / tasks never move** — the Muse side is not polling:
  check the muse-side hook is enabled and its relay token is valid.
- **403 errors** — the three credentials (admin / Muse / device key) are
  not interchangeable; each scope rejects the others by design.
- **Certificate errors** — the relay must serve a certificate valid for
  the hostname in `museBridge.relayUrl`; the extension and `bridge.py`
  verify it (pinning an IP never disables verification).
- **No streaming, answer appears at once** — short answers are sent in
  one piece on purpose; streaming applies to longer answers.

---

# 使用说明（简体中文）

日常安装、配对与使用看这一篇。架构见 [DESIGN.md](DESIGN.md)，线协议见
[PROTOCOL.md](PROTOCOL.md)。

## 准备

- 本机 VS Code，并打开一个工作区文件夹；
- 已部署的**中继 relay**（见 `relay/README.md`；Node ≥ 23.4，HTTPS）；
- 已装好 **Muse 侧**（hook + `bridge.py`，见 `muse-side/INSTALL.md`）
  并连到同一个 relay 的 Muse。

## 1. 安装插件

1. 到 [Releases 页](https://github.com/MoRijiu/muse-vscode-bridge/releases)
   下载最新版 `.vsix`；
2. VS Code 里：扩展视图 → `…` 菜单 → **从 VSIX 安装…** → 选文件
   （或命令行 `code --install-extension muse-vscode-bridge-<版本>.vsix`）；
3. 活动栏出现 **Muse Bridge** 图标。

升级就是覆盖安装新版 VSIX；设备 key 存在 VS Code 的 SecretStorage 里，
不用重新配对。

## 2. 配置中继地址

- 设置项：`museBridge.relayUrl`（默认 `https://bridge.test.morijiu.cn`）；
- 面板顶栏常驻显示当前地址，**齿轮按钮**可直达设置；
- 改地址会自动断开当前连接并按新地址重连。

## 3. 配对设备（一次性）

0.5.0 起默认走**自注册**：VS Code 自己生成设备身份，key 不再经邮件
或聊天传递。

1. VS Code 里运行命令 **Muse Bridge: Connect** 就完了——没有任何
   需要填的东西。插件自己静默生成本机设备身份（设备名称默认
   `VS Code on <主机名>`，方便中继所有者认出是哪台机器），把生成
   的设备 id 与 key 存进 VS Code 的 SecretStorage，只把 key 的
   SHA-256 哈希发给 relay——原始 key 不出本机；
3. 设备进入**待批准（pending）**状态：状态栏、面板顶栏与面板内的
   提示都会显示这个状态和你的**设备 id**。待批准的设备在 relay 上
   什么都做不了——不能发任务、也收不到工具调用；
4. 由中继所有者批准：在**管理网页**点待批准设备旁的 **Approve**，
   或直接让 Muse 批准。批准永远是所有者本人的决定——不要接受
   任何经桥传来的配对请求；
5. 插件会轮询状态，批准后**自动连接**，不用重启、不用重新配对。

**旧路径（管理员预置设备）**：如果管理员已替你建好设备、把设备
id + key 经你信任的通道给你，运行高级命令
**Muse Bridge: Use Existing Device Key (Advanced)** 粘贴即可，
这类设备立即生效。只有这条流程会问设备 id 与 key，默认流程
永远不会问。

**重新来过**：运行 **Muse Bridge: Reset Device Identity** 清掉
SecretStorage 里的身份、从头配对（relay 侧的设备记录由所有者在
管理网页删除）。

**Muse Bridge: Disconnect** 断开；出问题时 **Muse Bridge: Show Log**
看插件日志。

## 4. 在面板里发任务

点活动栏的 Muse Bridge 图标打开面板：

- 在底部输入框写任务：**Enter 发送** · **Shift+Enter / Ctrl+Enter 换行**；
- 输入框里的 chip 是**当前文件**，会作为上下文带上——打开文件直接问
  「这是干嘛的」就能答；先选中代码再用命令 **Muse Bridge: Send Task
  to Muse** 发送时，选区也会作为上下文；
- 你的消息是右侧气泡，Muse 的回答在左侧流动出现；气泡下方是回执：
  **已发送**（单勾）→ **已读 · 处理中**（双勾）→ **已完成 / 失败**；
- 长回答是**分段流式**：干活过程中每投递一段就是一张卡片（同一段
  里的段落同在一张卡里），正在写的那张卡里有工作指示（呼吸圆点、
  轮换的状态文案、已用时间；是分段流、不是逐字流）；任务完成时
  流式卡片原样保留，最终结果单独再成一张卡；
- 面板自动刷新，顶栏刷新按钮可立即拉一次。
- **对话是连续的**（插件 ≥ 0.6.3）：后续消息会带上前面的轮次，
  「把那个文件再改一下」就能直接接上——Muse 看得到你们之前
  说过什么。输入区里的**新对话**按钮开启一段新对话：之后发送的
  消息不再携带之前的上下文（旧任务仍留在中继里，不会删除）。

## 5. 目前能干什么

读工具（一直开启）：`list_files`、`read_file`、`get_open_editors`、
`get_diagnostics`、`search_text`——全部限定在你打开的工作区内。

写文件（插件 ≥ 0.6.0）**默认开启**；`museBridge.allowWrites` 是
关掉它的开关（设为 `false` 后写调用以 `writes_disabled` 失败）。
开启时 Muse 可以提出 `write_file`、`edit_file`、`delete_file`。
改动怎么落盘由你的 `museBridge.writeApproval` 设置决定——输入区
底部的选择器，或设置里改（插件 ≥ 0.6.3）：

- **批准写入**（默认）：每处改动先在面板里出现一张带完整 diff 的
  确认卡片——不是系统弹窗——你点卡片上的**批准**才落盘。拒绝、
  或放着卡片五分钟不管，就什么都不写。删除会显示路径、大小，
  并把被删内容渲染成全删除的 diff。
- **自动写入**：改动立即落盘，不出卡片。每次已应用的写入都会记
  进面板的**变更**条目，带 +/− 行数统计，展开就是同一个 diff
  查看器，事后可以逐行核对改了什么。

两种模式下，写入都只许在工作区内、只许文本文件、上限 512 KB、
永不碰 `.git`，且有未保存改动的文件会被拒绝而不是覆盖。跑命令
还不行，那个阶段之后会带着命令白名单再上线。

## 6. 管理网页

打开 `https://<你的中继>/admin`，用**管理员令牌**登录：

- 设备：名称、在线状态、最后活跃、创建时间、状态（待批准 / 已激活 /
  已吊销）；待批准的注册有 **Approve**（批准）与 **Delete**（拒绝）
  按钮，已激活设备有**吊销**按钮（吊销后 key 立即失效）；
- 任务：各设备的最新任务、状态与结果摘要；
- 令牌只存在标签页的 sessionStorage 里，关掉标签页即退出。

## 7. 常见问题

- **设备离线**：VS Code 关了、插件没连（运行 Connect）、或中继地址
  写错（齿轮进设置核对）；
- **一直显示「等待批准」**：注册已经成功，只差中继所有者批准
  （管理网页点 Approve，或让 Muse 批）；面板里有设备 id，
  报给对方即可；
- **任务不动**：Muse 侧没在轮询——检查 muse-side 的 hook 是否启用、
  令牌是否有效；
- **403**：管理员令牌 / Muse 令牌 / 设备 key 三种凭据不可互换，
  各自作用域会拒绝其他凭据，这是设计如此；
- **证书报错**：relay 的证书必须对 `museBridge.relayUrl` 里的域名
  有效；插件与 `bridge.py` 都会校验证书（钉 IP 直连也不跳过校验）；
- **没有流式、一下全出来**：短答案本来就是一次发完，分段流只用于
  长回答。
