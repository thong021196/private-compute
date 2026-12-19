/**
 * Minimal Prometheus registry (text exposition format 0.0.4). Counters and gauges with
 * optional labels, plus derived values (messages/s, RSS) computed at scrape time.
 */
type Labels = Record<string, string>;

interface Metric {
  name: string;
  help: string;
  type: 'counter' | 'gauge';
  values: Map<string, { labels: Labels; value: number }>;
  collect?: () => number;
}

const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(',');

const fmtLabels = (labels: Labels) => {
  const keys = Object.keys(labels);
  if (keys.length === 0) return '';
  return `{${keys.map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',')}}`;
};

export class Metrics {
  private metrics = new Map<string, Metric>();
  private rxWindow: { t: number; n: number }[] = [];
  private rxCurrent = { t: 0, n: 0 };

  private get(name: string, help: string, type: Metric['type']): Metric {
    let m = this.metrics.get(name);
    if (!m) {
      m = { name, help, type, values: new Map() };
      this.metrics.set(name, m);
    }
    return m;
  }

  inc(name: string, help: string, labels: Labels = {}, by = 1): void {
    const m = this.get(name, help, 'counter');
    const k = key(labels);
    const cur = m.values.get(k);
    if (cur) cur.value += by;
    else m.values.set(k, { labels, value: by });
  }

  set(name: string, help: string, value: number, labels: Labels = {}): void {
    const m = this.get(name, help, 'gauge');
    m.values.set(key(labels), { labels, value });
  }

  /** Gauge whose value is read at scrape time. */
  gauge(name: string, help: string, collect: () => number): void {
    const m = this.get(name, help, 'gauge');
    m.collect = collect;
  }

  value(name: string, labels: Labels = {}): number {
    return this.metrics.get(name)?.values.get(key(labels))?.value ?? 0;
  }

  /** Counts an inbound message for the messages/s rate (1 s buckets, 10 s window). */
  messageReceived(type: string): void {
    this.inc('pc_gateway_messages_received_total', 'Messages received from host agents', { type });
    const sec = Math.floor(Date.now() / 1000);
    if (this.rxCurrent.t !== sec) {
      if (this.rxCurrent.n > 0) this.rxWindow.push(this.rxCurrent);
      this.rxCurrent = { t: sec, n: 0 };
      while (this.rxWindow.length > 0 && (this.rxWindow[0]?.t ?? 0) < sec - 10) this.rxWindow.shift();
    }
    this.rxCurrent.n++;
  }

  messagesPerSecond(): number {
    const sec = Math.floor(Date.now() / 1000);
    let n = 0;
    for (const b of this.rxWindow) if (b.t >= sec - 10 && b.t < sec) n += b.n;
    if (this.rxCurrent.t >= sec - 10 && this.rxCurrent.t < sec) n += this.rxCurrent.n;
    return n / 10;
  }

  render(): string {
    const lines: string[] = [];
    for (const m of this.metrics.values()) {
      lines.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`);
      if (m.collect) lines.push(`${m.name} ${m.collect()}`);
      for (const v of m.values.values()) lines.push(`${m.name}${fmtLabels(v.labels)} ${v.value}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
