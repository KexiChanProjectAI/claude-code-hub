/**
 * Stored cost breakdown for a request.
 * Persisted as jsonb in messageRequest.costBreakdown.
 * All cost values are Decimal strings for precision.
 */
export interface StoredCostBreakdown {
  /** Base input cost (no multiplier) */
  input: string;
  /** Base output cost (no multiplier) */
  output: string;
  /**
   * Base cache creation cost aggregated across 5m + 1h TTLs (no multiplier).
   * Retained for backward compatibility; use cache_creation_5m / _1h for per-TTL display.
   */
  cache_creation: string;
  /** Base cache creation cost for 5-minute TTL only (no multiplier). Optional for historical rows. */
  cache_creation_5m?: string;
  /** Base cache creation cost for 1-hour TTL only (no multiplier). Optional for historical rows. */
  cache_creation_1h?: string;
  /** Base cache read cost (no multiplier) */
  cache_read: string;
  /** Sum of all base costs before multipliers */
  base_total: string;
  /** Provider cost multiplier applied */
  provider_multiplier: number;
  /** Provider group cost multiplier applied */
  group_multiplier: number;
  /** Final total cost after both multipliers */
  total: string;
}

/**
 * Billing record for a single hedge (provider racing) loser whose upstream
 * response was drained in the background and billed.
 *
 * Persisted as one element of the jsonb array `messageRequest.hedgeLosers`.
 * Each loser's `costUsd` is already accumulated into the row's grand-total
 * `costUsd`; this array only keeps the per-loser breakdown for display.
 * All cost values are Decimal strings for precision.
 */
export interface HedgeLoserBilling {
  /** Losing provider id */
  providerId: number;
  /** Losing provider name (snapshot, for display) */
  providerName: string;
  /** Hedge attempt sequence number (1 = initial provider) */
  attemptNumber: number;
  /** Billed cost (USD) for this loser, with multipliers applied */
  costUsd: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  /** 该落败尝试命中的长上下文档位阈值（未命中时缺省） */
  longContextThresholdTokens?: number;
  /** 档位是否因同会话此前命中 session 档位而沿用 */
  longContextSticky?: boolean;
  /** 命中的分时窗口在 time_based_pricing 中的下标 */
  timeBasedPricingIndex?: number;
  /** 命中的分时窗口标签 */
  timeBasedPricingLabel?: string | null;
  /** 匹配分时窗口所用的完成时刻（ISO 8601） */
  billedAt?: string;
}
