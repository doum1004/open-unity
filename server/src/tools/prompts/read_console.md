Read Unity console logs, warnings, and errors.

Defaults to errors and warnings only. Set `types` to include `log` when you need the full stream, but expect it to be noisy in Play Mode.

Use `include_stacktrace: true` when diagnosing a specific failure and `false` when scanning for what went wrong — stack traces dominate the payload and crowd out the messages themselves.

Results are capped at {{MAX_RESULT_LABEL}}. When a result is truncated it carries a `_truncated` object with `shown`, `total`, and `next_offset`; pass that value back as `offset` to page through the rest. If you find yourself paging through hundreds of entries, filter with `types` or a smaller `count` instead — the answer is rarely on page nine.

This does not trigger compilation. After editing a script, call `refresh_unity` first, otherwise you will read console state from before your change.
