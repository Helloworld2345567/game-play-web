import { PROTOCOL_VERSION, type ActionReceipt, type RoomSnapshot } from "./protocol";

export const DELTA_VERSION = 1;
export const LONG_POLL_MS = 18_000;
export const STREAM_HEARTBEAT_MS = 6_000;
export const STREAM_DURATION_MS = 24_000;

type Change = [string[], unknown] | [string[], unknown[], number, number];

export interface RoomDelta {
  v: typeof PROTOCOL_VERSION;
  type: "delta";
  format: typeof DELTA_VERSION;
  base: string;
  viewId: string;
  snapshotRevision: number;
  revision: number;
  changes: Change[];
  receipts?: { drop: number; append: ActionReceipt[] };
}

const MAX_CHANGES = 96;
const MAX_DEPTH = 16;
const fields = ["seats", "spectators", "position", "preparation", "rematchOptions", "capabilities"] as const;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safe(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

// Keep a common prefix and suffix for ordered lists (e.g. revealed cells).
// Other shape changes replace the parent, never adding arbitrary path keys.
function compare(before: unknown, after: unknown, path: string[], changes: Change[]): boolean {
  if (before === after) return true;
  if (changes.length >= MAX_CHANGES) return false;
  if (object(before) && object(after) && path.length < MAX_DEPTH &&
      Array.isArray(before) === Array.isArray(after)) {
    if (Array.isArray(before) && Array.isArray(after) && before.length !== after.length) {
      let start = 0;
      let end = 0;
      const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
      const shared = Math.min(before.length, after.length);
      while (start < shared && same(before[start], after[start])) start++;
      while (end < shared - start && same(before.at(-1 - end), after.at(-1 - end))) end++;
      changes.push([path, after.slice(start, after.length - end), start, before.length - start - end]);
      return true;
    }
    const keys = Object.keys(after);
    if (keys.length === Object.keys(before).length &&
        keys.every(key => safe(key) && Object.hasOwn(before, key))) {
      return keys.every(key => compare(before[key], after[key], [...path, key], changes));
    }
  }
  if (before === undefined || after === undefined) return false;
  changes.push([path, after]);
  return true;
}

/** Both inputs must already be public projections for the same authenticated viewer. */
export function createDelta(previous: RoomSnapshot, next: RoomSnapshot): RoomDelta | null {
  if (!previous.viewId || !next.viewId || previous.snapshotRevision === undefined ||
      next.snapshotRevision !== previous.snapshotRevision + 1 ||
      previous.roomId !== next.roomId || previous.selfSeat !== next.selfSeat ||
      previous.gameType !== next.gameType || previous.ruleSetId !== next.ruleSetId ||
      previous.actionConsistency !== next.actionConsistency || previous.round !== next.round ||
      JSON.stringify(previous.seatOrder) !== JSON.stringify(next.seatOrder)) return null;
  const changes: Change[] = [];
  for (const key of fields) {
    if (!compare(previous[key], next[key], [key], changes)) return null;
  }
  const delta: RoomDelta = {
    v: PROTOCOL_VERSION, type: "delta", format: DELTA_VERSION,
    base: previous.viewId, viewId: next.viewId,
    snapshotRevision: next.snapshotRevision, revision: next.revision, changes,
  };
  const old = previous.actionReceipts;
  const current = next.actionReceipts;
  if (old && current) {
    // A remap of equal-revision receipts from multiple tabs is rare. If the
    // retained suffix isn't an exact prefix, send the complete journal.
    const drop = old.length && current.length
      ? old.findIndex(entry => entry.actionId === current[0]!.actionId) : old.length;
    if (drop < 0 || !old.slice(drop).every((entry, index) => entry === current[index] ||
        JSON.stringify(entry) === JSON.stringify(current[index]))) return null;
    const append = current.slice(old.length - drop);
    if (drop || append.length) delta.receipts = { drop, append };
  } else if (old !== current) return null;
  return JSON.stringify(delta).length < JSON.stringify(next).length ? delta : null;
}

/** Decode atomically against the exact request/stream base, never the latest UI by guess. */
export function applyDelta(previous: RoomSnapshot | null, input: unknown): RoomSnapshot | null {
  if (!previous?.viewId || previous.snapshotRevision === undefined || !object(input) ||
      input.v !== PROTOCOL_VERSION || input.type !== "delta" || input.format !== DELTA_VERSION ||
      input.base !== previous.viewId || typeof input.viewId !== "string" || !input.viewId ||
      input.snapshotRevision !== previous.snapshotRevision + 1 ||
      !Number.isSafeInteger(input.revision) || (input.revision as number) < previous.revision ||
      !Array.isArray(input.changes) || input.changes.length > MAX_CHANGES) return null;
  const next = structuredClone(previous);
  next.snapshotRevision = input.snapshotRevision;
  next.viewId = input.viewId;
  next.revision = input.revision as number;
  for (const change of input.changes) {
    if (!Array.isArray(change) || (change.length !== 2 && change.length !== 4)) return null;
    const [path, value] = change;
    if (!Array.isArray(path) || !fields.includes(path[0]) || path.length > MAX_DEPTH) return null;
    let target: unknown = next;
    for (const [index, key] of path.entries()) {
      if (typeof key !== "string" || !safe(key) || !object(target) ||
          !Object.hasOwn(target, key) || (Array.isArray(target) && key === "length")) return null;
      if (index !== path.length - 1) target = target[key];
      else if (change.length === 2) target[key] = value;
      else {
        const list = target[key];
        const [, , start, count] = change;
        if (!Array.isArray(list) || !Array.isArray(value) ||
            !Number.isSafeInteger(start) || !Number.isSafeInteger(count) ||
            start < 0 || count < 0 || start + count > list.length) return null;
        target[key] = list.slice(0, start).concat(value, list.slice(start + count));
      }
    }
  }
  if (input.receipts !== undefined) {
    if (!object(input.receipts) || !next.actionReceipts) return null;
    const { drop, append } = input.receipts;
    if (typeof drop !== "number" || !Number.isSafeInteger(drop) || drop < 0 ||
        drop > next.actionReceipts.length || !Array.isArray(append) ||
        next.actionReceipts.length - drop + append.length > 128 ||
        !append.every(item => object(item) && typeof item.actionId === "string" &&
          Number.isSafeInteger(item.clientSeq) && Number.isSafeInteger(item.revision) &&
          ["applied", "rejected", "already_revealed"].includes(String(item.status)))) return null;
    next.actionReceipts = next.actionReceipts.slice(drop).concat(append);
  }
  return next;
}
