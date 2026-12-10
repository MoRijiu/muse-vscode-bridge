# Reference projects

Projects worth studying for each part of muse-vscode-bridge, and what to
borrow from each. Researched 2026-12-10. Nothing here is a dependency by
default; these are design references (check each project's license before
reusing code).

## 1. VS Code extension as an MCP server (our extension side)

### juehang/vscode-mcp-server — primary reference
https://github.com/juehang/vscode-mcp-server

- The original: a VS Code extension that is itself an MCP server
  (Streamable HTTP, `http://localhost:3000/mcp`), exposing file, edit,
  diagnostics, symbol and shell tools in toggleable categories
  (`enabledTools`: file / edit / shell / diagnostics / symbol).
- Borrow: the tool taxonomy, the status-bar start/stop UX, and its
  agent workflow guidance (explore with `list_files` first; run
  `get_diagnostics` after every edit batch; prefer symbol tools over
  reading whole files to save context).
- Its stated gap is our reason to exist: no authentication, and the port
  must not be exposed — it only serves local MCP clients. Our device-key
  + relay design is what makes the same tool set safely reachable by a
  cloud agent.

### VSCodium MCP Server (fork of juehang, 88 tools)
Listed at https://socket.dev/openvsx/package/romixo.vscodium-mcp-server

- Borrow: tool risk classification — tools annotated read-only run
  without approval (51 of 88 carry MCP `readOnlyHint`), while mutating
  and destructive tools are graded separately; a one-call
  `session_bootstrap` tool that returns workspace layout + tool catalog
  + workflow rules at the start of a session.

### nabheet/vscode-mcp-server — "MCP Server for VS Code" (54 tools)
https://marketplace.visualstudio.com/items?itemName=nabheet.vscode-ide-mcp

- Borrow: breadth reference for phase-2/3 tools — debugger control
  (breakpoints, stepping, stack/variables, evaluate), terminal tools and
  LSP tools in one extension, leader/worker model for multiple windows.

### GG MCP for VSCode (44 tools)
https://marketplace.visualstudio.com/items?itemName=bugstan.gg-mcp-for-vscode

- Borrow: a compact, complete tool inventory (editor / file / analysis /
  debug / terminal / git) aimed at a desktop MCP client; useful as a
  checklist when scoping our own tool set.

### VSC as MCP (language intelligence only)
https://marketplace.visualstudio.com/items?itemName=CodingWithCalvin.VSC-MCPServer

- Borrow: the pure-LSP tool set (definition, references, hover,
  diagnostics, call/type hierarchy, rename, code actions, formatting)
  when we add semantic tools in a later phase.

### VS Code IDE MCP Bridge (stdio shim pattern)
https://marketplace.visualstudio.com/items?itemName=RiccardoStatuto.vscode-ide-mcp-bridge

- Borrow: the alternative local architecture — extension hosts a TCP
  listener on loopback, a separate stdio MCP server process bridges to
  it. Relevant if we later support local MCP clients in addition to the
  relay path.

## 2. Tool design at the semantic level

### Serena (oraios/serena)
https://github.com/oraios/serena/blob/HEAD/README.md

- Agent-first tool design at the symbol level (`find_symbol`,
  `find_referencing_symbols`, `insert_after_symbol`, …) backed by LSP
  for 40+ languages, instead of line numbers and raw text surgery.
- Borrow: prefer symbol-level retrieval/editing tools over whole-file
  reads for large codebases; juehang's project cites Serena as its
  inspiration, and the same applies to us.

## 3. Relay / remote-access pattern (our relay side)

### VSC AgentBridge
https://marketplace.visualstudio.com/items?itemName=agentbridge.vsc-agentbridge

- Closest existing product to our full architecture: workspace tools
  (files, terminal, LSP, diagnostics) exposed to web-based AI assistants
  over a public HTTPS tunnel (Cloudflare Quick/Named Tunnel or ngrok),
  verified end-to-end against ChatGPT Connectors.
- Borrow: Plan (read-only) vs Build mode switch in the panel, tunnel
  provider options, per-connection change reporting.

### FlowDev MCP
https://marketplace.visualstudio.com/items?itemName=successO.flowdevmcp

- Cloud-relay architecture (AI in browser/app → relay → extension →
  local files/terminal/GitHub), token-based pairing pasted into the
  extension, a personal MCP URL handed to the AI client.
- Borrow: pairing UX and the "relay forwards only, stores no code"
  positioning.

## 4. MCP protocol implementation references

### modelcontextprotocol/servers (official reference servers)
- `filesystem`: directory allowlisting and path validation — the
  boundary discipline our file tools need.
- `git`: a compact, well-scoped repository tool set.
- `everything`: one server demonstrating the full protocol surface.
- Note: teaching material, explicitly not production-ready; read for
  protocol shape, not for deployment patterns.
- The official TypeScript / Python MCP SDKs are the implementation base
  for a relay-side MCP endpoint.

## 5. Muse-side patterns (our muse-side/)

### wechat-ilink-muse-bridge
https://github.com/gfydfhcf/wechat-ilink-muse-bridge

- The production Muse hook pattern our task inbox copies: 5-second
  polling script, silent/wake contract, persist-before-commit,
  at-least-once delivery, idempotency keys, alert state machine,
  warm-wait for follow-ups. See its `examples/muse-hook/`.

### Penpot remote MCP (connected to Muse as a custom connector)
- Precedent that a remote MCP server on a public HTTPS host can be
  registered in Muse with an API key and called by the agent
  (tool list: execute_code, high_level_overview, export_shape, …), with
  the client side required to stay connected/awake — the same liveness
  contract our extension will have.
