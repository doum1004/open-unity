/**
 * agent-notes.ts — the catalogue of LLM-facing strings returned when a tool call does not
 * complete normally: timeout, disconnect, Safe Mode, no Editor attached, and so on.
 *
 * These are NOT user-facing UI text. They are contract payloads read by a model that has no
 * other way to find out what happened, so they follow three rules:
 *
 *   1. **Say what the model must not conclude, not just what went wrong.** The disconnect case
 *      is the reason this file exists: a command that was in flight when the Editor went away
 *      may or may not have been applied, and a model told only "disconnected" will cheerfully
 *      assume its write landed and carry on from imagined state.
 *   2. **Say whether retrying is worthwhile, and what has to change first.** A domain reload is
 *      worth waiting out; Safe Mode is not, until a human fixes the compile errors.
 *   3. **Keep the shape uniform.** Every note is an `McpResponse`-compatible failure so callers
 *      route it through the same `formatToolResult` path as any other result, with no special
 *      parsing branch on either side of the wire.
 *
 * Keeping them in one file makes the whole contract reviewable at a glance, and stops the same
 * wording from drifting across the half-dozen call sites that produce it.
 */

import type { McpResponse } from "./transport/types";

/** Whether the agent should try the same call again, and under what condition. */
export type RetryGuidance = "retry" | "retry-after-fix" | "do-not-retry";

interface NoteInput {
    error: string;
    hint: string;
    retry: RetryGuidance;
    /** Extra machine-readable fields merged into `data` (e.g. `mutation_state`). */
    data?: Record<string, unknown>;
}

function note({ error, hint, retry, data }: NoteInput): McpResponse {
    return {
        success: false,
        error,
        hint,
        data: { retry, ...data },
    };
}

/**
 * A command was sent but Unity never answered within the deadline.
 *
 * The ambiguity is the point: the command reached the Editor, so it may have run to completion
 * with only the reply lost. Saying so is what stops the model from re-issuing a non-idempotent
 * mutation and doubling it.
 */
export const commandTimedOut = (commandType: string, seconds: number): McpResponse =>
    note({
        error: `Unity did not respond to '${commandType}' within ${seconds}s.`,
        hint:
            "The command reached the Editor, so it MAY have been applied — do not assume it failed. " +
            "Re-read the affected state (read_console, manage_script read, or inspect_gameobject) before retrying, " +
            "and never blindly repeat a mutation.",
        retry: "retry-after-fix",
        data: { mutation_state: "unknown" },
    });

/**
 * The Editor's WebSocket dropped while a command was in flight. Same ambiguity as a timeout,
 * plus the most common cause is a domain reload, which resolves itself in seconds.
 */
export const disconnectedMidCommand = (projectLabel?: string): McpResponse =>
    note({
        error: `The Unity Editor disconnected while the command was running${projectLabel ? ` (${projectLabel})` : ""}.`,
        hint:
            "This is usually a domain reload after a script compile, and the connection normally returns within a few seconds. " +
            "The command MAY or MAY NOT have been applied — re-read the affected state before retrying. " +
            "If it does not reconnect, ask the user to check the Unity AI Tools Control Panel.",
        retry: "retry",
        data: { mutation_state: "unknown" },
    });

/** No Editor has ever connected in this session. Nothing ran; nothing changed. */
export const noEditorConnected = (): McpResponse =>
    note({
        error: "No Unity Editor is connected.",
        hint:
            "Nothing was executed and no files were changed. Ask the user to open their Unity project and connect via " +
            "Window > Unity AI Tools > Control Panel. Do not retry until they confirm — repeated calls will fail identically.",
        retry: "do-not-retry",
        data: { mutation_state: "not_applied" },
    });

/**
 * The Editor is up but in Safe Mode, so the bridge package cannot load and no tool can run.
 * Only a human can clear this, so the message is written for the model to relay verbatim.
 */
export const editorInSafeMode = (errorCount?: number): McpResponse =>
    note({
        error:
            "The Unity Editor is running in Safe Mode because the project has C# compile errors, " +
            "so Editor tools cannot run" +
            (errorCount ? ` (${errorCount} compile error${errorCount === 1 ? "" : "s"}).` : "."),
        hint:
            "Nothing was executed and no files were changed. Fix the compile errors — read them with read_console, " +
            "or ask the user to check the Unity Console — then have the user exit Safe Mode. " +
            "Retrying Editor tools before that will fail identically every time.",
        retry: "retry-after-fix",
        data: { mutation_state: "not_applied", safe_mode: true },
    });

/** The Editor is mid-compile. Unlike Safe Mode this clears on its own. */
export const editorCompiling = (): McpResponse =>
    note({
        error: "Unity is still compiling, so the command could not run.",
        hint:
            "Nothing was executed. Wait for compilation to finish — call refresh_unity with wait_for_ready=true, " +
            "which returns once the Editor reports ready — then retry.",
        retry: "retry",
        data: { mutation_state: "not_applied" },
    });

/** A specific instance was targeted by name/hash and it is not among the connected Editors. */
export const instanceNotConnected = (instance: string): McpResponse =>
    note({
        error: `The Unity instance '${instance}' is not connected.`,
        hint:
            "Nothing was executed and no files were changed. Read the unity://instances resource to see which " +
            "Editors are actually connected, then retry against one of those. Do not invent an instance identifier.",
        retry: "retry-after-fix",
        data: { mutation_state: "not_applied" },
    });

/** More than one Editor is attached and no active instance has been chosen. */
export const multipleInstancesAmbiguous = (): McpResponse =>
    note({
        error: "Multiple Unity Editors are connected and no active instance is selected.",
        hint:
            "Nothing was executed. Read the unity://instances resource to list them, then call set_active_instance " +
            "with the Name@hash of the one the user means. If it is not obvious which, ask the user rather than guessing.",
        retry: "retry-after-fix",
        data: { mutation_state: "not_applied" },
    });

/**
 * The devlog guardrail blocked a mutating call. Phrased so the model knows this is a
 * precondition it can satisfy itself, not a permission failure it should route around.
 */
export const devlogReadRequired = (): McpResponse =>
    note({
        error: "This tool mutates the project, and the session has not read the devlog yet.",
        hint:
            "Nothing was executed and no files were changed. Read the 'unity://project/devlog' resource " +
            "(or call manage_devlog with action='list') to pick up prior context, then retry this exact call. " +
            "Do not try to reach the same outcome through a different tool — the same guardrail applies to all of them.",
        retry: "retry-after-fix",
        data: { mutation_state: "not_applied" },
    });

/** The MCP server is shutting down; in-flight commands were abandoned. */
export const serverShuttingDown = (): McpResponse =>
    note({
        error: "The Unity AI Tools server is shutting down.",
        hint:
            "The command MAY or MAY NOT have been applied. Do not retry in this session. " +
            "When the server is back, re-read the affected state before assuming anything about it.",
        retry: "do-not-retry",
        data: { mutation_state: "unknown" },
    });

/** Failure to hand the command to the transport at all — it never left this process. */
export const sendFailed = (reason: string): McpResponse =>
    note({
        error: `Failed to send the command to Unity: ${reason}`,
        hint:
            "The command never reached the Editor, so nothing was executed and no files were changed. " +
            "This is safe to retry as-is.",
        retry: "retry",
        data: { mutation_state: "not_applied" },
    });
