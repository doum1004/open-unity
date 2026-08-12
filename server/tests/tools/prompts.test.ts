import { describe, test, expect } from "bun:test";
import { ALL_PROMPT_NAMES, loadToolPrompt } from "../../src/tools/prompts/load-tool-prompt";
import { MAX_RESULT_LABEL } from "../../src/tools/utils";

describe("tool prompts", () => {
    test.each(ALL_PROMPT_NAMES)("%s is non-empty", (name) => {
        expect(loadToolPrompt(name).length).toBeGreaterThan(0);
    });

    test.each(ALL_PROMPT_NAMES)("%s leaves no unresolved placeholder", (name) => {
        // An unsubstituted {{TOKEN}} would ship to the model as literal noise.
        expect(loadToolPrompt(name)).not.toMatch(/\{\{[A-Z_]+\}\}/);
    });

    test.each(ALL_PROMPT_NAMES)("%s says more than a one-line label", (name) => {
        // The whole point of moving these to Markdown was to have room to state the contract;
        // a prompt that fits in one line has not used it.
        expect(loadToolPrompt(name).length).toBeGreaterThan(200);
    });

    test("substitutes the result cap from the enforced constant", () => {
        // If someone changes MAX_RESULT_CHARS, the prose follows automatically.
        expect(loadToolPrompt("read_console")).toContain(MAX_RESULT_LABEL);
        expect(loadToolPrompt("batch_execute")).toContain(MAX_RESULT_LABEL);
    });

    test("supports per-call substitutions", () => {
        expect(loadToolPrompt("read_console", { MAX_RESULT_LABEL: "7 KB" })).toContain("7 KB");
    });

    test("edit prompts describe the sha recovery path, not just the requirement", () => {
        // A model that only knows "sha must match" retries with the same stale sha.
        for (const name of ["script_apply_edits", "apply_text_edits"] as const) {
            expect(loadToolPrompt(name)).toContain("sha");
            expect(loadToolPrompt(name).toLowerCase()).toContain("re-read");
        }
    });

    test("refresh_unity warns that ready:false is not a failure", () => {
        expect(loadToolPrompt("refresh_unity")).toContain("ready: false");
        expect(loadToolPrompt("refresh_unity")).toContain("Safe Mode");
    });
});
