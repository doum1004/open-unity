# CLAUDE.md

Guidance for working in this repository.

## What this is

An MCP server that lets AI assistants drive the Unity Editor. Three parts:

| Path | What it is | Tech |
|------|-----------|------|
| `server/` | MCP server + Unity bridge daemon | Bun + TypeScript |
| `unity-package/` | Unity Editor package (the other end of the bridge) | C#, Unity 2021.3+ |
| `skills/` | Agent skills describing how to use the tools | Markdown |
| `unity-project/` | Scratch Unity project used by CI and manual testing | Unity 6 |

`report/` is gitignored — it holds working analysis documents, not shipped docs.

## Commands

```bash
cd server
bun install
bun run dev          # watch mode, Streamable HTTP on :8090, Unity bridge on :8091
bun test             # 197 tests across transport, tools, resources, utils
bunx tsc --noEmit    # type check (CI runs this)
bun run build        # compile a standalone binary into dist/
bun run install-server  # build + add dist/ to PATH
```

Unity-side tests run from the Editor: `Window > General > Test Runner` → EditMode.

## Architecture

Two ports, one process:

- **`:8090`** — MCP endpoint for AI clients (`/mcp` Streamable HTTP, `/sse` + `/messages` legacy SSE, `/health`).
- **`:8091`** — WebSocket the Unity Editor package connects out to. Also answers plain HTTP on `/` with an identity payload, which is how a second instance detects the first (see below).

Flow: MCP client → `server/src/tools/*.ts` (zod schema + description) → `UnityBridge.sendCommand` → WebSocket → `CommandDispatcher` → `unity-package/Editor/Tools/*Handler.cs` → Unity APIs.

Adding a tool means editing **both sides**: register the tool in `server/src/tools/` and `index.ts` there, and register a handler command name in `McpBackgroundService.Setup()` pointing at a `*Handler.cs`. A mismatch fails at runtime, not compile time.

`PluginRegistry` keys sessions by project hash, so multiple Editors can attach and `set_active_instance` chooses between them.

## Invariants that are easy to regress

These encode fixes for real failures. Changing them back reintroduces the bug, so read the surrounding comment before touching any of them.

**Domain reloads are the enemy of connection stability.** A reload destroys the managed `ClientWebSocket`, so every reload is a disconnect. The package therefore *minimizes and schedules* reloads rather than accelerating them:

- `McpBackgroundService.SuspendAutoRefresh` sets `kAutoRefreshMode` to **0** while connected — the opposite of what it originally did. Forcing mode 1 meant every IDE save recompiled and dropped the socket. The `ManageAutoRefresh` preference lets users opt out.
- Mutating commands **do not** schedule an ambient `AssetDatabase.Refresh`. Refreshing is the agent's explicit decision via `refresh_unity`; an ambient refresh also raced that tool's `is_compiling` poll.
- `BackgroundReloadForcer` only forces a deferred reload while `ReloadForceWindow.IsOpen` — a 120s window opened by `refresh_unity`. Forcing every background compile prevented Unity from coalescing edits.
- `UnityBridge` holds a disconnect back for `DISCONNECT_GRACE` (8s) before telling MCP clients, so a reload doesn't make ~36 tools vanish from a client's registry and back. New sessions must seed tool availability from `isConnectedForClients`, not `isConnected`.

**Never start a second server over a healthy one.** `freePort` cannot distinguish a zombie from a working instance with live MCP sessions attached, and killing the latter leaves clients with a permanently expired session ID. Startup probes both ports (`findRunningBridge` covers stdio mode, which never binds `:8090`) and exits cleanly if an instance is already there. `--force` is the deliberate override.

**Never redirect the server's stdout/stderr from C#.** .NET's stream reader threads belong to the managed domain and die on every assembly reload; nothing drains the pipe afterwards, it fills within about a minute of tool logging, and the server blocks forever on its next write while still looking connected. `ServerProcessManager` passes `UMCP_LOG_FILE` instead and the server writes to a file synchronously.

**The HTTP server must not die quietly.** `GET /mcp` is a long-lived event stream: all Node timeouts are set to 0, `error`/`clientError` are swallowed, and an unexpected `close` exits the process — a server that lost `:8090` but kept `:8091` looks healthy to Unity while every client gets connection-refused. `armStandaloneStreamCleanup` releases an abandoned stream slot so a reconnect isn't answered with 409.

**Reconnect guards are `Interlocked`, not `volatile bool`.** Two threads race for the connect slot (the WebSocket receive loop and the 2s monitor); `volatile` gives visibility, not atomicity, and both used to dial at once.

## Session guardrails

Mutating tool calls are blocked until the session has read `unity://project/devlog` at least once (`server/src/devlog-compliance.ts`). Unknown tools are treated as mutating. When adding a read-only tool, add it to the read-only set or agents will hit the guardrail.

## Conventions

- Comments explain *why*, especially where the code looks wrong without the history. Match that density — this codebase is deliberately heavy on rationale in the places listed above and light elsewhere.
- Tool descriptions live in `server/src/tools/prompts/*.md` when they are long enough to warrant it, loaded via `load-tool-prompt.ts`.
- Server tests are colocated by area under `server/tests/`. Add tests alongside behavior changes; CI runs `bun test` and `tsc --noEmit` on every PR.
