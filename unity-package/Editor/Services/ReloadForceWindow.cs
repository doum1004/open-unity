using System;
using System.Threading;

namespace UnityAITools.Editor.Services
{
    /// <summary>
    /// A time-boxed window during which <see cref="BackgroundReloadForcer"/> is allowed to push a
    /// deferred domain reload through.
    ///
    /// Why this gate exists: forcing every background compile to reload immediately is what makes
    /// the MCP connection churn. A reload tears down the WebSocket, so the fewer of them happen —
    /// and the more predictable the ones that do — the more stable the session. Forcing is only
    /// genuinely wanted when an agent has asked for a refresh and something is waiting on the
    /// result; an unfocused Editor quietly deferring a reload the agent did not request is correct
    /// behavior, not a problem to fix.
    ///
    /// The window is opened by the `refresh_unity` handler and expires on its own, so a reload that
    /// never completes cannot leave forcing permanently enabled.
    ///
    /// Deliberately backed by a static rather than <c>SessionState</c>: it is read from a background
    /// thread (SessionState is main-thread only), and it is only needed for the compile that is
    /// already in flight. Losing it across the reload is correct — by then the reload has happened,
    /// which is what the window was open for.
    /// </summary>
    public static class ReloadForceWindow
    {
        /// <summary>
        /// How long a single `refresh_unity` keeps forcing enabled. Comfortably longer than a
        /// typical compile, short enough that a stalled one stops forcing on its own.
        /// </summary>
        public static readonly TimeSpan DefaultDuration = TimeSpan.FromSeconds(120);

        // Interlocked-accessed because the writer is the main thread (command handler) and the
        // reader is the forcer's background loop. `long` so it can be written atomically on 32-bit.
        private static long _openUntilTicks;

        /// <summary>Opens (or extends) the window. Called when an agent requests a refresh.</summary>
        public static void Open() => Open(DefaultDuration);

        public static void Open(TimeSpan duration)
        {
            var until = DateTime.UtcNow.Add(duration).Ticks;
            // Never shorten an existing window — two overlapping refreshes should leave forcing
            // enabled until the later one expires.
            long current;
            do
            {
                current = Interlocked.Read(ref _openUntilTicks);
                if (current >= until) return;
            }
            while (Interlocked.CompareExchange(ref _openUntilTicks, until, current) != current);
        }

        /// <summary>True while a requested refresh is still within its forcing window.</summary>
        public static bool IsOpen => DateTime.UtcNow.Ticks < Interlocked.Read(ref _openUntilTicks);

        /// <summary>Closes the window immediately. Used on disconnect and by tests.</summary>
        public static void Close() => Interlocked.Exchange(ref _openUntilTicks, 0);
    }
}
