import {
  boundaryErrorCode,
  HttpProtocolError,
  HttpStatusError,
  RoomProtocol,
  type HttpRoomOperation,
  type RoomProtocolMessage,
} from "./room-protocol";
import { LONG_POLL_MS, STREAM_HEARTBEAT_MS, STREAM_DURATION_MS } from "../../shared/room-sync";
import type { RoomCommand, RoomSnapshot } from "../../shared/protocol";

export type HttpMode = "sse" | "long-poll" | "short-poll";

export interface HttpHeartbeat {
  type: "heartbeat";
}

export type HttpTransportResult = RoomProtocolMessage | HttpHeartbeat;

export interface HttpPollingTransportOptions {
  roomId: string;
  connectionId: string;
  ensureSession: (signal?: AbortSignal) => Promise<void>;
  invalidateSession?: () => void;
  getSnapshotRevision?: () => number | null | undefined;
  getSnapshot?: () => RoomSnapshot | null;
  protocol?: RoomProtocol;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface HttpRequestOptions {
  keepalive?: boolean;
  mode?: HttpMode;
  firstEventMs?: number;
  probePoll?: boolean;
  onEvent?: (message: HttpTransportResult) => void;
  onLatency?: (durationMs: number) => void;
  signal?: AbortSignal;
}

/** A request can stop waiting without cancelling a shared identity bootstrap. */
function awaitRequest<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const finish = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    try {
      void operation().then(
        (result) => { finish(); resolve(result); },
        (error: unknown) => { finish(); reject(error); },
      );
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

/**
 * HTTPS fallback adapter.  It owns request envelopes, session refresh on 401,
 * timeout/abort bookkeeping, protocol parsing, and the 204 heartbeat path.
 * Polling callers only receive typed room messages and do not need to know
 * about response parsing or URL construction.
 */
export class HttpPollingTransport {
  readonly supportsPush = true;
  private readonly roomId: string;
  private readonly connectionId: string;
  private readonly ensureSession: HttpPollingTransportOptions["ensureSession"];
  private readonly invalidateSession: () => void;
  private readonly getSnapshotRevision: () => number | null | undefined;
  private readonly getSnapshot?: HttpPollingTransportOptions["getSnapshot"];
  private readonly protocol: RoomProtocol;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly controllers = new Set<AbortController>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  // Mutating room requests share one browser connection scope. Keep them
  // serialized at the transport boundary as a second line of defense; the
  // RoomSession lane also stops after an outcome-unknown failure so a later
  // clientSeq cannot overtake the request that may have committed.
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(options: HttpPollingTransportOptions) {
    this.roomId = options.roomId;
    this.connectionId = options.connectionId;
    this.ensureSession = options.ensureSession;
    this.invalidateSession = options.invalidateSession ?? (() => undefined);
    this.getSnapshotRevision = options.getSnapshotRevision ?? (() => undefined);
    this.getSnapshot = options.getSnapshot;
    this.protocol = options.protocol ?? new RoomProtocol();
    // Native browser fetch is an IDL method and can throw "Illegal
    // invocation" when detached from Window. Bind the default once while
    // preserving injectable test transports.
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 8_000;
  }

  async request(
    operation: HttpRoomOperation,
    command?: RoomCommand,
    options: HttpRequestOptions = {},
  ): Promise<HttpTransportResult> {
    if (this.disposed) {
      throw new DOMException("HTTP transport disposed", "AbortError");
    }
    if (operation === "command" || operation === "leave") {
      const previous = this.mutationTail;
      let release!: () => void;
      this.mutationTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        if (this.disposed) {
          throw new DOMException("HTTP transport disposed", "AbortError");
        }
        return await this.requestUnserialized(operation, command, options);
      } finally {
        release();
      }
    }
    return this.requestUnserialized(operation, command, options);
  }

  private async requestUnserialized(
    operation: HttpRoomOperation,
    command?: RoomCommand,
    options: HttpRequestOptions = {},
  ): Promise<HttpTransportResult> {
    if (this.disposed) {
      throw new DOMException("HTTP transport disposed", "AbortError");
    }
    const keepalive = options.keepalive === true;
    for (let sessionAttempt = 0; sessionAttempt < 2; sessionAttempt += 1) {
      const controller = keepalive ? null : new AbortController();
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const stream = operation === "sync" && options.mode === "sse";
      const waitMs = operation === "sync" && options.mode === "long-poll"
        ? (options.probePoll ? 2_000 : LONG_POLL_MS) : 0;
      const deadline = (ms: number) => {
        if (controller === null) return;
        if (timeout !== null) clearTimeout(timeout);
        timeout = setTimeout(
          () => controller.abort(new DOMException("Room request timed out", "TimeoutError")), ms,
        );
      };
      if (controller) this.controllers.add(controller);
      deadline((options.probePoll ? options.firstEventMs ?? this.requestTimeoutMs : this.requestTimeoutMs) + waitMs);
      const signal = options.signal;
      const abortFromCaller = () => controller?.abort(signal?.reason);
      if (signal?.aborted) abortFromCaller();
      else signal?.addEventListener("abort", abortFromCaller, { once: true });
      try {
        const requestSignal = controller?.signal;
        await awaitRequest(() => this.ensureSession(requestSignal), requestSignal);
        const sinceSnapshotRevision = operation === "sync"
          ? this.getSnapshotRevision()
          : undefined;
        const base = operation === "sync" && sinceSnapshotRevision == null
          ? null : this.getSnapshot?.() ?? null;
        const started = performance.now();
        if (stream) deadline(options.firstEventMs ?? 2_000);
        const response = await awaitRequest(() => this.fetchImpl(
          this.url(stream ? "events" : operation),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: stream ? "text/event-stream" : "application/json",
            },
            body: this.protocol.encodeHttpRequest(operation, {
              connectionId: this.connectionId,
              waitMs, delta: !!this.getSnapshot, base: base?.viewId,
              ...(command === undefined ? {} : { command }),
              ...(sinceSnapshotRevision === undefined ||
              sinceSnapshotRevision === null
                ? {}
                : { sinceSnapshotRevision }),
            }),
            cache: "no-store",
            keepalive,
            ...(controller === null ? {} : { signal: controller.signal }),
          },
        ), requestSignal);

        if (stream && response.ok) {
          if (!response.headers.get("Content-Type")?.startsWith("text/event-stream") ||
              !response.body || !requestSignal || !options.onEvent) {
            void response.body?.cancel().catch(() => undefined);
            throw new HttpProtocolError();
          }
          const onEvent = options.onEvent;
          let ready = false;
          return await this.readStream(response.body, base, requestSignal, message => {
            if (!ready) options.onLatency?.(performance.now() - started);
            ready = true;
            deadline(Math.min(STREAM_HEARTBEAT_MS + 4_000,
              STREAM_DURATION_MS + this.requestTimeoutMs - (performance.now() - started)));
            onEvent(message);
          });
        }
        if (waitMs && response.ok && response.headers.get("X-Room-Poll") !== "1") {
          void response.body?.cancel().catch(() => undefined);
          throw new HttpProtocolError();
        }
        if (response.ok) {
          const held = Number(response.headers.get("X-Room-Wait-Ms"));
          if (Number.isFinite(held) && held >= 0) {
            options.onLatency?.(Math.max(0, performance.now() - started - held));
          }
        }
        // A 204 means that the requested snapshot revision is still current.
        // It is deliberately not projected as a snapshot: pending actions
        // must remain pending until a receipt or a newer snapshot arrives.
        if (response.status === 204) return { type: "heartbeat" };

        let raw: unknown = null;
        try {
          raw = await awaitRequest(() => response.json(), requestSignal);
        } catch {
          if (requestSignal?.aborted) throw requestSignal.reason;
          if (response.ok) throw new HttpProtocolError();
        }
        if (response.status === 401 && sessionAttempt === 0) {
          this.invalidateSession();
          continue;
        }
        if (!response.ok) {
          throw new HttpStatusError(response.status, boundaryErrorCode(raw));
        }
        const message = this.protocol.decodeUpdate(raw, base);
        if (message === null) throw new HttpProtocolError();
        return message;
      } finally {
        if (signal !== undefined) {
          signal.removeEventListener("abort", abortFromCaller);
        }
        if (timeout !== null) clearTimeout(timeout);
        if (controller !== null) this.controllers.delete(controller);
      }
    }
    throw new HttpStatusError(401, "session.required");
  }

  // Same-origin fetch permits a POST envelope, cancellation and explicit
  // reconnection from the last applied projection. Only our single-line JSON
  // data frames count as liveness, never headers or buffered partial bytes.
  private async readStream(body: ReadableStream<Uint8Array>, base: RoomSnapshot | null,
    signal: AbortSignal, deliver: (message: HttpTransportResult) => void): Promise<HttpHeartbeat> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const chunk = await awaitRequest(() => reader.read(), signal);
        if (chunk.done) throw new Error("stream disconnected");
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > 512 * 1024) throw new HttpProtocolError();
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!frame.startsWith("data: ")) continue;
          const raw = JSON.parse(frame.slice(6));
          if (raw?.type === "renew") return { type: "heartbeat" };
          if (raw?.type === "heartbeat") deliver({ type: "heartbeat" });
          else {
            const next = this.protocol.decodeUpdate(raw, base);
            if (!next || next.type === "left") throw new HttpProtocolError();
            if (next.type === "snapshot") base = next;
            deliver(next);
          }
          if (signal.aborted) throw signal.reason;
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  abortRequests(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  scheduleSync(delayMs: number, sync: () => void): void {
    this.clearScheduledSync();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      sync();
    }, delayMs);
  }

  clearScheduledSync(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearScheduledSync();
    this.abortRequests();
  }

  private url(operation: HttpRoomOperation | "events"): string {
    return `/api/rooms/${encodeURIComponent(this.roomId)}/${operation}`;
  }
}
