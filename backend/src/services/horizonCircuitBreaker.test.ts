/**
 * Horizon Circuit Breaker Tests — Issue #313
 *
 * Covers:
 *  - HorizonCircuitBreaker state machine transitions
 *  - Cached data fallback when circuit is OPEN
 *  - withHorizonCircuitBreaker: live data, cache fallback, HORIZON_UNAVAILABLE
 *  - fromCache flag and cacheAgeMs reporting
 *  - Service recovery
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  HorizonCircuitBreaker,
  horizonBreaker,
  withHorizonCircuitBreaker,
  type HorizonCallResult,
} from "./horizonCircuitBreaker.js";

// ---------------------------------------------------------------------------
// HorizonCircuitBreaker state machine
// ---------------------------------------------------------------------------

describe("HorizonCircuitBreaker — state transitions", () => {
  let cb: HorizonCircuitBreaker;

  beforeEach(() => {
    cb = new HorizonCircuitBreaker({
      failureThreshold: 3,
      recoveryTimeMs: 60_000,
      successThreshold: 1,
    });
  });

  it("starts in CLOSED state", () => {
    expect(cb.getState()).toBe("CLOSED");
  });

  it("allows calls when CLOSED", () => {
    expect(cb.shouldAllow()).toBe(true);
  });

  it("remains CLOSED with fewer failures than threshold", () => {
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED");
  });

  it("opens after failureThreshold consecutive failures", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
  });

  it("blocks calls when OPEN", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.shouldAllow()).toBe(false);
  });

  it("transitions OPEN → HALF_OPEN after recoveryTimeMs", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(60_001);
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.shouldAllow()).toBe(true);
    vi.useRealTimers();
  });

  it("closes after successThreshold successes in HALF_OPEN", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    vi.advanceTimersByTime(60_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    // successThreshold=1 so one success closes
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
    vi.useRealTimers();
  });

  it("re-opens on failure in HALF_OPEN state", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    vi.advanceTimersByTime(60_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    vi.useRealTimers();
  });

  it("reset() returns to CLOSED without clearing cache", () => {
    const data = { total_assets: 1000 };
    cb.recordSuccess(data);
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    cb.reset();
    expect(cb.getState()).toBe("CLOSED");
    expect(cb.getCachedData()).toEqual(data); // cache preserved
  });

  it("clearCache() removes cached data", () => {
    cb.recordSuccess({ total_assets: 999 });
    expect(cb.getCachedData()).not.toBeNull();
    cb.clearCache();
    expect(cb.getCachedData()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Cache methods
// ---------------------------------------------------------------------------

describe("HorizonCircuitBreaker — cache methods", () => {
  let cb: HorizonCircuitBreaker;

  beforeEach(() => {
    cb = new HorizonCircuitBreaker({ cacheMaxAgeMs: 5_000 });
  });

  it("getCachedData returns null before any success", () => {
    expect(cb.getCachedData()).toBeNull();
  });

  it("getCachedData returns stored data after recordSuccess", () => {
    const stats = { total_assets: 500, apy: 0.07 };
    cb.recordSuccess(stats);
    expect(cb.getCachedData()).toEqual(stats);
  });

  it("getCachedData returns null when cache has expired", () => {
    vi.useFakeTimers();
    cb.recordSuccess({ total_assets: 500 });
    vi.advanceTimersByTime(5_001);
    expect(cb.getCachedData()).toBeNull();
    vi.useRealTimers();
  });

  it("getCachedAge returns null when no cache", () => {
    expect(cb.getCachedAge()).toBeNull();
  });

  it("getCachedAge returns positive age after storing cache", () => {
    vi.useFakeTimers();
    cb.recordSuccess({ total_assets: 500 });
    vi.advanceTimersByTime(2_000);
    const age = cb.getCachedAge();
    expect(age).toBeGreaterThanOrEqual(2_000);
    vi.useRealTimers();
  });

  it("recordSuccess with no data argument does not overwrite existing cache", () => {
    const original = { total_assets: 100 };
    cb.recordSuccess(original);
    cb.recordSuccess(); // no data
    expect(cb.getCachedData()).toEqual(original);
  });
});

// ---------------------------------------------------------------------------
// withHorizonCircuitBreaker
// ---------------------------------------------------------------------------

describe("withHorizonCircuitBreaker", () => {
  let cb: HorizonCircuitBreaker;

  beforeEach(() => {
    cb = new HorizonCircuitBreaker({ failureThreshold: 2 });
  });

  it("returns live data with fromCache=false when circuit is CLOSED", async () => {
    const liveData = { total_assets: 1000 };
    const fn = vi.fn().mockResolvedValue(liveData);
    const result = await withHorizonCircuitBreaker(fn, cb);
    expect(result.data).toEqual(liveData);
    expect(result.fromCache).toBe(false);
    expect(result.cacheAgeMs).toBeNull();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("stores live data in cache on success", async () => {
    const liveData = { total_assets: 777 };
    const fn = vi.fn().mockResolvedValue(liveData);
    await withHorizonCircuitBreaker(fn, cb);
    expect(cb.getCachedData()).toEqual(liveData);
  });

  it("falls back to cache when fn fails (circuit still CLOSED)", async () => {
    const cachedData = { total_assets: 500 };
    cb.recordSuccess(cachedData); // seed cache

    const fn = vi.fn().mockRejectedValue(new Error("horizon timeout"));
    const result = await withHorizonCircuitBreaker(fn, cb);

    expect(result.fromCache).toBe(true);
    expect(result.data).toEqual(cachedData);
    expect(result.cacheAgeMs).not.toBeNull();
  });

  it("opens circuit and serves cache when failures reach threshold", async () => {
    cb.recordSuccess({ total_assets: 300 }); // seed cache

    const fn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    // Two failures to open
    await withHorizonCircuitBreaker(fn, cb).catch(() => {});
    await withHorizonCircuitBreaker(fn, cb).catch(() => {});
    expect(cb.getState()).toBe("OPEN");

    // Circuit OPEN — should serve cache without calling fn
    const fn2 = vi.fn().mockResolvedValue({ total_assets: 999 });
    const result = await withHorizonCircuitBreaker(fn2, cb);

    expect(result.fromCache).toBe(true);
    expect(fn2).not.toHaveBeenCalled();
  });

  it("throws HORIZON_UNAVAILABLE when circuit OPEN and no cache", async () => {
    // Open circuit
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    const fn = vi.fn().mockResolvedValue({});
    await expect(withHorizonCircuitBreaker(fn, cb)).rejects.toThrow(
      "HORIZON_UNAVAILABLE",
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it("HORIZON_UNAVAILABLE error has code property", async () => {
    cb.recordFailure();
    cb.recordFailure();

    const fn = vi.fn();
    try {
      await withHorizonCircuitBreaker(fn, cb);
    } catch (err) {
      expect((err as Error & { code: string }).code).toBe("HORIZON_UNAVAILABLE");
    }
  });

  it("recovers: HALF_OPEN allows probe and closes on success", async () => {
    vi.useFakeTimers();
    const cachedData = { total_assets: 400 };
    cb.recordSuccess(cachedData);

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(60_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    const freshData = { total_assets: 600 };
    const fn = vi.fn().mockResolvedValue(freshData);
    const result = await withHorizonCircuitBreaker(fn, cb);

    expect(result.fromCache).toBe(false);
    expect(result.data).toEqual(freshData);
    expect(cb.getState()).toBe("CLOSED");
    vi.useRealTimers();
  });

  it("uses the module-level singleton by default", async () => {
    horizonBreaker.reset();
    horizonBreaker.clearCache();
    const fn = vi.fn().mockResolvedValue({ total_assets: 0 });
    const result = await withHorizonCircuitBreaker(fn);
    expect(result.fromCache).toBe(false);
    horizonBreaker.reset();
    horizonBreaker.clearCache();
  });
});

// ---------------------------------------------------------------------------
// Service recovery scenarios
// ---------------------------------------------------------------------------

describe("HorizonCircuitBreaker — service recovery", () => {
  it("full cycle: healthy → failing → open → half-open → closed", () => {
    vi.useFakeTimers();
    const cb = new HorizonCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 1_000,
      successThreshold: 1,
    });

    // Healthy
    cb.recordSuccess({ apy: 0.08 });
    expect(cb.getState()).toBe("CLOSED");

    // Failing
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    // Cache still available
    expect(cb.getCachedData()).not.toBeNull();

    // Recovery window
    vi.advanceTimersByTime(1_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    // Probe succeeds
    cb.recordSuccess({ apy: 0.09 });
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });

  it("application handles rapid Horizon flapping", () => {
    vi.useFakeTimers();
    const cb = new HorizonCircuitBreaker({
      failureThreshold: 1,
      recoveryTimeMs: 500,
      successThreshold: 1,
    });

    for (let i = 0; i < 3; i++) {
      cb.recordFailure();
      expect(cb.getState()).toBe("OPEN");
      vi.advanceTimersByTime(501);
      expect(cb.getState()).toBe("HALF_OPEN");
      cb.recordSuccess();
      expect(cb.getState()).toBe("CLOSED");
    }

    vi.useRealTimers();
  });
});
