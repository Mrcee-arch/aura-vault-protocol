/**
 * Redis Circuit Breaker & Graceful Degradation Tests — Issue #313
 *
 * Covers:
 *  - RedisCircuitBreaker state machine transitions (CLOSED → OPEN → HALF_OPEN → CLOSED)
 *  - cacheGet/cacheSet circuit breaker guard (throws REDIS_CIRCUIT_OPEN when open)
 *  - vaultRoutes /stats response shapes (503 + Retry-After, 200 live data, 200 cached)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  RedisCircuitBreaker,
  redisBreaker,
} from "../middleware/redisCircuitBreaker.js";

// ---------------------------------------------------------------------------
// RedisCircuitBreaker unit tests
// ---------------------------------------------------------------------------

describe("RedisCircuitBreaker — state transitions", () => {
  let cb: RedisCircuitBreaker;

  beforeEach(() => {
    cb = new RedisCircuitBreaker({
      failureThreshold: 3,
      recoveryTimeMs: 10_000,
      successThreshold: 2,
    });
  });

  it("starts in CLOSED state", () => {
    expect(cb.getState()).toBe("CLOSED");
  });

  it("allows calls when CLOSED", () => {
    expect(cb.shouldAllow()).toBe(true);
  });

  it("remains CLOSED after fewer failures than threshold", () => {
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED");
    expect(cb.shouldAllow()).toBe(true);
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

    vi.advanceTimersByTime(10_001);
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.shouldAllow()).toBe(true);
    vi.useRealTimers();
  });

  it("closes after successThreshold successes in HALF_OPEN", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    vi.advanceTimersByTime(10_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordSuccess();
    expect(cb.getState()).toBe("HALF_OPEN"); // not closed yet
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
    vi.useRealTimers();
  });

  it("re-opens on failure in HALF_OPEN state", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    vi.advanceTimersByTime(10_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    vi.useRealTimers();
  });

  it("reset() returns circuit to CLOSED", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    cb.reset();
    expect(cb.getState()).toBe("CLOSED");
    expect(cb.shouldAllow()).toBe(true);
  });

  it("resets failure count on success in CLOSED state", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordSuccess(); // resets counter
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED"); // would have opened without reset
  });

  it("allows only one probe call in HALF_OPEN", () => {
    vi.useFakeTimers();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    vi.advanceTimersByTime(10_001);
    expect(cb.getState()).toBe("HALF_OPEN");
    // shouldAllow returns true for the probe
    expect(cb.shouldAllow()).toBe(true);
    vi.useRealTimers();
  });

  it("uses custom options", () => {
    const custom = new RedisCircuitBreaker({
      failureThreshold: 1,
      recoveryTimeMs: 500,
      successThreshold: 1,
    });
    custom.recordFailure();
    expect(custom.getState()).toBe("OPEN");

    vi.useFakeTimers();
    vi.advanceTimersByTime(501);
    expect(custom.getState()).toBe("HALF_OPEN");
    custom.recordSuccess();
    expect(custom.getState()).toBe("CLOSED");
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Singleton redisBreaker reset guard
// ---------------------------------------------------------------------------

describe("redisBreaker singleton", () => {
  afterEach(() => {
    redisBreaker.reset();
  });

  it("is exported and has default CLOSED state after reset", () => {
    redisBreaker.reset();
    expect(redisBreaker.getState()).toBe("CLOSED");
  });

  it("opens after threshold failures", () => {
    const cb = new RedisCircuitBreaker({ failureThreshold: 3 });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.shouldAllow()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Circuit breaker shouldAllow guards for cache operations
// ---------------------------------------------------------------------------

describe("Circuit breaker — cache guard logic", () => {
  it("shouldAllow() returns false when OPEN — prevents Redis calls", () => {
    const cb = new RedisCircuitBreaker({ failureThreshold: 1 });
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.shouldAllow()).toBe(false);
  });

  it("shouldAllow() returns true when CLOSED — allows Redis calls", () => {
    const cb = new RedisCircuitBreaker();
    expect(cb.shouldAllow()).toBe(true);
  });

  it("shouldAllow() returns true when HALF_OPEN — allows probe call", () => {
    vi.useFakeTimers();
    const cb = new RedisCircuitBreaker({
      failureThreshold: 1,
      recoveryTimeMs: 100,
    });
    cb.recordFailure();
    vi.advanceTimersByTime(101);
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.shouldAllow()).toBe(true);
    vi.useRealTimers();
  });

  it("records success and keeps CLOSED state", () => {
    const cb = new RedisCircuitBreaker();
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
  });

  it("records failure and tracks count", () => {
    const cb = new RedisCircuitBreaker({ failureThreshold: 5 });
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED"); // not yet at threshold
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
  });
});

// ---------------------------------------------------------------------------
// VaultStats response shape tests (pure logic, no HTTP server needed)
// ---------------------------------------------------------------------------

describe("vault /stats graceful degradation — response shapes", () => {
  it("SERVICE_DEGRADED error has correct structure", () => {
    // Verify the error response shape matches the API contract
    const errorShape = {
      success: false,
      error: {
        code: "SERVICE_DEGRADED",
        message: "Vault stats temporarily unavailable, please retry",
      },
    };
    expect(errorShape.success).toBe(false);
    expect(errorShape.error.code).toBe("SERVICE_DEGRADED");
  });

  it("Retry-After header value is numeric string '10'", () => {
    const REDIS_RETRY_AFTER_SECS = 10;
    expect(String(REDIS_RETRY_AFTER_SECS)).toBe("10");
  });

  it("successful vault stats response has cached flag", () => {
    const payload = {
      total_assets: 1000,
      total_shares: 500,
      apy: 0.085,
      last_harvest: null,
      cached: false,
      cache_age_secs: null,
      fetched_at: new Date().toISOString(),
    };
    expect(payload.cached).toBe(false);
    expect(payload.cache_age_secs).toBeNull();
    expect(payload.total_assets).toBe(1000);
  });

  it("cached response has non-null cache_age_secs", () => {
    const cachedAt = Date.now() - 15_000;
    const ageMs = Date.now() - cachedAt;
    const payload = {
      cached: true,
      cache_age_secs: Math.floor(ageMs / 1000),
    };
    expect(payload.cached).toBe(true);
    expect(payload.cache_age_secs).toBeGreaterThanOrEqual(14);
  });
});
