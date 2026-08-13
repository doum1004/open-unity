using System;
using System.IO;
using UnityEngine;

namespace UnityAITools.Editor.Services
{
    /// <summary>
    /// Thrown when a caller-supplied path resolves outside the Unity project root.
    /// </summary>
    /// <remarks>
    /// The message is surfaced to the AI agent as the tool's failure text, so it states the
    /// constraint rather than just reporting a rejection — an agent that only learns "denied"
    /// tends to retry the same path with a different tool.
    /// </remarks>
    public class ProjectPathEscapeException : Exception
    {
        public ProjectPathEscapeException(string suppliedPath)
            : base($"Path '{suppliedPath}' resolves outside the Unity project. " +
                   "Paths must be project-relative and stay inside the project folder " +
                   "(e.g. 'Assets/Scripts/Player.cs'). Absolute paths and '..' escapes are rejected.")
        {
        }
    }

    /// <summary>
    /// Containment check for every caller-supplied file path that reaches a
    /// <see cref="System.IO"/> call.
    ///
    /// Tool schemas describe paths as "relative to Assets", but a schema is a suggestion:
    /// the value arrives from a language model over the wire and nothing upstream enforces it.
    /// Without this guard, <c>Path.GetFullPath(Path.Combine(dataPath, "..", path))</c> happily
    /// resolves <c>../../../../Users/me/Documents/x</c> and the caller then reads, writes, or
    /// deletes there.
    ///
    /// Hardening notes, in the order the checks run:
    ///  - Rooted paths are rejected BEFORE resolution. <c>Path.Combine</c> discards everything
    ///    to its left when a later segment is rooted, so <c>Combine(root, "C:/Windows/x")</c>
    ///    returns <c>C:/Windows/x</c> — the escape would never even show up as a '..' traversal.
    ///  - The project root is resolved once through <see cref="Path.GetFullPath"/> so a symlinked
    ///    or junction-mounted project directory compares against its canonical form.
    ///  - Comparison is <see cref="StringComparison.OrdinalIgnoreCase"/>. NTFS and default APFS
    ///    are case-insensitive, and LLM tool calls routinely mis-case a path segment; a
    ///    case-sensitive check would reject paths the OS resolves without complaint.
    ///  - A directory separator is required after the root prefix, so a sibling directory whose
    ///    name merely starts with the root ('C:\Proj-backup' against 'C:\Proj') cannot pass.
    /// </summary>
    public static class ProjectPathGuard
    {
        /// <summary>
        /// Project root (the folder containing Assets/, Packages/, ProjectSettings/).
        /// </summary>
        public static string ProjectRoot => Path.GetFullPath(Path.Combine(Application.dataPath, ".."));

        /// <summary>
        /// Resolves <paramref name="relativePath"/> against the Unity project root and returns the
        /// absolute path, or throws <see cref="ProjectPathEscapeException"/> if it escapes.
        /// </summary>
        public static string ResolveInsideProject(string relativePath)
        {
            return ResolveInside(ProjectRoot, relativePath);
        }

        /// <summary>
        /// Root-agnostic core, exposed so it can be unit-tested against a temp directory without
        /// depending on <see cref="Application.dataPath"/>.
        /// </summary>
        public static string ResolveInside(string rootDirectory, string relativePath)
        {
            if (string.IsNullOrWhiteSpace(relativePath))
                throw new ProjectPathEscapeException(relativePath ?? "(null)");

            // Reject rooted input before Path.Combine can silently honor it (see class remarks).
            if (Path.IsPathRooted(relativePath))
                throw new ProjectPathEscapeException(relativePath);

            // A leading separator is "rooted" on POSIX but not always on Windows; reject either
            // spelling so the same payload is refused on every platform this package runs on.
            if (relativePath[0] == '/' || relativePath[0] == '\\')
                throw new ProjectPathEscapeException(relativePath);

            var root = Path.GetFullPath(rootDirectory);
            var resolved = Path.GetFullPath(Path.Combine(root, relativePath));

            if (!IsInside(root, resolved))
                throw new ProjectPathEscapeException(relativePath);

            return resolved;
        }

        /// <summary>
        /// True when <paramref name="candidate"/> is the root itself or sits beneath it.
        /// Both arguments must already be absolute and canonical.
        /// </summary>
        public static bool IsInside(string root, string candidate)
        {
            var normalizedRoot = TrimTrailingSeparator(root);
            var normalizedCandidate = TrimTrailingSeparator(candidate);

            if (normalizedCandidate.Equals(normalizedRoot, StringComparison.OrdinalIgnoreCase))
                return true;

            // The separator is part of the prefix so 'C:\Proj-backup' fails against 'C:\Proj'.
            // A volume root survives TrimTrailingSeparator with its separator intact ('C:\', '/'),
            // so only append one when it isn't already there — '//' would match nothing.
            var prefix = EndsWithSeparator(normalizedRoot)
                ? normalizedRoot
                : normalizedRoot + Path.DirectorySeparatorChar;
            return normalizedCandidate.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }

        private static bool EndsWithSeparator(string path)
        {
            if (path.Length == 0) return false;
            var last = path[path.Length - 1];
            return last == Path.DirectorySeparatorChar || last == Path.AltDirectorySeparatorChar;
        }

        private static string TrimTrailingSeparator(string path)
        {
            // A volume root ('C:\', '/') is all separator — trimming it away would turn the
            // prefix check into a match against the empty string, which every path satisfies.
            if (path.Length <= 1) return path;
            var trimmed = path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return trimmed.Length == 0 ? path : trimmed;
        }
    }
}
