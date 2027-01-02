type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatMetric(name: string, labels: Labels, value: number): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return `${name} ${value}`;
  }
  const parts = entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${key}="${escapeLabel(item)}"`)
    .join(',');
  return `${name}{${parts}} ${value}`;
}

/** 内存态 Prometheus 指标（单实例前提）。 */
export class Metrics {
  private readonly httpRequests = new Map<string, { labels: Labels; count: number }>();
  private readonly runsFinished = new Map<string, { reason: string; count: number }>();
  private readonly providerErrors = new Map<string, { status: string; count: number }>();
  private sseActiveConnections = 0;
  private runsStarted = 0;
  private sessionEvictions = 0;
  private activeSessions = 0;

  incHttpRequest(method: string, route: string, status: number): void {
    const labels = { method, route, status: String(status) };
    const key = labelKey(labels);
    const current = this.httpRequests.get(key);
    if (current === undefined) {
      this.httpRequests.set(key, { labels, count: 1 });
    } else {
      current.count += 1;
    }
  }

  incSseConnection(): void {
    this.sseActiveConnections += 1;
  }

  decSseConnection(): void {
    this.sseActiveConnections = Math.max(0, this.sseActiveConnections - 1);
  }

  incRunStarted(): void {
    this.runsStarted += 1;
  }

  incRunFinished(reason: string): void {
    const current = this.runsFinished.get(reason);
    if (current === undefined) {
      this.runsFinished.set(reason, { reason, count: 1 });
    } else {
      current.count += 1;
    }
  }

  incSessionEviction(): void {
    this.sessionEvictions += 1;
  }

  setActiveSessions(value: number): void {
    this.activeSessions = value;
  }

  incProviderError(status: string): void {
    const current = this.providerErrors.get(status);
    if (current === undefined) {
      this.providerErrors.set(status, { status, count: 1 });
    } else {
      current.count += 1;
    }
  }

  render(): string {
    const lines: string[] = [];
    lines.push('# HELP http_requests_total Total HTTP requests');
    lines.push('# TYPE http_requests_total counter');
    for (const item of this.httpRequests.values()) {
      lines.push(formatMetric('http_requests_total', item.labels, item.count));
    }
    lines.push('# HELP sse_active_connections Active SSE connections');
    lines.push('# TYPE sse_active_connections gauge');
    lines.push(`sse_active_connections ${this.sseActiveConnections}`);
    lines.push('# HELP runs_started_total Total runs started');
    lines.push('# TYPE runs_started_total counter');
    lines.push(`runs_started_total ${this.runsStarted}`);
    lines.push('# HELP runs_finished_total Total runs finished by reason');
    lines.push('# TYPE runs_finished_total counter');
    for (const reason of [
      'completed',
      'max_steps',
      'max_tokens',
      'empty_output',
      'error',
      'cancelled',
    ]) {
      const count = this.runsFinished.get(reason)?.count ?? 0;
      lines.push(formatMetric('runs_finished_total', { reason }, count));
    }
    lines.push('# HELP active_sessions Active session runtimes');
    lines.push('# TYPE active_sessions gauge');
    lines.push(`active_sessions ${this.activeSessions}`);
    lines.push('# HELP session_evictions_total Total evicted session runtimes');
    lines.push('# TYPE session_evictions_total counter');
    lines.push(`session_evictions_total ${this.sessionEvictions}`);
    lines.push('# HELP provider_errors_total Total provider errors by status');
    lines.push('# TYPE provider_errors_total counter');
    for (const item of this.providerErrors.values()) {
      lines.push(formatMetric('provider_errors_total', { status: item.status }, item.count));
    }
    lines.push('# HELP process_resident_memory_bytes Resident set size in bytes');
    lines.push('# TYPE process_resident_memory_bytes gauge');
    lines.push(`process_resident_memory_bytes ${process.memoryUsage().rss}`);
    return `${lines.join('\n')}\n`;
  }
}
