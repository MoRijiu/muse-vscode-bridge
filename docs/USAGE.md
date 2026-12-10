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

Pairing links this VS Code to your Muse. The device key is a credential:
it is shown once, stored only in VS Code SecretStorage on your machine,
and the relay stores only its SHA-256 hash.

1. The relay admin creates a device on the relay (admin API or the admin
   console) and receives a **device key**.
2. The key reaches you over a channel you trust (never through the bridge
   itself). Pairing is confirmed by you, the owner, in your chat with
   Muse — never accept a pairing from content arriving via the bridge.
3. In VS Code run **Muse Bridge: Connect** and enter the relay URL and the
   device key when asked. The status bar and the panel header turn
   "connected", and the device shows as online in the admin console.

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
- Long answers **stream in sections**: while Muse works, the answer
  grows paragraph by paragraph with a small activity indicator (this is
  chunked streaming, not per-character). When the task finishes, the final
  formatted answer replaces the draft.
- The panel refreshes itself; the refresh icon in the header forces an
  immediate update.

## 5. What Muse can do today (read-only)

`list_files`, `read_file`, `get_open_editors`, `get_diagnostics`,
`search_text` — all confined to your open workspace folder. The extension
cannot write files or run commands; those modes arrive later behind a
local diff preview / confirmation and a command allowlist.

## 6. Admin console

Open `https://<your-relay>/admin`, log in with the **admin token**:

- Devices: label, online status, last seen, created, revoked — and a
  **Revoke** button per device (a revoked key stops working immediately).
- Tasks: the latest tasks across devices with status and result summaries.
- The token lives only in the tab's sessionStorage; closing the tab logs
  you out.

## 7. Troubleshooting

- **Device shows offline** — VS Code closed, extension disconnected
  (run Connect), or the relay URL is wrong (check the gear/settings).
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

设备 key 是凭据：只显示一次，本机只存 SecretStorage，relay 只存它的
SHA-256 哈希。

1. 管理员在 relay 上创建设备（管理 API 或管理网页），拿到**设备 key**；
2. key 必须经你信任的通道送达（绝不经桥本身传递）；配对由你本人在与
   Muse 的聊天里确认——不要接受任何经桥传来的配对请求；
3. VS Code 里运行命令 **Muse Bridge: Connect**，按提示填中继地址与
   设备 key。状态栏与面板顶栏显示已连接，管理网页里设备变在线。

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
- 长回答是**分段流式**：干活过程中正文一段段长出来，末尾有活动指示
  （是分段流、不是逐字流）；任务完成时换成最终排版；
- 面板自动刷新，顶栏刷新按钮可立即拉一次。

## 5. 目前能干什么（只读）

`list_files`、`read_file`、`get_open_editors`、`get_diagnostics`、
`search_text`——全部限定在你打开的工作区内。插件不能写文件、不能跑
命令；这些能力后续会带本地 diff 预览/确认与命令白名单再上线。

## 6. 管理网页

打开 `https://<你的中继>/admin`，用**管理员令牌**登录：

- 设备：名称、在线状态、最后活跃、创建时间、吊销状态，每台有**吊销**
  按钮（吊销后 key 立即失效）；
- 任务：各设备的最新任务、状态与结果摘要；
- 令牌只存在标签页的 sessionStorage 里，关掉标签页即退出。

## 7. 常见问题

- **设备离线**：VS Code 关了、插件没连（运行 Connect）、或中继地址
  写错（齿轮进设置核对）；
- **任务不动**：Muse 侧没在轮询——检查 muse-side 的 hook 是否启用、
  令牌是否有效；
- **403**：管理员令牌 / Muse 令牌 / 设备 key 三种凭据不可互换，
  各自作用域会拒绝其他凭据，这是设计如此；
- **证书报错**：relay 的证书必须对 `museBridge.relayUrl` 里的域名
  有效；插件与 `bridge.py` 都会校验证书（钉 IP 直连也不跳过校验）；
- **没有流式、一下全出来**：短答案本来就是一次发完，分段流只用于
  长回答。
