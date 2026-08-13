/**
 * loop-guard.ts — session-scoped non-progress detector for repeated identical tool calls.
 *
 * The failure this exists to stop: a model calls `validate_script` on a broken snippet, gets an
 * error, "fixes" nothing, and calls again with byte-identical arguments. Nothing in the MCP
 * protocol notices — each call is individually well-formed — so the loop runs until something
 * external stops it, burning an Editor round-trip and a chunk of context every iteration. Unity's
 * own agent hit this hard enough to instrument it after a session logged 700+ no-op validator
 * calls.
 *
 * The server cannot stop a client from re-issuing, but it owns two legitimate levers:
 *
 *   1. **Steer.** Return the tool's own result shape with a {@link LOOP_MARKER} note explaining
 *      that N identical calls have produced N identical results, so a model-driven loop has a
 *      clear signal that repeating is not working.
 *   2. **Defang.** Once the streak reaches the threshold, short-circuit further identical calls
 *      before the Unity round-trip, so the loop stops costing anything real.
 *
 * Detection is "same arguments → same result, N times consecutively" within one MCP session. That
 * is the precise definition of non-progress and it avoids false positives: any change to the
 * arguments OR the result resets the streak, so a legitimate edit-and-recheck cycle is never
 * throttled. Three tolerates an incidental double-check while catching a runaway almost at once.
 */

import { createHash } from "crypto";

/** Consecutive identical (args, result) pairs tolerated before the guard intervenes. */
export const LOOP_THRESHOLD = 3;

/** Machine-greppable marker prepended to a steered result. Stable and unique so it can be found in transcripts. */
export const LOOP_MARKER = "[LOOP_DETECTED]";

/**
 * After the threshold-crossing log line, only every Nth short-circuit is logged. Keeps a
 * 700-iteration runaway to a handful of lines while still showing the loop is ongoing.
 */
export const LOOP_LOG_EVERY = 50;

/** Length of the hash prefix logged for payload correlation (non-cryptographic use). */
const HASH_PREFIX_LEN = 12;

/** Fallback bucket when the transport did not supply a session id. */
const FALLBACK_SESSION = "__default__";

interface StreakEntry {
    /** Fingerprint of the arguments last seen for this tool. */
    argsHash: string;
    /** Fingerprint of the result they produced, so a changed result resets the streak. */
    resultHash: string;
    /** How many times this exact (args, result) pair has repeated back to back. */
    repeats: number;
    /** The result itself, echoed (annotated) when a further identical call is short-circuited. */
    lastResult: unknown;
}

function fingerprint(value: unknown): string {
    return createHash("sha1").update(JSON.stringify(value) ?? "undefined").digest("hex");
}

/**
 * Per-server guard, keyed internally by `session:tool` so two tools — or two sessions — never
 * interfere with each other's streaks.
 */
export class LoopGuard {
    private readonly entries = new Map<string, StreakEntry>();

    constructor(
        private readonly threshold: number = LOOP_THRESHOLD,
        private readonly log: (message: string, detail: Record<string, unknown>) => void =
            (message, detail) => console.warn(`[LoopGuard] ${message}`, detail),
    ) {}

    private keyOf(sessionId: string | undefined, toolName: string): string {
        return `${sessionId ?? FALLBACK_SESSION}:${toolName}`;
    }

    /**
     * Consulted BEFORE dispatching to Unity. Returns the annotated cached result when this exact
     * call has already repeated to the threshold, so the round-trip is skipped entirely. Returns
     * `null` otherwise and the caller proceeds normally.
     *
     * Advances the streak as a side effect, so the note's repeat count stays truthful and the
     * throttled log can show the loop is still running.
     */
    precheck(sessionId: string | undefined, toolName: string, args: unknown): unknown | null {
        const key = this.keyOf(sessionId, toolName);
        const entry = this.entries.get(key);
        if (!entry || entry.repeats < this.threshold) return null;
        if (entry.argsHash !== fingerprint(args)) return null;

        const repeats = entry.repeats + 1;
        this.entries.set(key, { ...entry, repeats });

        const shortCircuits = repeats - this.threshold;
        if (shortCircuits === 1 || shortCircuits % LOOP_LOG_EVERY === 0) {
            this.logLoop(toolName, sessionId, entry.argsHash, repeats, true);
        }
        return this.annotate(entry.lastResult, toolName, repeats);
    }

    /**
     * Recorded AFTER the tool returns. Updates the streak and, once an identical (args, result)
     * pair first reaches the threshold, returns the result annotated with the steering note.
     * Below the threshold the result passes through untouched.
     */
    observe(sessionId: string | undefined, toolName: string, args: unknown, result: unknown): unknown {
        const key = this.keyOf(sessionId, toolName);
        const argsHash = fingerprint(args);
        const resultHash = fingerprint(result);
        const prev = this.entries.get(key);

        const repeats =
            prev && prev.argsHash === argsHash && prev.resultHash === resultHash
                ? prev.repeats + 1
                : 1;

        this.entries.set(key, { argsHash, resultHash, repeats, lastResult: result });

        if (repeats >= this.threshold) {
            if (repeats === this.threshold) this.logLoop(toolName, sessionId, argsHash, repeats, false);
            return this.annotate(result, toolName, repeats);
        }
        return result;
    }

    /**
     * Clears a tool's streak. Called when a call throws: a thrown attempt made no observable
     * progress, and leaving the streak intact would let a transient Editor failure produce a
     * stale short-circuit for a later identical call.
     */
    reset(sessionId: string | undefined, toolName: string): void {
        this.entries.delete(this.keyOf(sessionId, toolName));
    }

    /** Drops every streak for a session. Called when the session ends. */
    resetSession(sessionId: string | undefined): void {
        const prefix = `${sessionId ?? FALLBACK_SESSION}:`;
        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) this.entries.delete(key);
        }
    }

    /**
     * Attaches the steering note to an MCP tool result.
     *
     * The note goes in the result's own text content rather than alongside it, so the model reads
     * it on the same path it reads everything else — no client-side support required.
     */
    private annotate(result: unknown, toolName: string, repeats: number): unknown {
        const note =
            `${LOOP_MARKER} This exact ${toolName} call has been made ${repeats} times in a row with an ` +
            `identical result — no progress is being made, and calling it again will return this same result. ` +
            `Stop repeating it: change the arguments, take a different approach, or tell the user what is blocking you.`;

        const content = (result as { content?: unknown })?.content;
        if (!Array.isArray(content)) {
            // Unknown shape — wrap rather than silently dropping the note.
            return { content: [{ type: "text", text: note }], _original: result };
        }

        return {
            ...(result as object),
            content: [{ type: "text", text: note }, ...content],
        };
    }

    private logLoop(
        toolName: string,
        sessionId: string | undefined,
        argsHash: string,
        repeats: number,
        shortCircuited: boolean,
    ): void {
        this.log("no-op tool loop detected", {
            tool: toolName,
            sessionId: sessionId ?? FALLBACK_SESSION,
            // Short hash so repeated detections correlate in logs without dumping the payload.
            argsHash: argsHash.slice(0, HASH_PREFIX_LEN),
            repeats,
            threshold: this.threshold,
            shortCircuited,
        });
    }
}

/**
 * Tools worth guarding: the ones a model retries when an error will not clear. Mutating tools are
 * deliberately excluded — repeating a mutation is not necessarily a no-op, and short-circuiting
 * one would report success for work that never happened.
 */
export const LOOP_GUARDED_TOOLS: ReadonlySet<string> = new Set([
    "validate_script",
    "read_console",
    "run_tests",
    "get_test_job",
    "analyze_scene",
    "analyze_performance",
    "get_project_settings",
    "inspect_gameobject",
    "find_gameobjects",
]);
