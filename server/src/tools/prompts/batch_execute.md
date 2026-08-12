Execute multiple Unity commands in a single round-trip. Max 25 commands per batch.

Each bridge round-trip costs far more than the command itself, so batching related operations — creating twenty GameObjects, setting components across a hierarchy — is dramatically faster than issuing them one at a time.

Use `fail_fast: true` when later commands depend on earlier ones, so a failure stops the batch instead of running the rest against a state that never materialized. Leave it false for independent operations where you want every result.

`parallel` is a hint only; Unity may still execute sequentially, so never batch commands whose correctness depends on running concurrently.

The devlog guardrail inspects every command in the batch: if any one of them mutates the project, the whole batch is blocked until the session has read the devlog.

Results are capped at {{MAX_RESULT_LABEL}}. Batching 25 verbose commands can exceed that and truncate the per-command results — prefer smaller batches when you need to read every result carefully.
