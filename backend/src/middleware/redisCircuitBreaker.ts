/**
 * Redis Circuit Breaker — Issue #313
 *
 * Implements a three-state circuit breaker (CLOSED → OPEN → HALF_OPEN → CLOSED)
 * to prevent cascading failures when Redis is unavailable.
 *
 * States:
 *   CLOSED    — normal operation; all calls go through
 *   OPEN      — Redis is failing; calls are rejected immediately without hitting Redis
 *   HALF_OPEN — recovery probe; one call allowed through to test if Redis is back
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface RedisCircuitBreakerOptions {
  /** Consecutive failures required to open the circuit (default: 3) */
  failureThreshold?: number;
  /** Milliseconds to wait in OPEN before transitioning to HALF_OPEN (default: 10_000) */
  recoveryTimeMs?: number;
  /** Consecutive successes in HALF_OPEN required to close the circuit (default: 2) */
  successThreshold?: number;
}

export class RedisCircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;

  private readonly failureThreshold: number;
  private readonly recoveryTimeMs: number;
  private readonly successThreshold: number;

  constructor(options: RedisCircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.recoveryTimeMs = options.recoveryTimeMs ?? 10_000;
    this.successThreshold = options.successThreshold ?? 2;
  }

  getState(): CircuitState {
    // Automatically transition OPEN → HALF_OPEN after recovery window
    if (
      this.state === "OPEN" &&
      Date.now() - this.lastFailureTime >= this.recoveryTimeMs
    ) {
      this.state = "HALF_OPEN";
      this.successCount = 0;
    }
    return this.state;
  }

  /** Returns true if a call should be allowed through to Redis */
  shouldAllow(): boolean {
    const state = this.getState();
    if (state === "CLOSED") return true;
    if (state === "HALF_OPEN") return true; // allow one probe
    return false; // OPEN — block
  }

  /** Call after a successful Redis operation */
  recordSuccess(): void {
    const state = this.getState();
    if (state === "HALF_OPEN") {
      this.successCount += 1;
      if (this.successCount >= this.successThreshold) {
        this.state = "CLOSED";
        this.failureCount = 0;
        this.successCount = 0;
      }
    } else if (state === "CLOSED") {
      // Reset failure count on success in closed state
      this.failureCount = 0;
    }
  }

  /** Call after a failed Redis operation */
  recordFailure(): void {
    this.lastFailureTime = Date.now();
    const state = this.getState();

    if (state === "HALF_OPEN") {
      // Probe failed — re-open the circuit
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

  /** Reset circuit breaker to initial state (CLOSED) */
  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }
}

/** Module-level singleton used by cache.ts and route handlers */
export const redisBreaker = new RedisCircuitBreaker();
