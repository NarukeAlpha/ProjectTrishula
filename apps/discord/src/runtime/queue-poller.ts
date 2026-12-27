export const IDLE_INTERVAL_MS = 15 * 60_000;

// Wait for each check to finish. A wake during a check requests one more pass,
// including when the check read the queue just before the new work committed.
export class QueuePoller {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private requested = false;
  private delayMs: number;

  constructor(
    private readonly intervalMs: number,
    private readonly poll: () => Promise<boolean>,
    private readonly onFailure: () => void,
  ) {
    this.delayMs = intervalMs;
  }

  wake(): void {
    if (this.stopped) return;
    this.delayMs = this.intervalMs;
    if (this.running) {
      this.requested = true;
      return;
    }
    clearTimeout(this.timer);
    void this.check();
  }

  // Service maintenance checks both dormant queues in the same idle window
  // as the gateway sync. Separate timers would keep waking Convex out of phase.
  checkIfIdle(): void {
    if (!this.stopped && !this.running && !this.timer) void this.check();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async check(): Promise<void> {
    this.timer = undefined;
    this.running = true;
    this.requested = false;
    let delay: number;
    try {
      const busy = await this.poll();
      delay = busy ? this.intervalMs : this.delayMs;
      this.delayMs = busy ? this.intervalMs : Math.min(delay * 2, IDLE_INTERVAL_MS);
    } catch {
      this.onFailure();
      // An unavailable backend is not evidence of an empty queue.
      delay = Math.min(this.delayMs, 30_000);
      this.delayMs = Math.min(delay * 2, 30_000);
    } finally {
      this.running = false;
    }
    if (this.stopped) return;
    if (this.requested) {
      this.delayMs = this.intervalMs;
      delay = 0;
    }
    if (delay < IDLE_INTERVAL_MS) {
      this.timer = setTimeout(() => void this.check(), delay);
    }
  }
}
