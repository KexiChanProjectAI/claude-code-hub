import "server-only";

import { getReplayStore, REPLAY_CLEANUP_BATCH_SIZE } from "@/app/v1/_lib/proxy/replay/replay-store";
import { logger } from "@/lib/logger";
import { withAdvisoryLock } from "@/lib/migrate";

const REPLAY_CLEANUP_LOCK_NAME = "claude-code-hub:replay-cleanup";

/**
 * Time budget for one tick. The loop keeps deleting while batches come back full and stops
 * before starting a batch once the budget is spent, so throughput follows the write rate
 * instead of a fixed batch count.
 */
export const REPLAY_CLEANUP_MAX_DURATION_MS = 25_000;

export type ReplayCleanupCompletedResult = {
  status: "completed";
  batches: number;
  deleted: number;
  durationMs: number;
  /** True when the tick stopped on a full batch: expired rows are probably still left. */
  backlog: boolean;
  /**
   * Seconds since the oldest expired row left after the tick passed its expires_at.
   * Only measured when `backlog` is true; null when not measured or nothing is left.
   */
  oldestExpiredLagSeconds: number | null;
};

export type ReplayCleanupTickResult =
  | ReplayCleanupCompletedResult
  | { status: "skipped_locked"; batches: 0; deleted: 0 }
  | { status: "skipped_running"; batches: 0; deleted: 0 };

let running = false;

async function measureOldestExpiredLag(cutoff: Date): Promise<number | null> {
  try {
    return await getReplayStore().getOldestExpiredLagSeconds(cutoff);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "[ReplayCleanup] Failed to measure the oldest expired row"
    );
    return null;
  }
}

export async function runReplayCleanupTick(): Promise<ReplayCleanupTickResult> {
  if (running) {
    return { status: "skipped_running", batches: 0, deleted: 0 };
  }

  running = true;
  try {
    const locked = await withAdvisoryLock(
      REPLAY_CLEANUP_LOCK_NAME,
      async (): Promise<ReplayCleanupCompletedResult> => {
        const cutoff = new Date();
        const startedAt = Date.now();
        let batches = 0;
        let deleted = 0;
        let backlog = false;

        while (true) {
          if (batches > 0 && Date.now() - startedAt >= REPLAY_CLEANUP_MAX_DURATION_MS) {
            backlog = true;
            break;
          }
          const batchDeleted = await getReplayStore().cleanupExpired(cutoff);
          batches += 1;
          deleted += batchDeleted;
          if (batchDeleted < REPLAY_CLEANUP_BATCH_SIZE) {
            break;
          }
        }

        const oldestExpiredLagSeconds = backlog ? await measureOldestExpiredLag(cutoff) : null;

        return {
          status: "completed",
          batches,
          deleted,
          durationMs: Date.now() - startedAt,
          backlog,
          oldestExpiredLagSeconds,
        };
      },
      { skipIfLocked: true }
    );

    return locked.ran && locked.result
      ? locked.result
      : { status: "skipped_locked", batches: 0, deleted: 0 };
  } finally {
    running = false;
  }
}
