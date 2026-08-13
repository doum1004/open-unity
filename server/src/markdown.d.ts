/**
 * Ambient declaration for Markdown imported as text.
 *
 * Bun's bundler resolves `import x from "./x.md" with { type: "text" }` to the file's contents,
 * but TypeScript has no built-in knowledge of the `text` import attribute, so it needs to be
 * told the module's shape. Without this, every prompt import is a TS2307 error even though the
 * code runs correctly in both `bun run` and `bun build --compile`.
 */
declare module "*.md" {
    const content: string;
    export default content;
}
