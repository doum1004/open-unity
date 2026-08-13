import { describe, test, expect, mock } from "bun:test";
import { createMcpServer } from "../src/server";

/**
 * Minimal bridge stub. `connected` controls what `createMcpServer` sees at construction time,
 * and `fire` lets a test drive a connect/disconnect transition without a real WebSocket.
 *
 * `isConnectedForClients` is the debounced view the real bridge exposes — it is what seeds the
 * tool list, so the stub has to carry it too. The grace period itself is exercised against the
 * real UnityBridge in tests/transport/unity-bridge.test.ts.
 */
function makeMockBridge(connected = false) {
    const listeners = new Set<(connected: boolean) => void>();
    return {
        sendCommand: mock(async () => ({ success: true, data: {} })),
        getSessions: mock(async () => new Map()),
        isConnected: connected,
        isConnectedForClients: connected,
        onConnectionChange: mock((listener: (c: boolean) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        fire: (value: boolean) => listeners.forEach((l) => l(value)),
        listenerCount: () => listeners.size,
    } as any;
}

/** Names in the server's advertised tool list, respecting enabled/disabled state. */
function listedTools(server: ReturnType<typeof createMcpServer>): string[] {
    const registered = (server as any)._registeredTools as Record<string, { enabled: boolean }>;
    return Object.entries(registered)
        .filter(([, tool]) => tool.enabled)
        .map(([name]) => name)
        .sort();
}

describe("createMcpServer", () => {
    test("creates an McpServer instance", () => {
        expect(createMcpServer(makeMockBridge())).toBeDefined();
    });

    test("does not throw during tool and resource registration", () => {
        expect(() => createMcpServer(makeMockBridge())).not.toThrow();
    });
});

describe("tool availability gating", () => {
    test("offers only the offline-capable tools when no Unity is connected", () => {
        const listed = listedTools(createMcpServer(makeMockBridge(false)));
        expect(listed).toEqual(["manage_devlog", "manage_feedback", "set_active_instance"]);
    });

    test("offers the full set when Unity is connected", () => {
        const listed = listedTools(createMcpServer(makeMockBridge(true)));
        expect(listed.length).toBeGreaterThan(20);
        expect(listed).toContain("manage_gameobject");
        expect(listed).toContain("create_script");
    });

    test("enables Editor tools when Unity connects mid-session", () => {
        const bridge = makeMockBridge(false);
        const server = createMcpServer(bridge);
        expect(listedTools(server)).not.toContain("manage_gameobject");

        bridge.fire(true);
        expect(listedTools(server)).toContain("manage_gameobject");
    });

    test("suppresses them again when Unity disconnects", () => {
        const bridge = makeMockBridge(true);
        const server = createMcpServer(bridge);
        expect(listedTools(server)).toContain("manage_gameobject");

        bridge.fire(false);
        const listed = listedTools(server);
        expect(listed).not.toContain("manage_gameobject");
        // The offline set stays usable so the agent can still read context and report back.
        expect(listed).toContain("manage_devlog");
    });

    test("unsubscribes from the bridge when the session closes", () => {
        // Without this, a long-lived server accumulates a listener per MCP session.
        const bridge = makeMockBridge(false);
        const server = createMcpServer(bridge);
        expect(bridge.listenerCount()).toBe(1);

        (server as any).server.onclose();
        expect(bridge.listenerCount()).toBe(0);
    });
});
