import type { MetricsSnapshot } from "./types";

/**
 * Isolate-local delivery metrics matching the Go server's MetricsSnapshot shape.
 * Because Cloudflare Workers runs across multiple isolates globally, use Workers
 * Logs and Traces for fleet-wide observability.
 */
export class MetricsCollector {
  private requestsTotal = 0;
  private inFlight = 0;
  private concurrencyWaitsTotal = 0;
  private timeoutsTotal = 0;
  private durationCount = 0;
  private durationSumMs = 0;
  private durationMaxMs = 0;
  private statusCounts = new Map<string, number>();

  begin(): (status: string, timedOut: boolean) => void {
    this.requestsTotal += 1;
    this.inFlight += 1;
    const startedMs = performance.now();
    let finished = false;

    return (status: string, timedOut: boolean): void => {
      if (finished) {
        return;
      }
      finished = true;

      const durationMs = Math.max(0, performance.now() - startedMs);
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.durationCount += 1;
      this.durationSumMs += durationMs;
      if (durationMs > this.durationMaxMs) {
        this.durationMaxMs = durationMs;
      }
      if (timedOut) {
        this.timeoutsTotal += 1;
      }
      this.statusCounts.set(status, (this.statusCounts.get(status) ?? 0) + 1);
    };
  }

  snapshot(): MetricsSnapshot {
    const statusTotal: Record<string, number> = {};
    for (const [status, count] of this.statusCounts.entries()) {
      statusTotal[status] = count;
    }
    return {
      requests_total: this.requestsTotal,
      in_flight: this.inFlight,
      concurrency_waits_total: this.concurrencyWaitsTotal,
      timeouts_total: this.timeoutsTotal,
      duration_count: this.durationCount,
      duration_sum_ms: Math.round(this.durationSumMs * 1000) / 1000,
      duration_max_ms: Math.round(this.durationMaxMs * 1000) / 1000,
      status_total: statusTotal,
    };
  }

  reset(): void {
    this.requestsTotal = 0;
    this.inFlight = 0;
    this.concurrencyWaitsTotal = 0;
    this.timeoutsTotal = 0;
    this.durationCount = 0;
    this.durationSumMs = 0;
    this.durationMaxMs = 0;
    this.statusCounts.clear();
  }
}

export const fcmMetrics = new MetricsCollector();
