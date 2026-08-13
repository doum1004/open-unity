/**
 * load-tool-prompt.ts — tool descriptions as versioned Markdown rather than string literals.
 *
 * Why the indirection:
 *  - A description is a prompt. Keeping it in a `.md` file makes it reviewable as prose in a diff,
 *    editable by someone who does not read TypeScript, and long enough to actually say what the
 *    tool does without turning the registration call into a wall of concatenated strings.
 *  - `{{PLACEHOLDER}}` substitution lets the prose state limits that are *derived from the same
 *    constants the code enforces*, so a prompt cannot claim a 50 KB cap after someone changes the
 *    constant to 20 KB.
 *
 * The imports use Bun's `type: "text"` attribute, so the Markdown is inlined at bundle time and
 * survives `bun build --compile` into the single-binary distribution — nothing is read from disk
 * at runtime.
 */

import { MAX_RESULT_LABEL } from "../utils";

import applyTextEdits from "./apply_text_edits.md" with { type: "text" };
import batchExecute from "./batch_execute.md" with { type: "text" };
import createScript from "./create_script.md" with { type: "text" };
import readConsole from "./read_console.md" with { type: "text" };
import refreshUnity from "./refresh_unity.md" with { type: "text" };
import scriptApplyEdits from "./script_apply_edits.md" with { type: "text" };

const PROMPTS = {
    apply_text_edits: applyTextEdits,
    batch_execute: batchExecute,
    create_script: createScript,
    read_console: readConsole,
    refresh_unity: refreshUnity,
    script_apply_edits: scriptApplyEdits,
} as const satisfies Record<string, string>;

export type ToolPromptName = keyof typeof PROMPTS;

/**
 * Substitutions available to every prompt. Sourced from the constants the runtime actually
 * enforces so the two cannot drift.
 */
const GLOBAL_SUBSTITUTIONS: Record<string, string> = {
    MAX_RESULT_LABEL,
};

export function loadToolPrompt(
    name: ToolPromptName,
    substitutions: Readonly<Record<string, string>> = {},
): string {
    let text: string = PROMPTS[name];
    for (const [key, value] of Object.entries({ ...GLOBAL_SUBSTITUTIONS, ...substitutions })) {
        text = text.replaceAll(`{{${key}}}`, value);
    }
    return text.trim();
}

/** Exported for the test that asserts no prompt ships with an unresolved placeholder. */
export const ALL_PROMPT_NAMES = Object.keys(PROMPTS) as ToolPromptName[];
