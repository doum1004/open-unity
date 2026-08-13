/**
 * Unity Bridge — WebSocket server managing connections to Unity Editor plugins.
 *
 * This is the core transport layer that:
 * 1. Accepts WebSocket connections from Unity Editor plugins
 * 2. Handles plugin registration and session management
 * 3. Dispatches commands from MCP tools → Unity and returns results
 * 4. Maintains keep-alive via ping/pong
 */

import type { ServerWebSocket } from "bun";
import { randomUUID } from "crypto";
import { PluginRegistry } from "./plugin-registry";
import type {
    CommandResult,
    ExecuteCommandMessage,
    InboundMessage,
    McpResponse,
    PingMessage,
    RegisteredMessage,
    WelcomeMessage,
} from "./types";
import { createMcpResponse } from "./types";
import {
    commandTimedOut,
    disconnectedMidCommand,
    editorCompiling,
    editorInSafeMode,
    instanceNotConnected,
    multipleInstancesAmbiguous,
    noEditorConnected,
    sendFailed,
    serverShuttingDown,
} from "../agent-notes";

/**
 * Carries a ready-made agent note out of session resolution. Resolution failures are the cases
 * where the model most needs to be told "nothing ran" — a bare Error message loses that, and the
 * catch site has no way to reconstruct which of the three distinct causes it was.
 */
class SessionResolutionError extends Error {
    readonly note: McpResponse;

    constructor(note: McpResponse) {
        super(note.error ?? "Session resolution failed");
        this.name = "SessionResolutionError";
        this.note = note;
    }
}

/**
 * Carries an agent note for a command that was already in flight when the connection or the
 * process went away. Distinct from {@link SessionResolutionError} because the mutation state is
 * *unknown* here rather than "definitely not applied" — the command had already been sent.
 */
class PendingAbortedError extends Error {
    readonly note: McpResponse;

    constructor(note: McpResponse) {
        super(note.error ?? "Pending command aborted");
        this.name = "PendingAbortedError";
        this.note = note;
    }
}

/** Timeouts in seconds (configurable via environment variables) */
const KEEP_ALIVE_INTERVAL = Number(process.env.KEEP_ALIVE_INTERVAL) || 15;
const SERVER_TIMEOUT = Number(process.env.SERVER_TIMEOUT) || 30;
const COMMAND_TIMEOUT = 30;
const PING_INTERVAL = Number(process.env.PING_INTERVAL) || 10;
const PING_TIMEOUT = Number(process.env.PING_TIMEOUT) || 45;
const FAST_FAIL_TIMEOUT = 2;

/**
 * Seconds a Unity disconnect is held back before MCP clients are told about it.
 *
 * Every script compile triggers a domain reload, which tears the WebSocket down and brings it
 * back a second or two later. Reporting that immediately makes each MCP session disable ~33 tools
 * and fire `tools/list_changed`, so an agent that looks during the gap finds the Unity tools
 * simply gone from its registry — and an agent that had already cached the list is left calling
 * tools the server now reports as nonexistent. Holding the bad news briefly turns the common case
 * (a reload) into a no-op, while a real disconnect is still reported within a few seconds.
 */
const DISCONNECT_GRACE = Number(process.env.DISCONNECT_GRACE) || 8;

const FAST_FAIL_COMMANDS = new Set(["get_editor_state", "get_project_settings", "ping"]);

/** WebSocket user data attached to each connection */
interface WsData {
    sessionId?: string;
}

/** Pending command awaiting result from Unity */
interface PendingCommand {
    resolve: (result: CommandResult) => void;
    reject: (error: Error) => void;
    sessionId: string;
    timer: ReturnType<typeof setTimeout>;
}

export class UnityBridge {
    private registry: PluginRegistry;
    private connections = new Map<string, ServerWebSocket<WsData>>();
    private pending = new Map<string, PendingCommand>();
    private pingTimers = new Map<string, ReturnType<typeof setInterval>>();
    private lastPong = new Map<string, number>();
    private activeInstanceHash: string | null = null;
    private connectionListeners = new Set<(connected: boolean) => void>();
    private lastNotifiedConnected = false;
    private disconnectNotifyTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(registry: PluginRegistry) {
        this.registry = registry;
    }

    /** Set the active instance for multi-editor workflows */
    setActiveInstance(instanceIdentifier: string): void {
        if (instanceIdentifier.includes("@")) {
            this.activeInstanceHash = instanceIdentifier.split("@").pop()!;
        } else {
            this.activeInstanceHash = instanceIdentifier;
        }
        console.log(`[UnityBridge] Active instance set to hash: ${this.activeInstanceHash}`);
    }

    /** Get the Bun WebSocket handler config */
    getWebSocketHandler() {
        return {
            open: (ws: ServerWebSocket<WsData>) => this.onConnect(ws),
            message: (ws: ServerWebSocket<WsData>, message: string | Buffer) =>
                this.onMessage(ws, message),
            close: (ws: ServerWebSocket<WsData>, code: number) =>
                this.onDisconnect(ws, code),
        };
    }

    /** Handle new WebSocket connection */
    private onConnect(ws: ServerWebSocket<WsData>): void {
        const welcome: WelcomeMessage = {
            type: "welcome",
            serverTimeout: SERVER_TIMEOUT,
            keepAliveInterval: KEEP_ALIVE_INTERVAL,
        };
        ws.send(JSON.stringify(welcome));
        console.log("[UnityBridge] New connection, welcome sent");
    }

    /** Handle incoming WebSocket message */
    private async onMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
        let data: InboundMessage;
        try {
            data = JSON.parse(typeof raw === "string" ? raw : raw.toString());
        } catch {
            console.warn("[UnityBridge] Invalid JSON from plugin");
            return;
        }

        switch (data.type) {
            case "register":
                await this.handleRegister(ws, data);
                break;
            case "register_tools":
                await this.handleRegisterTools(ws, data);
                break;
            case "pong":
                this.handlePong(data);
                break;
            case "command_result":
                this.handleCommandResult(data);
                break;
            default:
                console.debug("[UnityBridge] Unknown message type:", (data as { type: string }).type);
        }
    }

    /** Handle WebSocket disconnect */
    private async onDisconnect(ws: ServerWebSocket<WsData>, code: number): Promise<void> {
        const sessionId = ws.data.sessionId;
        if (!sessionId) {
            console.log(`[UnityBridge] Connection closed before registration (code: ${code})`);
            return;
        }

        // Grab project name before unregistering
        const session = await this.registry.getSession(sessionId);
        const label = session ? `${session.projectName} (${session.projectHash})` : sessionId;

        // Clean up connection
        this.connections.delete(sessionId);

        // Stop ping timer
        const pingTimer = this.pingTimers.get(sessionId);
        if (pingTimer) {
            clearInterval(pingTimer);
            this.pingTimers.delete(sessionId);
        }
        this.lastPong.delete(sessionId);

        // Fail pending commands for this session
        for (const [commandId, pending] of this.pending) {
            if (pending.sessionId === sessionId) {
                clearTimeout(pending.timer);
                // `label` is the project name + hash; the internal session UUID means nothing to
                // the model and previously leaked into the tool result in place of an explanation.
                pending.reject(new PendingAbortedError(disconnectedMidCommand(label)));
                this.pending.delete(commandId);
            }
        }

        await this.registry.unregister(sessionId);
        console.log(`[UnityBridge] Disconnected: ${label} (code: ${code})`);
        this.notifyConnectionChange();
    }

    // ------------------------------------------------------------------
    // Public API — used by MCP tools
    // ------------------------------------------------------------------

    /**
     * Send a command to a Unity instance and wait for the result.
     * Resolves the correct session automatically.
     */
    async sendCommand(
        commandType: string,
        params: Record<string, unknown>,
        targetInstance?: string,
    ): Promise<McpResponse> {
        const isFastFail = FAST_FAIL_COMMANDS.has(commandType);
        let sessionId: string;
        try {
            sessionId = await this.resolveSessionId(targetInstance, isFastFail);
        } catch (err) {
            if (err instanceof SessionResolutionError) return err.note;
            return createMcpResponse(false, undefined, (err as Error).message, "retry");
        }

        const ws = this.connections.get(sessionId);
        if (!ws) {
            // The session was registered a moment ago but its socket is already gone — a
            // disconnect that raced resolution. Nothing was sent.
            return noEditorConnected();
        }

        const commandId = randomUUID();
        const timeoutMs = (isFastFail ? FAST_FAIL_TIMEOUT : COMMAND_TIMEOUT) * 1000;

        // Check for caller-specified timeout
        let effectiveTimeoutMs = timeoutMs;
        if (!isFastFail && params.timeout_seconds != null) {
            const requested = Number(params.timeout_seconds);
            if (!isNaN(requested) && requested > 0) {
                effectiveTimeoutMs = Math.max(timeoutMs, Math.min(requested * 1000, 3600_000));
            }
        }

        return new Promise<McpResponse>((resolve) => {
            const timer = setTimeout(() => {
                this.pending.delete(commandId);
                // A fast-fail probe is cheap and read-only, so its timeout means "the Editor is
                // not answering" rather than "your mutation is in limbo"; both still route through
                // the same note so the model gets the mutation-state caveat either way.
                void this.explainTimeout(commandType, effectiveTimeoutMs / 1000, isFastFail)
                    .then(resolve);
            }, effectiveTimeoutMs);

            this.pending.set(commandId, {
                resolve: (result) => {
                    clearTimeout(timer);
                    this.pending.delete(commandId);
                    resolve(createMcpResponse(result.success, result.data, result.error, result.hint));
                },
                reject: (error) => {
                    clearTimeout(timer);
                    this.pending.delete(commandId);
                    resolve(
                        error instanceof PendingAbortedError
                            ? error.note
                            : createMcpResponse(false, undefined, error.message, "retry"),
                    );
                },
                sessionId,
                timer,
            });

            const msg: ExecuteCommandMessage = {
                type: "execute_command",
                id: commandId,
                name: commandType,
                params,
                timeout: effectiveTimeoutMs / 1000,
            };

            try {
                ws.send(JSON.stringify(msg));
            } catch (err) {
                clearTimeout(timer);
                this.pending.delete(commandId);
                resolve(sendFailed(String(err)));
            }
        });
    }

    /**
     * Turns a bare timeout into something the model can act on.
     *
     * A timeout has several very different causes that look identical from here: the project is in
     * Safe Mode and no tool will EVER run until a human fixes the compile errors; the Editor is
     * mid-compile and will be fine in a moment; or it is genuinely wedged. Answering all three with
     * "Command 'X' timed out" is what makes an agent retry the unfixable case forever.
     *
     * The probe is a 2s read-only fast-fail command, so the worst case adds 2s to a call that has
     * already spent its full deadline. If the probe itself fails we fall back to the plain timeout
     * note rather than guessing.
     */
    private async explainTimeout(
        commandType: string,
        seconds: number,
        wasFastFail: boolean,
    ): Promise<McpResponse> {
        // Probing with get_editor_state after get_editor_state itself timed out would recurse.
        if (commandType === "get_editor_state" || wasFastFail) {
            return commandTimedOut(commandType, seconds);
        }

        let state: Record<string, unknown> | undefined;
        try {
            const probe = await this.sendCommand("get_editor_state", {});
            if (probe.success) state = probe.data as Record<string, unknown>;
        } catch {
            // Fall through to the generic note — a failed probe tells us nothing new.
        }

        if (!state) return commandTimedOut(commandType, seconds);

        // `is_safe_mode` is absent on older Editor packages; treat undefined as "not in safe mode"
        // so a version mismatch degrades to the generic note instead of a wrong diagnosis.
        if (state.is_safe_mode === true) {
            const count = typeof state.compile_error_count === "number"
                ? state.compile_error_count
                : undefined;
            return editorInSafeMode(count);
        }
        if (state.is_compiling === true) return editorCompiling();

        return commandTimedOut(commandType, seconds);
    }

    /** Get all connected sessions */
    async getSessions(): Promise<Map<string, { project: string; hash: string; unityVersion: string; connectedAt: string; projectPath: string }>> {
        const sessions = await this.registry.listSessions();
        const result = new Map<string, { project: string; hash: string; unityVersion: string; connectedAt: string; projectPath: string }>();
        for (const [id, session] of sessions) {
            result.set(id, {
                project: session.projectName,
                hash: session.projectHash,
                unityVersion: session.unityVersion,
                connectedAt: session.connectedAt.toISOString(),
                projectPath: session.projectPath,
            });
        }
        return result;
    }

    /** Check if any Unity plugins are connected */
    get isConnected(): boolean {
        return this.connections.size > 0;
    }

    /**
     * Connection state as MCP clients currently see it — i.e. with a pending disconnect still
     * held back by {@link DISCONNECT_GRACE}.
     *
     * A session that initialises *during* a domain reload must seed its tool list from this, not
     * from {@link isConnected}; otherwise it starts life with the Editor tools suppressed and only
     * learns better when some later transition happens to fire.
     */
    get isConnectedForClients(): boolean {
        return this.disconnectNotifyTimer !== null ? this.lastNotifiedConnected : this.isConnected;
    }

    /**
     * Subscribe to connect/disconnect transitions. Returns an unsubscribe function.
     *
     * Used by each MCP session to enable or disable the Editor-dependent half of its tool list,
     * so an agent with no Unity attached is not offered 30-odd tools that can only fail. The
     * listener is called after the registry has been updated, so `isConnected` is accurate.
     */
    onConnectionChange(listener: (connected: boolean) => void): () => void {
        this.connectionListeners.add(listener);
        return () => this.connectionListeners.delete(listener);
    }

    private notifyConnectionChange(): void {
        const connected = this.isConnected;

        // Any transition cancels a deferred one — a reconnect inside the window means the
        // disconnect never needs to be reported at all.
        if (this.disconnectNotifyTimer) {
            clearTimeout(this.disconnectNotifyTimer);
            this.disconnectNotifyTimer = null;
        }

        if (!connected && this.lastNotifiedConnected) {
            this.disconnectNotifyTimer = setTimeout(() => {
                this.disconnectNotifyTimer = null;
                if (this.isConnected) return;
                console.log(
                    `[UnityBridge] No Editor for ${DISCONNECT_GRACE}s — reporting disconnect to MCP clients`,
                );
                this.emitConnectionChange(false);
            }, DISCONNECT_GRACE * 1000);
            this.disconnectNotifyTimer.unref?.();
            return;
        }

        if (connected === this.lastNotifiedConnected) return;
        this.emitConnectionChange(connected);
    }

    private emitConnectionChange(connected: boolean): void {
        this.lastNotifiedConnected = connected;
        for (const listener of this.connectionListeners) {
            try {
                listener(connected);
            } catch (err) {
                // A listener that throws must not take down the bridge or block the others.
                console.warn("[UnityBridge] connection listener failed:", err);
            }
        }
    }

    // ------------------------------------------------------------------
    // Message handlers
    // ------------------------------------------------------------------

    private async handleRegister(ws: ServerWebSocket<WsData>, data: { project_name: string; project_hash: string; unity_version: string; project_path: string }): Promise<void> {
        if (!data.project_hash) {
            ws.close(4400, "Missing project_hash");
            return;
        }

        const sessionId = randomUUID();
        ws.data.sessionId = sessionId;

        // Send registration confirmation
        const response: RegisteredMessage = {
            type: "registered",
            session_id: sessionId,
        };
        ws.send(JSON.stringify(response));

        // Register in the plugin registry
        await this.registry.register(
            sessionId,
            data.project_name,
            data.project_hash,
            data.unity_version,
            data.project_path,
        );

        this.connections.set(sessionId, ws);

        // Start ping loop
        this.lastPong.set(sessionId, Date.now());
        const pingTimer = setInterval(() => this.pingLoop(sessionId), PING_INTERVAL * 1000);
        this.pingTimers.set(sessionId, pingTimer);

        console.log(`[UnityBridge] Registered: ${data.project_name} (${data.project_hash})`);
        this.notifyConnectionChange();
    }

    private async handleRegisterTools(ws: ServerWebSocket<WsData>, data: { tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }> }): Promise<void> {
        const sessionId = ws.data.sessionId;
        if (!sessionId) {
            console.warn("[UnityBridge] register_tools from unknown connection");
            return;
        }

        await this.registry.registerToolsForSession(sessionId, data.tools);
        console.log(`[UnityBridge] Registered ${data.tools.length} tools for session ${sessionId}`);
    }

    private handlePong(data: { session_id: string }): void {
        if (data.session_id) {
            this.lastPong.set(data.session_id, Date.now());
            this.registry.touch(data.session_id);
        }
    }

    private handleCommandResult(data: { id: string; result: CommandResult }): void {
        const pending = this.pending.get(data.id);
        if (pending) {
            pending.resolve(data.result);
        }
    }

    // ------------------------------------------------------------------
    // Session resolution
    // ------------------------------------------------------------------

    /**
     * Resolve to a valid session ID.
     * Supports targetInstance as "Name@hash" or just "hash".
     * If no target specified and only one session exists, auto-selects it.
     */
    private async resolveSessionId(targetInstance?: string, fastFail = false): Promise<string> {
        if (targetInstance) {
            let targetHash: string;
            if (targetInstance.includes("@")) {
                targetHash = targetInstance.split("@").pop()!;
            } else {
                targetHash = targetInstance;
            }

            const sessionId = await this.registry.getSessionIdByHash(targetHash);
            if (sessionId) return sessionId;

            if (fastFail) {
                throw new SessionResolutionError(instanceNotConnected(targetInstance));
            }

            // Wait briefly for reconnection (domain reload)
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
                await Bun.sleep(250);
                const retryId = await this.registry.getSessionIdByHash(targetHash);
                if (retryId) return retryId;
            }

            throw new SessionResolutionError(instanceNotConnected(targetInstance));
        }

        // No target — auto-resolve
        const sessions = await this.registry.listSessions();
        if (sessions.size === 0) {
            if (fastFail) {
                throw new SessionResolutionError(noEditorConnected());
            }

            // Wait for any session to appear
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                await Bun.sleep(250);
                const retry = await this.registry.listSessions();
                if (retry.size > 0) {
                    return retry.keys().next().value!;
                }
            }
            throw new SessionResolutionError(noEditorConnected());
        }

        if (sessions.size === 1) {
            return sessions.keys().next().value!;
        }

        // Multiple sessions — use the active instance if set
        if (this.activeInstanceHash) {
            const activeId = await this.registry.getSessionIdByHash(this.activeInstanceHash);
            if (activeId) return activeId;
            // Active instance is stale, clear it
            this.activeInstanceHash = null;
        }

        throw new SessionResolutionError(multipleInstancesAmbiguous());
    }

    // ------------------------------------------------------------------
    // Keep-alive
    // ------------------------------------------------------------------

    private pingLoop(sessionId: string): void {
        const lastPongTime = this.lastPong.get(sessionId);
        if (lastPongTime && Date.now() - lastPongTime > PING_TIMEOUT * 1000) {
            console.warn(`[UnityBridge] Session ${sessionId} stale — closing`);
            const ws = this.connections.get(sessionId);
            if (ws) ws.close(1001, "Ping timeout");
            return;
        }

        const ws = this.connections.get(sessionId);
        if (!ws) return;

        try {
            const ping: PingMessage = { type: "ping" };
            ws.send(JSON.stringify(ping));
        } catch {
            console.warn(`[UnityBridge] Failed to ping session ${sessionId}`);
        }
    }

    /** Clean up all connections and timers */
    shutdown(): void {
        if (this.disconnectNotifyTimer) {
            clearTimeout(this.disconnectNotifyTimer);
            this.disconnectNotifyTimer = null;
        }
        for (const timer of this.pingTimers.values()) {
            clearInterval(timer);
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new PendingAbortedError(serverShuttingDown()));
        }
        for (const ws of this.connections.values()) {
            try {
                ws.close(1001, "Server shutdown");
            } catch { /* ignore */ }
        }
        this.connections.clear();
        this.pending.clear();
        this.pingTimers.clear();
        this.lastPong.clear();
    }
}
