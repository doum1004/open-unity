import { describe, test, expect } from "bun:test";
import { LOOP_GUARDED_TOOLS, LOOP_MARKER, LOOP_THRESHOLD, LoopGuard } from "../src/loop-guard";

/** An MCP-shaped tool result. */
function result(text: string) {
    return { content: [{ type: "text", text }] };
}

/** Silences the guard's warn logging so the test output stays readable. */
function quietGuard(threshold = LOOP_THRESHOLD) {
    return new LoopGuard(threshold, () => {});
}

/** Drives `precheck` + `observe` the way the server wrapper does. */
function call(guard: LoopGuard, tool: string, args: unknown, produce: () => unknown, session = "s1") {
    const shortCircuit = guard.precheck(session, tool, args);
    if (shortCircuit) return { value: shortCircuit, dispatched: false };
    return { value: guard.observe(session, tool, args, produce()), dispatched: true };
}

function textOf(value: unknown): string {
    return ((value as { content: Array<{ text: string }> }).content ?? [])
        .map((c) => c.text)
        .join("\n");
}

describe("LoopGuard", () => {
    test("passes results through below the threshold", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD - 1; i++) {
            const { value } = call(guard, "validate_script", { code: "x" }, () => result("same"));
            expect(textOf(value)).not.toContain(LOOP_MARKER);
        }
    });

    test("annotates once the same call yields the same result N times", () => {
        const guard = quietGuard();
        let last: unknown;
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            last = call(guard, "validate_script", { code: "x" }, () => result("same")).value;
        }
        expect(textOf(last)).toContain(LOOP_MARKER);
        expect(textOf(last)).toContain(`${LOOP_THRESHOLD} times`);
    });

    test("preserves the original result alongside the steering note", () => {
        // The note steers; it must not hide what the tool actually said.
        const guard = quietGuard();
        let last: unknown;
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            last = call(guard, "validate_script", { code: "x" }, () => result("compile error CS1002")).value;
        }
        expect(textOf(last)).toContain("compile error CS1002");
    });

    test("short-circuits past the threshold without dispatching", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { code: "x" }, () => result("same"));
        }
        const next = call(guard, "validate_script", { code: "x" }, () => {
            throw new Error("must not dispatch");
        });
        expect(next.dispatched).toBe(false);
        expect(textOf(next.value)).toContain(LOOP_MARKER);
    });

    test("changed arguments reset the streak", () => {
        // The iterate-and-recheck cycle is legitimate work and must never be throttled.
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { code: "x" }, () => result("same"));
        }
        const { value, dispatched } = call(guard, "validate_script", { code: "FIXED" }, () => result("same"));
        expect(dispatched).toBe(true);
        expect(textOf(value)).not.toContain(LOOP_MARKER);
    });

    test("changed results reset the streak", () => {
        const guard = quietGuard();
        let n = 0;
        for (let i = 0; i < LOOP_THRESHOLD * 2; i++) {
            const { value } = call(guard, "read_console", { count: 5 }, () => result(`run ${n++}`));
            expect(textOf(value)).not.toContain(LOOP_MARKER);
        }
    });

    test("streaks are per tool", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"));
        }
        const other = call(guard, "read_console", { a: 1 }, () => result("same"));
        expect(other.dispatched).toBe(true);
        expect(textOf(other.value)).not.toContain(LOOP_MARKER);
    });

    test("streaks are per session", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"), "session-a");
        }
        const other = call(guard, "validate_script", { a: 1 }, () => result("same"), "session-b");
        expect(other.dispatched).toBe(true);
    });

    test("reset clears a streak so a transient failure leaves no stale short-circuit", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"));
        }
        guard.reset("s1", "validate_script");
        const next = call(guard, "validate_script", { a: 1 }, () => result("same"));
        expect(next.dispatched).toBe(true);
    });

    test("resetSession clears every tool's streak for that session only", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"), "session-a");
            call(guard, "validate_script", { a: 1 }, () => result("same"), "session-b");
        }
        guard.resetSession("session-a");
        expect(call(guard, "validate_script", { a: 1 }, () => result("same"), "session-a").dispatched).toBe(true);
        expect(call(guard, "validate_script", { a: 1 }, () => result("same"), "session-b").dispatched).toBe(false);
    });

    test("repeat count keeps climbing while short-circuiting", () => {
        const guard = quietGuard();
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"));
        }
        let last: unknown;
        for (let i = 0; i < 3; i++) {
            last = call(guard, "validate_script", { a: 1 }, () => result("same")).value;
        }
        expect(textOf(last)).toContain(`${LOOP_THRESHOLD + 3} times`);
    });

    test("wraps a result of unexpected shape rather than dropping the note", () => {
        const guard = quietGuard();
        let last: unknown;
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            last = call(guard, "validate_script", { a: 1 }, () => ({ weird: true })).value;
        }
        expect(textOf(last)).toContain(LOOP_MARKER);
        expect((last as { _original: unknown })._original).toEqual({ weird: true });
    });

    test("logs the loop with a correlatable args hash", () => {
        const lines: Array<Record<string, unknown>> = [];
        const guard = new LoopGuard(LOOP_THRESHOLD, (_msg, detail) => lines.push(detail));
        for (let i = 0; i < LOOP_THRESHOLD; i++) {
            call(guard, "validate_script", { a: 1 }, () => result("same"));
        }
        expect(lines).toHaveLength(1);
        expect(lines[0]!.tool).toBe("validate_script");
        expect(lines[0]!.repeats).toBe(LOOP_THRESHOLD);
        expect(lines[0]!.shortCircuited).toBe(false);
        expect(lines[0]!.argsHash).toBeString();
    });
});

describe("LOOP_GUARDED_TOOLS", () => {
    test("covers the read-only tools an agent retries when an error will not clear", () => {
        for (const tool of ["validate_script", "read_console", "run_tests", "get_test_job"]) {
            expect(LOOP_GUARDED_TOOLS.has(tool)).toBe(true);
        }
    });

    test("excludes mutating tools", () => {
        // Short-circuiting a mutation would report success for work that never happened.
        for (const tool of ["create_script", "script_apply_edits", "apply_text_edits",
            "manage_gameobject", "delete_script", "refresh_unity", "execute_menu_item"]) {
            expect(LOOP_GUARDED_TOOLS.has(tool)).toBe(false);
        }
    });
});
