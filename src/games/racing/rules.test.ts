import { describe, expect, it } from "vitest";
import type { JsonValue, RulePosition, Seats } from "../../core/game-rules";
import { isCreatableManifestRuleSet } from "../../shared/game-manifest";
import { getGameRules, isCreatableRuleSet } from "../registry";
import {
  advanceRace, controlRace, createRace, FINISH, isOver, rankOf,
  RECHARGE_TICKS, standings, STEP_MS,
} from "./engine";
import { readRace } from "./rules";

const seats: Seats = ["seat-a", "seat-b", "seat-c", "seat-d"];
const context = { now: 100, randomSeed: "coast" };
const rules = getGameRules("racing.coast.2p.v1")!;

function apply(current: RulePosition, seat: string, payload: JsonValue, now: number) {
  const result = rules.apply(current, { seat, payload }, { ...context, now });
  if (!result.ok) throw new Error(result.code);
  return result.next;
}

function grid() {
  const created = rules.create(["seat-a", "seat-b"], context);
  const one = apply(created, "seat-a", { type: "ready" }, 200);
  return apply(one, "seat-b", { type: "ready" }, 500);
}

describe("coast racing", () => {
  it.each([2, 3, 4])("registers a concurrent %i-car grid", count => {
    const id = `racing.coast.${count}p.v1`;
    expect(isCreatableRuleSet("racing", id)).toBe(true);
    expect(isCreatableManifestRuleSet("racing", id)).toBe(true);
    const mode = getGameRules(id)!;
    expect(mode.definition).toMatchObject({ playerCount: count,
      actionConsistency: "concurrent_idempotent", resignPolicy: "disabled" });
    const players = seats.slice(0, count) as unknown as Seats;
    const initial = mode.create(players, context);
    expect(readRace(initial).cars.map(car => car.seat)).toEqual(players);
    expect(mode.project(initial, null)).toEqual(initial);
    expect(readRace(initial).startAt).toBeNull();
  });

  it("requires everyone to ready up and starts only on the server clock", () => {
    const created = rules.create(["seat-a", "seat-b"], context);
    const waiting = apply(created, "seat-a", { type: "ready" }, 200);
    expect(readRace(created).cars[0]!.ready).toBe(false);
    expect(readRace(waiting).startAt).toBeNull();
    expect(rules.apply(waiting, { seat: "seat-b", payload: { type: "boost" } }, context).ok).toBe(false);
    const ready = grid();
    expect(readRace(ready).startAt).toBe(3500);
    const early = apply(ready, "seat-b", { type: "boost", now: 999999, speed: 5000 }, 3499);
    expect(readRace(early).cars[1]).toEqual(readRace(ready).cars[1]);
    const running = apply(early, "seat-b", { type: "boost" }, 3500);
    const race = readRace(apply(running, "seat-a", { type: "sync" }, 4000));
    expect(race.cars[1]!.distance).toBeGreaterThan(race.cars[0]!.distance);
    expect(race.tick).toBe(500 / STEP_MS);
  });

  it("rejects untrusted controls and unknown seats", () => {
    const start = grid();
    for (const payload of [null, [], 3, "drive", { type: "finish" },
      ...[-1, 1.5, 4, "2"].map(lane => ({ type: "lane", lane }))]) {
      expect(rules.apply(start, { seat: "seat-a", payload }, context).ok).toBe(false);
    }
    expect(rules.apply(start, { seat: "seat-c", payload: { type: "sync" } }, context).ok).toBe(false);
    expect(isCreatableRuleSet("racing", "racing.coast.5p.v1")).toBe(false);
  });

  it("handles a lane change, collision, brake and pad once per crossing", () => {
    const start = readRace(grid());
    const driving = advanceRace(start, 6600);
    const gate = { distance: driving.cars[0]!.distance + 20_000, pad: 2, blocked: [0] };
    const change = controlRace({ ...driving, course: [gate] }, "seat-a", { type: "lane", lane: 0 });
    const crossing = advanceRace(change, 7000);
    expect(crossing.cars[0]).toMatchObject({ x: 0, nextGate: 1 });
    expect(crossing.cars[0]!.speed).toBeLessThan(driving.cars[0]!.speed);
    expect(crossing.cars[1]!.boostUntil).toBeGreaterThan(crossing.tick);
    const braking = controlRace(crossing, "seat-b", { type: "brake" });
    expect(advanceRace(braking, 7500).cars[1]!.speed).toBeLessThan(crossing.cars[1]!.speed);
    expect(advanceRace(braking, 7500).cars[0]!.nextGate).toBe(1);
    expect(start.cars[0]!.x).toBe(1000);
  });

  it("enforces nitro cooldown and advances identically across reconnect and idle periods", () => {
    const start = controlRace(readRace(grid()), "seat-a", { type: "boost" });
    const earlier = advanceRace(start, 4001);
    expect(advanceRace(earlier, 4000)).toEqual(earlier);
    expect(controlRace(earlier, "seat-a", { type: "boost" })).toEqual(earlier);
    const restored = JSON.parse(JSON.stringify(earlier));
    const time = 3500 + RECHARGE_TICKS * STEP_MS;
    const later = advanceRace(restored, time);
    expect(later).toEqual(advanceRace(start, time));
    expect(controlRace(later, "seat-a", { type: "boost" }).cars[0]!.nitroAt).toBe(2 * RECHARGE_TICKS);
  });

  it("settles crossings inside a step by time and shares rank for a tie", () => {
    const start = readRace(grid());
    const finish = { ...start, course: [],
      cars: start.cars.map(car => ({ ...car, distance: FINISH - 500, speed: 1100 })) };
    const tied = apply({ ...grid(), data: finish }, "seat-a", { type: "sync" }, 3520);
    expect(tied.outcome?.kind).toBe("draw");
    expect(readRace(tied).cars.map(car => rankOf(readRace(tied), car))).toEqual([1, 1]);
    finish.cars[1]!.distance += 250;
    const winner = apply({ ...grid(), data: finish }, "seat-a", { type: "sync" }, 3520);
    expect(winner.outcome).toMatchObject({ kind: "win", winner: "seat-b" });
    expect(standings(readRace(winner))[0]!.finishMs).toBe(5);
    expect(rules.apply(winner, { seat: "seat-a", payload: { type: "sync" } }, context).ok).toBe(false);
  });

  it("keeps simulation bounded when one car falls behind and others disconnect", () => {
    const race = readRace(grid());
    race.cars[0]!.distance = FINISH - 1;
    const final = advanceRace(race, Number.MAX_SAFE_INTEGER);
    expect(isOver(final)).toBe(true);
    expect(final.tick * STEP_MS).toBe(12000);
    expect(final.cars[1]!.finishMs).toBeNull();
  });

  it("runs the single-player course with three computer drivers and safe lane choices", () => {
    const solo = createRace(seats, 0, "coast", true);
    expect(solo.cars.filter(car => car.bot)).toHaveLength(3);
    for (const gate of solo.course) {
      expect(new Set(gate.blocked).size).toBeLessThanOrEqual(2);
      expect(gate.blocked).not.toContain(gate.pad);
    }
    const final = advanceRace(solo, 100000);
    expect(final.cars.every(car => car.finishMs !== null)).toBe(true);
    expect(standings(final)[0]!.bot).toBe(true);
  });
});
