import type { GameRules, JsonValue, RulePosition } from "../../core/game-rules";
import {
  advanceRace, controlRace, COUNTDOWN_MS, createRace, isOver, standings,
  type Control, type Race,
} from "./engine";

export function readRace(position: RulePosition): Race {
  return position.data as Race;
}

function parseAction(payload: JsonValue): Control | { type: "ready" } | { type: "sync" } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { type, lane } = payload;
  if (type === "ready" || type === "sync" || type === "brake" || type === "boost") return { type };
  if (type === "lane" && typeof lane === "number" && Number.isInteger(lane) && lane >= 0 && lane <= 3) {
    return { type, lane };
  }
  return null;
}

function positionFor(race: Race): RulePosition {
  const position: RulePosition = { data: race, turn: null, outcome: null };
  if (isOver(race)) {
    const [first, second] = standings(race);
    position.outcome = first!.finishMs === second!.finishMs
      ? { kind: "draw", reason: "tie" }
      : { kind: "win", winner: first!.seat, reason: "finish" };
  }
  return position;
}

function racingRules(playerCount: 2 | 3 | 4): GameRules {
  return {
    definition: {
      gameType: "racing", ruleSetId: `racing.coast.${playerCount}p.v1`, playerCount,
      actionConsistency: "concurrent_idempotent", resignPolicy: "disabled",
    },
    create(seats, { now, randomSeed }) {
      return positionFor(createRace(seats, now, randomSeed));
    },
    apply(current, { seat, payload }, { now }) {
      if (current.outcome) return { ok: false, code: "racing.finished" };
      const race = readRace(current);
      if (!race.cars.some(car => car.seat === seat)) return { ok: false, code: "racing.spectator" };
      const action = parseAction(payload);
      if (!action) return { ok: false, code: "racing.invalid_action" };
      if (race.startAt === null) {
        if (action.type !== "ready") return { ok: false, code: "racing.waiting" };
        const cars = race.cars.map(car => car.seat === seat ? { ...car, ready: true } : car);
        const startAt = cars.every(car => car.ready) ? now + COUNTDOWN_MS : null;
        return { ok: true, next: positionFor({ ...race, now, cars, startAt }) };
      }
      // Settle all cars on the same server clock before accepting new input.
      // No client-reported time, coordinates or results enter the simulation.
      let next = advanceRace(race, now);
      if (action.type !== "sync" && action.type !== "ready" && now >= race.startAt && !isOver(next)) {
        next = controlRace(next, seat, action);
      }
      return { ok: true, next: positionFor(next) };
    },
    project: position => position,
  };
}

export const racingRoomRules = ([2, 3, 4] as const).map(racingRules);
