/**
 * Tool utilities — shared helpers for MCP tool implementations.
 */

import type { McpResponse } from "../transport/types";

/**
 * Wraps a Unity bridge command call with consistent error handling.
 * Returns MCP-compatible text content for tool results.
 */
type TextContent = { type: "text"; text: string };
type ImageContent = { type: "image"; data: string; mimeType: string };
type ToolContent = TextContent | ImageContent;

/**
 * Hard ceiling on a single tool result, in UTF-16 code units.
 *
 * Unity happily returns every console entry, every GameObject in a scene, or a seven-category
 * performance audit in one payload. Unbounded, a single `read_console` on a project mid-error-storm
 * can consume more context than the rest of the conversation combined, and the agent then spends
 * the remaining turns having forgotten what it was doing.
 */
export const MAX_RESULT_CHARS = 50 * 1024;

/** Human-readable form of the cap, derived so prose and enforcement cannot drift apart. */
export const MAX_RESULT_LABEL = `${MAX_RESULT_CHARS / 1024} KB`;

export interface FormatOptions {
    /** Tool name used in the truncation hint, so the agent knows what to call again. */
    toolName?: string;
    /**
     * Name of this tool's paging parameter (`offset`, `cursor`, …). Its presence is what makes
     * the truncation hint offer a next page at all — a tool with no paging parameter gets told
     * to narrow its request instead, which is the only thing that would actually work.
     */
    offsetParam?: string;
    /**
     * Paging offset the EDITOR already applied. Used only to compute `next_offset`; the server
     * does not re-slice, because the items it received already start at this offset. Passing
     * this where `sliceOffset` belongs would skip a page silently.
     */
    baseOffset?: number;
    /**
     * Paging offset the SERVER should apply itself, for tools whose Editor handler returns
     * everything and does no paging of its own.
     */
    sliceOffset?: number;
}

/**
 * Serializes compactly. Two-space indentation costs roughly 30% more tokens on the
 * array-of-objects payloads these tools return and buys the model nothing — it parses JSON, it
 * does not read it.
 */
function serialize(value: unknown): string {
    return JSON.stringify(value);
}

interface PrimaryArray {
    /** Property path from the payload root, e.g. `["entries"]` or `["data", "entries"]`. */
    path: string[];
    items: unknown[];
}

/**
 * Finds the field most worth truncating: the longest array at the payload root or one level
 * beneath it. Every oversized payload these tools produce is dominated by exactly one list
 * (console entries, GameObjects, issues), so trimming that one field preserves the surrounding
 * summary fields the agent needs to interpret what it got.
 *
 * One level of nesting is required, not optional: on the failure path the payload is
 * `{ error, hint, data: { … } }`, so a root-only search finds nothing and every oversized error
 * would fall through to the blunt string cut.
 */
function findPrimaryArray(payload: Record<string, unknown>): PrimaryArray | null {
    let best: PrimaryArray | null = null;

    const consider = (path: string[], value: unknown) => {
        if (!Array.isArray(value)) return;
        if (!best || value.length > best.items.length) best = { path, items: value };
    };

    for (const [key, value] of Object.entries(payload)) {
        consider([key], value);
        if (value && typeof value === "object" && !Array.isArray(value)) {
            for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
                consider([key, childKey], childValue);
            }
        }
    }

    return best;
}

/** Returns a shallow-cloned copy of `payload` with `path` replaced by `value`. */
function withValueAtPath(
    payload: Record<string, unknown>,
    path: string[],
    value: unknown,
): Record<string, unknown> {
    if (path.length === 1) return { ...payload, [path[0]!]: value };
    const [head, ...rest] = path as [string, ...string[]];
    const child = payload[head] as Record<string, unknown>;
    return { ...payload, [head]: withValueAtPath(child, rest, value) };
}

/**
 * Caps `data` at {@link MAX_RESULT_CHARS}, preferring to drop array items over mangling the JSON.
 *
 * When it truncates, it attaches `_truncated` naming the actual tool and offset to call next.
 * A bare "output truncated" marker leaves the agent knowing it is missing data but with no way to
 * ask for the rest, which in practice means it either guesses or re-runs the identical call.
 */
function capPayload(data: Record<string, unknown>, options: FormatOptions): string {
    const direct = serialize(data);
    if (direct.length <= MAX_RESULT_CHARS) return direct;

    const offset = options.baseOffset ?? options.sliceOffset ?? 0;
    const primary = findPrimaryArray(data);

    if (primary) {
        const field = primary.path[primary.path.length - 1]!;
        const total = primary.items.length;
        // Shrink the array until the whole payload fits. Halving converges in a handful of
        // serializations even for a very large list, and avoids assuming uniform item size.
        let shown = total;
        while (shown > 0) {
            shown = Math.floor(shown / 2);
            const trimmed = {
                ...withValueAtPath(data, primary.path, primary.items.slice(0, shown)),
                _truncated: buildTruncationNote(field, shown, total, offset, options),
            };
            const serialized = serialize(trimmed);
            if (serialized.length <= MAX_RESULT_CHARS) return serialized;
        }
        // Even zero items overflows, so the non-array fields are themselves oversized —
        // fall through to the blunt string cut below.
    }

    // No array to trim (or trimming was not enough): cut the serialized text. The result is not
    // valid JSON, so it is labelled in-band — a model that receives broken JSON with no
    // explanation tends to retry the call rather than narrow its request.
    const notice =
        `\n\n[TRUNCATED] Output exceeded ${MAX_RESULT_LABEL} and was cut mid-value, so the text above is not valid JSON. ` +
        `Narrow the request (fewer items, a more specific path or filter) and call again.`;
    // Reserve room for the notice so the cap is a real ceiling on what we return, not on what we
    // return before appending to it.
    return direct.slice(0, Math.max(0, MAX_RESULT_CHARS - notice.length)) + notice;
}

function buildTruncationNote(
    field: string,
    shown: number,
    total: number,
    offset: number,
    options: FormatOptions,
): Record<string, unknown> {
    const nextOffset = offset + shown;
    const prefix = `Showing ${shown} of ${total} '${field}' entries (capped at ${MAX_RESULT_LABEL}).`;

    // Only offer a next page when the tool actually has a paging parameter. Naming one that does
    // not exist would send the agent into a retry loop against a rejected argument.
    if (options.toolName && options.offsetParam) {
        return {
            field,
            shown,
            total,
            offset,
            next_offset: nextOffset,
            hint: `${prefix} Call ${options.toolName} again with ${options.offsetParam}=${nextOffset} for the next page.`,
        };
    }

    return {
        field,
        shown,
        total,
        hint: `${prefix} This tool does not page — narrow the request (a filter, a specific target, or fewer categories) to see the rest.`,
    };
}

/**
 * Applies a caller-supplied `offset` to the primary array.
 *
 * The slice happens here rather than in the Editor because the payload has already crossed the
 * bridge by this point — the cap exists to protect the model's context, not the transport.
 */
function applyOffset(data: Record<string, unknown>, offset: number): Record<string, unknown> {
    if (offset <= 0) return data;
    const primary = findPrimaryArray(data);
    if (!primary) return data;
    return withValueAtPath(data, primary.path, primary.items.slice(offset));
}

export function formatToolResult(
    response: McpResponse,
    options: FormatOptions = {},
): { content: ToolContent[] } {
    if (response.success) {
        let data = response.data as Record<string, unknown> | undefined;

        // If response contains an inline image, return it as MCP image content
        if (data?.image_base64) {
            const base64 = data.image_base64 as string;
            const metadata: Record<string, unknown> = {};
            if (data.width) metadata.width = data.width;
            if (data.height) metadata.height = data.height;
            if (data.source) metadata.source = data.source;
            if (data.camera) metadata.camera = data.camera;

            const content: ToolContent[] = [
                { type: "image", data: base64, mimeType: "image/png" },
            ];
            if (Object.keys(metadata).length > 0) {
                content.push({ type: "text", text: serialize(metadata) });
            }
            return { content };
        }

        if (data && options.sliceOffset) data = applyOffset(data, options.sliceOffset);

        return {
            content: [{
                type: "text",
                text: capPayload(data ?? { success: true }, options),
            }],
        };
    }

    const errorObj: Record<string, unknown> = {
        error: response.error ?? "Unknown error",
    };
    if (response.hint) errorObj.hint = response.hint;
    if (response.data != null) errorObj.data = response.data;

    // Failures are capped too: a tool that fails with a giant payload attached is still a tool
    // that can blow the context window.
    return {
        content: [{
            type: "text",
            text: capPayload(errorObj, options),
        }],
    };
}

/**
 * Parse a vector string or array into a number array.
 * Accepts: [1, 2, 3], "1,2,3", "[1, 2, 3]"
 */
export function parseVector(value: unknown): number[] | undefined {
    if (value == null) return undefined;
    if (Array.isArray(value)) return value.map(Number);
    if (typeof value === "string") {
        const cleaned = value.replace(/[\[\]]/g, "").trim();
        if (!cleaned) return undefined;
        return cleaned.split(",").map((s) => Number(s.trim()));
    }
    return undefined;
}

/**
 * Normalize a boolean value from various input formats.
 */
export function parseBool(value: unknown): boolean | undefined {
    if (value == null) return undefined;
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const lower = value.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes") return true;
        if (lower === "false" || lower === "0" || lower === "no") return false;
    }
    if (typeof value === "number") return value !== 0;
    return undefined;
}
