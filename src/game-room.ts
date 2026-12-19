import { DurableObject } from "cloudflare:workers";
import {
  createRoom,
  getGuestSeat,
  getRoomSeatOrder,
  hydrateStoredRoom,
  joinRoom,
  SEAT_A,
  type PersistedRoom,
  type PlatformSeatId,
  type StoredRoom,
} from "./core/room-state";
import { getGameRules, isCreatableRuleSet } from "./games/registry";
import {
  admitRoomActivity,
  type RoomActivityTransport,
} from "./room-runtime/activity-admission";
import { HttpSubscriptions, type PendingPoll } from "./room-runtime/http-subscriptions";
import { createDelta, DELTA_VERSION, LONG_POLL_MS, type RoomDelta } from "./shared/room-sync";
import { RoomRuntime } from "./room-runtime/room-runtime";
import { projectRoomSnapshot } from "./room-runtime/snapshot-projector";
import {
  ROOM_DIRECTORY_NAME,
  ROOM_PROVISIONAL_LEASE_MS,
  type RoomDirectory,
} from "./room-directory";
import {
  defaultDisplayName,
  normalizeDisplayName,
} from "./shared/display-name";
import {
  parseClientCommand,
  PROTOCOL_VERSION,
  type LeftMessage,
  type RoomSnapshot,
  type ServerError,
} from "./shared/protocol";
import { readBoundedJson } from "./worker/request-boundary";

export interface GameRoomEnv {
  ROOM_DIRECTORY: DurableObjectNamespace<RoomDirectory>;
}

interface SocketAttachment {
  guestId: string;
  seat: PlatformSeatId | null;
  /** Per-browser-connection clientSeq namespace; absent only in old state. */
  actionScope?: string;
  delta?: boolean;
  tokens: number;
  lastRefillAt: number;
  leaving?: boolean;
}

interface InitializePayload {
  roomId: string;
  gameType: string;
  ruleSetId: string;
  capacityLeaseId: string;
}

interface PendingCapacityRelease {
  roomId: string;
  leaseId: string;
}

interface HttpConnectionEnvelope {
  v: typeof PROTOCOL_VERSION;
  connectionId: string;
  sinceSnapshotRevision?: number;
  waitMs?: number;
  delta?: number;
  base?: string;
}

interface HttpCommandEnvelope extends HttpConnectionEnvelope {
  command: unknown;
}

interface HttpLease {
  guestId: string;
  seat: PlatformSeatId | null;
  lastSeenAt: number;
  expiresAt: number;
  lastPersistedAt?: number;
  extended?: boolean;
}

type HttpLeases = Record<string, HttpLease>;

/**
 * A short lived fence for a browser connection that explicitly left.
 *
 * The composite key keeps one Guest's tab from fencing another tab, while
 * also preventing a different Guest that happens to present the same opaque
 * connection id from being affected.
 */
type HttpLeaveTombstones = Record<string, number>;

interface HttpLeasePruneResult {
  changed: boolean;
  visibleChange: boolean;
}

interface HttpRateBucket {
  tokens: number;
  lastRefillAt: number;
}

type WebSocketGuestRateBuckets = Map<string, HttpRateBucket>;

type HttpRateBuckets = Record<string, HttpRateBucket>;

const ROOM_STORAGE_KEY = "room";
const VACANT_SINCE_KEY = "vacantSince";
const HTTP_LEASES_KEY = "httpLeases";
const HTTP_LEAVE_TOMBSTONES_KEY = "httpLeaveTombstones";
const HTTP_RATE_BUCKETS_KEY = "httpRateBuckets";
const DISPLAY_NAMES_KEY = "displayNames";
const SNAPSHOT_REVISION_KEY = "snapshotRevision";
const CAPACITY_LEASE_ID_KEY = "capacityLeaseId";
const CAPACITY_PHASE_KEY = "capacityPhase";
const CAPACITY_PROVISIONING_SINCE_KEY = "capacityProvisioningSince";
const PENDING_CAPACITY_RELEASE_KEY = "pendingCapacityRelease";
const RETIRED_ROOM_STATE_KEYS = [
  ROOM_STORAGE_KEY,
  VACANT_SINCE_KEY,
  HTTP_LEASES_KEY,
  HTTP_LEAVE_TOMBSTONES_KEY,
  HTTP_RATE_BUCKETS_KEY,
  DISPLAY_NAMES_KEY,
  SNAPSHOT_REVISION_KEY,
  CAPACITY_LEASE_ID_KEY,
  CAPACITY_PHASE_KEY,
  CAPACITY_PROVISIONING_SINCE_KEY,
] as const;
const VACANT_ROOM_GRACE_MS = 60_000;
const CAPACITY_RECONCILE_MS = 60_000;
const CAPACITY_RELEASE_RETRY_MS = 10_000;
const HTTP_LEASE_MS = 15_000;
const HTTP_LEASE_PERSIST_INTERVAL_MS = 5_000;
// Persisted lease still covers a 24s stream plus 8s reconnect budget
// even when the last checkpoint is almost ten seconds old.
const EXTENDED_LEASE_MS = 42_000;
const EXTENDED_CHECKPOINT_MS = 10_000;
const MAX_CONNECTIONS_PER_GUEST = 4;
const MAX_CONNECTIONS_PER_ROOM = 16;
const MAX_SPECTATOR_CONNECTIONS_PER_ROOM = 8;
const MAX_HTTP_LEAVE_TOMBSTONES = 64;
// Keep the fence for the same bounded reconnect grace used by the Room. This
// covers requests delayed beyond the client request timeout without retaining
// connection scopes for the lifetime of the Room.
const HTTP_LEAVE_TOMBSTONE_MS = VACANT_ROOM_GRACE_MS;
const MAX_PLAYER_CONNECTIONS_PER_ROOM =
  MAX_CONNECTIONS_PER_ROOM - MAX_SPECTATOR_CONNECTIONS_PER_ROOM;
// The room-wide ceiling remains fixed for resource safety. Independent player
// and Spectator pools keep reconnect traffic from consuming the audience
// budget, while the per-Guest cap prevents one identity from consuming either.
const INTERNAL_GUEST_HEADER = "X-Internal-Guest-Id";
const INTERNAL_DISPLAY_NAME_HEADER = "X-Internal-Display-Name";
const MAX_MESSAGE_BYTES = 4_096;
const RATE_CAPACITY = 20;
const RATE_REFILL_PER_MS = 10 / 1_000;
// The per-Guest bucket keeps multiple sockets from multiplying the allowance
// of the same signed session. It is intentionally an isolate-local soft
// boundary; the connection attachment remains the hibernation-safe bucket.
const MAX_WEBSOCKET_GUEST_RATE_BUCKETS = 256;
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/u;

function isInitializePayload(value: unknown): value is InitializePayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.roomId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/u.test(payload.roomId) &&
    typeof payload.gameType === "string" &&
    typeof payload.ruleSetId === "string" &&
    typeof payload.capacityLeaseId === "string" &&
    /^[0-9a-f-]{36}$/u.test(payload.capacityLeaseId) &&
    Object.keys(payload).every((key) =>
      ["roomId", "gameType", "ruleSetId", "capacityLeaseId"].includes(key),
    ) &&
    isCreatableRuleSet(payload.gameType, payload.ruleSetId)
  );
}

function validGuestId(value: string | null): value is string {
  return (
    value !== null &&
    (/^[0-9a-f-]{36}$/u.test(value) || /^guest-[\w-]{1,48}$/u.test(value))
  );
}

function readInternalDisplayName(request: Request, guestId: string): string {
  const encoded = request.headers.get(INTERNAL_DISPLAY_NAME_HEADER);
  if (encoded !== null) {
    try {
      const normalized = normalizeDisplayName(decodeURIComponent(encoded));
      if (normalized !== null) return normalized;
    } catch {
      // The Worker normally sends a percent-encoded, already validated value.
    }
  }
  return defaultDisplayName(guestId);
}

function isHttpConnectionEnvelope(
  value: unknown,
): value is HttpConnectionEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const envelope = value as Record<string, unknown>;
  return (
    envelope.v === PROTOCOL_VERSION &&
    typeof envelope.connectionId === "string" &&
    CONNECTION_ID_PATTERN.test(envelope.connectionId) &&
    (envelope.waitMs === undefined || (typeof envelope.waitMs === "number" &&
      Number.isSafeInteger(envelope.waitMs) && envelope.waitMs > 0 && envelope.waitMs <= LONG_POLL_MS)) &&
    (envelope.base === undefined || (typeof envelope.base === "string" && envelope.base.length <= 64)) &&
    (envelope.sinceSnapshotRevision === undefined ||
      (Number.isSafeInteger(envelope.sinceSnapshotRevision) &&
        (envelope.sinceSnapshotRevision as number) >= 0))
  );
}

function isHttpCommandEnvelope(value: unknown): value is HttpCommandEnvelope {
  return isHttpConnectionEnvelope(value) && "command" in value;
}

function httpLeaveTombstoneKey(guestId: string, connectionId: string): string {
  return `${guestId}\u0000${connectionId}`;
}

export class GameRoom extends DurableObject<GameRoomEnv> {
  private room: StoredRoom | null = null;
  private httpLeases: HttpLeases = {};
  private httpLeaveTombstones: HttpLeaveTombstones = {};
  private httpRateBuckets: HttpRateBuckets = {};
  private readonly websocketGuestRateBuckets: WebSocketGuestRateBuckets =
    new Map();
  private displayNames: Record<string, string> = {};
  private snapshotRevision = 0;
  private capacityLeaseId: string | null = null;
  private capacityPhase: "provisioning" | "active" | null = null;
  private capacityProvisioningSince: number | null = null;
  private pendingCapacityRelease: PendingCapacityRelease | null = null;
  private discarding = false;
  private roomEventTail: Promise<void> = Promise.resolve();
  private readonly runtime: RoomRuntime;
  private snapshotCache = new Map<string, RoomSnapshot>();
  private previousViews = new Map<string, RoomSnapshot>();
  private readonly deltas = new Map<string, RoomDelta | RoomSnapshot>();
  private readonly socketViews = new WeakMap<WebSocket, string>();
  private readonly subscriptions = new HttpSubscriptions();

  constructor(ctx: DurableObjectState, env: GameRoomEnv) {
    super(ctx, env);
    this.runtime = new RoomRuntime({
      currentRoom: () => this.room,
      persist: (room, advanceSnapshotRevision) =>
        this.persist(room, advanceSnapshotRevision),
      broadcastSnapshots: () => this.broadcastSnapshots(),
      randomSeed: () => crypto.randomUUID(),
    });
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    void this.ctx.blockConcurrencyWhile(async () => {
      const storedRoom =
        (await this.ctx.storage.get<PersistedRoom>(ROOM_STORAGE_KEY)) ?? null;
      if (storedRoom === null) {
        this.room = null;
      } else {
        const storedRules = getGameRules(storedRoom.ruleSetId);
        if (storedRules === null) {
          throw new Error(
            `Stored Room has unknown rules: ${storedRoom.ruleSetId}`,
          );
        }
        this.room = hydrateStoredRoom(storedRoom, storedRules);
      }
      this.httpLeases =
        (await this.ctx.storage.get<HttpLeases>(HTTP_LEASES_KEY)) ?? {};
      this.httpLeaveTombstones =
        (await this.ctx.storage.get<HttpLeaveTombstones>(
          HTTP_LEAVE_TOMBSTONES_KEY,
        )) ?? {};
      this.httpRateBuckets =
        (await this.ctx.storage.get<HttpRateBuckets>(HTTP_RATE_BUCKETS_KEY)) ??
        {};
      this.displayNames =
        (await this.ctx.storage.get<Record<string, string>>(
          DISPLAY_NAMES_KEY,
        )) ?? {};
      this.snapshotRevision =
        (await this.ctx.storage.get<number>(SNAPSHOT_REVISION_KEY)) ?? 0;
      this.capacityLeaseId =
        (await this.ctx.storage.get<string>(CAPACITY_LEASE_ID_KEY)) ?? null;
      this.capacityPhase =
        (await this.ctx.storage.get<"provisioning" | "active">(
          CAPACITY_PHASE_KEY,
        )) ?? null;
      this.capacityProvisioningSince =
        (await this.ctx.storage.get<number>(
          CAPACITY_PROVISIONING_SINCE_KEY,
        )) ?? null;
      this.pendingCapacityRelease =
        (await this.ctx.storage.get<PendingCapacityRelease>(
          PENDING_CAPACITY_RELEASE_KEY,
        )) ?? null;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const result = await this.withRoomEventLock(() => this.handleFetch(request));
    return "pending" in result ? result.pending : result;
  }

  private async handleFetch(request: Request): Promise<Response | PendingPoll> {
    const url = new URL(request.url);
    const guestId = request.headers.get(INTERNAL_GUEST_HEADER);
    if (!validGuestId(guestId)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const displayName = readInternalDisplayName(request, guestId);

    if (url.pathname === "/initialize" && request.method === "POST") {
      return this.initialize(request, guestId, displayName);
    }
    if (url.pathname === "/websocket") {
      return this.handleWebSocket(request, guestId, displayName);
    }
    if ((url.pathname === "/sync" || url.pathname === "/events") && request.method === "POST") {
      return this.handleHttpSync(request, guestId, displayName, url.pathname === "/events");
    }
    if (url.pathname === "/command" && request.method === "POST") {
      return this.handleHttpCommand(request, guestId);
    }
    if (url.pathname === "/leave" && request.method === "POST") {
      return this.handleHttpLeave(request, guestId);
    }
    return new Response("Not found", { status: 404 });
  }

  private async handleHttpSync(
    request: Request,
    guestId: string,
    displayName: string,
    stream: boolean,
  ): Promise<Response | PendingPoll> {
    const value = await this.readHttpJson(request);
    if (!isHttpConnectionEnvelope(value)) {
      return this.httpError("protocol.invalid_message");
    }
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    if (this.hasHttpLeaveTombstone(guestId, value.connectionId, now)) {
      return this.httpError("room.connection_required");
    }
    const admission = await this.admitActivity({
      transport: "http_sync",
      guestId,
      connectionId: value.connectionId,
      now,
    });
    if (!admission.ok) return this.httpError(admission.code);
    if (this.room === null) return this.httpError("room.expired");
    // Only a request that passes both envelope validation and connection
    // admission may promote a provisional capacity lease.
    const capacityAdmission = await this.ensureRoomCapacity();
    if (capacityAdmission !== "ready") {
      return this.httpError(
        capacityAdmission === "expired"
          ? "room.expired"
          : "room.capacity_unavailable",
      );
    }
    const prunedExpiredLeases = await this.pruneExpiredHttpLeases(now, false);
    const wasOnline = this.isGuestOnline(guestId, now);
    const existing = this.httpLeases[value.connectionId];
    if (existing !== undefined && existing.guestId !== guestId) {
      if (prunedExpiredLeases.changed) await this.persistHttpLeases();
      return this.httpError("room.connection_conflict");
    }
    let room = this.room;
    let snapshotChanged =
      prunedExpiredLeases.visibleChange || (existing === undefined && !wasOnline);
    let snapshotAlreadyAdvanced = false;
    if (existing === undefined) {
      const rules = getGameRules(room.ruleSetId);
      if (rules === null) {
        if (prunedExpiredLeases.changed) await this.persistHttpLeases();
        return this.httpError("room.rule_mismatch");
      }
      const joined = joinRoom(
        room,
        guestId,
        rules,
        now,
        crypto.randomUUID(),
      );
      if (!joined.ok && joined.code !== "room.full") {
        if (prunedExpiredLeases.changed) await this.persistHttpLeases();
        return this.httpError(joined.code);
      }
      const admittedRoom = joined.ok ? joined.room : room;
      const prospectiveSeat = getGuestSeat(admittedRoom, guestId);
      const switching = this.hasSocketScope(guestId, value.connectionId);
      if (!switching && this.atConnectionLimit(guestId, now, prospectiveSeat)) {
        if (prunedExpiredLeases.changed) await this.persistHttpLeases();
        return this.httpError("room.too_many_connections");
      }
      room = admittedRoom;
      if (joined.ok) {
        if (joined.changed && !(switching && joined.broadcast === false)) {
          const advanceSnapshotRevision = joined.broadcast !== false;
          await this.persist(room, advanceSnapshotRevision);
          snapshotAlreadyAdvanced = advanceSnapshotRevision;
          snapshotChanged = snapshotChanged || advanceSnapshotRevision;
        }
      }
    }
    const seat = getGuestSeat(room, guestId);

    snapshotChanged =
      (await this.upsertDisplayName(guestId, displayName)) || snapshotChanged;
    const extended = stream || value.waitMs !== undefined || value.delta === DELTA_VERSION;
    const shouldPersistLease = existing === undefined || extended !== !!existing.extended ||
      now - (existing.lastPersistedAt ?? existing.lastSeenAt) >=
        (extended ? EXTENDED_CHECKPOINT_MS : HTTP_LEASE_PERSIST_INTERVAL_MS);
    this.httpLeases[value.connectionId] = {
      guestId, seat, extended, lastSeenAt: now,
      expiresAt: now + (extended ? EXTENDED_LEASE_MS : HTTP_LEASE_MS),
      lastPersistedAt: shouldPersistLease ? now : existing.lastPersistedAt,
    };
    this.subscriptions.close(value.connectionId, guestId);
    if (shouldPersistLease || prunedExpiredLeases.changed) {
      await this.persistHttpLeases();
      if (seat === null) {
        if (this.hasLivePlayers(now)) await this.scheduleNextAlarm(now);
        else await this.markVacant(now);
      } else {
        await this.markOccupied();
      }
    }
    if (snapshotChanged) {
      if (!snapshotAlreadyAdvanced) await this.markSnapshotChanged();
      this.broadcastSnapshots();
    }
    const delta = value.delta === DELTA_VERSION;
    const base = delta && value.sinceSnapshotRevision !== undefined &&
      (value.sinceSnapshotRevision === this.snapshotRevision ||
        value.sinceSnapshotRevision === this.snapshotRevision - 1) ? value.base : undefined;
    const unchanged = value.sinceSnapshotRevision === this.snapshotRevision &&
      (value.delta === undefined || (delta && base !== undefined &&
        this.snapshotCache.get(guestId)?.viewId === base));
    if (stream) {
      return this.subscriptions.stream(value.connectionId, guestId, base,
        unchanged ? null : this.updateFor(guestId, delta, base), request.signal);
    }
    const headers = {
      "X-Snapshot-Revision": String(this.snapshotRevision),
      ...(value.waitMs ? { "X-Room-Poll": "1" } : {}),
    };
    if (unchanged) {
      if (value.waitMs) {
        return this.subscriptions.poll(value.connectionId, guestId, base,
          this.snapshotRevision, value.waitMs, request.signal);
      }
      return new Response(null, { status: 204, headers });
    }
    return Response.json(this.updateFor(guestId, delta, base), { headers });
  }

  private async handleHttpCommand(
    request: Request,
    guestId: string,
  ): Promise<Response> {
    const value = await this.readHttpJson(request);
    if (!isHttpCommandEnvelope(value)) {
      return this.httpError("protocol.invalid_message");
    }
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    if (this.hasHttpLeaveTombstone(guestId, value.connectionId, now)) {
      return this.httpError("room.connection_required", guestId);
    }
    const command = parseClientCommand(value.command);
    if (command === null || command.type === "leave") {
      return this.httpError("protocol.invalid_message");
    }
    const actionId =
      command.type === "game_action" ? command.actionId : undefined;
    const admission = await this.admitActivity({
      transport: "http_command",
      guestId,
      connectionId: value.connectionId,
      now,
    });
    if (!admission.ok) {
      return this.httpError(admission.code, guestId, actionId);
    }
    const capacityAdmission = await this.ensureRoomCapacity();
    if (capacityAdmission !== "ready") {
      return this.httpError(
        capacityAdmission === "expired"
          ? "room.expired"
          : "room.capacity_unavailable",
        guestId,
        actionId,
      );
    }
    // Admission guarantees a current Room and an unexpired, matching lease.
    if (this.room === null) return this.httpError("room.expired");
    const lease = this.httpLeases[value.connectionId];
    if (lease === undefined) {
      return this.httpError("room.connection_required", guestId, actionId);
    }
    if (lease.seat === null) {
      return this.httpError("room.spectator_read_only", guestId, actionId);
    }
    const bucket = this.httpRateBuckets[guestId] ?? {
      tokens: RATE_CAPACITY,
      lastRefillAt: now,
    };
    const replenished = Math.min(
      RATE_CAPACITY,
      bucket.tokens + (now - bucket.lastRefillAt) * RATE_REFILL_PER_MS,
    );
    const shouldPersistLease =
      now - (lease.lastPersistedAt ?? lease.lastSeenAt) >=
      (lease.extended ? EXTENDED_CHECKPOINT_MS : HTTP_LEASE_PERSIST_INTERVAL_MS);
    this.httpLeases[value.connectionId] = {
      ...lease,
      lastSeenAt: now,
      expiresAt: now + (lease.extended ? EXTENDED_LEASE_MS : HTTP_LEASE_MS),
      lastPersistedAt: shouldPersistLease
        ? now
        : lease.lastPersistedAt,
    };
    this.httpRateBuckets[guestId] = {
      tokens: replenished >= 1 ? replenished - 1 : replenished,
      lastRefillAt: now,
    };
    await this.ctx.storage.put({
      [HTTP_RATE_BUCKETS_KEY]: this.httpRateBuckets,
      ...(shouldPersistLease ? { [HTTP_LEASES_KEY]: this.httpLeases } : {}),
    });
    if (shouldPersistLease) await this.markOccupied();
    if (replenished < 1) {
      return this.httpError("protocol.rate_limited", guestId, actionId);
    }
    const decision = await this.runtime.executeCommand(
      guestId,
      command,
      now,
      value.connectionId,
    );
    if (!decision.ok) {
      return this.httpError(
        decision.code,
        guestId,
        actionId,
      );
    }
    return Response.json(this.updateFor(guestId, value.delta === DELTA_VERSION, value.base));
  }

  private async handleHttpLeave(
    request: Request,
    guestId: string,
  ): Promise<Response> {
    const value = await this.readHttpJson(request);
    if (!isHttpConnectionEnvelope(value)) {
      return this.httpError("protocol.invalid_message");
    }
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    if (this.hasHttpLeaveTombstone(guestId, value.connectionId, now)) {
      const acknowledgement: LeftMessage = {
        v: PROTOCOL_VERSION,
        type: "left",
      };
      return Response.json(acknowledgement);
    }
    if (this.room === null || this.discarding) {
      const acknowledgement: LeftMessage = {
        v: PROTOCOL_VERSION,
        type: "left",
      };
      return Response.json(acknowledgement);
    }
    const lease = this.httpLeases[value.connectionId];
    const ownsLease = lease !== undefined && lease.guestId === guestId;
    // A pagehide beacon for a connection that never successfully synced must
    // be harmless. In particular, do not activate a provisional or legacy
    // Room merely because a cleanup request arrived first.
    if (!ownsLease && !this.hasSocketScope(guestId, value.connectionId)) {
      await this.closeHttpConnectionScope(guestId, value.connectionId, now);
      await this.scheduleNextAlarm(now);
      const acknowledgement: LeftMessage = {
        v: PROTOCOL_VERSION,
        type: "left",
      };
      return Response.json(acknowledgement);
    }
    if (
      this.capacityPhase !== "provisioning" ||
      this.pendingCapacityRelease !== null
    ) {
      const capacityAdmission = await this.ensureRoomCapacity();
      if (capacityAdmission !== "ready") {
        return this.httpError(
          capacityAdmission === "expired"
            ? "room.expired"
            : "room.capacity_unavailable",
        );
      }
    }
    const wasPlayer = getGuestSeat(this.room, guestId) !== null;
    const leaveAt = Date.now();
    const wasOnline = this.isGuestOnline(guestId, leaveAt);
    await this.closeHttpConnectionScope(
      guestId,
      value.connectionId,
      leaveAt,
    );
    if (this.room !== null) {
      const displayNamesChanged =
        await this.pruneOfflineSpectatorDisplayNames(leaveAt);
      const hasPlayers = this.hasLivePlayers(leaveAt);
      if (!hasPlayers && wasPlayer) {
        await this.discardRoom();
      } else if (hasPlayers) {
        await this.markOccupied();
      } else {
        await this.markVacant(leaveAt);
      }
      if (
        this.room !== null &&
        (displayNamesChanged ||
          wasOnline !== this.isGuestOnline(guestId, leaveAt))
      ) {
        await this.markSnapshotChanged();
        this.broadcastSnapshots();
      }
    }
    const acknowledgement: LeftMessage = {
      v: PROTOCOL_VERSION,
      type: "left",
    };
    return Response.json(acknowledgement);
  }

  private async readHttpJson(request: Request): Promise<unknown | null> {
    const result = await readBoundedJson(request, MAX_MESSAGE_BYTES);
    return result.ok ? result.value : null;
  }

  private async isVacancyExpired(now: number): Promise<boolean> {
    if (this.room === null || this.discarding) return true;
    if (
      this.livePlayerSockets().length > 0 ||
      this.activePlayerHttpLeases(now).length > 0
    ) {
      return false;
    }
    let vacantSince = await this.ctx.storage.get<number>(VACANT_SINCE_KEY);
    if (vacantSince === undefined) {
      const lastHttpSeenAt = Object.values(this.httpLeases)
        .filter((lease) => lease.seat !== null)
        .reduce(
          (latest, lease) => Math.max(latest, lease.lastSeenAt),
          0,
        );
      if (lastHttpSeenAt === 0) return false;
      vacantSince = lastHttpSeenAt;
      await this.ctx.storage.put(VACANT_SINCE_KEY, vacantSince);
    }
    if (now < vacantSince + VACANT_ROOM_GRACE_MS) return false;
    await this.discardRoom();
    return true;
  }

  private async admitActivity({
    transport,
    guestId,
    connectionId,
    socketSeat,
    now,
    retireExpired = true,
  }: {
    transport: RoomActivityTransport;
    guestId: string;
    connectionId?: string;
    socketSeat?: PlatformSeatId | null;
    now: number;
    retireExpired?: boolean;
  }): Promise<ReturnType<typeof admitRoomActivity>> {
    const admission = admitRoomActivity({
      transport,
      room: this.room,
      discarding: this.discarding,
      guestId,
      connectionId,
      httpLeases: this.httpLeases,
      socketSeat,
      now,
    });
    if (!admission.ok) {
      if (
        admission.code === "room.expired" &&
        retireExpired &&
        this.room !== null &&
        !this.discarding &&
        now >= this.room.expiresAt
      ) {
        await this.discardRoom();
      }
      return admission;
    }
    if (await this.isVacancyExpired(now)) {
      return { ok: false, code: "room.expired" };
    }
    return admission;
  }

  private async pruneExpiredHttpLeases(
    now: number,
    persist = true,
  ): Promise<HttpLeasePruneResult> {
    const expiredConnectionIds = Object.entries(this.httpLeases)
      .filter(([, lease]) => lease.expiresAt <= now)
      .map(([connectionId]) => connectionId);
    if (expiredConnectionIds.length === 0) {
      return { changed: false, visibleChange: false };
    }
    const expiredGuestIds = new Set(
      expiredConnectionIds.map(
        (connectionId) => this.httpLeases[connectionId]!.guestId,
      ),
    );
    // Include the soon-to-be-pruned leases in the "before" view. This lets us
    // distinguish an expired duplicate tab from the last visible connection
    // of a Guest; only the latter changes the public snapshot.
    const onlineBefore = this.onlineGuestIds(now, true);
    for (const connectionId of expiredConnectionIds) {
      this.subscriptions.close(connectionId, this.httpLeases[connectionId]!.guestId, "room.connection_required");
      delete this.httpLeases[connectionId];
    }
    if (persist) await this.persistHttpLeases();
    await this.pruneOfflineSpectatorDisplayNames(now);
    const onlineAfter = this.onlineGuestIds(now);
    return {
      changed: true,
      visibleChange: [...expiredGuestIds].some(
        (guestId) => onlineBefore.has(guestId) !== onlineAfter.has(guestId),
      ),
    };
  }

  private pruneExpiredHttpLeaveTombstones(now: number): boolean {
    let changed = false;
    for (const [key, expiresAt] of Object.entries(
      this.httpLeaveTombstones,
    )) {
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        delete this.httpLeaveTombstones[key];
        changed = true;
      }
    }
    return changed;
  }

  private hasHttpLeaveTombstone(
    guestId: string,
    connectionId: string,
    now: number,
  ): boolean {
    const expiresAt =
      this.httpLeaveTombstones[httpLeaveTombstoneKey(guestId, connectionId)];
    return typeof expiresAt === "number" && expiresAt > now;
  }

  private nextHttpLeaveTombstoneExpiry(now: number): number | null {
    let next: number | null = null;
    for (const expiresAt of Object.values(this.httpLeaveTombstones)) {
      if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
      if (next === null || expiresAt < next) next = expiresAt;
    }
    return next;
  }

  private async persistHttpLeaveTombstones(): Promise<void> {
    await this.ctx.storage.put(
      HTTP_LEAVE_TOMBSTONES_KEY,
      this.httpLeaveTombstones,
    );
  }

  /**
   * Atomically closes one browser connection scope and fences requests that
   * were already in flight when Leave was sent. The composite tombstone key
   * deliberately leaves other tabs and other Guests untouched.
   */
  private async closeHttpConnectionScope(
    guestId: string,
    connectionId: string,
    now: number,
  ): Promise<void> {
    this.pruneExpiredHttpLeaveTombstones(now);
    const tombstoneKey = httpLeaveTombstoneKey(guestId, connectionId);
    const existingTombstone = this.httpLeaveTombstones[tombstoneKey] ?? 0;
    const nextTombstones: HttpLeaveTombstones = {
      ...this.httpLeaveTombstones,
      [tombstoneKey]: Math.max(
        existingTombstone,
        now + HTTP_LEAVE_TOMBSTONE_MS,
      ),
    };
    if (
      existingTombstone <= now &&
      Object.keys(nextTombstones).length > MAX_HTTP_LEAVE_TOMBSTONES
    ) {
      const oldestKey = Object.entries(nextTombstones).reduce(
        (oldest, [candidateKey, expiresAt]) =>
          expiresAt < oldest[1] ? [candidateKey, expiresAt] : oldest,
        ["", Number.POSITIVE_INFINITY] as [string, number],
      )[0];
      if (oldestKey !== "") delete nextTombstones[oldestKey];
    }
    const lease = this.httpLeases[connectionId];
    const nextHttpLeases = { ...this.httpLeases };
    if (lease !== undefined && lease.guestId === guestId) {
      delete nextHttpLeases[connectionId];
    }
    await this.ctx.storage.transaction(async (transaction) => {
      if (lease !== undefined && lease.guestId === guestId) {
        await transaction.put(HTTP_LEASES_KEY, nextHttpLeases);
      }
      await transaction.put(HTTP_LEAVE_TOMBSTONES_KEY, nextTombstones);
    });
    if (lease !== undefined && lease.guestId === guestId) {
      this.httpLeases = nextHttpLeases;
    }
    this.httpLeaveTombstones = nextTombstones;
    this.subscriptions.close(connectionId, guestId, "room.connection_required");
    // A recovery probe can still be open when HTTPS Leave reaches the room.
    for (const socket of this.liveSockets()) {
      const attachment = socket.deserializeAttachment() as SocketAttachment;
      if (attachment.guestId === guestId && attachment.actionScope === connectionId) {
        socket.serializeAttachment({ ...attachment, leaving: true });
        socket.close(1000, "left");
      }
    }
  }

  private async persistHttpLeases(): Promise<void> {
    await this.ctx.storage.put(HTTP_LEASES_KEY, this.httpLeases);
  }

  private httpError(
    code: string,
    guestId?: string,
    actionId?: string,
  ): Response {
    const error: ServerError = {
      v: PROTOCOL_VERSION,
      type: "error",
      code,
      ...(actionId === undefined ? {} : { actionId }),
      ...(guestId !== undefined && this.room !== null
        ? { snapshot: this.snapshotFor(guestId) }
        : {}),
    };
    return Response.json(error);
  }

  private async initialize(
    request: Request,
    guestId: string,
    displayName: string,
  ): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (!isInitializePayload(payload)) {
      return new Response("Unsupported game", { status: 400 });
    }
    if (this.pendingCapacityRelease !== null) {
      await this.retryPendingCapacityRelease();
      if (this.pendingCapacityRelease !== null) {
        return new Response("Room retirement is pending", { status: 409 });
      }
    }
    if (this.room !== null) {
      if (!this.matchesInitialization(payload, guestId)) {
        return new Response("Room already exists", { status: 409 });
      }
      if (
        this.capacityPhase === "provisioning" &&
        this.capacityProvisioningSince !== null &&
        Date.now() >=
          this.capacityProvisioningSince + ROOM_PROVISIONAL_LEASE_MS
      ) {
        await this.discardRoom();
        return new Response("Room capacity lease expired", { status: 503 });
      }
      this.displayNames[guestId] = displayName;
      await this.ctx.storage.put(DISPLAY_NAMES_KEY, this.displayNames);
      if (this.capacityPhase === "active") {
        return Response.json({ ok: true }, { status: 201 });
      }
      const confirmed = await this.confirmProvisionalCapacity();
      if (!confirmed) {
        await this.discardRoom();
        return new Response("Room capacity lease unavailable", {
          status: 503,
        });
      }
      // Keep a retry idempotent without promoting an unconnected Room to a
      // long-lived active lease. The first Room connection activates the
      // provisional lease; if both the response and the retry are lost, the
      // provisional directory alarm can reclaim the Room safely.
      return Response.json({ ok: true }, { status: 201 });
    }
    const rules = getGameRules(payload.ruleSetId)!;
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    const room = createRoom({
      roomId: payload.roomId,
      creatorGuestId: guestId,
      rules,
      now,
    });
    this.capacityLeaseId = payload.capacityLeaseId;
    this.capacityPhase = "provisioning";
    this.capacityProvisioningSince = now;
    this.displayNames[guestId] = displayName;
    try {
      await this.ctx.storage.transaction(async (transaction) => {
        await transaction.put(ROOM_STORAGE_KEY, room);
        await transaction.put(DISPLAY_NAMES_KEY, this.displayNames);
        await transaction.put(SNAPSHOT_REVISION_KEY, 0);
        await transaction.put(VACANT_SINCE_KEY, now);
        await transaction.put(CAPACITY_LEASE_ID_KEY, this.capacityLeaseId);
        await transaction.put(CAPACITY_PHASE_KEY, "provisioning");
        await transaction.put(CAPACITY_PROVISIONING_SINCE_KEY, now);
        const leaveTombstoneExpiry = this.nextHttpLeaveTombstoneExpiry(now);
        const initialAlarm = Math.min(
          room.expiresAt,
          now + ROOM_PROVISIONAL_LEASE_MS,
          leaveTombstoneExpiry ?? Number.POSITIVE_INFINITY,
        );
        if ((await transaction.getAlarm()) !== initialAlarm) {
          await transaction.setAlarm(initialAlarm);
        }
      });
      this.room = room;
    } catch {
      this.room = null;
      this.displayNames = {};
      this.capacityLeaseId = null;
      this.capacityPhase = null;
      this.capacityProvisioningSince = null;
      throw new Error("Room initialization outcome is unknown");
    }
    const confirmed = await this.confirmProvisionalCapacity();
    if (!confirmed) {
      await this.discardRoom();
      return new Response("Room capacity lease unavailable", {
        status: 503,
      });
    }
    // Initialization only creates a provisional lease. The first connection
    // activates it after the browser has received the Room URL. This bounds
    // the lifetime of a Room whose creation response is lost or whose page is
    // closed before it can connect.
    return Response.json({ ok: true }, { status: 201 });
  }

  private matchesInitialization(
    payload: InitializePayload,
    guestId: string,
  ): boolean {
    if (
      this.room === null ||
      this.room.roomId !== payload.roomId ||
      this.room.gameType !== payload.gameType ||
      this.room.ruleSetId !== payload.ruleSetId ||
      getGuestSeat(this.room, guestId) !== SEAT_A
    ) {
      return false;
    }
    return this.capacityLeaseId === payload.capacityLeaseId;
  }

  private async handleWebSocket(
    request: Request,
    guestId: string,
    displayName: string,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const websocketUrl = new URL(request.url);
    const connectionIds = websocketUrl.searchParams.getAll("connectionId");
    const requestedConnectionId = connectionIds[0];
    if (
      connectionIds.length !== 1 ||
      requestedConnectionId === undefined ||
      !CONNECTION_ID_PATTERN.test(requestedConnectionId)
    ) {
      return this.rejectedSocket("room.invalid_request");
    }
    // HTTP fallback and WebSocket commands share one browser connection's
    // action sequence. The query value is supplied by the same page-local
    // connection ID used in the HTTP envelope; never accept an arbitrary
    // string as a journal key.
    const actionScope = requestedConnectionId;
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    if (this.hasHttpLeaveTombstone(guestId, actionScope, now)) {
      return this.rejectedSocket("room.connection_required");
    }
    const admission = await this.admitActivity({
      transport: "websocket_connect",
      guestId,
      now,
    });
    if (!admission.ok) return this.rejectedSocket(admission.code);
    if (this.room === null) return this.rejectedSocket("room.expired");
    const capacityAdmission = await this.ensureRoomCapacity();
    if (capacityAdmission !== "ready") {
      return this.rejectedSocket(
        capacityAdmission === "expired"
          ? "room.expired"
          : "room.capacity_unavailable",
      );
    }
    const expiredLeasesPruned = await this.pruneExpiredHttpLeases(now);
    const rules = getGameRules(this.room.ruleSetId);
    if (rules === null) {
      return this.rejectedSocket("room.rule_mismatch");
    }

    const wasOnline = this.isGuestOnline(guestId, now);
    const joined = joinRoom(
      this.room,
      guestId,
      rules,
      now,
      crypto.randomUUID(),
    );
    if (!joined.ok && joined.code !== "room.full") {
      return this.rejectedSocket(joined.code);
    }
    const admittedRoom = joined.ok ? joined.room : this.room;
    const prospectiveSeat = getGuestSeat(admittedRoom, guestId);
    if (this.atConnectionLimit(guestId, now, prospectiveSeat, actionScope)) {
      return this.rejectedSocket("room.too_many_connections");
    }
    const displayNameChanged = await this.upsertDisplayName(
      guestId,
      displayName,
    );
    // An in-place recovery probe already has an active HTTP lease. It
    // must not rewrite a large room just to refresh join metadata.
    const probing = this.httpLeases[actionScope]?.guestId === guestId;
    const roomChanged = joined.ok && joined.changed && !(probing && joined.broadcast === false);
    const shouldAdvanceSnapshot = roomChanged && joined.broadcast !== false;
    if (roomChanged) {
      await this.persist(admittedRoom, shouldAdvanceSnapshot);
    }
    const seat = getGuestSeat(admittedRoom, guestId);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      guestId,
      seat,
      actionScope,
      delta: websocketUrl.searchParams.get("delta") === String(DELTA_VERSION),
      tokens: RATE_CAPACITY,
      lastRefillAt: Date.now(),
    } satisfies SocketAttachment);
    if (seat === null) {
      if (this.hasLivePlayers(now)) await this.scheduleNextAlarm(now);
      else await this.markVacant(now);
    } else {
      await this.markOccupied();
    }
    if (
      !shouldAdvanceSnapshot &&
      (displayNameChanged || !wasOnline || expiredLeasesPruned.visibleChange)
    ) {
      await this.markSnapshotChanged();
    }
    this.sendUpdate(server, server.deserializeAttachment() as SocketAttachment);
    if (
      shouldAdvanceSnapshot ||
      displayNameChanged ||
      !wasOnline ||
      expiredLeasesPruned.visibleChange
    ) {
      this.broadcastSnapshots(server);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private rejectedSocket(code: string): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const error: ServerError = { v: PROTOCOL_VERSION, type: "error", code };
    server.send(JSON.stringify(error));
    server.close(1008, code.slice(0, 120));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await this.withRoomEventLock(async () => {
      const capacityAdmission = await this.ensureRoomCapacity();
      if (capacityAdmission !== "ready") {
        const code =
          capacityAdmission === "expired"
            ? "room.expired"
            : "room.capacity_unavailable";
        if (socket.readyState === WebSocket.OPEN) {
          this.sendError(socket, code);
          socket.close(1008, code);
        }
        return;
      }
      await this.handleWebSocketMessage(socket, message);
    });
  }

  private async handleWebSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const attachment =
      socket.deserializeAttachment() as SocketAttachment | null;
    if (attachment === null || !validGuestId(attachment.guestId)) {
      socket.close(1008, "Missing connection state");
      return;
    }
    if (attachment.actionScope === undefined) {
      // Do not let a hibernated pre-scope socket manufacture a fresh journal
      // namespace. The browser will reconnect with a validated connectionId.
      socket.close(1008, "Missing connection scope");
      return;
    }
    const now = Date.now();
    this.pruneExpiredHttpLeaveTombstones(now);
    if (
      this.hasHttpLeaveTombstone(
        attachment.guestId,
        attachment.actionScope,
        now,
      )
    ) {
      if (socket.readyState === WebSocket.OPEN) {
        this.sendError(socket, "room.connection_required");
        socket.close(1008, "Connection scope closed");
      }
      return;
    }
    const admission = await this.admitActivity({
      transport: "websocket_message",
      guestId: attachment.guestId,
      socketSeat: attachment.seat,
      now,
      retireExpired: false,
    });
    if (!admission.ok) {
      if (socket.readyState === WebSocket.OPEN) {
        this.sendError(socket, admission.code);
      }
      if (admission.code === "room.expired") {
        await this.discardRoom();
      } else if (socket.readyState < WebSocket.CLOSING) {
        socket.close(1008, admission.code);
      }
      return;
    }
    if (typeof message !== "string") {
      socket.close(1003, "Text messages only");
      return;
    }
    const hasRateToken = this.consumeRateToken(socket, attachment);
    if (new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES) {
      this.sendError(
        socket,
        hasRateToken
          ? "protocol.message_too_large"
          : "protocol.rate_limited",
      );
      return;
    }

    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch {
      this.sendError(
        socket,
        hasRateToken ? "protocol.invalid_message" : "protocol.rate_limited",
      );
      return;
    }
    const command = parseClientCommand(value);
    if (command === null) {
      this.sendError(
        socket,
        hasRateToken ? "protocol.invalid_message" : "protocol.rate_limited",
      );
      return;
    }
    if (command.type !== "leave" && !hasRateToken) {
      this.sendError(
        socket,
        "protocol.rate_limited",
        attachment.guestId,
        command.type === "game_action" ? command.actionId : undefined,
      );
      return;
    }
    if (this.room === null) {
      this.sendError(
        socket,
        "room.expired",
        undefined,
        command.type === "game_action" ? command.actionId : undefined,
      );
      return;
    }
    if (getGuestSeat(this.room, attachment.guestId) !== attachment.seat) {
      socket.close(1008, "Seat no longer matches");
      return;
    }
    if (command.type === "leave") {
      await this.leaveSocket(socket, attachment);
      return;
    }
    if (attachment.seat === null) {
      this.sendError(
        socket,
        "room.spectator_read_only",
        attachment.guestId,
        command.type === "game_action" ? command.actionId : undefined,
      );
      return;
    }
    const decision = await this.runtime.executeCommand(
      attachment.guestId,
      command,
      Date.now(),
      attachment.actionScope,
    );
    if (!decision.ok) {
      this.sendError(
        socket,
        decision.code,
        attachment.guestId,
        command.type === "game_action" ? command.actionId : undefined,
      );
      return;
    }

    if (!decision.changed) {
      this.sendUpdate(socket, attachment);
    }
  }

  async alarm(): Promise<void> {
    await this.withRoomEventLock(() => this.handleAlarm());
  }

  private async handleAlarm(): Promise<void> {
    const now = Date.now();
    if (this.pruneExpiredHttpLeaveTombstones(now)) {
      await this.persistHttpLeaveTombstones();
    }
    if (this.pendingCapacityRelease !== null) {
      await this.retryPendingCapacityRelease();
      return;
    }
    if (this.room === null || this.discarding) return;
    if (this.capacityPhase !== "active") {
      if (
        this.capacityPhase === "provisioning" &&
        this.capacityProvisioningSince !== null &&
        !this.hasLivePlayers(now)
      ) {
        const provisionalExpiresAt =
          this.capacityProvisioningSince + ROOM_PROVISIONAL_LEASE_MS;
        const vacantSince = await this.ctx.storage.get<number>(
          VACANT_SINCE_KEY,
        );
        if (
          vacantSince !== undefined &&
          now >= vacantSince + VACANT_ROOM_GRACE_MS
        ) {
          await this.discardRoom();
          return;
        }
        if (now < provisionalExpiresAt) {
          await this.setAlarmIfChanged(provisionalExpiresAt);
          return;
        }
        await this.discardRoom();
        return;
      }
      const capacityAdmission = await this.ensureRoomCapacity();
      if (capacityAdmission !== "ready") return;
    }
    if (now >= this.room.expiresAt) {
      await this.discardRoom();
      return;
    }
    const expiredLeases = Object.entries(this.httpLeases).filter(
      ([, lease]) => lease.expiresAt <= now,
    );
    const lastHttpSeenAt = expiredLeases
      .filter(([, lease]) => lease.seat !== null)
      .reduce(
        (latest, [, lease]) => Math.max(latest, lease.lastSeenAt),
        0,
    );
    if (expiredLeases.length > 0) {
      const pruneResult = await this.pruneExpiredHttpLeases(now);
      if (pruneResult.visibleChange) {
        await this.markSnapshotChanged();
        this.broadcastSnapshots();
      }
    }
    if (
      this.livePlayerSockets().length > 0 ||
      this.activePlayerHttpLeases(now).length > 0
    ) {
      await this.markOccupied();
      return;
    }
    const storedVacantSince =
      await this.ctx.storage.get<number>(VACANT_SINCE_KEY);
    const vacantSince =
      storedVacantSince ?? (lastHttpSeenAt > 0 ? lastHttpSeenAt : now);
    if (storedVacantSince === undefined) {
      await this.ctx.storage.put(VACANT_SINCE_KEY, vacantSince);
    }
    const discardAt = Math.min(
      this.room.expiresAt,
      vacantSince + VACANT_ROOM_GRACE_MS,
    );
    if (now < discardAt) {
      await this.scheduleNextAlarm(now);
      return;
    }
    await this.discardRoom();
  }

  private async discardRoom(preserveSocket?: WebSocket): Promise<void> {
    if (this.discarding) return;
    this.discarding = true;
    const roomId = this.room?.roomId ?? null;
    const capacityLeaseId = this.capacityLeaseId;
    const pendingRelease =
      roomId !== null && capacityLeaseId !== null
        ? { roomId, leaseId: capacityLeaseId }
        : null;
    try {
      for (const socket of this.ctx.getWebSockets()) {
        if (socket === preserveSocket) continue;
        if (socket.readyState < WebSocket.CLOSING) {
          socket.close(1001, "Room expired");
        }
      }
      await this.ctx.storage.transaction(async (transaction) => {
        await transaction.delete([...RETIRED_ROOM_STATE_KEYS]);
        if (pendingRelease === null) {
          await transaction.delete(PENDING_CAPACITY_RELEASE_KEY);
          if ((await transaction.getAlarm()) !== null) {
            await transaction.deleteAlarm();
          }
        } else {
          await transaction.put(PENDING_CAPACITY_RELEASE_KEY, pendingRelease);
          const retryAlarm = Date.now() + CAPACITY_RELEASE_RETRY_MS;
          if ((await transaction.getAlarm()) !== retryAlarm) {
            await transaction.setAlarm(retryAlarm);
          }
        }
      });
      this.room = null;
      this.httpLeases = {};
      this.httpLeaveTombstones = {};
      this.httpRateBuckets = {};
      this.websocketGuestRateBuckets.clear();
      this.displayNames = {};
      this.snapshotRevision = 0;
      this.snapshotCache.clear();
      this.previousViews.clear();
      this.deltas.clear();
      this.subscriptions.retire();
      this.capacityLeaseId = null;
      this.capacityPhase = null;
      this.capacityProvisioningSince = null;
      this.pendingCapacityRelease = pendingRelease;
    } catch (error) {
      this.discarding = false;
      await this.markVacant(Date.now());
      throw error;
    }
    this.discarding = false;
    if (this.pendingCapacityRelease !== null) {
      await this.retryPendingCapacityRelease();
    }
  }

  private async retryPendingCapacityRelease(): Promise<void> {
    const pending = this.pendingCapacityRelease;
    if (pending === null) return;
    try {
      await this.roomDirectory().release(pending.roomId, pending.leaseId);
    } catch {
      await this.setAlarmIfChanged(Date.now() + CAPACITY_RELEASE_RETRY_MS);
      return;
    }

    await this.ctx.storage.transaction(async (transaction) => {
      await transaction.delete(PENDING_CAPACITY_RELEASE_KEY);
      if ((await transaction.getAlarm()) !== null) {
        await transaction.deleteAlarm();
      }
    });
    if (
      this.pendingCapacityRelease?.roomId === pending.roomId &&
      this.pendingCapacityRelease.leaseId === pending.leaseId
    ) {
      this.pendingCapacityRelease = null;
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    await this.withRoomEventLock(async () => {
      if ((await this.ensureRoomCapacity()) === "ready") {
        await this.handleSocketGone(socket);
      }
    });
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.withRoomEventLock(async () => {
      if (socket.readyState < WebSocket.CLOSING) {
        socket.close(1011, "Connection error");
      }
      if ((await this.ensureRoomCapacity()) === "ready") {
        await this.handleSocketGone(socket);
      }
    });
  }

  private async leaveSocket(
    socket: WebSocket,
    attachment: SocketAttachment,
  ): Promise<void> {
    socket.serializeAttachment({
      ...attachment,
      leaving: true,
    } satisfies SocketAttachment);
    const acknowledgement: LeftMessage = {
      v: PROTOCOL_VERSION,
      type: "left",
    };
    const now = Date.now();
    if (attachment.actionScope !== undefined) {
      await this.closeHttpConnectionScope(
        attachment.guestId,
        attachment.actionScope,
        now,
      );
    }
    const hasOtherPlayers = this.hasLivePlayers(now, socket);
    if (!hasOtherPlayers && attachment.seat !== null) {
      // The client treats `left` as the point at which it may immediately
      // create or join another Room. Keep this socket alive while retirement
      // releases the directory lease, otherwise the next request can race a
      // still-counted capacity reservation on a slow Durable Object runner.
      try {
        await this.discardRoom(socket);
      } finally {
        socket.send(JSON.stringify(acknowledgement));
        socket.close(1000, "left");
      }
      return;
    }
    socket.send(JSON.stringify(acknowledgement));
    socket.close(1000, "left");
    const displayNamesChanged =
      await this.pruneOfflineSpectatorDisplayNames(now);
    if (hasOtherPlayers) await this.markOccupied();
    else await this.markVacant(now);
    if (
      !this.isGuestOnline(attachment.guestId, now, socket) ||
      displayNamesChanged
    ) {
      await this.markSnapshotChanged();
      this.broadcastSnapshots();
    }
  }

  private async handleSocketGone(socket: WebSocket): Promise<void> {
    if (this.room === null || this.discarding) return;
    const now = Date.now();
    const attachment =
      socket.deserializeAttachment() as SocketAttachment | null;
    // Rejected handshakes never joined. Explicit Leave already accounted
    // for the departing scope under the room event lock.
    if (attachment === null || attachment.leaving) return;
    const displayNamesChanged =
      await this.pruneOfflineSpectatorDisplayNames(now);
    const guestStillOnline = this.isGuestOnline(attachment.guestId, now, socket);
    if (!guestStillOnline || displayNamesChanged) {
      await this.markSnapshotChanged();
      this.broadcastSnapshots();
    }
    if (!this.hasLivePlayers(now, socket)) {
      await this.markVacant(now);
      return;
    }
    await this.markOccupied();
  }

  private consumeRateToken(
    socket: WebSocket,
    attachment: SocketAttachment,
  ): boolean {
    const now = Date.now();
    const socketReplenished = Math.min(
      RATE_CAPACITY,
      attachment.tokens +
        (now - attachment.lastRefillAt) * RATE_REFILL_PER_MS,
    );
    const guestBucket = this.websocketGuestRateBuckets.get(
      attachment.guestId,
    );
    const guestReplenished = Math.min(
      RATE_CAPACITY,
      (guestBucket?.tokens ?? RATE_CAPACITY) +
        (now - (guestBucket?.lastRefillAt ?? now)) * RATE_REFILL_PER_MS,
    );
    const allowed = socketReplenished >= 1 && guestReplenished >= 1;

    // Check both buckets before debiting either one. A blocked Guest bucket
    // must not consume a token from a socket that still has capacity (and
    // vice versa), otherwise the two limits would drift under contention.
    socket.serializeAttachment({
      ...attachment,
      tokens: allowed ? socketReplenished - 1 : socketReplenished,
      lastRefillAt: now,
    } satisfies SocketAttachment);

    this.websocketGuestRateBuckets.delete(attachment.guestId);
    this.websocketGuestRateBuckets.set(attachment.guestId, {
      tokens: allowed ? guestReplenished - 1 : guestReplenished,
      lastRefillAt: now,
    });
    while (
      this.websocketGuestRateBuckets.size > MAX_WEBSOCKET_GUEST_RATE_BUCKETS
    ) {
      const oldest = this.websocketGuestRateBuckets.keys().next().value;
      if (typeof oldest !== "string") break;
      this.websocketGuestRateBuckets.delete(oldest);
    }
    return allowed;
  }

  private async persist(
    room: StoredRoom,
    advanceSnapshotRevision = true,
  ): Promise<void> {
    if (this.discarding) throw new Error("Room is being discarded");
    if (this.capacityPhase !== "active") {
      throw new Error("Room capacity lease is not active");
    }
    if (advanceSnapshotRevision) {
      await this.ctx.storage.put({
        [ROOM_STORAGE_KEY]: room,
        [SNAPSHOT_REVISION_KEY]: this.snapshotRevision + 1,
      });
      this.advanceViews();
    } else {
      await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
      // A private rejection changes receipts without a public revision.
      // A metadata-only join leaves the existing public bases intact.
      if (room.actionJournal !== this.room?.actionJournal) {
        this.snapshotCache.clear();
        this.deltas.clear();
      }
    }
    this.room = room;
    await this.scheduleNextAlarm();
  }

  private async ensureRoomCapacity(): Promise<
    "ready" | "expired" | "unavailable"
  > {
    if (this.pendingCapacityRelease !== null) {
      await this.retryPendingCapacityRelease();
      return "expired";
    }
    if (this.room === null || this.discarding) return "expired";
    if (this.capacityPhase === "active") {
      return "ready";
    }

    if (
      this.capacityPhase === "provisioning" &&
      this.capacityProvisioningSince === null
    ) {
      // A provisioning marker without its timestamp cannot be safely
      // reconciled: adopting here could resurrect an abandoned lease.
      await this.discardRoom();
      return "expired";
    }

    let adoptedLegacyLease = false;
    if (this.capacityLeaseId === null) {
      const desiredLeaseId = crypto.randomUUID();
      const now = Date.now();
      try {
        await this.persistCapacityProvisioning(desiredLeaseId, now);
      } catch {
        return "unavailable";
      }
      adoptedLegacyLease = true;
    }
    const leaseId = this.capacityLeaseId;
    if (leaseId === null) return "unavailable";

    // A lease supplied during initialization already exists in the directory.
    // Activate it directly once the first connection arrives; adopting here
    // could recreate an expired provisional lease and resurrect an abandoned
    // Room after its response was lost.
    if (this.capacityPhase === "provisioning" && !adoptedLegacyLease) {
      let activated: boolean;
      try {
        activated = await this.activateCapacityLease();
      } catch {
        await this.scheduleCapacityReconciliation();
        return "unavailable";
      }
      if (!activated) {
        await this.discardRoom();
        return "expired";
      }
      return "ready";
    }

    let adopted;
    try {
      adopted = await this.roomDirectory().adopt(this.room.roomId, leaseId);
    } catch {
      await this.scheduleCapacityReconciliation();
      return "unavailable";
    }
    if (!adopted.ok) {
      await this.discardRoom();
      return "expired";
    }

    let activated: boolean;
    try {
      activated = await this.activateCapacityLease();
    } catch {
      await this.scheduleCapacityReconciliation();
      return "unavailable";
    }
    if (!activated) {
      await this.discardRoom();
      return "expired";
    }
    return "ready";
  }

  /**
   * Confirm that the reservation which was persisted with this Room is still
   * owned by it without promoting the reservation to a long-lived active
   * lease. The original expiry is deliberately used as the touch target, so
   * a late idempotent initialize retry cannot extend an abandoned Room's
   * lifetime.
   */
  private async confirmProvisionalCapacity(): Promise<boolean> {
    if (
      this.room === null ||
      this.capacityPhase !== "provisioning" ||
      this.capacityLeaseId === null ||
      this.capacityProvisioningSince === null
    ) {
      return false;
    }
    const expiresAt =
      this.capacityProvisioningSince + ROOM_PROVISIONAL_LEASE_MS;
    if (Date.now() >= expiresAt) return false;
    try {
      return await this.roomDirectory().touch(
        this.room.roomId,
        this.capacityLeaseId,
        expiresAt,
      );
    } catch (error) {
      // The directory validates the expiry again inside its transaction. A
      // boundary race can therefore report a known-expired lease as a
      // RangeError; transport/DO failures remain unknown and must propagate
      // so the Worker keeps the reservation for an idempotent retry.
      if (
        error instanceof RangeError ||
        (typeof error === "object" &&
          error !== null &&
          "name" in error &&
          (error as { name?: unknown }).name === "RangeError")
      ) {
        return false;
      }
      throw error;
    }
  }

  private async persistCapacityProvisioning(
    leaseId: string,
    now: number,
  ): Promise<void> {
    await this.ctx.storage.transaction(async (transaction) => {
      await transaction.put(CAPACITY_LEASE_ID_KEY, leaseId);
      await transaction.put(CAPACITY_PHASE_KEY, "provisioning");
      await transaction.put(CAPACITY_PROVISIONING_SINCE_KEY, now);
      const existingAlarm = await transaction.getAlarm();
      const reconcileAlarm = Math.min(
        existingAlarm ?? Number.POSITIVE_INFINITY,
        now + CAPACITY_RECONCILE_MS,
      );
      if (existingAlarm !== reconcileAlarm) {
        await transaction.setAlarm(reconcileAlarm);
      }
    });
    this.capacityLeaseId = leaseId;
    this.capacityPhase = "provisioning";
    this.capacityProvisioningSince = now;
  }

  private async activateCapacityLease(): Promise<boolean> {
    if (this.capacityPhase === "active") return true;
    if (this.room === null || this.capacityLeaseId === null) return false;

    const activated = await this.roomDirectory().activate(
      this.room.roomId,
      this.capacityLeaseId,
    );
    if (!activated) return false;
    await this.ctx.storage.transaction(async (transaction) => {
      await transaction.put(CAPACITY_PHASE_KEY, "active");
      await transaction.delete(CAPACITY_PROVISIONING_SINCE_KEY);
    });
    this.capacityPhase = "active";
    this.capacityProvisioningSince = null;
    await this.scheduleNextAlarm();
    return true;
  }

  private async scheduleCapacityReconciliation(): Promise<void> {
    if (this.room === null || this.discarding) return;
    await this.setAlarmIfChanged(Date.now() + CAPACITY_RELEASE_RETRY_MS);
  }

  private roomDirectory(): DurableObjectStub<RoomDirectory> {
    return this.env.ROOM_DIRECTORY.getByName(ROOM_DIRECTORY_NAME, {
      locationHint: "apac",
    });
  }

  private async upsertDisplayName(
    guestId: string,
    displayName: string,
  ): Promise<boolean> {
    if (this.displayNames[guestId] === displayName) return false;
    this.displayNames[guestId] = displayName;
    await this.ctx.storage.put(DISPLAY_NAMES_KEY, this.displayNames);
    return true;
  }

  private async markSnapshotChanged(): Promise<void> {
    if (this.room === null || this.discarding) return;
    await this.ctx.storage.put(SNAPSHOT_REVISION_KEY, this.snapshotRevision + 1);
    this.advanceViews();
  }

  private advanceViews(): void {
    this.snapshotRevision++;
    this.deltas.clear();
    this.previousViews = this.snapshotCache;
    this.snapshotCache = new Map();
  }

  private async pruneOfflineSpectatorDisplayNames(
    now: number,
  ): Promise<boolean> {
    if (this.room === null || this.discarding) return false;
    const retainedGuestIds = new Set<string>([
      ...getRoomSeatOrder(this.room).flatMap((seatId) => {
        const seat = this.room!.seats[seatId] ?? null;
        return seat === null ? [] : [seat.guestId];
      }),
    ]);
    for (const socket of this.liveSockets()) {
      const attachment =
        socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment !== null) retainedGuestIds.add(attachment.guestId);
    }
    for (const lease of this.activeHttpLeases(now)) {
      retainedGuestIds.add(lease.guestId);
    }

    let changed = false;
    for (const guestId of Object.keys(this.displayNames)) {
      if (retainedGuestIds.has(guestId)) continue;
      delete this.displayNames[guestId];
      changed = true;
    }
    if (changed) {
      await this.ctx.storage.put(DISPLAY_NAMES_KEY, this.displayNames);
    }
    return changed;
  }

  private async markVacant(now: number): Promise<void> {
    if (this.room === null || this.discarding) return;
    const existing = await this.ctx.storage.get<number>(VACANT_SINCE_KEY);
    const vacantSince = existing ?? now;
    if (existing === undefined) {
      await this.ctx.storage.put(VACANT_SINCE_KEY, vacantSince);
    }
    await this.scheduleNextAlarm(now);
  }

  private async markOccupied(): Promise<void> {
    if (this.room === null || this.discarding) return;
    if ((await this.ctx.storage.get<number>(VACANT_SINCE_KEY)) !== undefined) {
      await this.ctx.storage.delete(VACANT_SINCE_KEY);
    }
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(now = Date.now()): Promise<void> {
    if (this.room === null || this.discarding) return;
    this.pruneExpiredHttpLeaveTombstones(now);
    const candidates = [this.room.expiresAt];
    // Don't move the alarm on every command between lease checkpoints.
    // If this earlier alarm fires, recheck the live lease before pruning.
    const leaseExpiries = this.activeHttpLeases(now).map(lease => {
      const persistedExpiry = (lease.lastPersistedAt ?? lease.lastSeenAt) +
        (lease.extended ? EXTENDED_LEASE_MS : HTTP_LEASE_MS);
      return persistedExpiry > now ? Math.min(lease.expiresAt, persistedExpiry) : lease.expiresAt;
    });
    if (leaseExpiries.length > 0) {
      candidates.push(Math.min(...leaseExpiries));
    }
    if (
      this.livePlayerSockets().length === 0 &&
      this.activePlayerHttpLeases(now).length === 0
    ) {
      const vacantSince = await this.ctx.storage.get<number>(VACANT_SINCE_KEY);
      if (vacantSince !== undefined) {
        candidates.push(vacantSince + VACANT_ROOM_GRACE_MS);
      }
    }
    if (
      this.capacityPhase === "provisioning" &&
      this.capacityProvisioningSince !== null
    ) {
      candidates.push(
        this.capacityProvisioningSince + ROOM_PROVISIONAL_LEASE_MS,
      );
    }
    const leaveTombstoneExpiry = this.nextHttpLeaveTombstoneExpiry(now);
    if (leaveTombstoneExpiry !== null) {
      candidates.push(leaveTombstoneExpiry);
    }
    await this.setAlarmIfChanged(Math.min(...candidates));
  }

  /**
   * Alarm writes are durable-object mutations. Most room events recalculate
   * the same plan, so avoid rewriting it unless the effective deadline moved.
   * Reading the current alarm keeps this safe across hibernation and tests
   * that seed storage directly.
   */
  private async setAlarmIfChanged(nextAlarm: number | null): Promise<void> {
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === nextAlarm) return;
    if (nextAlarm === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(nextAlarm);
    }
  }

  private async withRoomEventLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.roomEventTail;
    let release!: () => void;
    this.roomEventTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private liveSockets(except?: WebSocket): WebSocket[] {
    if (this.room === null) return [];
    return this.ctx.getWebSockets().filter((socket) => {
      if (socket === except || socket.readyState !== WebSocket.OPEN) {
        return false;
      }
      const attachment =
        socket.deserializeAttachment() as SocketAttachment | null;
      return (
        attachment !== null &&
        attachment.leaving !== true &&
        validGuestId(attachment.guestId) &&
        getGuestSeat(this.room!, attachment.guestId) === attachment.seat
      );
    });
  }

  private livePlayerSockets(except?: WebSocket): WebSocket[] {
    return this.liveSockets(except).filter((socket) => {
      const attachment =
        socket.deserializeAttachment() as SocketAttachment | null;
      return attachment !== null && attachment.seat !== null;
    });
  }

  private activeHttpLeases(now: number): HttpLease[] {
    if (this.room === null) return [];
    return Object.values(this.httpLeases).filter(
      (lease) =>
        lease.expiresAt > now &&
        getGuestSeat(this.room!, lease.guestId) === lease.seat,
    );
  }

  private onlineGuestIds(
    now: number,
    includeExpiredHttpLeases = false,
  ): Set<string> {
    if (this.room === null) return new Set();
    const onlineGuests = new Set(
      this.liveSockets().flatMap((socket) => {
        const attachment =
          socket.deserializeAttachment() as SocketAttachment | null;
        return attachment?.guestId ? [attachment.guestId] : [];
      }),
    );
    const leases = includeExpiredHttpLeases
      ? Object.values(this.httpLeases)
      : this.activeHttpLeases(now);
    for (const lease of leases) {
      if (getGuestSeat(this.room, lease.guestId) === lease.seat) {
        onlineGuests.add(lease.guestId);
      }
    }
    return onlineGuests;
  }

  private activePlayerHttpLeases(now: number): HttpLease[] {
    return this.activeHttpLeases(now).filter(
      (lease) => lease.seat !== null,
    );
  }

  private hasSocketScope(guestId: string, connectionId: string): boolean {
    return this.liveSockets().some(socket => {
      const attachment = socket.deserializeAttachment() as SocketAttachment;
      return attachment.guestId === guestId && attachment.actionScope === connectionId;
    });
  }

  private atConnectionLimit(
    guestId: string,
    now: number,
    seat: PlatformSeatId | null,
    probingScope?: string,
  ): boolean {
    // Count the lease and its replacement socket as one scope. Additional
    // sockets still consume slots, even if they reuse a connection ID.
    const sockets = this.liveSockets().map(socket => socket.deserializeAttachment() as SocketAttachment);
    const connections: Array<Pick<HttpLease, "guestId" | "seat">> = [...sockets];
    for (const [id, lease] of Object.entries(this.httpLeases)) {
      if (lease.expiresAt <= now) continue;
      if (sockets.some(s => s.guestId === lease.guestId && s.actionScope === id)) continue;
      if (lease.guestId === guestId && id === probingScope) continue;
      connections.push(lease);
    }
    return connections.length >= MAX_CONNECTIONS_PER_ROOM ||
      connections.filter(c => c.guestId === guestId).length >= MAX_CONNECTIONS_PER_GUEST ||
      (seat === null
        ? connections.filter(c => c.seat === null).length >= MAX_SPECTATOR_CONNECTIONS_PER_ROOM
        : connections.filter(c => c.seat !== null).length >= MAX_PLAYER_CONNECTIONS_PER_ROOM);
  }

  /** Whether this Guest is already visible as online to other room clients. */
  private isGuestOnline(
    guestId: string,
    now: number,
    exceptSocket?: WebSocket,
  ): boolean {
    if (this.room === null) return false;
    return (
      this.liveSockets(exceptSocket).some((socket) => {
        const attachment =
          socket.deserializeAttachment() as SocketAttachment | null;
        return attachment?.guestId === guestId;
      }) ||
      this.activeHttpLeases(now).some((lease) => lease.guestId === guestId)
    );
  }

  private hasLivePlayers(now: number, exceptSocket?: WebSocket): boolean {
    return (
      this.livePlayerSockets(exceptSocket).length > 0 ||
      this.activePlayerHttpLeases(now).length > 0
    );
  }

  private snapshotFor(guestId: string): RoomSnapshot {
    const room = this.room!;
    const rules = getGameRules(room.ruleSetId);
    if (rules === null) {
      throw new Error(`Stored Room has unknown rules: ${room.ruleSetId}`);
    }
    const cached = this.snapshotCache.get(guestId);
    if (cached !== undefined) return cached;
    const onlineGuests = this.onlineGuestIds(Date.now());
    const snapshot = projectRoomSnapshot({
      room,
      rules,
      viewerGuestId: guestId,
      onlineGuestIds: onlineGuests,
      displayNames: this.displayNames,
      snapshotRevision: this.snapshotRevision,
    });
    snapshot.viewId = crypto.randomUUID();
    // Failed command envelopes may request error projections even without a lease.
    if (this.snapshotCache.size < MAX_CONNECTIONS_PER_ROOM || onlineGuests.has(guestId)) {
      this.snapshotCache.set(guestId, snapshot);
    }
    return snapshot;
  }

  private updateFor(guestId: string, delta: boolean, base?: string): RoomSnapshot | RoomDelta {
    const next = this.snapshotFor(guestId);
    if (!delta) {
      const { viewId: _, ...legacy } = next;
      return legacy;
    }
    const previous = this.previousViews.get(guestId);
    if (!previous || previous.viewId !== base) return next;
    // A POST and the matching stream/poll often have the same base.
    const cached = this.deltas.get(guestId);
    if (cached) return cached;
    const update = createDelta(previous, next) ?? next;
    this.deltas.set(guestId, update);
    return update;
  }

  private sendUpdate(socket: WebSocket, attachment: SocketAttachment): void {
    const update = this.updateFor(attachment.guestId, !!attachment.delta, this.socketViews.get(socket));
    socket.send(JSON.stringify(update));
    if (update.viewId) this.socketViews.set(socket, update.viewId);
  }

  private sendError(
    socket: WebSocket,
    code: string,
    guestId?: string,
    actionId?: string,
  ): void {
    const error: ServerError = {
      v: PROTOCOL_VERSION,
      type: "error",
      code,
      ...(actionId === undefined ? {} : { actionId }),
      ...(guestId !== undefined && this.room !== null
        ? { snapshot: this.snapshotFor(guestId) }
        : {}),
    };
    socket.send(JSON.stringify(error));
  }

  private broadcastSnapshots(except?: WebSocket): void {
    if (this.room === null) return;
    this.subscriptions.publish((guestId, base) => this.updateFor(guestId, base !== undefined, base));
    for (const socket of this.liveSockets()) {
      if (socket === except) continue;
      const attachment =
        socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment === null) continue;
      try {
        this.sendUpdate(socket, attachment);
      } catch {
        // The close/error callback will update presence for remaining sockets.
      }
    }
  }
}
