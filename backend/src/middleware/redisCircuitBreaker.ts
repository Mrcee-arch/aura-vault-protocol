/**
 * Redis Circuit Breaker — Issue #313
 *
 * Implements a three-state circuit breaker (CLOSED → OPEN → HALF_OPEN → CLOSED)
 * to prevent cascading failures when Redis is unavailable.
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface RedisCircuitBreakerOptions {
  failureThreshold?: number;
  recoveryTimeMs?: number;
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
      this.failureCount = 0;
    }
  }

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

  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }
}

export const redisBreaker = new RedisCircuitBreaker();
