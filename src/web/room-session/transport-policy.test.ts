import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpReadPolicy, readHint, saveHint } from "./transport-policy";
import { NetworkDiagnostics } from "./session-metrics";

afterEach(() => vi.unstubAllGlobals());

describe("room transport selection and measurements", () => {
  it("backs off failed reads independently and retries preferred modes", () => {
    const policy = new HttpReadPolicy(0);
    expect(policy.choose(1, true)).toBe("sse");
    policy.failed("sse", 10);
    expect(policy.choose(11, true)).toBe("long-poll");
    policy.failed("long-poll", 20);
    expect(policy.choose(100, true)).toBe("short-poll");
    expect(policy.choose(30_020, true)).toBe("long-poll");
    expect(policy.choose(60_010, true)).toBe("sse");
    expect(policy.choose(60_010, false)).toBe("short-poll");
    expect(policy.shortDelay(false, false, true)).toBe(15_000);
    policy.sample(300);
    expect(policy.firstEventMs()).toBe(1_500);
    const active = policy.shortDelay(true, true, true);
    for (let i = 0; i < 9; i++) policy.shortDelay(true, false, true);
    expect(policy.shortDelay(true, false, true)).toBeGreaterThan(active);
    expect(policy.shortDelay(true, true, true)).toBe(active);
    policy.sample(9_000);
    expect(policy.firstEventMs()).toBe(5_000);
  });

  it("expires transport preference without including identity and tolerates disabled storage", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      setItem: stored.set.bind(stored), getItem: stored.get.bind(stored), removeItem: stored.delete.bind(stored),
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const hint = { failures: 2, mode: "long-poll" } as const;
      saveHint(hint);
      expect(readHint()).toEqual(hint);
      expect([...stored.values()].map(text => JSON.parse(text))).toEqual([{ ...hint, expires: 600_000 }]);
      expect(new HttpReadPolicy(50, readHint()).choose(51, true)).toBe("long-poll");
      now.mockReturnValue(600_001);
      expect(readHint()).toBeNull();
      vi.stubGlobal("localStorage", undefined);
      saveHint(hint);
      expect(readHint()).toBeNull();
    } finally { now.mockRestore(); }
  });

  it("retains only the latest 128 numeric measurements per fixed series", () => {
    const diagnostics = new NetworkDiagnostics();
    for (let i = 1; i <= 200; i++) diagnostics.add({ name: "latency", transport: "sse", durationMs: i });
    diagnostics.add({ name: "timeout", transport: "long-poll", durationMs: 500 });
    expect(diagnostics.report()).toEqual({
      "sse.latency": { count: 200, samples: 128, p50Ms: 136, p95Ms: 194, p99Ms: 199 },
      "long-poll.timeout": { count: 1, samples: 1, p50Ms: 500, p95Ms: 500, p99Ms: 500 },
    });
  });
});
