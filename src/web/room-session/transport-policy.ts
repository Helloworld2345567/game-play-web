import type { HttpMode } from "./http-polling-transport";

export type NetworkMode = HttpMode | "websocket";
export interface TransportHint {
  mode: HttpMode;
  failures: number;
}

const KEY = "ym0v0.transport.v1";
const TTL = 10 * 60_000;

/** This hint is advisory, local and independent of Guest/room/connection identity. */
export function readHint(): TransportHint | null {
  try {
    const hint = JSON.parse(localStorage.getItem(KEY) ?? "null");
    const left = hint?.expires - Date.now();
    if (left > 0 && left <= TTL && ["sse", "long-poll", "short-poll"].includes(hint.mode) &&
        Number.isInteger(hint.failures) && hint.failures >= 0 && hint.failures <= 2) {
      return { mode: hint.mode, failures: hint.failures };
    }
  } catch { /* Storage disabled. */ }
  return null;
}

export function saveHint(hint: TransportHint | null): void {
  try {
    if (hint) localStorage.setItem(KEY, JSON.stringify({ ...hint, expires: Date.now() + TTL }));
    else localStorage.removeItem(KEY);
  } catch { /* Storage disabled. */ }
}

/** Cooldowns are independent so a buffering proxy cannot cause a tight probe loop. */
export class HttpReadPolicy {
  private streamAfter = 0;
  private pollAfter = 0;
  private idle = 0;
  pollVerified = false;
  latency: number | null = null;

  constructor(now: number, hint?: TransportHint | null) {
    if (hint && hint.mode !== "sse") this.streamAfter = now + 30_000;
    if (hint?.mode === "short-poll") this.pollAfter = now + 30_000;
  }

  choose(now: number, visible: boolean): HttpMode {
    // Avoid holding an active DO request open continuously for hidden tabs.
    if (!visible) return "short-poll";
    if (now >= this.streamAfter) return "sse";
    if (now >= this.pollAfter) return "long-poll";
    return "short-poll";
  }

  failed(mode: HttpMode, now: number): void {
    if (mode === "sse") this.streamAfter = now + 60_000;
    if (mode === "long-poll") {
      this.pollAfter = now + 30_000;
      this.pollVerified = false;
    }
  }

  sample(elapsed: number): void {
    this.latency = this.latency === null ? elapsed : 0.75 * this.latency + 0.25 * elapsed;
  }

  firstEventMs(): number {
    return Math.min(5_000, Math.max(1_500, (this.latency ?? 500) * 3 + 300));
  }

  shortDelay(visible: boolean, changed: boolean, extended: boolean): number {
    this.idle = changed ? 0 : Math.min(10, this.idle + 1);
    if (!visible) return extended ? 15_000 : 5_000;
    const activeDelay = Math.max(250, Math.min(700, 200 + (this.latency ?? 100) / 2));
    return Math.min(2_500, activeDelay * 2 ** Math.floor(this.idle / 3));
  }
}
