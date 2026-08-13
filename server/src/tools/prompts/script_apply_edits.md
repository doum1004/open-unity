Apply targeted text edits to an existing C# script, guarded by a SHA check.

Workflow — all three steps, in order:

1. `manage_script` with `action: "read"` (or `get_sha`) to get the current contents and its `sha`.
2. Build your edits from the text you just read, not from memory.
3. Call this tool with that `sha`.

The `sha` must match the file's current content hash. A mismatch means the file changed since you read it — the user edited it in the Editor, a formatter rewrote it on save, or an earlier edit of yours already landed. The edit is rejected rather than applied, so nothing is silently clobbered. Recover by re-reading the file and rebuilding the edit against the new content; do NOT retry with the same stale sha.

Each edit replaces `old_text` with `new_text`. `old_text` must match the file exactly, including indentation, and every occurrence is replaced — include enough surrounding context (3+ lines is a good default) to identify the location uniquely.

After writing, the file is imported and structurally validated; the result carries `validated`, `valid`, and `issues`. As with `create_script`, this is a structural check, not a compile — use `refresh_unity` then `read_console` for real compile errors.
