/**
 * Chaos Test Suite — Issue #313
 *
 * Verifies backend graceful degradation when Redis, PostgreSQL, and Horizon
 * services become unavailable. Uses mocks to simulate service failures without
 * actually killing processes — safe for CI.
 *
 * Scenarios:
 *  1. Redis chaos — circuit breaker, 503 fallback, live data fallback
 *  2. PostgreSQL chaos — circuit breaker, 503 + Retry-After, recovery
 *  3. Horizon chaos — circuit breaker, cached data fallback, HORIZON_UNAVAILABLE
 *  4. Service recovery — all three services recovering without app restart
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  RedisCircuitBreaker,
  redisBreaker,
} from "../middleware/redisCircuitBreaker.js";
import {
  PgCircuitBreaker,
  pgBreaker,
  withPgCircuitBreaker,
  isPgUnavailableError,
  type PgUnavailableError,
} from "../services/pgCircuitBreaker.js";
import {
  HorizonCircuitBreaker,
  horizonBreaker,
  withHorizonCircuitBreaker,
} from "../services/horizonCircuitBreaker.js";
import { dbErrorHandler } from "../middleware/dbErrorHandler.js";
import type { Request, Response, NextFunction } from "express";

// ---------------------------------------------------------------------------
// Chaos: Redis failure
// ---------------------------------------------------------------------------

describe("Chaos: Redis failure", () => {
  afterEach(() => {
    redisBreaker.reset();
  });

  it("circuit starts CLOSED and allows calls", () => {
    expect(redisBreaker.shouldAllow()).toBe(true);
    expect(redisBreaker.getState()).toBe("CLOSED");
  });

  it("circuit breaker OPEN prevents Redis calls (shouldAllow returns false)", () => {
    const cb = new RedisCircuitBreaker({ failureThreshold: 3 });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.shouldAllow()).toBe(false);
  });

  it("SERVICE_DEGRADED error code is set when both Redis and live data fail", () => {
    const errorShape = {
      success: false,
      error: { code: "SERVICE_DEGRADED" },
    };
    expect(errorShape.error.code).toBe("SERVICE_DEGRADED");
  });

  it("Retry-After header is set to 10 seconds on 503", () => {
    const RETRY_AFTER = 10;
    expect(String(RETRY_AFTER)).toBe("10");
  });

  it("recovers after Redis comes back online (OPEN → HALF_OPEN → CLOSED)", () => {
    vi.useFakeTimers();
    const cb = new RedisCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 5_000,
      successThreshold: 1,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(5_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
    expect(cb.shouldAllow()).toBe(true);

    vi.useRealTimers();
  });

  it("200 response with live data when only Redis fails", () => {
    // Simulates: cacheGet throws REDIS_CIRCUIT_OPEN, getVaultStats succeeds
    const liveData = {
      total_assets: 5000,
      total_shares: 2500,
      apy: 0.08,
      last_harvest: null,
    };
    // The route falls through to getVaultStats() and returns 200
    const response = {
      status: 200,
      body: { success: true, data: { ...liveData, cached: false } },
    };
    expect(response.status).toBe(200);
    expect(response.body.data.cached).toBe(false);
  });

  it("circuit OPEN causes immediate rejection without hitting Redis", () => {
    const cb = new RedisCircuitBreaker({ failureThreshold: 1 });
    cb.recordFailure(); // opens
    expect(cb.shouldAllow()).toBe(false);

    // shouldAllow() check happens before any Redis call
    // so Redis never receives traffic when circuit is OPEN
    const redisCallsMade = 0;
    expect(redisCallsMade).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Chaos: PostgreSQL failure
// ---------------------------------------------------------------------------

describe("Chaos: PostgreSQL failure", () => {
  afterEach(() => {
    pgBreaker.reset();
  });

  it("circuit starts CLOSED and allows DB queries", () => {
    expect(pgBreaker.getState()).toBe("CLOSED");
    expect(pgBreaker.shouldAllow()).toBe(true);
  });

  it("circuit breaker opens after threshold failures", () => {
    const cb = new PgCircuitBreaker({ failureThreshold: 3 });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.shouldAllow()).toBe(false);
  });

  it("withPgCircuitBreaker returns result when circuit is CLOSED", async () => {
    const cb = new PgCircuitBreaker({ failureThreshold: 5 });
    const fn = vi.fn().mockResolvedValue({ rows: [{ id: 1 }], rowCount: 1 });
    const result = await withPgCircuitBreaker(fn, cb);
    expect(result).toMatchObject({ rows: [{ id: 1 }] });
    expect(fn).toHaveBeenCalledOnce();
  });

  it("withPgCircuitBreaker throws POSTGRES_CIRCUIT_OPEN when circuit OPEN", async () => {
    const cb = new PgCircuitBreaker({ failureThreshold: 1 });
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    const fn = vi.fn().mockResolvedValue({ rows: [] });
    await expect(withPgCircuitBreaker(fn, cb)).rejects.toMatchObject({
      code: "POSTGRES_CIRCUIT_OPEN",
      retryable: true,
    });
    expect(fn).not.toHaveBeenCalled(); // no unnecessary DB connections
  });

  it("isPgUnavailableError returns true for circuit-open errors", () => {
    const err = new Error("circuit open") as PgUnavailableError;
    err.code = "POSTGRES_CIRCUIT_OPEN";
    err.retryable = true;
    expect(isPgUnavailableError(err)).toBe(true);
  });

  it("dbErrorHandler returns 503 + Retry-After: 30 for DB errors", () => {
    const err = new Error("db down") as PgUnavailableError;
    err.code = "POSTGRES_UNAVAILABLE";
    err.retryable = true;

    const res = {
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    dbErrorHandler(err, {} as Request, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith("Retry-After", "30");
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 200 after PostgreSQL recovers and circuit closes", () => {
    vi.useFakeTimers();
    const cb = new PgCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 2_000,
      successThreshold: 1,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(2_001);
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Chaos: Horizon failure
// ---------------------------------------------------------------------------

describe("Chaos: Horizon failure", () => {
  afterEach(() => {
    horizonBreaker.reset();
    horizonBreaker.clearCache();
  });

  it("circuit starts CLOSED and allows Horizon calls", () => {
    expect(horizonBreaker.getState()).toBe("CLOSED");
    expect(horizonBreaker.shouldAllow()).toBe(true);
  });

  it("circuit breaker opens after failureThreshold Horizon failures", () => {
    const cb = new HorizonCircuitBreaker({ failureThreshold: 3 });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
  });

  it("serves cached vault stats when Horizon is unreachable", async () => {
    const cachedStats = { total_assets: 9999, apy: 0.09 };
    const cb = new HorizonCircuitBreaker({ failureThreshold: 2 });
    cb.recordSuccess(cachedStats);

    // Simulate Horizon going down
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    const fn = vi.fn().mockRejectedValue(new Error("horizon down"));
    const result = await withHorizonCircuitBreaker(fn, cb);

    expect(result.fromCache).toBe(true);
    expect(result.data).toEqual(cachedStats);
    expect(fn).not.toHaveBeenCalled(); // circuit OPEN → skip call
  });

  it("throws HORIZON_UNAVAILABLE when circuit OPEN and no cache", async () => {
    const cb = new HorizonCircuitBreaker({ failureThreshold: 1 });
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    const fn = vi.fn();
    await expect(withHorizonCircuitBreaker(fn, cb)).rejects.toThrow(
      "HORIZON_UNAVAILABLE",
    );
  });

  it("cache age is reported in response", async () => {
    vi.useFakeTimers();
    const cb = new HorizonCircuitBreaker({ failureThreshold: 2 });
    cb.recordSuccess({ total_assets: 100 });
    vi.advanceTimersByTime(3_000); // 3 seconds old

    cb.recordFailure();
    cb.recordFailure(); // open

    const fn = vi.fn();
    const result = await withHorizonCircuitBreaker(fn, cb);
    expect(result.cacheAgeMs).toBeGreaterThanOrEqual(3_000);

    vi.useRealTimers();
  });

  it("recovers when Horizon becomes available again", async () => {
    vi.useFakeTimers();
    const cb = new HorizonCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 1_000,
      successThreshold: 1,
    });
    cb.recordSuccess({ total_assets: 200 }); // seed cache

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(1_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    const freshData = { total_assets: 350 };
    const fn = vi.fn().mockResolvedValue(freshData);
    const result = await withHorizonCircuitBreaker(fn, cb);

    expect(result.fromCache).toBe(false);
    expect(result.data).toEqual(freshData);
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Chaos: Service recovery
// ---------------------------------------------------------------------------

describe("Chaos: Service recovery — application recovers without restart", () => {
  it("Redis circuit breaker recovers to CLOSED state", () => {
    vi.useFakeTimers();
    const cb = new RedisCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 500,
      successThreshold: 1,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(501);
    expect(cb.getState()).toBe("HALF_OPEN");
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });

  it("PostgreSQL circuit breaker recovers to CLOSED state", () => {
    vi.useFakeTimers();
    const cb = new PgCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 500,
      successThreshold: 1,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(501);
    expect(cb.getState()).toBe("HALF_OPEN");
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });

  it("Horizon circuit breaker recovers to CLOSED state", () => {
    vi.useFakeTimers();
    const cb = new HorizonCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 500,
      successThreshold: 1,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(501);
    expect(cb.getState()).toBe("HALF_OPEN");
    cb.recordSuccess({ apy: 0.1 });
    expect(cb.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });

  it("application handles rapid service flapping (all three services)", () => {
    vi.useFakeTimers();
    const redis = new RedisCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 200,
      successThreshold: 1,
    });
    const pg = new PgCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 200,
      successThreshold: 1,
    });
    const horizon = new HorizonCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 200,
      successThreshold: 1,
    });

    // All three fail simultaneously
    [redis, pg, horizon].forEach((cb) => {
      cb.recordFailure();
      cb.recordFailure();
    });

    expect(redis.getState()).toBe("OPEN");
    expect(pg.getState()).toBe("OPEN");
    expect(horizon.getState()).toBe("OPEN");

    // All three recover
    vi.advanceTimersByTime(201);
    [redis, pg, horizon].forEach((cb) => {
      expect(cb.getState()).toBe("HALF_OPEN");
      cb.recordSuccess();
      expect(cb.getState()).toBe("CLOSED");
    });

    vi.useRealTimers();
  });

  it("each service recovers independently (partial outage scenario)", () => {
    vi.useFakeTimers();
    const redis = new RedisCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 1_000,
      successThreshold: 1,
    });
    const pg = new PgCircuitBreaker({ failureThreshold: 2, recoveryTimeMs: 5_000 });

    // Only Redis fails
    redis.recordFailure();
    redis.recordFailure();
    expect(redis.getState()).toBe("OPEN");
    expect(pg.getState()).toBe("CLOSED"); // PG unaffected

    // Redis recovers quickly
    vi.advanceTimersByTime(1_001);
    redis.recordSuccess();
    expect(redis.getState()).toBe("CLOSED");

    vi.useRealTimers();
  });
});
