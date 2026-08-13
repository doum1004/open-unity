using System;
using System.Reflection;
using UnityEditor;

namespace UnityAITools.Editor.Services
{
    /// <summary>
    /// Reports whether the Editor is actually able to run tool commands, and why not when it is not.
    ///
    /// The distinction this exists to draw is between two states that look identical to the MCP
    /// server — both just stop answering — but need opposite responses from the agent:
    ///
    ///   - **Compiling.** Transient. Waiting is the correct action; it clears on its own.
    ///   - **Safe Mode.** Terminal until a human intervenes. The project has C# compile errors, so
    ///     this package never loads, no command can be serviced, and retrying is guaranteed to
    ///     fail the same way forever. An agent told only "timed out" will retry it indefinitely.
    ///
    /// Every probe is defensive: a reflection or API failure reports "not in that state" rather
    /// than throwing, because a broken probe must never be the reason a working Editor looks dead.
    /// </summary>
    public static class EditorStateProbe
    {
        /// <summary>
        /// True when the Editor is in Safe Mode, or when the last script compilation failed —
        /// which is the condition that puts it there on the next load.
        ///
        /// `EditorApplication.isInSafeMode` exists from Unity 2020.2, comfortably below this
        /// package's 2021.3 floor, but it is read reflectively anyway: the cost is one cached
        /// lookup, and a package that hard-references a property some future Editor renames
        /// fails to compile rather than degrading.
        /// </summary>
        public static bool IsInSafeMode
        {
            get
            {
                try
                {
                    if (ReadIsInSafeMode()) return true;
                    // Compilation having failed is the cause of Safe Mode, and it is observable
                    // even in sessions that did not enter it (e.g. the errors appeared after boot).
                    // Either way, C# is broken and Editor tools cannot be trusted to run.
                    return EditorUtility.scriptCompilationFailed;
                }
                catch
                {
                    return false;
                }
            }
        }

        /// <summary>
        /// Number of error entries currently in the Editor Console, or -1 when the count cannot
        /// be read. -1 rather than 0 so callers can tell "no errors" from "could not tell".
        /// </summary>
        public static int CompileErrorCount
        {
            get
            {
                try
                {
                    var counts = GetCountsByType();
                    return counts?.errors ?? -1;
                }
                catch
                {
                    return -1;
                }
            }
        }

        /// <summary>
        /// True when the Editor can service tool commands right now.
        ///
        /// Deliberately stricter than the `!EditorApplication.isCompiling` this replaced: that
        /// reported *ready* for a project in Safe Mode, which is exactly backwards — a Safe Mode
        /// project is the one state that will never become ready on its own.
        /// </summary>
        public static bool ReadyForTools => !EditorApplication.isCompiling && !IsInSafeMode;

        // ------------------------------------------------------------------
        // Reflection plumbing
        // ------------------------------------------------------------------

        private static bool _triedSafeModeInit;
        private static PropertyInfo _isInSafeModeProperty;

        private static bool ReadIsInSafeMode()
        {
            if (!_triedSafeModeInit)
            {
                _triedSafeModeInit = true;
                try
                {
                    _isInSafeModeProperty = typeof(EditorApplication).GetProperty(
                        "isInSafeMode",
                        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
                }
                catch
                {
                    _isInSafeModeProperty = null;
                }
            }

            if (_isInSafeModeProperty == null) return false;
            return _isInSafeModeProperty.GetValue(null) is bool value && value;
        }

        private static bool _triedCountsInit;
        private static MethodInfo _getCountsByType;

        /// <summary>
        /// Reads `LogEntries.GetCountsByType(out errors, out warnings, out logs)`, the same
        /// internal API <see cref="EditorConsoleReader"/> reflects into for entry text.
        /// </summary>
        private static (int errors, int warnings, int logs)? GetCountsByType()
        {
            if (!_triedCountsInit)
            {
                _triedCountsInit = true;
                var logEntriesType =
                    Type.GetType("UnityEditor.LogEntries, UnityEditor") ??
                    Type.GetType("UnityEditorInternal.LogEntries, UnityEditor");
                _getCountsByType = logEntriesType?.GetMethod(
                    "GetCountsByType",
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            }

            if (_getCountsByType == null) return null;

            var args = new object[] { 0, 0, 0 };
            _getCountsByType.Invoke(null, args);
            return ((int)args[0], (int)args[1], (int)args[2]);
        }
    }
}
