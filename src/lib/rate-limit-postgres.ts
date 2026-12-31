import "server-only";

import type { PrismaClient } from "@prisma/client";

import type { RateLimitResult, RateLimitStore } from "./rate-limit";

/**
 * Shared, fixed-window rate-limit store on the existing Postgres database
 * (P1-C, SEC M3). One row per (key, window); the increment is a single atomic
 * upsert, so concurrent requests on different instances can never both take
 * the last slot.
 *
 * Fixed windows are aligned to the Unix epoch, so a 24 h window is a UTC day.
 */

/** Rows older than this are deleted opportunistically. Longest window used is 24 h. */
export const RETENTION_MS = 48 * 60 * 60 * 1000;
/** Fraction of hits that also run the cleanup delete. */
export const CLEANUP_PROBABILITY = 0.01;

type RawClient = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

export function windowStartFor(now: number, windowMs: number): number {
  return Math.floor(now / windowMs) * windowMs;
}

export class PostgresRateLimitStore implements RateLimitStore {
  constructor(
    private readonly client: RawClient,
    private readonly clock: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    if (!key || key.length > 512) throw new Error("Invalid rate-limit key");
    if (!Number.isFinite(windowMs) || windowMs <= 0) throw new Error("Invalid rate-limit window");

    const now = this.clock();
    const start = windowStartFor(now, windowMs);
    const windowStart = new Date(start);

    const rows = await this.client.$queryRaw<{ count: number }[]>`
      INSERT INTO "RateLimitHit" ("key", "windowStart", "count")
      VALUES (${key}, ${windowStart}, 1)
      ON CONFLICT ("key", "windowStart")
      DO UPDATE SET "count" = "RateLimitHit"."count" + 1
      RETURNING "count"`;

    const count = Number(rows[0]?.count);
    if (!Number.isFinite(count)) throw new Error("Rate-limit store returned no count");

    if (this.random() < CLEANUP_PROBABILITY) {
      const cutoff = new Date(now - RETENTION_MS);
      // Best effort: a failed cleanup must not fail the request.
      await this.client
        .$executeRaw`DELETE FROM "RateLimitHit" WHERE "windowStart" < ${cutoff}`
        .catch(() => undefined);
    }

    if (count > limit) {
      return { ok: false, remaining: 0, retryAfterMs: Math.max(0, start + windowMs - now) };
    }
    return { ok: true, remaining: limit - count, retryAfterMs: 0 };
  }
}
