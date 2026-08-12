import { describe, test, expect } from "bun:test";
import {
    formatToolResult,
    MAX_RESULT_CHARS,
    MAX_RESULT_LABEL,
    parseVector,
    parseBool,
} from "../../src/tools/utils";

/** Builds a payload whose serialized form comfortably exceeds the cap. */
function bigEntries(count: number) {
    return Array.from({ length: count }, (_, i) => ({
        index: i,
        message: `Log entry ${i} `.repeat(20),
        stack: "at Foo.Bar () [0x00000] in <filename unknown>:0 ".repeat(5),
    }));
}

function textOf(result: ReturnType<typeof formatToolResult>): string {
    return (result.content[0] as { text: string }).text;
}

describe("formatToolResult", () => {
    test("formats successful response with data", () => {
        const result = formatToolResult({ success: true, data: { count: 5 } });
        expect(result.content).toHaveLength(1);
        expect(result.content[0].type).toBe("text");
        const parsed = JSON.parse((result.content[0] as { text: string }).text);
        expect(parsed.count).toBe(5);
    });

    test("formats successful response without data", () => {
        const result = formatToolResult({ success: true });
        const parsed = JSON.parse((result.content[0] as { text: string }).text);
        expect(parsed.success).toBe(true);
    });

    test("formats error response", () => {
        const result = formatToolResult({ success: false, error: "Not found" });
        const parsed = JSON.parse((result.content[0] as { text: string }).text);
        expect(parsed.error).toBe("Not found");
    });

    test("formats error response with hint", () => {
        const result = formatToolResult({ success: false, error: "Disconnected", hint: "retry" });
        const parsed = JSON.parse((result.content[0] as { text: string }).text);
        expect(parsed.error).toBe("Disconnected");
        expect(parsed.hint).toBe("retry");
    });

    test("formats error response with data", () => {
        const result = formatToolResult({ success: false, error: "Partial", data: { partial: true } });
        const parsed = JSON.parse((result.content[0] as { text: string }).text);
        expect(parsed.error).toBe("Partial");
        expect(parsed.data).toEqual({ partial: true });
    });

    test("formats image response", () => {
        const result = formatToolResult({
            success: true,
            data: { image_base64: "abc123", width: 640, height: 480, source: "camera" },
        });
        expect(result.content.length).toBeGreaterThanOrEqual(1);
        expect(result.content[0].type).toBe("image");
        const imgContent = result.content[0] as { type: "image"; data: string; mimeType: string };
        expect(imgContent.data).toBe("abc123");
        expect(imgContent.mimeType).toBe("image/png");
        // Should have metadata text
        expect(result.content[1]?.type).toBe("text");
    });

    test("formats image response without metadata", () => {
        const result = formatToolResult({
            success: true,
            data: { image_base64: "abc123" },
        });
        // Only image, no metadata text (no width/height/source/camera)
        expect(result.content).toHaveLength(1);
        expect(result.content[0].type).toBe("image");
    });

    test("serializes compactly", () => {
        // Pretty-printing costs ~30% more tokens on these payloads and the model gains nothing.
        const text = textOf(formatToolResult({ success: true, data: { a: 1, b: { c: 2 } } }));
        expect(text).not.toContain("\n");
        expect(text).toBe('{"a":1,"b":{"c":2}}');
    });
});

describe("formatToolResult output caps", () => {
    test("passes small payloads through untouched", () => {
        const text = textOf(formatToolResult({ success: true, data: { entries: [1, 2, 3] } }));
        expect(JSON.parse(text)).toEqual({ entries: [1, 2, 3] });
        expect(text).not.toContain("_truncated");
    });

    test("caps an oversized payload", () => {
        const text = textOf(formatToolResult({ success: true, data: { entries: bigEntries(2000) } }));
        expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    });

    test("truncates the array and stays valid JSON", () => {
        const text = textOf(formatToolResult({ success: true, data: { entries: bigEntries(2000) } }));
        const parsed = JSON.parse(text);
        expect(parsed.entries.length).toBeGreaterThan(0);
        expect(parsed.entries.length).toBeLessThan(2000);
        expect(parsed._truncated.total).toBe(2000);
        expect(parsed._truncated.shown).toBe(parsed.entries.length);
    });

    test("preserves sibling summary fields when trimming the array", () => {
        // The agent needs the summary to interpret the partial list it got.
        const text = textOf(formatToolResult({
            success: true,
            data: { error_count: 2000, scene: "Main.unity", entries: bigEntries(2000) },
        }));
        const parsed = JSON.parse(text);
        expect(parsed.error_count).toBe(2000);
        expect(parsed.scene).toBe("Main.unity");
    });

    test("picks the longest array when several are present", () => {
        const text = textOf(formatToolResult({
            success: true,
            data: { warnings: bigEntries(5), errors: bigEntries(2000) },
        }));
        const parsed = JSON.parse(text);
        expect(parsed._truncated.field).toBe("errors");
        expect(parsed.warnings).toHaveLength(5);
    });

    test("offers a next page when the tool has a paging parameter", () => {
        const text = textOf(formatToolResult(
            { success: true, data: { entries: bigEntries(2000) } },
            { toolName: "read_console", offsetParam: "offset", sliceOffset: 0 },
        ));
        const parsed = JSON.parse(text);
        expect(parsed._truncated.next_offset).toBe(parsed._truncated.shown);
        expect(parsed._truncated.hint).toContain("read_console");
        expect(parsed._truncated.hint).toContain(`offset=${parsed._truncated.shown}`);
    });

    test("next_offset accounts for the offset already applied", () => {
        const text = textOf(formatToolResult(
            { success: true, data: { entries: bigEntries(2000) } },
            { toolName: "read_console", offsetParam: "offset", sliceOffset: 100 },
        ));
        const parsed = JSON.parse(text);
        // The slice dropped the first 100, so the next page starts after those plus what we showed.
        expect(parsed._truncated.next_offset).toBe(100 + parsed._truncated.shown);
    });

    test("tells non-paging tools to narrow instead of naming a parameter that does not exist", () => {
        const text = textOf(formatToolResult(
            { success: true, data: { issues: bigEntries(2000) } },
            { toolName: "analyze_performance" },
        ));
        const parsed = JSON.parse(text);
        expect(parsed._truncated.hint).toContain("narrow the request");
        expect(parsed._truncated.hint).not.toContain("offset=");
        expect(parsed._truncated.next_offset).toBeUndefined();
    });

    test("labels a payload it had to cut mid-value", () => {
        // No array to trim, so the blunt string cut is the only option — and it must say so,
        // because the text is no longer parseable JSON.
        const text = textOf(formatToolResult({
            success: true,
            data: { contents: "x".repeat(MAX_RESULT_CHARS * 2) },
        }));
        expect(text).toContain("[TRUNCATED]");
        expect(text).toContain(MAX_RESULT_LABEL);
        expect(() => JSON.parse(text)).toThrow();
    });

    test("caps failure payloads too", () => {
        const text = textOf(formatToolResult({
            success: false,
            error: "Too much",
            data: { entries: bigEntries(2000) },
        }));
        expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    });
});

describe("formatToolResult offset slicing", () => {
    test("sliceOffset skips items server-side", () => {
        const text = textOf(formatToolResult(
            { success: true, data: { entries: [0, 1, 2, 3, 4] } },
            { toolName: "read_console", offsetParam: "offset", sliceOffset: 2 },
        ));
        expect(JSON.parse(text).entries).toEqual([2, 3, 4]);
    });

    test("baseOffset does not re-slice", () => {
        // find_gameobjects' Editor handler already applied the cursor; slicing again here would
        // silently skip a page.
        const text = textOf(formatToolResult(
            { success: true, data: { objects: [0, 1, 2] } },
            { toolName: "find_gameobjects", offsetParam: "cursor", baseOffset: 50 },
        ));
        expect(JSON.parse(text).objects).toEqual([0, 1, 2]);
    });

    test("offset beyond the end yields an empty list rather than an error", () => {
        const text = textOf(formatToolResult(
            { success: true, data: { entries: [0, 1] } },
            { toolName: "read_console", offsetParam: "offset", sliceOffset: 99 },
        ));
        expect(JSON.parse(text).entries).toEqual([]);
    });
});

describe("parseVector", () => {
    test("parses array of numbers", () => {
        expect(parseVector([1, 2, 3])).toEqual([1, 2, 3]);
    });

    test("parses comma-separated string", () => {
        expect(parseVector("1, 2, 3")).toEqual([1, 2, 3]);
    });

    test("parses bracketed string", () => {
        expect(parseVector("[1, 2, 3]")).toEqual([1, 2, 3]);
    });

    test("returns undefined for null", () => {
        expect(parseVector(null)).toBeUndefined();
    });

    test("returns undefined for undefined", () => {
        expect(parseVector(undefined)).toBeUndefined();
    });

    test("returns undefined for empty string", () => {
        expect(parseVector("")).toBeUndefined();
    });

    test("returns undefined for empty brackets", () => {
        expect(parseVector("[]")).toBeUndefined();
    });
});

describe("parseBool", () => {
    test("returns boolean as-is", () => {
        expect(parseBool(true)).toBe(true);
        expect(parseBool(false)).toBe(false);
    });

    test("parses string 'true'", () => {
        expect(parseBool("true")).toBe(true);
        expect(parseBool("True")).toBe(true);
        expect(parseBool("TRUE")).toBe(true);
    });

    test("parses string 'false'", () => {
        expect(parseBool("false")).toBe(false);
    });

    test("parses string '1' and '0'", () => {
        expect(parseBool("1")).toBe(true);
        expect(parseBool("0")).toBe(false);
    });

    test("parses 'yes' and 'no'", () => {
        expect(parseBool("yes")).toBe(true);
        expect(parseBool("no")).toBe(false);
    });

    test("parses numbers", () => {
        expect(parseBool(1)).toBe(true);
        expect(parseBool(0)).toBe(false);
        expect(parseBool(42)).toBe(true);
    });

    test("returns undefined for null/undefined", () => {
        expect(parseBool(null)).toBeUndefined();
        expect(parseBool(undefined)).toBeUndefined();
    });

    test("returns undefined for unrecognized string", () => {
        expect(parseBool("maybe")).toBeUndefined();
    });
});
