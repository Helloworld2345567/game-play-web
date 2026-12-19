import { afterEach, expect, it, vi } from "vitest";
import { HttpSubscriptions } from "./http-subscriptions";
import { STREAM_DURATION_MS } from "../shared/room-sync";

afterEach(() => vi.useRealTimers());

it("cleans pending readers on abort, stream cancellation and a renewal deadline", async () => {
  vi.useFakeTimers();
  const readers = new HttpSubscriptions();
  const connection = new AbortController();
  const poll = readers.poll("one", "guest-1", undefined, 7, 18_000, connection.signal);
  connection.abort();
  expect((await poll.pending).status).toBe(204);
  const stream = readers.stream("two", "guest-2", undefined, null, new AbortController().signal);
  await stream.body!.cancel();
  const live = readers.stream("three", "guest-3", undefined, null, new AbortController().signal);
  const text = live.text();
  await vi.advanceTimersByTimeAsync(STREAM_DURATION_MS);
  expect(await text).toContain('"renew"');
  const project = vi.fn();
  readers.publish(project);
  expect(project).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
