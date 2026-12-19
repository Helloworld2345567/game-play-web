import type { NetworkMode } from "./transport-policy";

export type SessionTransport = "http" | NetworkMode;
export type ActionResolution = "applied" | "rejected" | "state_advanced" | "unconfirmed";

/** Anonymous, local-only timings; no Room, Guest, command ID or payload. */
export interface RoomSessionMetric {
  name: "action_delivery" | "connection_recovery" | "websocket_recovery"
    | "latency" | "timeout" | "interruption" | "unknown_response" | "delta_gap";
  durationMs: number;
  transport: SessionTransport;
  outcome?: ActionResolution;
}

// One ring per fixed transport/measurement pair. Only numeric timings
// survive delivery. No persistence, uploads or high-cardinality labels.
export class NetworkDiagnostics {
  private readonly samples = new Map<string, { count: number; times: number[] }>();

  add(metric: RoomSessionMetric): void {
    const key = `${metric.transport}.${metric.name}`;
    const series = this.samples.get(key) ?? { count: 0, times: [] };
    series.times[series.count++ % 128] = Math.round(metric.durationMs);
    this.samples.set(key, series);
  }

  report() {
    return Object.fromEntries([...this.samples].map(([key, series]) => {
      const sorted = series.times.slice().sort((a, b) => a - b);
      const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
      return [key, { count: series.count, samples: sorted.length,
        p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) }];
    }));
  }
}

const diagnostics = new NetworkDiagnostics();

declare global {
  interface Window { roomNetworkDiagnostics?: () => ReturnType<NetworkDiagnostics["report"]> }
}

export function emitRoomSessionMetric(metric: RoomSessionMetric): void {
  diagnostics.add(metric);
  window.roomNetworkDiagnostics ??= () => diagnostics.report();
  window.dispatchEvent(new CustomEvent("room-session-metric", { detail: metric }));
}

export class SessionMetrics {
  private readonly actions = new Map<string, { start: number; transport: SessionTransport }>();
  private recoveryStart: number | null = null;
  private fallbackStart: number | null = null;

  constructor(
    private readonly emit: (metric: RoomSessionMetric) => void = emitRoomSessionMetric,
    private readonly now: () => number = () => performance.now(),
  ) {}

  record(transport: SessionTransport, name: RoomSessionMetric["name"], durationMs = 0): void {
    this.emit({ transport, name, durationMs: Math.max(0, durationMs) });
  }

  actionStarted(key: string, transport: SessionTransport): void {
    // Diagnostics must remain bounded even if a broken peer never acknowledges.
    if (!this.actions.has(key) && this.actions.size < 256) {
      this.actions.set(key, { start: this.now(), transport });
    }
  }

  actionSettled(key: string, outcome: ActionResolution): void {
    const action = this.actions.get(key);
    if (action === undefined) return;
    this.actions.delete(key);
    this.emit({ name: "action_delivery", durationMs: Math.max(0, this.now() - action.start),
      transport: action.transport, outcome });
  }

  recovering(): void {
    this.recoveryStart ??= this.now();
  }

  fallback(): void {
    this.recovering();
    this.fallbackStart ??= this.now();
  }

  online(transport: SessionTransport): void {
    if (this.recoveryStart !== null) {
      this.emit({ name: "connection_recovery", durationMs: Math.max(0, this.now() - this.recoveryStart), transport });
      this.recoveryStart = null;
    }
    if (transport === "websocket" && this.fallbackStart !== null) {
      this.emit({ name: "websocket_recovery", durationMs: Math.max(0, this.now() - this.fallbackStart), transport });
      this.fallbackStart = null;
    }
  }

  clear(): void {
    this.actions.clear();
    this.recoveryStart = null;
    this.fallbackStart = null;
  }
}
