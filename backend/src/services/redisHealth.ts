/**
 * Redis Health Service — Issue #313
 *
 * Exposes a health status object that combines the circuit breaker state
 * with a live ping for use by the /api/health endpoint and monitoring.
 */

import { pingRedis, isRedisHealthy } from "../redis.js";
import {
  redisBreaker,
  CircuitState,
} from "../middleware/redisCircuitBreaker.js";

export interface RedisHealthStatus {
  healthy: boolean;
  circuitState: CircuitState;
  consecutiveFailures: number;
  lastCheckedAt: string;
}

/**
 * Returns the current Redis health status.
 * Uses the cached state from the circuit breaker for speed — callers that
 * need a fresh ping can await pingRedis() directly.
 */
export async function getRedisHealthStatus(): Promise<RedisHealthStatus> {
  const circuitState = redisBreaker.getState();

  // When circuit is OPEN we know Redis is unhealthy without pinging
  const healthy =
    circuitState === "OPEN" ? false : isRedisHealthy();

  return {
    healthy,
    circuitState,
    consecutiveFailures: (redisBreaker as unknown as { failureCount: number })
      .failureCount ?? 0,
    lastCheckedAt: new Date().toISOString(),
  };
}

/**
 * Performs a live ping and updates the circuit breaker accordingly.
 * Use this for scheduled health probes, not hot paths.
 */
export async function probeRedisHealth(): Promise<RedisHealthStatus> {
  try {
    const ok = await pingRedis();
    if (ok) {
      redisBreaker.recordSuccess();
    } else {
      redisBreaker.recordFailure();
    }
  } catch {
    redisBreaker.recordFailure();
  }

  return getRedisHealthStatus();
}
