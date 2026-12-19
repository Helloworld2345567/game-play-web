// This is the only JavaScript entry in the server binary. Rules run without
// network, storage, host functions or user-provided scripts.
import { applyRoomCommand, createRoom, hydrateStoredRoom, joinRoom, type StoredRoom } from "../src/core/room-state";
import { getGameRules, getRematchGameRules, isCreatableRuleSet } from "../src/games/registry";
import { projectRoomSnapshot } from "../src/room-runtime/snapshot-projector";
import { parseClientCommand, type RoomSnapshot } from "../src/shared/protocol";
import { createDelta } from "../src/shared/room-sync";
import { normalizeDisplayName, defaultDisplayName } from "../src/shared/display-name";

interface Input {
  guest: string;
  name?: string;
  roomId: string;
  gameType: string;
  ruleSetId: string;
  now: number;
  seed: string;
  connectionId: string;
  command: unknown;
  room: StoredRoom;
  names: Record<string, string>;
  viewers: Record<string, string>;
  revision: number;
  previous: Record<string, RoomSnapshot>;
}

function run(op: string, input: Input) {
  const { room, guest, now, seed } = input;
  if (op === "name") return input.name === undefined ? defaultDisplayName(guest) : normalizeDisplayName(input.name);
  if (op === "create") {
    if (!isCreatableRuleSet(input.gameType, input.ruleSetId)) return null;
    return createRoom({ roomId: input.roomId, creatorGuestId: guest, rules: getGameRules(input.ruleSetId)!, now });
  }
  const rules = getGameRules(room.ruleSetId);
  if (!rules) throw new Error("unknown persisted rule set");
  switch (op) {
    case "restore": return hydrateStoredRoom(room, rules);
    case "join": return joinRoom(room, guest, rules, now, seed);
    case "command": {
      const command = parseClientCommand(input.command);
      if (!command || command.type === "leave") return { ok: false, code: "protocol.invalid_message" };
      return applyRoomCommand(room, guest, command, rules, now, seed, input.connectionId,
        target => getRematchGameRules(room.ruleSetId, target));
    }
    case "project": {
      const onlineGuestIds = new Set(Object.keys(input.viewers));
      return Object.fromEntries([...onlineGuestIds].map(viewerGuestId => {
        const full = projectRoomSnapshot({
          room, rules, viewerGuestId, onlineGuestIds,
          displayNames: input.names, snapshotRevision: input.revision,
        });
        full.viewId = input.viewers[viewerGuestId];
        const old = input.previous[viewerGuestId];
        return [viewerGuestId, { full, delta: old ? createDelta(old, full) : null }];
      }));
    }
    default: throw new Error("unknown rules operation");
  }
}

export function dispatch(op: string, json: string): string {
  return JSON.stringify(run(op, JSON.parse(json)));
}
