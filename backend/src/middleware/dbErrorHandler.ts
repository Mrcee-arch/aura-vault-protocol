/**
 * DB Error Handler Middleware — Issue #313
 *
 * Express error handler that intercepts PostgreSQL circuit breaker errors
 * and returns 503 Service Unavailable with a Retry-After header so clients
 * know to back off and retry.
 *
 * Mount AFTER route handlers:
 *   app.use(dbErrorHandler);
 */

import { Request, Response, NextFunction } from "express";
import { errorResponse } from "../dto/index.js";
import { isPgUnavailableError } from "../services/pgCircuitBreaker.js";

/** Seconds to tell clients to wait before retrying DB-dependent endpoints */
const DB_RETRY_AFTER_SECS = 30;

export function dbErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (isPgUnavailableError(err)) {
    res
      .status(503)
      .set("Retry-After", String(DB_RETRY_AFTER_SECS))
      .json(
        errorResponse(
          "DATABASE_UNAVAILABLE",
          "Database temporarily unavailable, please retry",
        ),
      );
    return;
  }

  // Not a DB error — pass to the next error handler
  next(err);
}
