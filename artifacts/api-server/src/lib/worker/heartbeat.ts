/**
 * Whether the background worker is getting through its rounds.
 *
 * Holding the lease is not proof of that: a job waiting on a reply that never
 * comes keeps its lease alive forever. Only a finished round counts here.
 */
export const JOB_DEADLINE_MS = 15 * 60_000;
const STALL_AFTER_MS = 5 * 60_000;

let lastRoundAt: number | null = null;

/** Called when the worker starts and after every completed round. */
export function markWorkerRound(at = Date.now()): void {
  lastRoundAt = at;
}

export function markWorkerStopped(): void {
  lastRoundAt = null;
}

export function workerStatus(now = Date.now()): "running" | "stalled" | "disabled" {
  if (lastRoundAt === null) return "disabled";
  return now - lastRoundAt > STALL_AFTER_MS ? "stalled" : "running";
}

/**
 * Ends the process when a job outlives its deadline.
 *
 * A promise that never settles cannot be cancelled, and starting the job again
 * beside it could run it twice. A restart drops the connection, and with it
 * the lock, and every job is written to resume after a crash at any point.
 */
export function startJobDeadline(
  onExpired: () => void,
  deadlineMs = JOB_DEADLINE_MS,
): () => void {
  const timer = setTimeout(onExpired, deadlineMs);
  return () => clearTimeout(timer);
}
