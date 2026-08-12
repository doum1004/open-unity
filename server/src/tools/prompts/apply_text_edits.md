Apply text edits to any text file in the Unity project — `.asmdef`, `.json`, `.shader`, `.uss`, `.uxml`, and so on, not just C# scripts.

Identical contract to `script_apply_edits`: get the current `sha` first (via `get_sha`), build edits from the text you actually read, and pass that `sha`. A mismatch rejects the edit rather than overwriting changes made since your last read.

On a mismatch, re-read the file, rebuild the edit against the new content, and call again with the fresh `sha`. Retrying with the same stale `sha` will fail identically every time.

The path must be project-relative and stay inside the project folder. Absolute paths and `..` escapes are rejected.

Use `script_apply_edits` for `.cs` files — same mechanism, but its description covers the compile-and-verify loop that scripts need.
