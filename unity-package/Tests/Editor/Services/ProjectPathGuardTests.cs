using System.IO;
using NUnit.Framework;
using UnityAITools.Editor.Services;

namespace UnityAITools.Editor.Tests.Services
{
    /// <summary>
    /// Containment tests for <see cref="ProjectPathGuard"/>.
    ///
    /// These run against a synthetic root rather than the real project so the assertions
    /// hold regardless of where the package is checked out, and so the escape cases don't
    /// depend on what happens to exist above the project folder.
    /// </summary>
    [TestFixture]
    public class ProjectPathGuardTests
    {
        // Path.GetFullPath normalizes separators per platform, so build the root the same way
        // the guard will rather than hardcoding a Windows or POSIX spelling.
        private static string Root => Path.GetFullPath(Path.Combine(Path.GetTempPath(), "UnityAIToolsGuardRoot"));

        [Test]
        public void Resolve_AcceptsNestedProjectPath()
        {
            var resolved = ProjectPathGuard.ResolveInside(Root, "Assets/Scripts/Player.cs");
            Assert.IsTrue(ProjectPathGuard.IsInside(Root, resolved));
            StringAssert.EndsWith("Player.cs", resolved);
        }

        [Test]
        public void Resolve_AcceptsAssetsRootItself()
        {
            var resolved = ProjectPathGuard.ResolveInside(Root, "Assets");
            Assert.IsTrue(ProjectPathGuard.IsInside(Root, resolved));
        }

        [Test]
        public void Resolve_AcceptsBackslashSeparators()
        {
            // Agents emit Windows-style separators routinely; they are not an escape.
            Assert.DoesNotThrow(() => ProjectPathGuard.ResolveInside(Root, @"Assets\Scripts\Player.cs"));
        }

        [Test]
        public void Resolve_AcceptsInternalDotDot_ThatStaysInside()
        {
            // 'Assets/Scripts/../Editor/Foo.cs' never leaves the root, so it is legitimate.
            var resolved = ProjectPathGuard.ResolveInside(Root, "Assets/Scripts/../Editor/Foo.cs");
            Assert.IsTrue(ProjectPathGuard.IsInside(Root, resolved));
            StringAssert.DoesNotContain("Scripts", resolved);
        }

        [Test]
        public void Resolve_RejectsDotDotEscape()
        {
            Assert.Throws<ProjectPathEscapeException>(
                () => ProjectPathGuard.ResolveInside(Root, "../../../outside.txt"));
        }

        [Test]
        public void Resolve_RejectsDotDotEscape_BuriedMidPath()
        {
            Assert.Throws<ProjectPathEscapeException>(
                () => ProjectPathGuard.ResolveInside(Root, "Assets/Scripts/../../../../outside.txt"));
        }

        [Test]
        public void Resolve_RejectsAbsolutePath()
        {
            // Path.Combine discards the root when a later segment is rooted, so this must be
            // caught before resolution rather than by the containment check afterwards.
            var absolute = Path.Combine(Path.GetTempPath(), "elsewhere.txt");
            Assert.Throws<ProjectPathEscapeException>(
                () => ProjectPathGuard.ResolveInside(Root, absolute));
        }

        [Test]
        public void Resolve_RejectsLeadingSeparator()
        {
            Assert.Throws<ProjectPathEscapeException>(
                () => ProjectPathGuard.ResolveInside(Root, "/etc/passwd"));
            Assert.Throws<ProjectPathEscapeException>(
                () => ProjectPathGuard.ResolveInside(Root, @"\Windows\System32\drivers\etc\hosts"));
        }

        [Test]
        public void Resolve_RejectsNullAndEmpty()
        {
            Assert.Throws<ProjectPathEscapeException>(() => ProjectPathGuard.ResolveInside(Root, null));
            Assert.Throws<ProjectPathEscapeException>(() => ProjectPathGuard.ResolveInside(Root, ""));
            Assert.Throws<ProjectPathEscapeException>(() => ProjectPathGuard.ResolveInside(Root, "   "));
        }

        [Test]
        public void IsInside_RejectsSiblingWithSharedPrefix()
        {
            // The whole reason the prefix check appends a separator: 'MyProj-backup' is a
            // different directory that a naive StartsWith against 'MyProj' would accept.
            var root = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "MyProj"));
            var sibling = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "MyProj-backup", "secret.txt"));
            Assert.IsFalse(ProjectPathGuard.IsInside(root, sibling));
        }

        [Test]
        public void IsInside_AcceptsRootItself()
        {
            Assert.IsTrue(ProjectPathGuard.IsInside(Root, Root));
        }

        [Test]
        public void IsInside_IsCaseInsensitive()
        {
            // NTFS and default APFS resolve these to the same file; rejecting a mis-cased path
            // would fail a call the OS would have honored.
            var lower = Path.Combine(Root.ToLowerInvariant(), "assets", "x.cs");
            Assert.IsTrue(ProjectPathGuard.IsInside(Root.ToUpperInvariant(), lower));
        }

        [Test]
        public void IsInside_ToleratesTrailingSeparatorOnRoot()
        {
            var rootWithSlash = Root + Path.DirectorySeparatorChar;
            var inside = Path.Combine(Root, "Assets", "x.cs");
            Assert.IsTrue(ProjectPathGuard.IsInside(rootWithSlash, inside));
        }
    }
}
