import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanupControl = vi.hoisted(() => ({
  runReplayCleanupTick: vi.fn(),
}));

const loggerControl = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: loggerControl.info,
    warn: loggerControl.warn,
    error: loggerControl.error,
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock("@/lib/replay-cleanup", () => ({
  runReplayCleanupTick: cleanupControl.runReplayCleanupTick,
}));

import {
  REPLAY_CLEANUP_BACKLOG_FOLLOWUP_MS,
  REPLAY_CLEANUP_INTERVAL_MS,
  startReplayCleanupScheduler,
} from "@/instrumentation";

type SchedulerState = typeof globalThis & {
  __CCH_REPLAY_CLEANUP_STARTED__?: boolean;
  __CCH_REPLAY_CLEANUP_INTERVAL_ID__?: ReturnType<typeof setInterval>;
  __CCH_REPLAY_CLEANUP_FOLLOWUP_ID__?: ReturnType<typeof setTimeout> | null;
};

function backlogResult(oldestExpiredLagSeconds: number | null) {
  return {
    status: "completed",
    batches: 25,
    deleted: 25_000,
    durationMs: 25_400,
    backlog: true,
    oldestExpiredLagSeconds,
  };
}

describe("startReplayCleanupScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    loggerControl.info.mockReset();
    loggerControl.warn.mockReset();
    loggerControl.error.mockReset();
    cleanupControl.runReplayCleanupTick.mockReset().mockResolvedValue({
      status: "completed",
      batches: 1,
      deleted: 0,
    });
    const state = globalThis as SchedulerState;
    state.__CCH_REPLAY_CLEANUP_STARTED__ = false;
    state.__CCH_REPLAY_CLEANUP_INTERVAL_ID__ = undefined;
    state.__CCH_REPLAY_CLEANUP_FOLLOWUP_ID__ = null;
  });

  afterEach(() => {
    const state = globalThis as SchedulerState;
    if (state.__CCH_REPLAY_CLEANUP_INTERVAL_ID__) {
      clearInterval(state.__CCH_REPLAY_CLEANUP_INTERVAL_ID__);
    }
    if (state.__CCH_REPLAY_CLEANUP_FOLLOWUP_ID__) {
      clearTimeout(state.__CCH_REPLAY_CLEANUP_FOLLOWUP_ID__);
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("starts cleanup immediately and every minute regardless of Replay enablement", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    await startReplayCleanupScheduler();
    await vi.runOnlyPendingTimersAsync();

    expect(REPLAY_CLEANUP_INTERVAL_MS).toBe(60 * 1000);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), REPLAY_CLEANUP_INTERVAL_MS);
    expect(cleanupControl.runReplayCleanupTick).toHaveBeenCalledTimes(2);
  });

  it("runs the next tick soon after a tick that ended with a backlog", async () => {
    cleanupControl.runReplayCleanupTick
      .mockResolvedValueOnce(backlogResult(120))
      .mockResolvedValue({ status: "completed", batches: 1, deleted: 3, backlog: false });

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanupControl.runReplayCleanupTick).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REPLAY_CLEANUP_BACKLOG_FOLLOWUP_MS);
    expect(cleanupControl.runReplayCleanupTick).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(REPLAY_CLEANUP_BACKLOG_FOLLOWUP_MS);
    expect(cleanupControl.runReplayCleanupTick).toHaveBeenCalledTimes(2);
  });

  it("keeps a single follow-up pending when interval and follow-up ticks both report a backlog", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValue(backlogResult(30));

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);
    // The interval plus at most one follow-up timer, including when both fire at 60 s.
    for (let elapsed = 0; elapsed < REPLAY_CLEANUP_INTERVAL_MS + 10_000; elapsed += 1000) {
      expect(vi.getTimerCount()).toBeLessThanOrEqual(2);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(vi.getTimerCount()).toBe(2);
    expect(cleanupControl.runReplayCleanupTick.mock.calls.length).toBeGreaterThan(12);
  });

  it("warns when a tick ends with a backlog under one hour old", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValueOnce(backlogResult(1800.4));

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(loggerControl.warn).toHaveBeenCalledWith(
      { deleted: 25_000, batches: 25, durationMs: 25_400, oldestExpiredLagSeconds: 1800 },
      "[Instrumentation] Replay cleanup tick ended with a backlog"
    );
    expect(loggerControl.error).not.toHaveBeenCalled();
  });

  it("warns when the backlog lag could not be measured", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValueOnce(backlogResult(null));

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(loggerControl.warn).toHaveBeenCalledWith(
      expect.objectContaining({ oldestExpiredLagSeconds: null }),
      "[Instrumentation] Replay cleanup tick ended with a backlog"
    );
    expect(loggerControl.error).not.toHaveBeenCalled();
  });

  it("logs at error when the oldest expired row is more than one hour old", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValueOnce(backlogResult(3600.6));

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(loggerControl.error).toHaveBeenCalledWith(
      { deleted: 25_000, batches: 25, durationMs: 25_400, oldestExpiredLagSeconds: 3601 },
      "[Instrumentation] Replay cleanup is more than 1 hour behind"
    );
    expect(loggerControl.warn).not.toHaveBeenCalled();
  });

  it("logs nothing for skipped ticks", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValue({
      status: "skipped_locked",
      batches: 0,
      deleted: 0,
    });

    await startReplayCleanupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(loggerControl.warn).not.toHaveBeenCalled();
    expect(loggerControl.error).not.toHaveBeenCalled();
    expect(loggerControl.info).not.toHaveBeenCalledWith(
      expect.anything(),
      "[Instrumentation] Replay cleanup tick completed"
    );
  });

  it("logs the wrapped Postgres cause when a cleanup tick fails", async () => {
    const cause = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    cleanupControl.runReplayCleanupTick.mockRejectedValueOnce(new Error("Failed query", { cause }));

    await startReplayCleanupScheduler();
    await vi.runOnlyPendingTimersAsync();

    expect(loggerControl.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        error: "Failed query",
        errorName: "Error",
        errorCause: "canceling statement due to lock timeout",
        errorCauseName: "Error",
        errorCauseCode: "55P03",
      }),
      "[Instrumentation] Replay cleanup tick failed"
    );
  });

  it("logs batch and deletion progress when a cleanup tick removes rows", async () => {
    cleanupControl.runReplayCleanupTick.mockResolvedValue({
      status: "completed",
      batches: 2,
      deleted: 150,
      backlog: false,
    });

    await startReplayCleanupScheduler();
    await vi.runOnlyPendingTimersAsync();

    expect(loggerControl.info).toHaveBeenCalledWith(
      { status: "completed", batches: 2, deleted: 150, backlog: false },
      "[Instrumentation] Replay cleanup tick completed"
    );
  });
});
