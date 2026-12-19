import { PROTOCOL_VERSION } from "../shared/protocol";
import { STREAM_DURATION_MS, STREAM_HEARTBEAT_MS, type RoomDelta } from "../shared/room-sync";
import type { RoomSnapshot, ServerError } from "../shared/protocol";

type Update = RoomSnapshot | RoomDelta;
interface Subscription {
  guestId: string;
  viewId?: string;
  deliver(message: Update): void;
  finish(code?: string): void;
}

export interface PendingPoll {
  pending: Promise<Response>;
}

function error(code: string): ServerError {
  return { v: PROTOCOL_VERSION, type: "error", code };
}

/** At most one reader per admitted HTTP lease. No timers for WebSocket-only rooms. */
export class HttpSubscriptions {
  private readonly readers = new Map<string, Subscription>();

  close(connectionId: string, guestId: string, code?: string): void {
    const reader = this.readers.get(connectionId);
    if (reader?.guestId === guestId) reader.finish(code);
  }

  retire(): void {
    for (const reader of this.readers.values()) reader.finish("room.expired");
  }

  publish(project: (guestId: string, viewId?: string) => Update): void {
    for (const reader of this.readers.values()) {
      try {
        reader.deliver(project(reader.guestId, reader.viewId));
      } catch {
        reader.finish();
      }
    }
  }

  poll(connectionId: string, guestId: string, viewId: string | undefined,
    revision: number, waitMs: number, signal: AbortSignal): PendingPoll {
    // Registration and revision comparison happen in one room event. Boxing
    // the promise releases the lock before fetch waits for the next event.
    const pending = new Promise<Response>(resolve => {
      const started = Date.now();
      const abort = () => settle();
      const timer = setTimeout(abort, waitMs);
      const settle = (message?: Update | ServerError) => {
        if (this.readers.get(connectionId) !== reader) return;
        this.readers.delete(connectionId);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        const headers = {
          "X-Room-Poll": "1",
          "X-Room-Wait-Ms": String(Math.max(0, Date.now() - started)),
          "X-Snapshot-Revision": String(message && message.type !== "error" ? message.snapshotRevision : revision),
        };
        resolve(message ? Response.json(message, { headers }) : new Response(null, { status: 204, headers }));
      };
      const reader: Subscription = {
        guestId, viewId, deliver: settle, finish: code => settle(code ? error(code) : undefined),
      };
      this.readers.set(connectionId, reader);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    return { pending };
  }

  stream(connectionId: string, guestId: string, viewId: string | undefined,
    first: Update | null, signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let abort: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const write = (message: unknown) => {
          try {
            if ((controller.desiredSize ?? 0) <= 0) return false;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
            return true;
          } catch { return false; }
        };
        abort = () => finish();
        const heartbeat = () => {
          if (!write({ type: "heartbeat" })) finish();
        };
        const interval = setInterval(heartbeat, STREAM_HEARTBEAT_MS);
        const deadline = setTimeout(() => {
          write({ type: "renew" });
          finish();
        }, STREAM_DURATION_MS);
        const finish = (code?: string) => {
          if (this.readers.get(connectionId) !== reader) return;
          this.readers.delete(connectionId);
          clearTimeout(deadline);
          clearInterval(interval);
          signal.removeEventListener("abort", abort);
          if (code) write(error(code));
          try { controller.close(); } catch { /* Client already cancelled. */ }
        };
        const reader: Subscription = {
          guestId, viewId, finish,
          deliver(message) {
            if (write(message)) reader.viewId = message.viewId;
            else finish();
          },
        };
        this.readers.set(connectionId, reader);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else if (first) reader.deliver(first);
        else heartbeat();
      },
      cancel() { abort(); },
    }, { highWaterMark: 4 });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }
}
