import { describe, expect, it } from "vitest";
import { applyRoomCommand, createRoom, joinRoom } from "../core/room-state";
import { minesweeperRaceRules, type MinesweeperRaceData } from "../games/minesweeper/race-rules";
import { projectRoomSnapshot } from "../room-runtime/snapshot-projector";
import type { RoomSnapshot } from "./protocol";
import { applyDelta, createDelta } from "./room-sync";

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function race() {
  const rules = minesweeperRaceRules.large;
  const initial = createRoom({ roomId: "0123456789abcdef", creatorGuestId: "guest-a", rules, now: 0 });
  let room = joinRoom(initial, "guest-b", rules, 1, "fixed-performance-seed").room;
  const play = (guest: string, payload: Record<string, number | string>) => {
    const command = {
      v: 1, type: "game_action", gameType: room.gameType, ruleSetId: room.ruleSetId,
      expectedRevision: room.revision, clientSeq: room.revision, baseRevision: room.revision,
      actionId: String(room.revision).padStart(36, "0"), payload,
    } as const;
    const result = applyRoomCommand(room, guest, command, rules, room.revision * 5_000, "fixed", "scope");
    if (!result.ok) throw new Error(result.code);
    room = result.room;
  };
  play("guest-a", { type: "ready" });
  play("guest-b", { type: "ready" });
  return {
    snapshot(): RoomSnapshot {
      return { ...projectRoomSnapshot({
        room, rules, viewerGuestId: "guest-a", onlineGuestIds: new Set(["guest-a", "guest-b"]),
        displayNames: { "guest-a": "甲", "guest-b": "乙" }, snapshotRevision: room.revision,
      }), viewId: String(room.revision).padStart(36, "0") };
    },
    reveal() {
      // Deterministic workload: one additional safe numbered cell, no flood fill.
      const data = room.position!.data as unknown as MinesweeperRaceData;
      const index = data.field!.cells.findIndex((cell, i) =>
        !cell.mine && cell.adjacentMines > 0 && !data.progress["seat-a"]!.revealed[i]);
      if (index < 0) throw new Error("No test cell");
      play("guest-a", { type: "reveal", x: index % 30, y: Math.floor(index / 30) });
    },
  };
}

describe("public projection deltas", () => {
  it("measures 160 real large race projections including receipt eviction", () => {
    const fixture = race();
    let previous = fixture.snapshot();
    let fullBytes = 0;
    let deltaBytes = 0;
    let receiptBytes = 0;
    for (let i = 0; i < 160; i++) {
      fixture.reveal();
      const next = fixture.snapshot();
      const delta = createDelta(previous, next);
      expect(delta?.receipts?.append).toHaveLength(1);
      expect(applyDelta(previous, JSON.parse(JSON.stringify(delta)))).toEqual(next);
      const { viewId: _, ...legacy } = next;
      fullBytes += bytes(legacy);
      deltaBytes += bytes(delta);
      receiptBytes += bytes(next.actionReceipts);
      previous = next;
    }
    expect(previous.actionReceipts).toHaveLength(128);
    expect(deltaBytes).toBeLessThan(fullBytes / 10);
    console.info("30x16x99, 160 updates", { fullBytes, receiptBytes, deltaBytes });
  });

  it("requires a matching view, contiguous revision and valid, safe replacements", () => {
    const fixture = race();
    const first = fixture.snapshot();
    fixture.reveal();
    const next = fixture.snapshot();
    const delta = createDelta(first, next)!;
    expect(delta.type).toBe("delta");
    for (const bad of [
      { base: "other" }, { format: 2 }, { snapshotRevision: 99 },
      { changes: [[["position", "__proto__", "polluted"], true]] },
      { changes: [[["position", "data", "revealed"], [], -1, 10]] },
      { receipts: { drop: 129, append: [] } },
    ]) expect(applyDelta(first, { ...delta, ...bad })).toBeNull();
    expect(applyDelta(null, delta)).toBeNull();
    for (const changed of [{ round: 2 }, { ruleSetId: "new" }, { selfSeat: null }, { snapshotRevision: 99 }]) {
      expect(createDelta(first, { ...next, ...changed })).toBeNull();
    }
    expect(applyDelta(first, delta)).toEqual(next);
  });
});
