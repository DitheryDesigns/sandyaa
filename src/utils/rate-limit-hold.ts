/**
 * Rate-Limit Hold (--api-wait mode)
 *
 * When enabled, instead of failing after a few retries on rate-limit errors,
 * Sandyaa pauses indefinitely (polling every N seconds) until the API is
 * available again, then resumes the same task. Only a manual SIGINT stops it.
 *
 * Process-wide singleton — configured once in src/index.ts and consumed by
 * model-executor and the orchestrator's main loop.
 */

import chalk from 'chalk';

export interface RateLimitHoldConfig {
  enabled: boolean;
  /** Seconds between resume attempts. Default 300 (5 minutes). */
  pollIntervalSeconds: number;
  /** Hard cap on total wait time before giving up. 'unlimited' = never give up. */
  maxWaitMinutes: number | 'unlimited';
}

const DEFAULTS: RateLimitHoldConfig = {
  enabled: false,
  pollIntervalSeconds: 300,
  maxWaitMinutes: 'unlimited',
};

class RateLimitHoldState {
  private config: RateLimitHoldConfig = { ...DEFAULTS };
  private stopRequested = false;
  private activeAbort: AbortController | null = null;

  configure(cfg: Partial<RateLimitHoldConfig>): void {
    this.config = { ...this.config, ...cfg };
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getPollIntervalMs(): number {
    return Math.max(1, this.config.pollIntervalSeconds) * 1000;
  }

  getMaxWaitMs(): number | null {
    if (this.config.maxWaitMinutes === 'unlimited') return null;
    return Math.max(1, this.config.maxWaitMinutes) * 60 * 1000;
  }

  requestStop(): void {
    this.stopRequested = true;
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
  }

  isStopRequested(): boolean {
    return this.stopRequested;
  }

  /**
   * Sleep for `ms` milliseconds, returning early if a stop is requested.
   * Returns true if the full sleep completed, false if interrupted.
   */
  async abortableSleep(ms: number): Promise<boolean> {
    if (this.stopRequested) return false;

    return new Promise<boolean>((resolve) => {
      const ac = new AbortController();
      this.activeAbort = ac;

      const timer = setTimeout(() => {
        this.activeAbort = null;
        resolve(true);
      }, ms);

      ac.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        this.activeAbort = null;
        resolve(false);
      });
    });
  }

  /**
   * Wait one polling interval, logging a countdown.
   * Returns false if stop was requested mid-wait.
   */
  async waitOneCycle(provider: string, totalElapsedMs: number): Promise<boolean> {
    const intervalMs = this.getPollIntervalMs();
    const minutes = Math.round(intervalMs / 60000);
    const elapsedMin = Math.round(totalElapsedMs / 60000);

    console.log(
      chalk.yellow(
        `\n⏸  [API-WAIT] ${provider.toUpperCase()} rate-limited. ` +
        `Holding for ${minutes}m before resuming` +
        (elapsedMin > 0 ? ` (total wait: ${elapsedMin}m so far)` : '') +
        `. Press Ctrl-C to stop.`,
      ),
    );

    return this.abortableSleep(intervalMs);
  }

  /** Total max-wait reached? */
  hasExceededMaxWait(totalElapsedMs: number): boolean {
    const max = this.getMaxWaitMs();
    if (max === null) return false;
    return totalElapsedMs >= max;
  }
}

/** Singleton instance — configure from index.ts, read everywhere else. */
export const rateLimitHold = new RateLimitHoldState();
