import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanupControl = vi.hoisted(() => ({
  cleanupExpired: vi.fn(),
  getOldestExpiredLagSeconds: vi.fn(),
  withAdvisoryLock: vi.fn(),
}));

const loggerControl = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock("@/app/v1/_lib/proxy/replay/replay-store", () => ({
  REPLAY_CLEANUP_BATCH_SIZE: 100,
  getReplayStore: () => ({
    cleanupExpired: cleanupControl.cleanupExpired,
    getOldestExpiredLagSeconds: cleanupControl.getOldestExpiredLagSeconds,
  }),
}));

vi.mock("@/lib/migrate", () => ({
  withAdvisoryLock: cleanupControl.withAdvisoryLock,
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerControl.warn,
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

import { REPLAY_CLEANUP_MAX_DURATION_MS, runReplayCleanupTick } from "@/lib/replay-cleanup";

/** Date.now() returns `start` until `fullBatchesBeforeBudget` batches ran, then the budget end. */
function mockClockAfterBatches(fullBatchesBeforeBudget: number) {
  let batchesRun = 0;
  cleanupControl.cleanupExpired.mockImplementation(async () => {
    batchesRun += 1;
    return 100;
  });
  return vi
    .spyOn(Date, "now")
    .mockImplementation(() =>
      batchesRun >= fullBatchesBeforeBudget ? REPLAY_CLEANUP_MAX_DURATION_MS : 0
    );
}

describe("runReplayCleanupTick", () => {
  beforeEach(() => {
    cleanupControl.cleanupExpired.mockReset();
    cleanupControl.getOldestExpiredLagSeconds.mockReset().mockResolvedValue(null);
    cleanupControl.withAdvisoryLock.mockReset();
    cleanupControl.withAdvisoryLock.mockImplementation(
      async (_lockName: string, callback: () => Promise<unknown>) => ({
        ran: true,
        result: await callback(),
      })
    );
    loggerControl.warn.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses a 25 second budget per tick", () => {
    expect(REPLAY_CLEANUP_MAX_DURATION_MS).toBe(25_000);
  });

  it("stops after a partial batch without measuring lag", async () => {
    cleanupControl.cleanupExpired.mockResolvedValue(42);

    await expect(runReplayCleanupTick()).resolves.toMatchObject({
      status: "completed",
      batches: 1,
      deleted: 42,
      backlog: false,
      oldestExpiredLagSeconds: null,
    });
    expect(cleanupControl.cleanupExpired).toHaveBeenCalledTimes(1);
    expect(cleanupControl.getOldestExpiredLagSeconds).not.toHaveBeenCalled();
  });

  it("keeps deleting past five full batches under one advisory lock and one cutoff", async () => {
    cleanupControl.cleanupExpired
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(7);

    await expect(runReplayCleanupTick()).resolves.toMatchObject({
      status: "completed",
      batches: 8,
      deleted: 707,
      backlog: false,
    });

    expect(cleanupControl.withAdvisoryLock).toHaveBeenCalledTimes(1);
    expect(cleanupControl.withAdvisoryLock).toHaveBeenCalledWith(
      "claude-code-hub:replay-cleanup",
      expect.any(Function),
      { skipIfLocked: true }
    );
    const cutoffs = cleanupControl.cleanupExpired.mock.calls.map(([cutoff]) => cutoff);
    expect(cutoffs).toHaveLength(8);
    expect(cutoffs.every((cutoff) => cutoff === cutoffs[0])).toBe(true);
  });

  it("stops at the time budget on a full batch and reports the backlog lag", async () => {
    mockClockAfterBatches(12);
    cleanupControl.getOldestExpiredLagSeconds.mockResolvedValue(5400.5);

    const result = await runReplayCleanupTick();

    expect(result).toEqual({
      status: "completed",
      batches: 12,
      deleted: 1200,
      durationMs: REPLAY_CLEANUP_MAX_DURATION_MS,
      backlog: true,
      oldestExpiredLagSeconds: 5400.5,
    });
    const cutoff = cleanupControl.cleanupExpired.mock.calls[0]?.[0];
    expect(cleanupControl.getOldestExpiredLagSeconds).toHaveBeenCalledWith(cutoff);
  });

  it("always runs at least one batch even when the clock already passed the budget", async () => {
    cleanupControl.cleanupExpired.mockResolvedValue(100);
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(REPLAY_CLEANUP_MAX_DURATION_MS);

    await expect(runReplayCleanupTick()).resolves.toMatchObject({
      batches: 1,
      deleted: 100,
      backlog: true,
    });
  });

  it("still returns the deletions when the lag measurement fails", async () => {
    mockClockAfterBatches(2);
    cleanupControl.getOldestExpiredLagSeconds.mockRejectedValue(new Error("statement timeout"));

    await expect(runReplayCleanupTick()).resolves.toMatchObject({
      batches: 2,
      deleted: 200,
      backlog: true,
      oldestExpiredLagSeconds: null,
    });
    expect(loggerControl.warn).toHaveBeenCalledWith(
      { error: "statement timeout" },
      "[ReplayCleanup] Failed to measure the oldest expired row"
    );
  });

  it("skips database work when another process holds the advisory lock", async () => {
    cleanupControl.withAdvisoryLock.mockResolvedValue({ ran: false });

    await expect(runReplayCleanupTick()).resolves.toEqual({
      status: "skipped_locked",
      batches: 0,
      deleted: 0,
    });
    expect(cleanupControl.cleanupExpired).not.toHaveBeenCalled();
  });

  it("skips reentrant ticks in the same process", async () => {
    let releaseBatch: ((deleted: number) => void) | undefined;
    cleanupControl.cleanupExpired.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseBatch = resolve;
        })
    );

    const first = runReplayCleanupTick();
    await expect(runReplayCleanupTick()).resolves.toEqual({
      status: "skipped_running",
      batches: 0,
      deleted: 0,
    });

    releaseBatch?.(0);
    await expect(first).resolves.toMatchObject({ status: "completed", batches: 1, deleted: 0 });
  });

  it("releases the in-process guard after a failed tick", async () => {
    cleanupControl.cleanupExpired.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(runReplayCleanupTick()).rejects.toThrow("database unavailable");

    cleanupControl.cleanupExpired.mockResolvedValueOnce(0);
    await expect(runReplayCleanupTick()).resolves.toMatchObject({
      status: "completed",
      batches: 1,
      deleted: 0,
    });
  });
});
