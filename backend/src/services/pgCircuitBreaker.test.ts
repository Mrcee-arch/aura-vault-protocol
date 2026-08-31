/**
 * PostgreSQL Circuit Breaker Tests — Issue #313
 *
 * Covers:
 *  - PgCircuitBreaker state machine (CLOSED → OPEN → HALF_OPEN → CLOSED)
 *  - withPgCircuitBreaker wraps queries and propagates circuit state
 *  - isPgUnavailableError type guard
 *  - dbErrorHandler returns 503 + Retry-After for DB errors
 *  - dbErrorHandler passes non-DB errors to next()
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  PgCircuitBreaker,
  pgBreaker,
  withPgCircuitBreaker,
  isPgUnavailableError,
  type PgUnavailableError,
} from "./pgCircuitBreaker.js";
import { dbErrorHandler } from "../middleware/dbErrorHandler.js";
import type { Request, Response, NextFunction } from "express";

// ---------------------------------------------------------------------------
// PgCircuitBreaker state machine
// ---------------------------------------------------------------------------

describe("PgCircuitBreaker — state transitions", () => {
  let cb: PgCircuitBreaker;

  beforeEach(() => {
    cb = new PgCircuitBreaker({
      failureThreshold: 5,
      recoveryTimeMs: 30_000,
      successThreshold: 2,
    });
  });

  it("starts in CLOSED state", () => {
    expect(cb.getState()).toBe("CLOSED");
  });

  it("allows calls when CLOSED", () => {
    expect(cb.shouldAllow()).toBe(true);
  });

  it("stays CLOSED with fewer failures than threshold", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED");
  });

  it("opens after failureThreshold consecutive failures", () => {
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
  });

  it("blocks calls when OPEN", () => {
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.shouldAllow()).toBe(false);
  });

  it("transitions OPEN → HALF_OPEN after recoveryTimeMs", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(30_001);
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.shouldAllow()).toBe(true);
    vi.useRealTimers();
  });

  it("closes after successThreshold successes in HALF_OPEN", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 5; i++) cb.recordFailure();
    vi.advanceTimersByTime(30_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordSuccess();
    expect(cb.getState()).toBe("HALF_OPEN"); // still needs one more
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
    vi.useRealTimers();
  });

  it("re-opens on failure in HALF_OPEN state", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 5; i++) cb.recordFailure();
    vi.advanceTimersByTime(30_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    vi.useRealTimers();
  });

  it("reset() returns to CLOSED", () => {
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    cb.reset();
    expect(cb.getState()).toBe("CLOSED");
  });

  it("resets failure count on success in CLOSED", () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    cb.recordSuccess(); // resets counter
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("CLOSED");
  });

  it("uses custom threshold of 1", () => {
    const one = new PgCircuitBreaker({ failureThreshold: 1 });
    one.recordFailure();
    expect(one.getState()).toBe("OPEN");
  });
});

// ---------------------------------------------------------------------------
// withPgCircuitBreaker
// ---------------------------------------------------------------------------

describe("withPgCircuitBreaker", () => {
  let cb: PgCircuitBreaker;

  beforeEach(() => {
    cb = new PgCircuitBreaker({ failureThreshold: 3 });
  });

  it("executes fn when circuit is CLOSED and returns the result", async () => {
    const rows = [{ id: 1 }];
    const fn = vi.fn().mockResolvedValue({ rows, rowCount: 1 });
    const result = await withPgCircuitBreaker(fn, cb);
    expect(result).toEqual({ rows, rowCount: 1 });
    expect(fn).toHaveBeenCalledOnce();
  });

  it("records success when fn resolves", async () => {
    const fn = vi.fn().mockResolvedValue({ rows: [] });
    await withPgCircuitBreaker(fn, cb);
    expect(cb.getState()).toBe("CLOSED");
  });

  it("throws POSTGRES_UNAVAILABLE and records failure when fn rejects", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("connection refused"));
    await expect(withPgCircuitBreaker(fn, cb)).rejects.toMatchObject({
      code: "POSTGRES_UNAVAILABLE",
      retryable: true,
    });
    expect(cb.getState()).toBe("CLOSED"); // 1 failure, threshold=3
  });

  it("opens circuit after threshold failures", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    for (let i = 0; i < 3; i++) {
      await withPgCircuitBreaker(fn, cb).catch(() => {});
    }
    expect(cb.getState()).toBe("OPEN");
  });

  it("throws POSTGRES_CIRCUIT_OPEN immediately when circuit is OPEN without calling fn", async () => {
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    const fn = vi.fn().mockResolvedValue({ rows: [] });
    await expect(withPgCircuitBreaker(fn, cb)).rejects.toMatchObject({
      code: "POSTGRES_CIRCUIT_OPEN",
      retryable: true,
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it("uses the module-level singleton by default", async () => {
    pgBreaker.reset();
    const fn = vi.fn().mockResolvedValue({ rows: [] });
    await withPgCircuitBreaker(fn); // no breaker arg → uses pgBreaker
    expect(fn).toHaveBeenCalledOnce();
    pgBreaker.reset();
  });
});

// ---------------------------------------------------------------------------
// isPgUnavailableError
// ---------------------------------------------------------------------------

describe("isPgUnavailableError", () => {
  it("returns true for POSTGRES_UNAVAILABLE errors", () => {
    const err = new Error("db down") as PgUnavailableError;
    err.code = "POSTGRES_UNAVAILABLE";
    err.retryable = true;
    expect(isPgUnavailableError(err)).toBe(true);
  });

  it("returns true for POSTGRES_CIRCUIT_OPEN errors", () => {
    const err = new Error("circuit open") as PgUnavailableError;
    err.code = "POSTGRES_CIRCUIT_OPEN";
    err.retryable = true;
    expect(isPgUnavailableError(err)).toBe(true);
  });

  it("returns false for generic errors", () => {
    expect(isPgUnavailableError(new Error("generic"))).toBe(false);
  });

  it("returns false for non-Error values", () => {
    expect(isPgUnavailableError("string error")).toBe(false);
    expect(isPgUnavailableError(null)).toBe(false);
    expect(isPgUnavailableError(42)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// dbErrorHandler middleware
// ---------------------------------------------------------------------------

describe("dbErrorHandler — Express middleware", () => {
  function mockRes() {
    const res = {
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    return res as unknown as Response;
  }

  it("returns 503 with Retry-After for POSTGRES_UNAVAILABLE errors", () => {
    const err = new Error("db down") as PgUnavailableError;
    err.code = "POSTGRES_UNAVAILABLE";
    err.retryable = true;

    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn() as NextFunction;

    dbErrorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith("Retry-After", "30");
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: "DATABASE_UNAVAILABLE" }),
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 503 with Retry-After for POSTGRES_CIRCUIT_OPEN errors", () => {
    const err = new Error("circuit open") as PgUnavailableError;
    err.code = "POSTGRES_CIRCUIT_OPEN";
    err.retryable = true;

    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn() as NextFunction;

    dbErrorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith("Retry-After", "30");
    expect(next).not.toHaveBeenCalled();
  });

  it("calls next for unrelated errors", () => {
    const err = new Error("some other error");
    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn() as NextFunction;

    dbErrorHandler(err, req, res, next);

    expect(next).toHaveBeenCalledWith(err);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("calls next for non-Error values", () => {
    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn() as NextFunction;

    dbErrorHandler("string error", req, res, next);

    expect(next).toHaveBeenCalledWith("string error");
    expect(res.status).not.toHaveBeenCalled();
  });

  it("response body contains a human-readable message", () => {
    const err = new Error("pg error") as PgUnavailableError;
    err.code = "POSTGRES_UNAVAILABLE";
    err.retryable = true;

    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn() as NextFunction;

    dbErrorHandler(err, req, res, next);

    const jsonCall = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(jsonCall.error.message).toMatch(/temporarily unavailable/i);
  });
});

// ---------------------------------------------------------------------------
// Service recovery scenario
// ---------------------------------------------------------------------------

describe("PgCircuitBreaker — service recovery", () => {
  it("recovers from OPEN to CLOSED after successful probes", () => {
    vi.useFakeTimers();
    const cb = new PgCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 5_000,
      successThreshold: 2,
    });

    // Trigger open
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.shouldAllow()).toBe(false);

    // Wait for recovery window
    vi.advanceTimersByTime(5_001);
    expect(cb.getState()).toBe("HALF_OPEN");

    // Two probe successes → closed
    cb.recordSuccess();
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
    expect(cb.shouldAllow()).toBe(true);

    vi.useRealTimers();
  });

  it("rapid flapping: opens, recovers, opens again", () => {
    vi.useFakeTimers();
    const cb = new PgCircuitBreaker({
      failureThreshold: 2,
      recoveryTimeMs: 1_000,
      successThreshold: 1,
    });

    // First open
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    // Recover
    vi.advanceTimersByTime(1_001);
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");

    // Open again
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");

    vi.useRealTimers();
  });
});
