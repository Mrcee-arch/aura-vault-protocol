/**
 * Horizon Circuit Breaker — Issue #313
 *
 * Implements a three-state circuit breaker with integrated cached-data fallback
 * for the Stellar Horizon API. When the circuit is OPEN, stale cached data is
 * served instead of returning an error, giving clients a graceful degradation
 * experience.
 *
 * States:
 *   CLOSED    — normal; all Horizon calls go through
 *   OPEN      — Horizon is failing; serve cached data when available
 *   HALF_OPEN — recovery probe; one call allowed to test if Horizon is back
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface HorizonCircuitBreakerOptions {
  /** Consecutive failures required to open the circuit (default: 3) */
  failureThreshold?: number;
  /** Milliseconds to wait in OPEN before transitioning to HALF_OPEN (default: 60_000) */
  recoveryTimeMs?: number;
  /** Consecutive successes in HALF_OPEN required to close the circuit (default: 1) */
  successThreshold?: number;
  /** Maximum age (ms) of cached data to serve when circuit is OPEN (default: 300_000 = 5 min) */
  cacheMaxAgeMs?: number;
}

export class HorizonCircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private cachedData: unknown = null;
  private cachedAt: number | null = null;

  readonly failureThreshold: number;
  readonly recoveryTimeMs: number;
  readonly successThreshold: number;
  readonly cacheMaxAgeMs: number;

  constructor(options: HorizonCircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.recoveryTimeMs = options.recoveryTimeMs ?? 60_000;
    this.successThreshold = options.successThreshold ?? 1;
    this.cacheMaxAgeMs = options.cacheMaxAgeMs ?? 300_000;
  }

  getState(): CircuitState {
    if (
      this.state === "OPEN" &&
      Date.now() - this.lastFailureTime >= this.recoveryTimeMs
    ) {
      this.state = "HALF_OPEN";
      this.successCount = 0;
    }
    return this.state;
  }

  shouldAllow(): boolean {
    const state = this.getState();
    return state !== "OPEN";
  }

  /** Record a successful Horizon call; stores response as cached fallback. */
  recordSuccess(data?: unknown): void {
    const state = this.getState();
    if (data !== undefined) {
      this.cachedData = data;
      this.cachedAt = Date.now();
    }
    if (state === "HALF_OPEN") {
      this.successCount += 1;
      if (this.successCount >= this.successThreshold) {
        this.state = "CLOSED";
        this.failureCount = 0;
        this.successCount = 0;
      }
    } else if (state === "CLOSED") {
      this.failureCount = 0;
    }
  }

  /** Record a failed Horizon call. */
  recordFailure(): void {
    this.lastFailureTime = Date.now();
    const state = this.getState();

    if (state === "HALF_OPEN") {
      this.state = "OPEN";
      this.successCount = 0;
      return;
    }

    if (state === "CLOSED") {
      this.failureCount += 1;
      if (this.failureCount >= this.failureThreshold) {
        this.state = "OPEN";
      }
    }
  }

  /** Returns the last successfully-cached data, or null if no cache or cache expired. */
  getCachedData<T>(): T | null {
    if (this.cachedData === null || this.cachedAt === null) return null;
    if (Date.now() - this.cachedAt > this.cacheMaxAgeMs) return null;
    return this.cachedData as T;
  }

  /** Returns the age of the cached data in milliseconds, or null if no cache. */
  getCachedAge(): number | null {
    if (this.cachedAt === null) return null;
    return Date.now() - this.cachedAt;
  }

  /** Reset circuit breaker to initial state (CLOSED), preserving cache. */
  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }

  /** Clear cached data. */
  clearCache(): void {
    this.cachedData = null;
    this.cachedAt = null;
  }
}

/** Module-level singleton used across Horizon-calling services. */
export const horizonBreaker = new HorizonCircuitBreaker();

export interface HorizonCallResult<T> {
  /** The response data */
  data: T;
  /** True when data was served from the internal cache (Horizon was unavailable) */
  fromCache: boolean;
  /** Age of the data in ms (null for fresh live data) */
  cacheAgeMs: number | null;
}

/**
 * Execute a Horizon API call with circuit breaker protection and cache fallback.
 *
 * Behaviour:
 *  - CLOSED / HALF_OPEN: calls fn(), on success stores in cache; on failure records and falls through to cache
 *  - OPEN: skips fn(), returns cached data if available, throws HORIZON_UNAVAILABLE if no cache
 *
 * @throws Error with message 'HORIZON_UNAVAILABLE' when circuit is OPEN and no cache is available
 */
export async function withHorizonCircuitBreaker<T>(
  fn: () => Promise<T>,
  breaker: HorizonCircuitBreaker = horizonBreaker,
): Promise<HorizonCallResult<T>> {
  // When circuit is OPEN, skip the call and try cached data
  if (!breaker.shouldAllow()) {
    const cached = breaker.getCachedData<T>();
    if (cached !== null) {
      return {
        data: cached,
        fromCache: true,
        cacheAgeMs: breaker.getCachedAge(),
      };
    }
    const err = new Error("HORIZON_UNAVAILABLE");
    (err as Error & { code: string }).code = "HORIZON_UNAVAILABLE";
    throw err;
  }

  // CLOSED or HALF_OPEN — attempt the live call
  try {
    const data = await fn();
    breaker.recordSuccess(data);
    return { data, fromCache: false, cacheAgeMs: null };
  } catch (err) {
    breaker.recordFailure();

    // Try cached fallback after recording the failure
    const cached = breaker.getCachedData<T>();
    if (cached !== null) {
      return {
        data: cached,
        fromCache: true,
        cacheAgeMs: breaker.getCachedAge(),
      };
    }

    throw err; // No cache — propagate original error
  }
}
