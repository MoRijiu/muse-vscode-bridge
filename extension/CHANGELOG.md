# Changelog · 变更日志

All notable changes to the Muse Bridge for VS Code extension.
Versions follow the repository's
[GitHub Releases](https://github.com/MoRijiu/muse-vscode-bridge/releases).

本插件的重要变更记录，版本与仓库的
[GitHub Releases](https://github.com/MoRijiu/muse-vscode-bridge/releases)
一一对应。

## 0.7.1

- **Confirmation cards no longer linger.** Once a write or command
  confirmation card is decided (approved, rejected or timed out),
  it is removed from the panel instead of collapsing to a one-line
  outcome record. The applied-write change log is unchanged and
  remains the after-the-fact review surface.

- **确认卡片不再留痕**：写入与命令的确认卡片一旦被决定（批准、
  拒绝或超时），直接从面板移除，不再收缩成一行结果留痕。已应用
  写入的变更日志不变，仍是事后核对的入口。

## 0.7.0

- **New tool: `run_command` (Phase 3)**. Muse can run a shell
  command in the workspace and gets back its capped stdout/stderr,
  exit code and a timeout flag. Commands run in a background shell
  with the working directory confined to the workspace, a default
  120 s kill window (180 s max).
- **Approval mirrors writes**: `museBridge.allowCommands` is the
  master switch (on by default; off = `commands_disabled`).
  `museBridge.commandApproval` decides how a command lands —
  `ask` (default): every command first appears as a confirmation
  card in the panel with the exact command line, its directory
  and its time limit, and runs only when you approve it there
  (two-minute decision window); `auto`: commands matching your
  `museBridge.commandAllowlist` (case-insensitive prefix match)
  run immediately, everything else still asks. Both settings live
  in Settings only — no panel selector, and a bridge task can
  never change them.

- **新工具 `run_command`（三期）**：Muse 可以在工作区里运行
  shell 命令，拿回封顶后的标准输出/错误、退出码与超时标记。
  命令在后台 shell 中运行，工作目录限定在工作区内，默认
  120 秒超时强杀（最长 180 秒）。
- **把关方式与写文件同构**：`museBridge.allowCommands` 是总
  开关（默认开；关掉即 `commands_disabled`）。
  `museBridge.commandApproval` 决定命令如何执行——`ask`
  （默认）：每条命令先在面板里出现一张确认卡片，命令原文、
  工作目录、时限都在上面，你点批准运行才执行（两分钟决策
  窗口）；`auto`：与你的 `museBridge.commandAllowlist`
  （大小写不敏感的前缀匹配）命中的命令直接运行，其余仍旧
  先问。两个设置都只在设置里改——面板里没有选择器，桥上的
  任务也永远改不了。

## 0.6.8

- **Faster "working" feedback**: the Muse-side watcher now
  acknowledges each task the moment it spots it in the inbox
  (a new relay `seen_at` stamp), so the panel lights its
  已读 · 处理中 receipt and the working indicator within one
  poll cycle — instead of only after the woken agent's cold
  start and claim. The panel also polls at the fast cadence
  while a task is merely queued, so the state change shows up
  as soon as it lands. The actual work still starts when the
  agent boots; what shrank is the silent gap before it.

- **「处理中」亮得更快**：Muse 侧的巡检一在收件箱看到任务就
  立刻回执（中继新增 `seen_at` 标记），面板在一个刷新周期内
  就亮起「已读 · 处理中」和处理中动画 — 不再等被唤醒的进程
  冷启动完再接单才有反应。面板在任务排队期间也改用快速
  刷新，状态一变就显示。实际干活仍从进程启动后开始，缩短
  的是之前那段没反应的空白。

## 0.6.7

- **Activity-bar icon**: the sidebar icon is now the same M logo
  as the marketplace icon (the old literal-bridge drawing from the
  MVP era is retired). It is drawn in `currentColor`, so it follows
  the VS Code theme like other activity-bar icons.

- **侧边栏图标**：活动栏图标换成与市场图标同款的 M logo（MVP 时期
  那幅「桥」的线条画退役）。用 `currentColor` 绘制，跟随 VS Code
  主题变色，和其他活动栏图标一致。

## 0.6.6

- **Docker for the other two ends**: the relay ships a production
  Dockerfile (Node 24, SQLite on a `/data` volume, `/health`
  healthcheck, non-root) plus a ready `docker-compose.yml`; the
  Muse-side `bridge.py` CLI ships its own Dockerfile
  (python:3-slim, environment-only configuration).
- **Tutorials for both ends**: the user-guide page gains full
  relay-deployment and Muse-side setup sections (Docker and manual
  paths), and the in-repo docs (`relay/README.md`,
  `muse-side/INSTALL.md`) cover the Docker routes too.
- **The extension has an icon**: the guide page's logo — a blue
  handwritten M in a rounded square — is now the marketplace icon
  (`icon.svg` source, 512 × 512 PNG).
- **Send button placement**: the composer's send button now sits
  at the far right of the footer row (chip and mode selector stay
  on the left), instead of floating next to the mode selector.

- **另外两端 Docker 化**：中继补齐生产级 Dockerfile（Node 24、
  SQLite 落 `/data` 卷、`/health` 健康检查、非 root 运行）与开箱
  即用的 `docker-compose.yml`；Muse 侧 `bridge.py` 命令行也配了
  自己的 Dockerfile（python:3-slim，配置全走环境变量）。
- **另外两端的教程补齐**：使用教程页新增「部署中继」与「Muse 侧
  安装」两整节（Docker 与手动两条路都写了），仓库内文档
  （`relay/README.md`、`muse-side/INSTALL.md`）同步补上 Docker 路线。
- **插件有图标了**：教程页的 logo——蓝线条手写 M 加圆角方框——
  正式成为插件图标（`icon.svg` 源文件 + 512×512 PNG）。
- **发送按钮位置**：输入区底栏的发送按钮改到最右边（上下文标签
  与写入模式选择器留在左边），不再挨着模式选择器飘在中间。

## 0.6.5

- **Listing copy refresh — no behaviour change.** The Marketplace
  short description and the details-page intro now describe the
  product as it stands today: chat with your Muse personal
  assistant in a panel right inside VS Code, watch answers stream
  in, and keep the conversation going across messages; it reads
  your workspace and makes the edits you ask for, while every
  write lands your way — approved one by one on an in-panel diff
  card, or applied automatically in auto-write mode and reviewed
  afterwards in the diff viewer. The Chinese copy was rewritten
  alongside, not translated word for word.

- **说明文案刷新——行为不变。** 商店短简介和详情页开头按现在的
  产品重写：在 VS Code 的面板里直接和 Muse 个人助理对话，答案
  流式返回、对话一轮接一轮不断线；它读你的工作区、按你的要求
  改文件，每一处写入都按你的选择落盘——在面板里逐次看 diff 点
  批准，或切到自动写入、事后在 diff 查看器里核对。英文文案同步
  重写，不是逐字直译。

## 0.6.4

- **Composer footer decluttered.** The footer action row is now
  exactly one line tall and never wraps: it holds only the context
  chip (long paths truncate with an ellipsis instead of squeezing
  the neighbours), the write-approval selector and the send
  button. The "Enter 发送 · Shift+Enter 换行" hint moved out of the
  row onto its own slim single-line caption under the composer
  box, and the **新对话** button moved out of the footer into the
  header toolbar as an icon button (same behaviour: later messages
  start with an empty history).
- **Expanding a diff no longer scrolls the message list to the
  top.** Root cause: every state push (every 2 s / 5 s poll)
  re-appended every turn, confirmation card and change entry into
  the scroll container — moving nodes that were already in place.
  That churn detached Chromium's scroll anchor, and a reader who
  had scrolled up (for example to expand a 变更 entry's diff) lost
  their position to the very top on the next push. Renders now
  place the flow through a guard that leaves an already-intact
  node sequence completely untouched, restore the reader's exact
  scroll position after any push that isn't a stick-to-bottom,
  and the diff toggle itself pins the clicked entry in place
  (aligning its top when the expanded diff is taller than the
  viewport).

- **输入区底部瘦身。** 底部操作行现在固定一行、永不换行：只剩
  上下文 chip（长路径省略号截断，不再挤别人）、写入模式选择器
  和发送按钮。「Enter 发送 · Shift+Enter 换行」提示移出该行，
  改为输入框下方一条单行小字；**新对话**按钮移出底部，改成
  头部工具栏的图标按钮（行为不变：之后的消息不带之前的
  上下文）。
- **展开 diff 不再把消息列表滚到最上面。** 根因：每次状态推送
  （每 2 秒 / 5 秒轮询）都会把所有对话、确认卡片和变更条目
  重新 append 进滚动容器——节点本来就在原位，这等于反复搬移。
  搬移会让 Chromium 的滚动锚点失效，往上翻看的读者（比如正
  展开一条变更记录的 diff）在下一次推送时就被甩回列表顶部。
  现在渲染先检查节点序列是否已就位，就位就完全不动；非贴底
  阅读时推送后恢复读者原来的滚动位置；diff 展开/收起本身则
  把被点的条目钉在原地（展开后比视口还高时对齐它的顶部）。

## 0.6.3

- **Write approval modes, confirmed inside the panel.** The new
  `museBridge.writeApproval` setting (selector in the composer's
  footer) chooses how a proposed change lands. In **ask** mode
  (default) the change appears as a confirmation card in the panel
  itself — file path, tool kind and a full rendered diff, with
  批准 / 拒绝 buttons on the card; nothing is written until you
  click, and the five-minute timeout still means "nothing was
  written". No native VS Code modal is used anywhere in the write
  flow any more. In **auto** mode changes apply immediately, and
  each one is recorded in the panel's 变更 (Changes) entry.
- **A Codex/Claude-style diff viewer in the panel.** Changed files
  carry +/− line stats, and each file expands to a unified diff with
  line numbers, green/red lines and context lines (horizontal scroll
  for long lines). The ask-mode card *is* this viewer; in auto mode
  the same viewer opens from the 变更 entry after the fact. The
  before/after diffs live in memory only (bounded), never on disk,
  never sent anywhere. Deletes show the removed content as an
  all-deletions diff when it is text.
- **Continuous conversation.** Follow-up messages now carry the
  prior turns of the conversation (last 10 pairs; each text capped
  at 4000 chars, 32 000 chars in total — the relay enforces the same
  bounds), so "change that file again" just works. The composer's
  **新对话** button starts a fresh conversation: later sends carry
  no earlier context, while the old tasks stay in the relay.

- **写入批准模式，确认搬进面板里。** 新增 `museBridge.writeApproval`
  设置（输入区底部有选择器）决定改动怎么落盘。**批准写入**模式
  （默认）下，改动以确认卡片的形式出现在面板里——文件路径、工具
  类型、完整渲染的 diff，批准 / 拒绝按钮就在卡片上；你点批准才
  写，五分钟超时仍然等于“什么都没写”。整个写流程不再使用 VS
  Code 的原生弹窗。**自动写入**模式下改动立即落盘，每次写入记
  进面板的**变更**条目。
- **面板内置 Codex/Claude 风格的 diff 查看器。** 变更文件带 +/−
  行数统计，每个文件可展开为带行号的统一 diff（绿/红行 + 上下文
  行，长行横向滚动）。批准模式的确认卡片本身就是这个查看器；
  自动模式下事后从**变更**条目打开同一个查看器。前后 diff 只存
  内存（有上限），不落盘、不外发。删除会把被删内容渲染成全删除
  的 diff（文本文件时）。
- **连续对话。** 后续消息会带上本段对话之前的轮次（最近 10 组；
  每段文本上限 4000 字、总计上限 32 000 字——中继侧执行同样的
  上限），「把那个文件再改一下」可以直接接上。输入区的**新对话**
  按钮开启新一段对话：之后发送的消息不再携带之前的上下文，旧
  任务仍留在中继里。

## 0.6.2

- **Composer drag is continuous now.** Dragging the composer taller
  no longer snaps: the drag starts from the textarea's actual
  rendered height and its floor is the one-line minimum the box can
  already be (measured live, pinned in CSS as one line box), so
  every pixel of pointer movement moves the box by exactly one
  pixel, from the first pixel.
- **Writes are open by default; the "read-only" framing is gone.**
  `museBridge.allowWrites` now defaults to `true` — the per-change
  local diff confirmation remains the safety mechanism, and setting
  it to `false` is the explicit opt-out (`writes_disabled`). The
  `museBridge.mode` setting is deprecated and ignored. Panel copy,
  listing strings and docs now describe read tools + write tools,
  and the Muse-side docs instruct the agent to make requested file
  changes with the write tools instead of posting paste-back text.
- **One card per delivery.** The relay now stores the ordered
  `progress_chunks` list alongside the joined progress text, and the
  panel renders one card per streamed delivery — blocks inside one
  delivery stay together, and the final result is one more card of
  its own (skipped when it repeats the streamed text verbatim).
  Tasks from older relays keep the single-card shape.
- **A dressed-up working indicator.** The bare "..." is now a
  pulsing dot, a rotating generic status phrase （正在思考… / 正在
  读取文件… / …), and an elapsed-time readout, inside the card
  being written, which breathes with a soft glow while active.

- **输入框拖拽不再跳变。** 拖高输入框时不再“咔”地跳一截：拖拽从
  文本域的实际渲染高度起步，下限就是它本身能到的单行最小高度
  （实时测量、CSS 同步钉死为一行），指针移动多少像素，框就变
  多少像素，从第一像素起连续。
- **写入默认开启，“只读”说法全面退场。** `museBridge.allowWrites`
  默认改为 `true`——把关的是逐次本地 diff 确认本身；设为 `false`
  是明确的退出开关（`writes_disabled`）。`museBridge.mode` 设置
  已弃用、会被忽略。面板文案、商店文案与文档统一改称读工具 +
  写工具；Muse 侧文档也明确要求：用户要改文件时用写工具落地，
  不再发“复制粘贴版”全文。
- **一段投递一张卡。** 中继在拼接全文之外新增保存有序的
  `progress_chunks` 投递列表，面板按投递分卡呈现——同一段里的
  段落同在一张卡里，最终结果单独成卡（若与流式全文一字不差则
  不重复成卡）。旧中继的任务保持单卡形态。
- **工作指示美化。** 干巴巴的“...”换成呼吸圆点 + 轮换的通用
  状态文案（正在思考… / 正在读取文件… / …）+ 已用时间，放在
  正在写的那张卡里，卡片本身带一层柔和的呼吸光晕。

## 0.6.1

- **Device identity is generated automatically — no fill-in pairing.**
  On first connect the extension creates its device id and key locally,
  stores the key in SecretStorage, registers only the key's SHA-256
  hash, and waits for owner approval. The generate-vs-paste choice and
  the id/key prompts are gone from the default flow; pasting an existing
  key survives only as the deliberately invoked *Use Existing Device
  Key (Advanced)* command.
- Marketplace listing is now fully bilingual: localised
  `package.nls.json` / `package.nls.zh-cn.json` strings, a bilingual
  README, and this changelog.

- **设备身份全自动生成，配对不再填任何东西。** 首次连接时插件在本地
  生成设备编号与密钥，密钥存入 SecretStorage，注册时只上报密钥的
  SHA-256 哈希，然后等待所有者批准。“生成还是粘贴”的选择和填编号/
  密钥的输入框已从默认流程移除；粘贴已有密钥只保留为需手动调用的
  “使用已有设备密钥（高级）”命令。
- 市场门面全面双语化：`package.nls.json` / `package.nls.zh-cn.json`
  本地化字符串、双语 README 与本变更日志。

## 0.6.0

- **Phase 2 — local-confirmed file writes.** New tools `write_file`,
  `edit_file` (exact-match, exactly once) and `delete_file`, gated by
  the new `museBridge.allowWrites` setting (default off). Every change
  opens a diff in VS Code and is applied only after you approve it in
  the modal dialog; rejection or a five-minute timeout writes nothing.
  Paths are confined to the workspace, content is text-only and capped
  at 512 KB, and `.git` is never touched.
- Relay tool-call timeout ceiling raised from 120 s to 330 s so a
  pending local confirmation is never cut off mid-decision.

- **第二阶段——本地确认写文件。** 新增 `write_file`、`edit_file`
  （精确匹配、必须恰好一处）、`delete_file` 三个工具，由新设置
  `museBridge.allowWrites` 把关（默认关）。每处改动都先在 VS Code
  里打开 diff，只有你在弹窗里点批准才落盘；拒绝或五分钟超时什么都
  不写。路径限定在工作区内、只许文本、上限 512 KB、永不碰 `.git`。
- 中继的工具调用超时上限由 120 秒提到 330 秒，本地确认不会再被
  中途掐断。

## 0.5.5

- **Live Markdown preview in the composer**: a preview strip above the
  textarea renders your draft with the same parser as messages, pauses
  during IME composition, and clears on send.
- **Copy buttons survive their flash**: the root cause of copy buttons
  "disappearing" was an unsized check icon blowing up the button; the
  flash now swaps only an inner label span and all glyphs are pinned
  to 12 px.

- **输入框实时 Markdown 预览**：输入框上方新增预览带，用与消息相同
  的解析器实时渲染草稿；拼音输入法组字期间暂停刷新，发送后自动
  清空。
- **复制按钮点完不再“消失”**：根因是对勾图标没设尺寸把按钮撑爆；
  现在闪烁只替换按钮内的文字区，图标一律钉死 12 px。

## 0.5.4

- **One assistant card per whole reply.** A reply that streams in as
  several paragraphs, code blocks and tables now grows inside a single
  card instead of fragmenting into one card per block; different tasks
  still get separate cards.

- **一条回复一张卡。** 流式返回的多段文字、代码块和表格都装进同一
  张卡里长出来，不再一段一张卡；不同任务的回复仍然分卡。

## 0.5.3

- Assistant bubbles use the full panel width (4 px right margin) and
  are rendered as clearly visible cards (contrasting surface, border,
  rounded corners).
- Wrap audit: no more mid-token breaking — code blocks never wrap
  (horizontal scroll instead), inline code never wraps, prose breaks
  only at word boundaries.
- Tables size to their content and scroll horizontally instead of
  being crushed.
- Code blocks gain hover buttons: **Copy** and **Wrap toggle**
  (per block).
- Blockquotes restyled: the left accent bar is gone, replaced by a
  quiet tinted block.
- Your own messages now render the Markdown you typed (sending and
  copying still use the raw text).
- The "完成" footer after completed replies is removed (failures still
  show their reason).
- The composer can be dragged taller (64 px to 60% of the panel).

- 助手气泡占满面板宽度（右侧只留 4 px），并做成真正看得见的卡片
  （对比底色、描边、圆角）。
- 折行审计：全面禁止词内硬断——代码块不折行（改横向滚动）、行内
  代码不折行、普通文字只在词间断行。
- 表格按内容宽度排版，太宽横向滚动，不再被挤碎。
- 代码块新增悬浮双按钮：**复制**与**自动换行**（逐块切换）。
- 引用块去掉左侧竖线，改成低调的底色块。
- 你发的消息也按 Markdown 渲染显示（发送与复制仍用原文）。
- 撤掉回复后多余的“完成”字样（失败仍显示原因）。
- 输入框可拖动调高（64 px 到面板高度的六成）。

## 0.5.2

- Chat-style time lines above each message (hover chips removed):
  `HH:mm` today, `M月D日 HH:mm` otherwise.
- Each streamed section initially became its own assistant bubble
  (superseded by 0.5.4's one-card-per-reply).
- Smooth scrolling when new content arrives.
- Pipe tables render as real tables (alignment, themed borders), and
  the stream splitter never cuts a table in half.
- Header spacing fix for the relay/device meta line.
- Blockquotes plus a parser audit: horizontal rules, strikethrough,
  italics, links (http/https only, opened via the host), images as
  placeholders, one level of list nesting, and task lists.

- 每条消息上方改成聊天式小灰时间行（去掉悬浮标签）：今天显示
  `HH:mm`，往日带日期。
- 流式分段最初各自成气泡（已被 0.5.4 的“一条回复一张卡”取代）。
- 新内容到达时平滑滚动。
- 管道表格渲染成真表格（对齐、主题边框），流式切分不会切断表格。
- 顶栏 Relay/Device 信息行的间距修正。
- 引用块与解析器审计补齐：分隔线、删除线、斜体、链接（仅
  http/https、经宿主打开）、图片占位、列表嵌套一层、任务列表。

## 0.5.1

- Empty or whitespace-only drafts can no longer be sent: the send
  button greys out, Enter is a no-op, and the host guards the same
  rule.
- Toast notifications removed; all feedback moves into the panel as
  dismissible inline notices.
- The completion footer is reduced to just "完成" (removed entirely in
  0.5.3).

- 空内容或纯空白不能再发送：发送按钮置灰、Enter 无效，宿主侧同步
  拦截。
- 移除 toast 通知；所有反馈改到面板内以可关闭的内联提示呈现。
- 完成页脚精简为仅“完成”二字（0.5.3 已整体撤掉）。

## 0.5.0

- **Device self-registration with owner approval.** The extension
  generates its device id and key locally and registers only the
  key's SHA-256 hash; new devices are `pending` with zero capabilities
  (task submission and WebSocket refused) until the owner approves
  them in the admin console or via Muse. `GET /v1/devices/me` lets
  the extension poll its own status; a *Reset Device Identity* command
  starts over. Existing admin-provisioned devices keep working.
- Muse side: `bridge.py progress` accepts `--file` / stdin, so
  streamed code keeps its exact whitespace and indentation.

- **设备自注册 + 所有者批准。** 插件在本地生成设备编号与密钥，注册
  时只上报密钥的 SHA-256 哈希；新设备为 `pending` 零能力状态（不
  能提交任务、WebSocket 被拒），所有者在管理网页或经 Muse 批准后
  才激活。插件可通过 `GET /v1/devices/me` 轮询自身状态；另有“重置
  设备身份”命令。旧的管理员预置设备不受影响。
- Muse 侧：`bridge.py progress` 支持 `--file` / 标准输入，流式
  发送的代码从此保住原样空格与缩进。

## 0.4.2

- Hover **time chips** replace the timestamp tooltip (shown at the
  bubble corner while hovering).
- Whitespace fidelity hardening with regression tests, after streamed
  code was found to lose its indentation before it ever reached the
  panel.

- 悬浮**时间小标签**取代原来的 tooltip（悬停时出现在气泡角上）。
- 空格保真加固并补回归测试——此前发现流式代码在到达面板之前就
  丢了缩进。

## 0.4.1

- Formatted, block-level streaming: settled blocks never re-render,
  and when a task completes the panel keeps the full streamed body
  instead of replacing it with the short summary.
- Hover timestamps, a consistent spacing scale, and copy support
  (per-bubble copy, copy-all as Markdown).
- Relay: streamed progress chunks are joined with exactly one
  paragraph break, so multi-section answers no longer run together.

- 格式化分段流式：已定稿的段落不再重渲染；任务完成时保留流式
  正文全文，不再被简短摘要替换。
- 悬停时间戳、统一的间距刻度、复制支持（逐气泡复制、一键复制
  全部为 Markdown）。
- 中继：流式进度段落之间以恰好一个空行拼接，多段回答不再糊成
  一团。

## 0.4.0

- Chat-polished panel: incremental append-only streaming (no
  re-layout flicker), chat bubbles, read receipts (sent → read /
  working → done), and chat keys — Enter sends, Shift+Enter /
  Ctrl+Enter inserts a newline.
- The relay URL becomes a setting (`museBridge.relayUrl`, default
  `https://bridge.test.morijiu.cn`) with a gear shortcut in the panel
  header; changing it reconnects automatically.
- A full bilingual usage guide lands in `docs/USAGE.md`.

- 面板聊天化打磨：增量只追加流式渲染（不再重排闪烁）、对话气泡、
  已读回执（已发送 → 已读 · 处理中 → 已完成）、聊天按键（Enter
  发送，Shift+Enter / Ctrl+Enter 换行）。
- 中继地址成为设置项（`museBridge.relayUrl`，默认
  `https://bridge.test.morijiu.cn`），面板顶栏带齿轮直达设置；
  改地址自动断开重连。
- 仓库补齐双语使用说明 `docs/USAGE.md`。

## 0.3.0

- Chunked progress streaming: Muse posts progress sections while it
  works (`POST /v1/tasks/:id/progress`, up to 8,000 characters per
  chunk), and the answer grows section by section in the panel —
  chunked, not per-character.
- Codex-style conversation panel: slim header, user bubbles with
  left-aligned plain-text answers, a safe markdown-lite renderer, a
  rounded composer with an active-file chip, 2-second polling while a
  task runs, and a breathing activity indicator.

- 分段流式：Muse 干活时分段推送进度（`POST /v1/tasks/:id/progress`，
  每段上限 8,000 字符），答案在面板里一段段长出来——是分段流，
  不是逐字流。
- Codex 风对话面板：瘦顶栏、用户气泡 + 左对齐纯文本正文、安全的
  markdown-lite 渲染、带当前文件标签的圆角输入框、任务进行中
  2 秒刷新、呼吸点活动指示。

## 0.2.0

- Sidebar Tasks panel in the extension: connection status, task
  composer, task history with results, refreshed every 5 seconds.
- Relay admin console at `/admin`: sign in with the admin token to see
  device online status and the task stream, and to revoke devices.
- Relay storage moves to SQLite (`node:sqlite`, WAL, zero
  dependencies); existing JSON data is imported once on first start
  and kept as a `.migrated.bak` backup.
- `GET /v1/tasks` becomes dual-scope: admins see everything, a device
  sees only its own tasks.

- 插件侧边栏任务面板：连接状态、任务输入框、带结果的任务历史，
  每 5 秒自动刷新。
- 中继管理网页 `/admin`：用管理员令牌登录，可看设备在线状态与
  任务流水，并可吊销设备。
- 中继存储升级为 SQLite（`node:sqlite`、WAL、零依赖）；旧 JSON
  数据首次启动自动导入，原文件留 `.migrated.bak` 备份。
- `GET /v1/tasks` 双作用域：管理员看全部，设备只看自己的。

## 0.1.0

- First working bridge, verified end-to-end on a real VS Code:
  - **Relay** — device registry (one key per device, only the SHA-256
    hash stored, revocable), three credential scopes (admin / Muse /
    device), a task inbox with atomic claim and expiry reclaim, and
    WebSocket tool routing.
  - **Muse side** — the `bridge.py` helper CLI and a polling hook
    that stays silent while the inbox is empty and wakes the agent
    when a task arrives; `BRIDGE_RELAY_IP` pinned-IP dialing with full
    TLS verification.
  - **Extension** — five read-only tools (`list_files`, `read_file`,
    `get_open_editors`, `get_diagnostics`, `search_text`), a
    workspace path guard, the device key in SecretStorage, and a
    status-bar connection indicator.
  - GitHub Actions CI for all three components.

- 第一版可用桥，真实 VS Code 端到端联调通过：
  - **中继**——设备登记（一设备一钥、只存 SHA-256 哈希、可吊销）、
    三作用域鉴权（admin / Muse / device）、任务收件箱（原子领取 +
    过期回收）、WebSocket 工具路由。
  - **Muse 侧**——`bridge.py` 助手 CLI 与巡检 hook（收件箱空时
    静默、有任务才唤醒）；`BRIDGE_RELAY_IP` 钉 IP 拨号且 TLS 校验
    不降级。
  - **插件**——五个只读工具（`list_files`、`read_file`、
    `get_open_editors`、`get_diagnostics`、`search_text`）、工作区
    路径围栏、设备 key 存 SecretStorage、状态栏连接状态。
  - 三组件 GitHub Actions CI 全绿。
