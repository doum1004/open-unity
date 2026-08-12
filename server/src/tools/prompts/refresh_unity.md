Refresh the Unity asset database and trigger script compilation. Call this after creating or editing C# scripts, before reading the console for compile results.

Play Mode is exited first automatically, which avoids the teardown errors that domain reload produces when runtime objects are destroyed mid-play.

With `wait_for_ready: true` (the default) the call blocks until Unity finishes compiling, including surviving the WebSocket disconnect that domain reload causes. It returns `ready: true` once the Editor reports it is no longer compiling, or `ready: false` with a warning after 90 seconds.

`ready: false` does not mean the compile failed — it means it had not finished in time. Call `read_console` to see what actually happened rather than assuming either outcome.

If the project has compile errors, Unity may boot into Safe Mode, where this package cannot load and no Editor tool can run. Tools then fail fast with a Safe Mode message. That state is not resolvable by retrying: the compile errors have to be fixed and the user has to exit Safe Mode.
