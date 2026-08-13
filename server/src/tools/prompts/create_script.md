Create a new C# script file in the Unity project.

The path must be project-relative and stay inside the project folder (e.g. `Assets/Scripts/Player.cs`). Absolute paths and `..` escapes are rejected.

Fails if the file already exists unless `overwrite` is true. Prefer `script_apply_edits` over `overwrite` when changing an existing script — it verifies you are editing the content you last read, and `overwrite` does not.

After writing, the file is imported into the AssetDatabase and the contents are structurally validated. The result carries `validated`, `valid`, and `issues`; read them before moving on rather than calling `validate_script` separately. Note this is a structural check (brace balance, declarations present), NOT a compile — real compile errors only appear once Unity recompiles, so call `refresh_unity` and then `read_console` when you need certainty.

Creating a script triggers a domain reload on the next refresh, which briefly drops the Editor connection. That is expected; commands issued during it may report a disconnect and should be re-checked rather than assumed failed.
