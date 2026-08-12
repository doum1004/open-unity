/**
 * wait-progress.ts — progress marks for the long waits that would otherwise be silent.
 *
 * A tool call can sit for a minute or more on something only the Editor can end: a domain reload,
 * a first compile of a large project, an asset reimport. Those waits emit nothing while they hang —
 * their success or failure telemetry only fires once they settle — so a slow session is
 * indistinguishable from a stuck one in the logs after the fact.
 *
 * Marking them at fixed elapsed points is what turns "the agent was slow" into "we waited five
 * minutes on a domain reload".
 */

/** Elapsed points at which a still-unresolved wait reports itself. */
export const WAIT_PROGRESS_MARKS_MS = [30_000, 120_000, 300_000] as const;

/**
 * Fires `onMark(elapsedMs)` at each mark until the returned disposer runs.
 *
 * Callers MUST dispose on every settle path — including the early returns — or a leaked timer
 * reports a wait that already ended. A `try`/`finally` around the wait loop is the reliable shape.
 */
export function armWaitProgress(
    onMark: (elapsedMs: number) => void,
    marks: readonly number[] = WAIT_PROGRESS_MARKS_MS,
): () => void {
    const timers = marks.map((elapsedMs) => setTimeout(() => onMark(elapsedMs), elapsedMs));
    return () => {
        for (const timer of timers) clearTimeout(timer);
    };
}
