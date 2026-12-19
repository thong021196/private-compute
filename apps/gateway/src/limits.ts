/**
 * Per-key failure limiter (keyed by client IP): after `max` failed authentications within the
 * window, further attempts are refused without touching the database. Tokens are 256-bit random
 * values, so this is about shielding PostgreSQL from floods, not about guessing.
 */
export class FailureLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs = 60_000,
  ) {}

  blocked(key: string, now = Date.now()): boolean {
    const w = this.hits.get(key);
    if (!w) return false;
    if (now - w.start >= this.windowMs) {
      this.hits.delete(key);
      return false;
    }
    return w.count >= this.max;
  }

  fail(key: string, now = Date.now()): void {
    const w = this.hits.get(key);
    if (!w || now - w.start >= this.windowMs) this.hits.set(key, { start: now, count: 1 });
    else w.count++;
    if (this.hits.size > 100_000) {
      for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    }
  }
}
