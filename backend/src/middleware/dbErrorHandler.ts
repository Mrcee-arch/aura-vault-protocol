/**
 * DB Error Handler Middleware — Issue #313
 */

import { Request, Response, NextFunction } from "express";
import { errorResponse } from "../dto/index.js";
import { isPgUnavailableError } from "../services/pgCircuitBreaker.js";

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
  next(err);
}
