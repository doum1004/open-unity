import { describe, test, expect } from "bun:test";
import {
    commandTimedOut,
    devlogReadRequired,
    disconnectedMidCommand,
    editorCompiling,
    editorInSafeMode,
    instanceNotConnected,
    multipleInstancesAmbiguous,
    noEditorConnected,
    sendFailed,
    serverShuttingDown,
} from "../src/agent-notes";
import type { McpResponse } from "../src/transport/types";

/**
 * These notes are the only thing an agent has to go on when a tool call does not complete, so
 * the tests here assert the *contract properties* that make them useful rather than exact
 * wording — wording should be free to improve without breaking the suite.
 */

const ALL_NOTES: Array<[string, McpResponse]> = [
    ["commandTimedOut", commandTimedOut("manage_gameobject", 30)],
    ["disconnectedMidCommand", disconnectedMidCommand("MyGame (abc123)")],
    ["noEditorConnected", noEditorConnected()],
    ["editorInSafeMode", editorInSafeMode(3)],
    ["editorCompiling", editorCompiling()],
    ["instanceNotConnected", instanceNotConnected("MyGame@abc123")],
    ["multipleInstancesAmbiguous", multipleInstancesAmbiguous()],
    ["devlogReadRequired", devlogReadRequired()],
    ["serverShuttingDown", serverShuttingDown()],
    ["sendFailed", sendFailed("socket closed")],
];

/** Notes for commands that were already in flight — the model must not assume either outcome. */
const AMBIGUOUS_NOTES = ["commandTimedOut", "disconnectedMidCommand", "serverShuttingDown"];

describe("agent notes", () => {
    describe.each(ALL_NOTES)("%s", (name, note) => {
        test("is a failure response", () => {
            expect(note.success).toBe(false);
            expect(note.error).toBeString();
            expect(note.error!.length).toBeGreaterThan(0);
        });

        test("carries a hint telling the agent what to do next", () => {
            expect(note.hint).toBeString();
            expect(note.hint!.length).toBeGreaterThan(0);
        });

        test("declares retry guidance", () => {
            const data = note.data as Record<string, unknown>;
            expect(["retry", "retry-after-fix", "do-not-retry"]).toContain(data.retry);
        });

        test("declares whether the mutation was applied", () => {
            const data = note.data as Record<string, unknown>;
            expect(["unknown", "not_applied"]).toContain(data.mutation_state);
        });

        test("states the mutation state in prose, not only in metadata", () => {
            // A model reads the prose; the metadata field is for our own call sites. If only the
            // metadata said "unknown", the model would still assume the write landed.
            const data = note.data as Record<string, unknown>;
            const prose = `${note.error} ${note.hint}`.toLowerCase();
            if (data.mutation_state === "unknown") {
                expect(prose).toContain("may");
            } else {
                expect(prose).toMatch(/nothing was executed|never reached the editor/);
            }
        });
    });

    test("in-flight failures report unknown mutation state", () => {
        for (const [name, note] of ALL_NOTES) {
            const data = note.data as Record<string, unknown>;
            const expected = AMBIGUOUS_NOTES.includes(name) ? "unknown" : "not_applied";
            expect(data.mutation_state).toBe(expected);
        }
    });

    test("safe mode is not presented as retryable without a fix", () => {
        const data = editorInSafeMode().data as Record<string, unknown>;
        expect(data.retry).toBe("retry-after-fix");
        expect(data.safe_mode).toBe(true);
    });

    test("safe mode note includes the error count when known, omits it when not", () => {
        expect(editorInSafeMode(3).error).toContain("(3 compile errors)");
        // Singular, so the count reads as a fact rather than a template artifact.
        expect(editorInSafeMode(1).error).toContain("(1 compile error)");
        expect(editorInSafeMode().error).not.toMatch(/\d/);
    });

    test("no-editor and shutdown tell the agent to stop retrying", () => {
        expect((noEditorConnected().data as Record<string, unknown>).retry).toBe("do-not-retry");
        expect((serverShuttingDown().data as Record<string, unknown>).retry).toBe("do-not-retry");
    });

    test("send failure is unambiguously safe to retry", () => {
        const note = sendFailed("socket closed");
        const data = note.data as Record<string, unknown>;
        expect(data.retry).toBe("retry");
        expect(data.mutation_state).toBe("not_applied");
    });

    test("disconnect note names the project, not an internal session id", () => {
        const note = disconnectedMidCommand("MyGame (abc123)");
        expect(note.error).toContain("MyGame (abc123)");
        // The old message leaked a UUID here, which told the model nothing.
        expect(note.error).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    });

    test("devlog note steers away from routing around the guardrail", () => {
        expect(devlogReadRequired().hint).toContain("different tool");
    });
});
