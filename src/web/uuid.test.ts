import { expect, it, vi } from "vitest";
import { browserUUID } from "./uuid";

it("generates a version 4 connection ID on a plain HTTP LAN without randomUUID", () => {
  const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(255));
  vi.stubGlobal("crypto", { getRandomValues });
  try {
    expect(browserUUID()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(getRandomValues).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
