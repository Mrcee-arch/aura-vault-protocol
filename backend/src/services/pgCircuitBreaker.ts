/**
 * PostgreSQL Circuit Breaker — Issue #313
 *
 * Implements a three-state circuit breaker (CLOSED → OPEN → HALF_OPEN → CLOSED)
 * to prevent cascading failures when PostgreSQL is unavailable.
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface PgCircuitBreakerOptions {
  failureThreshold?: number;
  recoveryTimeMs?: number;
  successThreshold?: number;
}

export interface PgUnavailableError extends Error {
  code: "POSTGRES_CIRCUIT_OPEN" | "POSTGRES_UNAVAILABLE";
  retryable: true;
}

function makePgError(
  code: "POSTGRES_CIRCUIT_OPEN" | "POSTGRES_UNAVAILABLE",
  message: string,
): PgUnavailableError {
  const err = new Error(message) as PgUnavailableError;
  err.code = code;
  err.retryable = true;
  return err;
}

export class PgCircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;

  readonly failureThreshold: number;
  readonly recoveryTimeMs: number;
  readonly successThreshold: number;

  constructor(options: PgCircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.recoveryTimeMs = options.recoveryTimeMs ?? 30_000;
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
    return this.getState() !== "OPEN";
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

export const pgBreaker = new PgCircuitBreaker();

export async function withPgCircuitBreaker<T>(
  fn: () => Promise<T>,
  breaker: PgCircuitBreaker = pgBreaker,
): Promise<T> {
  if (!breaker.shouldAllow()) {
    throw makePgError(
      "POSTGRES_CIRCUIT_OPEN",
      "Database circuit breaker is open — PostgreSQL temporarily unavailable",
    );
  }
  try {
    const result = await fn();
    breaker.recordSuccess();
    return result;
  } catch (err) {
    breaker.recordFailure();
    if (
      err instanceof Error &&
      (err as PgUnavailableError).code === "POSTGRES_CIRCUIT_OPEN"
    ) {
      throw err;
    }
    throw makePgError(
      "POSTGRES_UNAVAILABLE",
      `Database temporarily unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function isPgUnavailableError(err: unknown): err is PgUnavailableError {
  return (
    err instanceof Error &&
    ((err as PgUnavailableError).code === "POSTGRES_UNAVAILABLE" ||
      (err as PgUnavailableError).code === "POSTGRES_CIRCUIT_OPEN")
  );
}
