/**
 * Unity AI Tools — MCP Server Entry Point
 *
 * Starts both:
 * 1. An HTTP server with WebSocket for Unity plugin connections
 * 2. An MCP server (stdio or Streamable HTTP) for AI client connections
 *
 * Usage:
 *   bun run src/index.ts                    # Streamable HTTP (default)
 *   bun run src/index.ts --transport stdio  # stdio transport
 *   bun run src/index.ts --force            # kill any running instance and take the ports
 */

import express from "express";
import cors from "cors";
import { mkdirSync, openSync, renameSync, statSync, writeSync } from "fs";
import { dirname } from "path";
import { inspect } from "util";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PluginRegistry } from "./transport/plugin-registry";
import { UnityBridge } from "./transport/unity-bridge";
import { createMcpServer } from "./server";
// ------------------------------------------------------------------
// Configuration
// ------------------------------------------------------------------

const MCP_PORT = parseInt(process.env.MCP_PORT ?? "8090", 10);
const WS_PORT = parseInt(process.env.WS_PORT ?? "8091", 10);
const TRANSPORT = process.argv.includes("--transport")
    ? process.argv[process.argv.indexOf("--transport") + 1]
    : "http";

/**
 * Opt-in restart: kill whoever holds the ports instead of standing down.
 *
 * The stand-down guards below exist because taking the ports from a healthy instance invalidates
 * every MCP client session attached to it. That is the right default, but it leaves no way to
 * recover a wedged instance short of hunting the PID by hand, so `--force` makes the destructive
 * path deliberate and explicit rather than accidental.
 */
const FORCE = process.argv.includes("--force") || process.argv.includes("-f");

// In stdio mode, redirect all console output to stderr so it doesn't corrupt the MCP protocol on stdout
if (TRANSPORT === "stdio") {
    // Cursor surfaces stderr lines as [error]. Keep stdout clean for MCP JSON-RPC framing,
    // and silence non-error logs by default to avoid noisy false-error entries in IDE logs.
    if (process.env.CURSOR_STDIO_DEBUG === "1") {
        console.log = console.error;
    } else {
        console.log = () => {};
    }
}

// ------------------------------------------------------------------
// File logging
// ------------------------------------------------------------------

/**
 * Sends all console output to a file instead of stdout/stderr.
 *
 * This exists so the Unity Editor never has to capture our output through a pipe. The reader
 * threads .NET starts for a redirected stream belong to the managed domain, and every assembly
 * reload destroys them — a reattached process can never get them back. With nobody draining it
 * the pipe fills after roughly a minute of tool-call logging, our next write blocks forever, and
 * the server freezes solid while MCP clients still believe they are connected. That is the
 * "started from the Editor window and it just stopped responding" failure.
 *
 * Writes are synchronous to a regular file, which cannot block indefinitely the way a pipe with
 * no reader can.
 */
const LOG_MAX_BYTES = 8 * 1024 * 1024;

function installFileLogger(file: string): void {
    let fd: number;
    try {
        mkdirSync(dirname(file), { recursive: true });
        // Keep one previous generation rather than growing without bound — enough to answer
        // "what did it say just before it died", without an unbounded file.
        try {
            if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.old`);
        } catch { /* no existing log */ }
        fd = openSync(file, "a");
    } catch {
        return; // Logging must never be the reason the server fails to start.
    }

    const write = (level: string, args: unknown[]) => {
        const line = args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" ");
        try {
            writeSync(fd, `[${new Date().toISOString()}] ${level} ${line}\n`);
        } catch { /* a broken sink must not take down the server */ }
    };

    console.log = (...args: unknown[]) => write("INFO ", args);
    console.info = (...args: unknown[]) => write("INFO ", args);
    console.debug = (...args: unknown[]) => write("DEBUG", args);
    console.warn = (...args: unknown[]) => write("WARN ", args);
    console.error = (...args: unknown[]) => write("ERROR", args);
}

if (process.env.UMCP_LOG_FILE && TRANSPORT !== "stdio") {
    installFileLogger(process.env.UMCP_LOG_FILE);
}

// ------------------------------------------------------------------
// Bootstrap
// ------------------------------------------------------------------

/**
 * Detects an instance of *this* server already listening on the MCP port.
 *
 * Starting a second copy is silently destructive: `freePort` kills whatever holds the WebSocket
 * port, which is the healthy first instance, and every MCP client attached to it is left holding
 * a session ID the new process has never heard of. From the client's side that is a permanent
 * "Session expired" against a server that looks, from the outside, like it is running fine.
 */
async function findRunningInstance(port: number): Promise<{ unityConnected: boolean } | null> {
    try {
        const res = await fetch(`http://localhost:${port}/health`, {
            signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { server?: string; unity_connected?: boolean };
        if (body.server !== "unity-ai-tools") return null;
        return { unityConnected: body.unity_connected === true };
    } catch {
        return null;
    }
}

/**
 * Detects an instance already owning the Unity bridge port, in *any* transport mode.
 *
 * {@link findRunningInstance} cannot answer this: it probes the MCP HTTP port, which a stdio
 * instance never listens on. So a stdio process asking "is anyone already here?" via that probe
 * always hears no — and then step 3 below binds the bridge port through `freePort`, which
 * `taskkill`s the healthy instance that was holding it. The Unity Editor's WebSocket dies with it
 * and its registration is gone, while the client that started the stdio process sees a server that
 * came up fine.
 *
 * The bridge port answers plain HTTP on `/` for exactly this reason — every instance listens there
 * regardless of transport, so it is the one probe that sees all of them.
 */
async function findRunningBridge(port: number): Promise<{ unityConnected: boolean } | null> {
    try {
        const res = await fetch(`http://localhost:${port}/`, {
            signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { server?: string; unity_connected?: boolean };
        if (body.server !== "unity-ai-tools") return null;
        return { unityConnected: body.unity_connected === true };
    } catch {
        return null;
    }
}

async function freePort(port: number): Promise<boolean> {
    let killed = false;

    if (process.platform !== "win32") {
        try {
            const proc = Bun.spawn(["sh", "-c", `lsof -ti:${port} | xargs -r kill -9`], {
                stdout: "pipe",
                stderr: "pipe",
            });
            const code = await proc.exited;
            killed = code === 0;
        } catch { /* best-effort */ }
        if (killed) await Bun.sleep(500);
        return killed;
    }

    try {
        const netstat = Bun.spawn(["cmd", "/c", `netstat -aon | findstr :${port} | findstr LISTENING`], {
            stdout: "pipe",
            stderr: "pipe",
        });
        const output = await new Response(netstat.stdout).text();
        await netstat.exited;

        const pids = new Set<string>();
        for (const line of output.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const pid = parts[parts.length - 1];
            if (pid && /^\d+$/.test(pid) && pid !== "0") {
                pids.add(pid);
            }
        }

        for (const pid of pids) {
            const kill = Bun.spawn(["taskkill", "/F", "/PID", pid], {
                stdout: "pipe",
                stderr: "pipe",
            });
            await kill.exited;
            killed = true;
            console.log(`  ⤷ Killed stale process on port ${port} (PID ${pid})`);
        }
    } catch { /* best-effort */ }

    if (killed) await Bun.sleep(500);
    return killed;
}

async function listenWithRetry<T>(
    label: string,
    port: number,
    startFn: () => T,
): Promise<T> {
    try {
        return startFn();
    } catch (err: unknown) {
        const isAddrInUse =
            err instanceof Error &&
            ("code" in err && (err as NodeJS.ErrnoException).code === "EADDRINUSE");

        if (!isAddrInUse) throw err;

        console.log(`⚠  Port ${port} is in use — attempting to free it…`);
        const freed = await freePort(port);

        if (freed) {
            console.log(`✓  Port ${port} freed, retrying…`);
            return startFn();
        }

        console.error(
            `\n✗  Port ${port} is still in use and could not be freed automatically.\n` +
            `   ${label} needs port ${port} to start.\n\n` +
            `   To fix this, run:\n` +
            (process.platform === "win32"
                ? `     netstat -aon | findstr :${port}\n` +
                  `     taskkill /F /PID <pid>\n`
                : `     lsof -ti:${port} | xargs kill -9\n`) +
            `\n   Or set a different port with the ${label === "WebSocket" ? "WS_PORT" : "MCP_PORT"} environment variable.\n`,
        );
        process.exit(1);
    }
}

async function main(): Promise<void> {
    // 1. Create plugin registry and Unity bridge
    const registry = new PluginRegistry();
    const bridge = new UnityBridge(registry);

    // 2. For stdio, connect MCP transport immediately — Cursor sends messages as soon as
    //    the process spawns, so we must be reading stdin before any slow startup work.
    if (TRANSPORT === "stdio") {
        const mcpServer = createMcpServer(bridge);
        const transport = new StdioServerTransport();
        await mcpServer.connect(transport);
    }

    console.log("╔══════════════════════════════════════════╗");
    console.log("║        Unity AI Tools MCP Server         ║");
    console.log("╚══════════════════════════════════════════╝");
    console.log();

    // 2b. Stand down if a healthy instance already owns the ports. Doing this *before* the
    //     listen/freePort path is the whole point: freePort cannot tell a stale zombie from a
    //     working server with live MCP clients attached, and killing the latter is exactly how a
    //     session dies mid-task and never comes back.
    //     The bridge-port probe runs in *every* transport mode, because the destructive step
    //     (freePort on WS_PORT) also runs in every transport mode.
    if (FORCE) {
        // Kill first, ask questions never. Both ports are freed even though a single instance
        // normally holds both — a half-dead process that lost one listener and kept the other is
        // exactly the state this flag exists to clean up.
        const log = TRANSPORT === "stdio" ? console.error : console.log;
        log("⚙  --force: taking the ports from any instance already holding them…");
        const freedBridge = await freePort(WS_PORT);
        const freedMcp = TRANSPORT === "stdio" ? false : await freePort(MCP_PORT);
        if (freedBridge || freedMcp) {
            log("   Previous instance stopped. Any MCP client attached to it must reconnect.");
        } else {
            log("   Nothing was listening — starting fresh.");
        }
    }

    const runningBridge = FORCE ? null : await findRunningBridge(WS_PORT);
    if (runningBridge) {
        if (TRANSPORT === "stdio") {
            // console.log is silenced in stdio mode to keep stdout clean for JSON-RPC framing;
            // console.error still reaches stderr, where MCP clients surface it.
            console.error(
                `Unity AI Tools is already running and owns the Unity bridge on port ${WS_PORT} ` +
                `(Unity Editor connected: ${runningBridge.unityConnected ? "yes" : "no"}).\n` +
                `\n` +
                `This stdio process cannot take the bridge without killing that instance and ` +
                `disconnecting the Editor from it, so it is exiting instead.\n` +
                `\n` +
                `Point this client at the running instance over HTTP:\n` +
                `  claude mcp remove unity -s user\n` +
                `  claude mcp add --transport http unity http://localhost:${MCP_PORT}/mcp -s user\n` +
                `\n` +
                `Or stop the running instance if you want this one to own the bridge — ` +
                `passing --force does that automatically.`,
            );
            process.exit(1);
        }

        console.log(`✓  Unity AI Tools already owns the Unity bridge on port ${WS_PORT} — nothing to do.`);
        console.log(`   Unity Editor connected: ${runningBridge.unityConnected ? "yes" : "no"}`);
        console.log(`   Point your MCP client at http://localhost:${MCP_PORT}/mcp`);
        console.log();
        console.log("   Starting a second copy would take the ports from the running one and");
        console.log("   invalidate every MCP client session attached to it, so this process");
        console.log("   is exiting instead.");
        console.log();
        console.log("   Re-run with --force to stop that instance and start this one anyway.");
        process.exit(0);
    }

    // A second guard for the case where the MCP port is held but the bridge port somehow is not.
    if (TRANSPORT !== "stdio" && !FORCE) {
        const running = await findRunningInstance(MCP_PORT);
        if (running) {
            console.log(`✓  Unity AI Tools is already running on port ${MCP_PORT} — nothing to do.`);
            console.log(`   Unity Editor connected: ${running.unityConnected ? "yes" : "no"}`);
            console.log(`   Point your MCP client at http://localhost:${MCP_PORT}/mcp`);
            console.log();
            console.log("   Starting a second copy would take the ports from the running one and");
            console.log("   invalidate every MCP client session attached to it, so this process");
            console.log("   is exiting instead.");
            console.log();
            console.log("   Re-run with --force to stop that instance and start this one anyway.");
            process.exit(0);
        }
    }

    // 3. Start WebSocket server for Unity plugin connections
    const wsHandler = bridge.getWebSocketHandler();
    const wsServer = await listenWithRetry("WebSocket", WS_PORT, () =>
        Bun.serve({
            port: WS_PORT,
            fetch(req, server) {
                if (server.upgrade(req, { data: { sessionId: undefined } })) return undefined;
                // `server` identifies us to findRunningBridge — without it a later instance cannot
                // tell this bridge apart from an unrelated service on the port, and would fall
                // through to freePort and kill it.
                return new Response(JSON.stringify({
                    status: "ok",
                    server: "unity-ai-tools",
                    transport: TRANSPORT,
                    pid: process.pid,
                    unity_connected: bridge.isConnected,
                    connections: registry.sessionCount,
                }), {
                    headers: { "Content-Type": "application/json" },
                });
            },
            websocket: wsHandler,
        }),
    );

    console.log(`🔌 Unity WebSocket server listening on ws://localhost:${wsServer.port}`);

    // 4. Start HTTP transport (non-stdio mode only)
    let httpServer: import("http").Server | undefined;
    // Distinguishes an intentional teardown from the listener dying under us.
    let shuttingDown = false;

    if (TRANSPORT !== "stdio") {
        const app = express();
        app.use(cors());
        app.use(express.json());

        // Streamable HTTP sessions
        const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: ReturnType<typeof createMcpServer> }>();
        // Legacy SSE sessions (backwards compat for clients like Cursor CLI)
        const sseSessions = new Map<string, { transport: SSEServerTransport; server: ReturnType<typeof createMcpServer> }>();

        /**
         * Opens a legacy SSE session and — critically — tears it down when the socket goes away.
         *
         * `transport.onclose` alone was not enough: a client that simply drops the stream left the
         * entry in `sseSessions` forever, each one pinning a whole McpServer and a live
         * `onConnectionChange` subscription on the bridge. Every Unity connect/disconnect then
         * fanned out to a growing pile of dead transports.
         *
         * The hook has to be on the *request*, not the response. Under Bun's node:http compat
         * `res.on("close")` never fires — measured, not assumed — which is why the SDK's own
         * cleanup never ran here. `req.on("close")` and the socket's close both fire on Bun and on
         * Node, and `res.write()` keeps returning true to a dead socket, so polling the writability
         * of the stream is not an alternative.
         */
        async function openLegacySseSession(
            req: express.Request,
            res: express.Response,
        ): Promise<void> {
            const transport = new SSEServerTransport("/messages", res);
            const server = createMcpServer(bridge);

            sseSessions.set(transport.sessionId, { transport, server });

            const cleanup = () => {
                if (!sseSessions.delete(transport.sessionId)) return;
                console.log(`[http] legacy SSE session ${transport.sessionId} closed`);
                void transport.close().catch(() => { /* already gone */ });
            };

            transport.onclose = cleanup;
            req.on("close", cleanup);
            res.socket?.on("close", cleanup);

            await server.connect(transport);
            await transport.start();
        }

        /** The transport's internal key for a session's single GET event stream. */
        const STANDALONE_STREAM_ID = "_GET_stream";

        type StreamEntry = { cleanup?: () => void };

        function standaloneStreamMapping(
            transport: StreamableHTTPServerTransport,
        ): Map<string, StreamEntry> | undefined {
            const inner = (transport as unknown as { _webStandardTransport?: unknown })
                ._webStandardTransport;
            return (inner as { _streamMapping?: Map<string, StreamEntry> } | undefined)?._streamMapping;
        }

        /**
         * Frees a session's GET event stream when the client that owned it goes away.
         *
         * The transport permits exactly one standalone SSE stream per session and relies on the
         * ReadableStream `cancel` callback to release it. Under Bun's node:http compat that
         * callback never fires when the peer disconnects — measured, not assumed — so the slot
         * stays occupied for the life of the session. Every reconnect attempt is then answered
         * with 409 Conflict, and since that stream is the *only* channel for server-initiated
         * messages, the client stops receiving `tools/list_changed` for good: after a domain
         * reload the Unity tools never reappear even though the Editor is back. That is the
         * "dropped mid-session and never came back into the tool registry" failure.
         *
         * This has to touch transport internals because the SDK exposes no way to drop a single
         * stream — `transport.close()` would take the whole session with it. Written to no-op if
         * the internal shape ever changes.
         */
        function armStandaloneStreamCleanup(
            req: express.Request,
            res: express.Response,
            transport: StreamableHTTPServerTransport,
        ): { settle: () => void } {
            const mapping = standaloneStreamMapping(transport);

            // The entry does not exist yet — the transport installs it while servicing this very
            // request. Captured on the next macrotask so `release` can tell *its own* stream from
            // one a reconnecting client installed later.
            let owned: StreamEntry | undefined;
            setTimeout(() => { owned = mapping?.get(STANDALONE_STREAM_ID); }, 0);

            const release = () => {
                if (!mapping || !owned) return;
                if (mapping.get(STANDALONE_STREAM_ID) !== owned) return;
                mapping.delete(STANDALONE_STREAM_ID);
                try {
                    owned.cleanup?.();
                } catch { /* controller already closed */ }
                console.log("[http] released abandoned event stream — client may reconnect");
            };

            // Armed *before* handleRequest runs, which is the whole trick. Awaiting handleRequest
            // and cleaning up afterwards does not work: that promise does not settle until the
            // server next tries to touch the dead socket, which in practice is when the client's
            // reconnect arrives — so the slot was still occupied at the moment it was needed and
            // the reconnect got its 409 anyway. The socket's own close event fires promptly.
            req.on("close", release);
            res.socket?.on("close", release);

            return { settle: release };
        }

        app.post("/mcp", async (req, res) => {
            const sessionId = req.headers["mcp-session-id"] as string | undefined;

            if (sessionId && sessions.has(sessionId)) {
                const session = sessions.get(sessionId)!;
                await session.transport.handleRequest(req, res, req.body);
                return;
            }

            if (sessionId && !sessions.has(sessionId)) {
                res.status(404).json({
                    jsonrpc: "2.0",
                    error: { code: -32000, message: "Session expired. Please reconnect." },
                    id: null,
                });
                return;
            }

            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => crypto.randomUUID(),
                onsessioninitialized: (id) => {
                    sessions.set(id, { transport, server });
                },
            });

            transport.onclose = () => {
                const id = [...sessions.entries()].find(([, s]) => s.transport === transport)?.[0];
                if (id) sessions.delete(id);
            };

            const server = createMcpServer(bridge);
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        });

        app.get("/mcp", async (req, res) => {
            const sessionId = req.headers["mcp-session-id"] as string | undefined;

            // Belt and braces alongside the server-level timeouts: this response is an event
            // stream that stays open as long as the client wants it.
            res.setTimeout(0);
            // A client that walks away mid-stream raises ECONNRESET on the response. Unhandled,
            // that propagates to the server object and can take the listener down.
            res.on("error", (err) => console.warn(`[http] GET /mcp stream error: ${err.message}`));

            // Streamable HTTP: existing session requesting SSE stream
            if (sessionId && sessions.has(sessionId)) {
                const session = sessions.get(sessionId)!;
                const armed = armStandaloneStreamCleanup(req, res, session.transport);
                await session.transport.handleRequest(req, res);
                armed.settle();
                return;
            }

            // A session ID we do not know is a Streamable HTTP client whose session has gone —
            // tell it so. Falling through to the legacy-SSE branch (as this used to) answered a
            // stale Streamable HTTP client with a brand-new legacy transport and a whole extra
            // McpServer instance, leaking one per stray GET and leaving the client talking a
            // protocol it never asked for.
            if (sessionId) {
                res.status(404).json({
                    jsonrpc: "2.0",
                    error: { code: -32000, message: "Session expired. Please reconnect." },
                    id: null,
                });
                return;
            }

            // Legacy SSE: no session ID means client wants to open an SSE stream
            await openLegacySseSession(req, res);
        });

        // Dedicated SSE endpoint for clients that use /sse (e.g. Cursor)
        app.get("/sse", async (req, res) => {
            res.setTimeout(0);
            res.on("error", (err) => console.warn(`[http] GET /sse stream error: ${err.message}`));
            await openLegacySseSession(req, res);
        });

        app.post("/messages", async (req, res) => {
            const sessionId = req.query.sessionId as string;
            const session = sseSessions.get(sessionId);
            if (!session) {
                res.status(404).json({ error: "SSE session not found" });
                return;
            }
            await session.transport.handlePostMessage(req, res, req.body);
        });

        app.delete("/mcp", async (req, res) => {
            const sessionId = req.headers["mcp-session-id"] as string | undefined;
            if (sessionId && sessions.has(sessionId)) {
                const session = sessions.get(sessionId)!;
                await session.transport.handleRequest(req, res, req.body);
                sessions.delete(sessionId);
                return;
            }
            res.status(404).json({ error: "Session not found" });
        });

        app.get("/health", (_req, res) => {
            res.json({
                status: "ok",
                server: "unity-ai-tools",
                version: "0.1.0",
                unity_connected: bridge.isConnected,
                connections: registry.sessionCount,
                mcp_sessions: sessions.size,
                sse_sessions: sseSessions.size,
            });
        });

        httpServer = await listenWithRetry("MCP HTTP", MCP_PORT, () =>
            app.listen(MCP_PORT, () => {
                console.log(`📡 MCP endpoint ready at http://localhost:${MCP_PORT}/mcp (Streamable HTTP + SSE)`);
                console.log(`❤️  Health check at http://localhost:${MCP_PORT}/health`);
            }),
        );

        // Node destroys a request socket once `requestTimeout` elapses (5 minutes by default),
        // which for the long-lived GET /mcp event stream means the client's stream dies on a
        // timer with nothing wrong. That alone would be survivable, but the Streamable HTTP
        // transport permits exactly one standalone SSE stream per session: if the torn-down
        // stream's cleanup does not propagate, the client's reconnect is answered with
        // 409 Conflict and the session is wedged for the rest of its life. These streams are
        // meant to idle for hours, so no timeout applies to them.
        httpServer.requestTimeout = 0;
        httpServer.headersTimeout = 0;
        httpServer.keepAliveTimeout = 0;
        httpServer.setTimeout(0);

        // An `error`/`clientError` event with no listener is not a survivable condition for an
        // HTTP server — and a client abandoning an SSE stream (ECONNRESET) raises exactly that,
        // routinely. Observed in the wild: the listener on MCP_PORT went away while the Bun
        // WebSocket server in the same process kept running, so the Editor still showed
        // "Connected" and reported `connections: 1` while every MCP client got connection-refused
        // and no reconnect could ever succeed. Swallow the per-connection errors...
        httpServer.on("clientError", (err, socket) => {
            console.warn(`[http] client error: ${(err as Error).message}`);
            if (!(socket as import("net").Socket).destroyed) socket.destroy();
        });
        httpServer.on("error", (err) => {
            console.error(`[http] server error: ${(err as Error).message}`);
        });

        // ...and refuse to linger in the half-dead state if the listener does go down anyway. A
        // process that has lost its MCP endpoint but still holds the WebSocket port is worse than
        // a dead one: it looks healthy from Unity and cannot be restarted without manual triage.
        httpServer.on("close", () => {
            if (shuttingDown) return;
            console.error(
                `[http] MCP listener on port ${MCP_PORT} closed unexpectedly — exiting so the ` +
                "Editor sees the disconnect instead of reporting a healthy connection.",
            );
            process.exit(1);
        });
    }

    // Last-resort guards. Without these an async throw anywhere in a handler takes the process
    // down with no trace in the log file the Editor points users at.
    process.on("uncaughtException", (err) => {
        console.error(`[fatal] uncaught exception: ${err?.stack ?? err}`);
    });
    process.on("unhandledRejection", (reason) => {
        console.error(`[fatal] unhandled rejection: ${reason}`);
    });

    console.log();
    console.log("Waiting for Unity Editor to connect...");
    console.log("Configure your MCP client to use: http://localhost:" + MCP_PORT + "/mcp");
    console.log();

    const gracefulShutdown = () => {
        shuttingDown = true;
        console.log("\nShutting down...");
        bridge.shutdown();
        wsServer.stop(true);
        httpServer?.close();
        process.exit(0);
    };

    process.on("SIGINT", gracefulShutdown);
    process.on("SIGTERM", gracefulShutdown);
}

main().catch((err) => {
    console.error("\n✗  Fatal error:", err.message ?? err);
    process.exit(1);
});
