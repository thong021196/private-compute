/**
 * Exponential backoff with "equal jitter": delay = d/2 + random(0, d/2) where
 * d = min(maxMs, baseMs * 2^attempt). Avoids reconnect storms when a gateway restarts
 * and thousands of hosts reconnect at once.
 */
export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
}

export class Backoff {
  private attempt = 0;
  readonly baseMs: number;
  readonly maxMs: number;
  private readonly random: () => number;

  constructor(opts: BackoffOptions = {}) {
    this.baseMs = opts.baseMs ?? 1000;
    this.maxMs = opts.maxMs ?? 60_000;
    this.random = opts.random ?? Math.random;
  }

  get attempts(): number {
    return this.attempt;
  }

  next(): number {
    const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.attempt, 30));
    this.attempt++;
    return Math.round(ceiling / 2 + this.random() * (ceiling / 2));
  }

  /** Jump straight to the max delay (e.g. after the gateway rejected our token). */
  max(): number {
    this.attempt = 31;
    return Math.round(this.maxMs / 2 + this.random() * (this.maxMs / 2));
  }

  reset(): void {
    this.attempt = 0;
  }
}
