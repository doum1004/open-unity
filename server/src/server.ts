/**
 * MCP Server factory — creates and configures the McpServer with all tools and resources.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { UnityBridge } from "./transport/unity-bridge";
import {
    registerSceneTools,
    registerGameObjectTools,
    registerComponentTools,
    registerScriptTools,
    registerAssetTools,
    registerMaterialTools,
    registerPrefabTools,
    registerEditorTools,
    registerBatchTools,
    registerAnalysisTools,
    registerPlayTestTools,
    registerDevLogTools,
    registerFeedbackTools,
    registerUIDebugTools,
    registerSnapshotTools,
    registerPerformanceTools,
} from "./tools/index";
import { registerResources } from "./resources/index";
import {
    DevlogComplianceTracker,
    isDevlogReadAction,
    isDevlogWriteAction,
    isMutatingToolCall,
} from "./devlog-compliance";
import { devlogReadRequired } from "./agent-notes";
import { formatToolResult } from "./tools/utils";
import { LOOP_GUARDED_TOOLS, LoopGuard } from "./loop-guard";

const SERVER_NAME = "unity-ai-tools";
const SERVER_VERSION = "0.1.0";

/**
 * Tools that do something useful with no Unity Editor attached. Everything else is suppressed
 * from `tools/list` until one connects.
 *
 * Advertising 36 tools to an agent that cannot use 33 of them is a prompt-engineering problem,
 * not just a tidiness one: the model picks from what it is shown, so it will confidently call
 * `manage_gameobject` and get a failure, when what it needed to do was ask the user to open
 * Unity. Suppressing them makes the offline state legible from the tool list itself.
 */
const OFFLINE_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
    "manage_devlog",
    "manage_feedback",
    "set_active_instance",
]);

function truncateForLog(obj: unknown, maxLen = 200): string {
    const str = JSON.stringify(obj, null, 2);
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen) + `… (${str.length} chars)`;
}

type RequestExtra = { sessionId?: string; requestId?: string };

function extractExtra(cbArgs: unknown[]): RequestExtra | undefined {
    for (const arg of cbArgs) {
        if (!arg || typeof arg !== "object") continue;
        const rec = arg as Record<string, unknown>;
        if ("requestId" in rec || "sessionId" in rec) {
            return rec as RequestExtra;
        }
    }
    return undefined;
}

function getComplianceBlockResult(): ReturnType<typeof formatToolResult> {
    return formatToolResult(devlogReadRequired());
}

/** Minimal shape of the SDK's RegisteredTool that the availability controller needs. */
interface ToggleableTool {
    enable(): void;
    disable(): void;
    enabled: boolean;
}

function wrapToolWithLogging(
    server: McpServer,
    compliance: DevlogComplianceTracker,
    loopGuard: LoopGuard,
    handles: Map<string, ToggleableTool>,
): void {
    const originalTool = server.tool.bind(server);

    server.tool = ((...args: unknown[]) => {
        const name = args[0] as string;
        const lastIdx = args.length - 1;
        const originalCb = args[lastIdx] as (...cbArgs: unknown[]) => Promise<unknown>;
        const guarded = LOOP_GUARDED_TOOLS.has(name);

        args[lastIdx] = async (...cbArgs: unknown[]) => {
            const params = cbArgs[0];
            const extra = extractExtra(cbArgs);
            const sessionId = extra?.sessionId;

            if (isMutatingToolCall(name, params as Record<string, unknown> | undefined) && !compliance.hasRead(sessionId)) {
                console.log(`\n┌─ TOOL CALL: ${name}`);
                console.log(`│  BLOCKED: devlog must be read first`);
                console.log(`└─ END ${name}\n`);
                return getComplianceBlockResult();
            }

            // Consulted before dispatch: once this exact call has repeated to the threshold, the
            // cached (annotated) result is returned without paying the Unity round-trip.
            if (guarded) {
                const shortCircuit = loopGuard.precheck(sessionId, name, params);
                if (shortCircuit) {
                    console.log(`\n┌─ TOOL CALL: ${name}`);
                    console.log(`│  SHORT-CIRCUITED: identical call repeated with no progress`);
                    console.log(`└─ END ${name}\n`);
                    return shortCircuit;
                }
            }

            console.log(`\n┌─ TOOL CALL: ${name}`);
            console.log(`│  Request: ${truncateForLog(params, 500)}`);

            const start = performance.now();
            try {
                const result = await originalCb(...cbArgs);
                if (isDevlogReadAction(name, params as Record<string, unknown> | undefined)) {
                    compliance.markRead(sessionId);
                }
                if (isDevlogWriteAction(name, params as Record<string, unknown> | undefined)) {
                    compliance.markWrite(sessionId);
                }
                const elapsed = (performance.now() - start).toFixed(0);
                console.log(`│  Response (${elapsed}ms): ${truncateForLog(result, 500)}`);
                console.log(`└─ END ${name}\n`);
                return guarded ? loopGuard.observe(sessionId, name, params, result) : result;
            } catch (err) {
                const elapsed = (performance.now() - start).toFixed(0);
                console.error(`│  ERROR (${elapsed}ms): ${err}`);
                console.log(`└─ END ${name}\n`);
                // A thrown call made no observable progress, so clear the streak rather than
                // letting a transient failure leave a stale short-circuit behind.
                if (guarded) loopGuard.reset(sessionId, name);
                throw err;
            }
        };

        // Capturing the handle here means the 16 register* functions need no changes to
        // participate in availability gating.
        const handle = (originalTool as Function)(...args) as ToggleableTool;
        handles.set(name, handle);
        return handle;
    }) as typeof server.tool;
}

/**
 * Enables or disables the Editor-dependent tools as Unity connects and disconnects, and tells the
 * client to re-fetch `tools/list` each time.
 */
function applyToolAvailability(
    server: McpServer,
    handles: Map<string, ToggleableTool>,
    connected: boolean,
): void {
    const suppressed: string[] = [];

    for (const [name, handle] of handles) {
        const shouldBeEnabled = connected || OFFLINE_CAPABLE_TOOLS.has(name);
        if (handle.enabled === shouldBeEnabled) continue;
        if (shouldBeEnabled) handle.enable();
        else handle.disable();
    }

    if (!connected) {
        for (const name of handles.keys()) {
            if (!OFFLINE_CAPABLE_TOOLS.has(name)) suppressed.push(name);
        }
    }

    // Logged so "why can't the agent use X?" is answerable from the log alone, without
    // reproducing the connection state by hand.
    console.log(
        connected
            ? `[tools] Unity connected — all ${handles.size} tools available`
            : `[tools] No Unity connected — ${suppressed.length} tools suppressed, ` +
              `${handles.size - suppressed.length} available (${[...OFFLINE_CAPABLE_TOOLS].join(", ")})`,
    );

    try {
        server.sendToolListChanged();
    } catch {
        // Fails when the transport is not connected yet (the initial call at construction time);
        // the client will fetch the correct list on its first tools/list either way.
    }
}

function wrapResourceWithDevlogTracking(server: McpServer, compliance: DevlogComplianceTracker): void {
    const originalResource = server.resource.bind(server);

    server.resource = ((...args: unknown[]) => {
        const resourceUri = typeof args[1] === "string" ? args[1] : undefined;
        const lastIdx = args.length - 1;
        const originalCb = args[lastIdx] as (...cbArgs: unknown[]) => Promise<unknown>;

        args[lastIdx] = async (...cbArgs: unknown[]) => {
            const extra = extractExtra(cbArgs);
            if (resourceUri === "unity://project/devlog") {
                compliance.markRead(extra?.sessionId);
            }
            return originalCb(...cbArgs);
        };

        return (originalResource as Function)(...args);
    }) as typeof server.resource;
}

export function createMcpServer(bridge: UnityBridge): McpServer {
    const server = new McpServer({
        name: SERVER_NAME,
        version: SERVER_VERSION,
    });

    const compliance = new DevlogComplianceTracker();
    const loopGuard = new LoopGuard();
    const toolHandles = new Map<string, ToggleableTool>();
    wrapToolWithLogging(server, compliance, loopGuard, toolHandles);
    wrapResourceWithDevlogTracking(server, compliance);

    // Register all tools
    registerSceneTools(server, bridge);
    registerGameObjectTools(server, bridge);
    registerComponentTools(server, bridge);
    registerScriptTools(server, bridge);
    registerAssetTools(server, bridge);
    registerMaterialTools(server, bridge);
    registerPrefabTools(server, bridge);
    registerEditorTools(server, bridge);
    registerBatchTools(server, bridge);
    registerAnalysisTools(server, bridge);
    registerPlayTestTools(server, bridge);
    registerDevLogTools(server, bridge);
    registerFeedbackTools(server, bridge);
    registerUIDebugTools(server, bridge);
    registerSnapshotTools(server, bridge);
    registerPerformanceTools(server, bridge);

    // Register resources
    registerResources(server, bridge);

    // Seed the availability state, then track it. Each MCP session gets its own subscription,
    // torn down with the session so a long-lived server does not accumulate listeners for
    // sessions that have gone away.
    applyToolAvailability(server, toolHandles, bridge.isConnectedForClients);
    const unsubscribe = bridge.onConnectionChange((connected) => {
        applyToolAvailability(server, toolHandles, connected);
    });

    const previousOnClose = server.server.onclose?.bind(server.server);
    server.server.onclose = () => {
        unsubscribe();
        previousOnClose?.();
    };

    return server;
}
