/**
 * Editor tools — play/pause, console, menu items, refresh, instance management.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { UnityBridge } from "../transport/unity-bridge";
import { formatToolResult } from "./utils";
import { loadToolPrompt } from "./prompts/load-tool-prompt";
import { armWaitProgress } from "../wait-progress";
import { editorInSafeMode } from "../agent-notes";

/** How long refresh_unity waits for compilation to finish before reporting a timeout. */
const REFRESH_WAIT_MS = 90_000;

export function registerEditorTools(server: McpServer, bridge: UnityBridge): void {
    server.tool(
        "manage_editor",
        "Control Unity Editor — play/pause/stop, focus objects, selection",
        {
            action: z.enum(["play", "pause", "stop", "step", "focus", "select", "get_selection"])
                .describe("Editor action to perform"),
            target: z.string().optional().describe("Target for focus/select actions"),
        },
        async (params) => {
            const response = await bridge.sendCommand("manage_editor", params);
            return formatToolResult(response);
        },
    );

    server.tool(
        "read_console",
        loadToolPrompt("read_console"),
        {
            types: z.array(z.enum(["log", "warning", "error"])).optional()
                .default(["error", "warning"]).describe("Log types to retrieve"),
            count: z.number().optional().default(10).describe("Number of entries to return"),
            offset: z.number().optional().default(0)
                .describe("Number of entries to skip. Use the next_offset from a truncated result to page."),
            include_stacktrace: z.boolean().optional().default(false).describe("Include stack traces"),
            format: z.enum(["summary", "detailed"]).optional().default("summary")
                .describe("Output format"),
        },
        async (params) => {
            const response = await bridge.sendCommand("read_console", params);
            // The Editor's read_console has no offset of its own, so the server does the slicing.
            return formatToolResult(response, {
                toolName: "read_console",
                offsetParam: "offset",
                sliceOffset: params.offset,
            });
        },
    );

    server.tool(
        "refresh_unity",
        loadToolPrompt("refresh_unity"),
        {
            mode: z.enum(["normal", "force"]).optional().default("normal")
                .describe("Refresh mode"),
            scope: z.enum(["all", "scripts"]).optional().default("all")
                .describe("What to refresh"),
            compile: z.enum(["none", "request"]).optional().default("request")
                .describe("Whether to request compilation"),
            wait_for_ready: z.boolean().optional().default(true)
                .describe("Wait until Unity is ready after refresh (survives domain reload disconnect)"),
        },
        async (params) => {
            const refreshResponse = await bridge.sendCommand("refresh_unity", params);

            if (!refreshResponse.success) {
                return formatToolResult(refreshResponse);
            }

            if (!params.wait_for_ready) {
                return formatToolResult(refreshResponse);
            }

            const started = Date.now();
            const deadline = started + REFRESH_WAIT_MS;

            let isCompiling = (refreshResponse.data as Record<string, unknown>)?.is_compiling === true;
            let reconnected = false;
            let pollCount = 0;

            // Reports which of the two very different stalls we are in — still compiling, or
            // waiting for the Editor to come back after a domain reload.
            const disposeProgress = armWaitProgress((elapsedMs) => {
                console.log(
                    `[refresh_unity] still waiting after ${Math.round(elapsedMs / 1000)}s ` +
                    `(compiling=${isCompiling}, connected=${reconnected})`,
                );
            });

            try {
                while (Date.now() < deadline) {
                    await Bun.sleep(isCompiling || !reconnected ? 2000 : 1000);
                    pollCount++;

                    const stateResponse = await bridge.sendCommand("get_editor_state", {});

                    if (!stateResponse.success) {
                        // Unity is likely disconnected (domain reload). Keep waiting.
                        reconnected = false;
                        continue;
                    }

                    reconnected = true;
                    const state = stateResponse.data as Record<string, unknown>;
                    isCompiling = state?.is_compiling === true;

                    // Safe Mode never clears on its own, so continuing to poll just burns the
                    // full 90s before reporting a timeout that misdescribes what happened.
                    if (state?.is_safe_mode === true) {
                        return formatToolResult(
                            editorInSafeMode(
                                typeof state.compile_error_count === "number"
                                    ? state.compile_error_count
                                    : undefined,
                            ),
                        );
                    }

                    if (!isCompiling) {
                        return formatToolResult({
                            success: true,
                            data: {
                                refreshed: true,
                                ready: true,
                                waited_polls: pollCount,
                                waited_ms: Date.now() - started,
                                is_compiling: false,
                                has_compile_errors: state?.has_compile_errors === true,
                            },
                        });
                    }
                }
            } finally {
                // A leaked timer would report a wait that already ended.
                disposeProgress();
            }

            return formatToolResult({
                success: true,
                data: {
                    refreshed: true,
                    ready: false,
                    warning: `Unity is still compiling after ${REFRESH_WAIT_MS / 1000}s.`,
                    hint:
                        "This is a timeout, NOT a compile failure — do not assume the change was rejected. " +
                        "Call read_console to see what actually happened.",
                    waited_polls: pollCount,
                    waited_ms: Date.now() - started,
                },
            });
        },
    );

    server.tool(
        "execute_menu_item",
        "Execute a Unity Editor menu item by path",
        {
            menu_path: z.string().describe("Menu item path (e.g., 'Assets/Create/Material')"),
        },
        async (params) => {
            const response = await bridge.sendCommand("execute_menu_item", params);
            return formatToolResult(response);
        },
    );

    server.tool(
        "set_active_instance",
        "Set the active Unity instance when multiple editors are connected",
        {
            instance: z.string().describe("Instance identifier (Name@hash from unity://instances)"),
        },
        async (params) => {
            bridge.setActiveInstance(params.instance);
            return formatToolResult({
                success: true,
                data: { active_instance: params.instance },
            });
        },
    );

    server.tool(
        "run_tests",
        "Run Unity tests (EditMode or PlayMode)",
        {
            mode: z.enum(["EditMode", "PlayMode"]).describe("Test mode"),
            test_names: z.array(z.string()).optional().describe("Specific test names to run (runs all if empty)"),
            category: z.string().optional().describe("Test category filter"),
        },
        async (params) => {
            const response = await bridge.sendCommand("run_tests", params);
            return formatToolResult(response);
        },
    );

    server.tool(
        "get_test_job",
        "Get the status and results of a test run job",
        {
            job_id: z.string().describe("Job ID from run_tests"),
            wait_timeout: z.number().optional().default(60).describe("Max seconds to wait for completion"),
            include_failed_tests: z.boolean().optional().default(true).describe("Include failed test details"),
        },
        async (params) => {
            const response = await bridge.sendCommand("get_test_job", params);
            return formatToolResult(response);
        },
    );
}
