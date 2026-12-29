import { afterEach, describe, expect, it, vi } from "vitest";
import { markWorkerRound, markWorkerStopped, startJobDeadline, workerStatus } from "./heartbeat";

afterEach(() => {
  markWorkerStopped();
  vi.useRealTimers();
});

describe("worker heartbeat", () => {
  it("reports a worker that stopped finishing rounds, however long it holds its lease", () => {
    expect(workerStatus()).toBe("disabled");
    markWorkerRound(0);
    expect(workerStatus(60_000)).toBe("running");
    expect(workerStatus(5 * 60_000 + 1)).toBe("stalled");
    markWorkerRound(6 * 60_000);
    expect(workerStatus(6 * 60_000 + 1)).toBe("running");
  });

  it("fires only for a job that outlives its deadline", () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const clear = startJobDeadline(expired, 1_000);
    vi.advanceTimersByTime(999);
    clear();
    vi.advanceTimersByTime(5_000);
    expect(expired).not.toHaveBeenCalled();
    startJobDeadline(expired, 1_000);
    vi.advanceTimersByTime(1_000);
    expect(expired).toHaveBeenCalledOnce();
  });
});
