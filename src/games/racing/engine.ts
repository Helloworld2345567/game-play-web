// Integer physics. Positions are millimetres along the course and thousandths
// of a lane across it. Only whole steps are committed so packet timing cannot
// change a car's path between inputs.
export const STEP_MS = 20;
export const COUNTDOWN_MS = 3000;
export const FINISH = 2_400_000;
export const NITRO_TICKS = 90;
export const RECHARGE_TICKS = 380;
const MAX_TICKS = 90_000 / STEP_MS;
const GRACE_TICKS = 12_000 / STEP_MS;

export type Gate = { distance: number; blocked: number[]; pad: number | null };
export type Car = {
  seat: string;
  bot: boolean;
  ready: boolean;
  x: number;
  lane: number;
  distance: number;
  speed: number;
  nextGate: number;
  nitroAt: number;
  boostUntil: number;
  brakeUntil: number;
  crashUntil: number;
  finishMs: number | null;
};

export type Race = {
  cars: Car[];
  course: Gate[];
  startAt: number | null;
  now: number;
  tick: number;
  endTick: number;
};

export type Control =
  | { type: "lane"; lane: number }
  | { type: "boost" }
  | { type: "brake" };

function makeCourse(seed: string): Gate[] {
  let state = 42;
  for (const char of seed) state = (Math.imul(state, 31) + char.charCodeAt(0)) >>> 0;
  const next = (max: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * max);
  };
  return Array.from({ length: 25 }, (_, index) => {
    const lanes = [0, 1, 2, 3];
    const pick = () => lanes.splice(next(lanes.length), 1)[0]!;
    const blocked = [pick()];
    if (index > 3 && index % 3 !== 0) blocked.push(pick());
    return {
      distance: 130_000 + index * 90_000,
      blocked,
      pad: index % 3 === 1 ? null : pick(),
    };
  });
}

export function createRace(seats: readonly string[], now: number, seed: string, solo = false): Race {
  const lanes = seats.length === 2 ? [1, 2] : [1, 2, 0, 3];
  return {
    cars: seats.map((seat, i) => ({
      seat, bot: solo && i > 0, ready: solo,
      x: lanes[i]! * 1000, lane: lanes[i]!, distance: 0, speed: 0, nextGate: 0,
      nitroAt: 0, boostUntil: 0, brakeUntil: 0, crashUntil: 0, finishMs: null,
    })),
    course: makeCourse(seed),
    startAt: solo ? now + COUNTDOWN_MS : null,
    now, tick: 0, endTick: MAX_TICKS,
  };
}

export function isOver(race: Race): boolean {
  return race.tick >= race.endTick || race.cars.every(car => car.finishMs !== null);
}

function compare(a: Car, b: Car): number {
  return b.distance - a.distance || (a.finishMs ?? 0) - (b.finishMs ?? 0);
}

export function standings(race: Race): Car[] {
  return [...race.cars].sort(compare);
}

export function rankOf(race: Race, car: Car) {
  return 1 + race.cars.filter(other => compare(other, car) < 0).length;
}

function controlCar(car: Car, input: Control, tick: number) {
  if (car.finishMs !== null) return;
  if (input.type === "lane") car.lane = input.lane;
  if (input.type === "boost" && tick >= car.nitroAt && tick >= car.crashUntil) {
    car.boostUntil = tick + NITRO_TICKS;
    car.nitroAt = tick + RECHARGE_TICKS;
    car.brakeUntil = 0;
  }
  if (input.type === "brake") {
    car.brakeUntil = tick + 30;
    car.boostUntil = 0;
  }
}

export function controlRace(race: Race, seat: string, input: Control): Race {
  const cars = race.cars.map(car => {
    if (car.seat !== seat) return car;
    const next = { ...car };
    controlCar(next, input, race.tick);
    return next;
  });
  return { ...race, cars };
}

function driveBot(car: Car, index: number, gate: Gate | undefined, tick: number) {
  if (index < 3 && tick >= car.nitroAt + index * 65) controlCar(car, { type: "boost" }, tick);
  if (!gate || gate.distance - car.distance > 48_000 - index * 4500) return;
  // Each rival misses a different subset of pads and obstacles.
  const attempt = car.nextGate + index * 3;
  if (attempt % (12 - index * 3) === 0) return;
  if (gate.pad !== null && attempt % (index + 2) < (index === 1 ? 2 : 1)) car.lane = gate.pad;
  else if (gate.blocked.includes(car.lane)) {
    car.lane = [0, 1, 2, 3].filter(lane => !gate.blocked.includes(lane))
      .sort((a, b) => Math.abs(a - car.lane) - Math.abs(b - car.lane))[0]!;
  }
}

function moveCar(car: Car, tick: number, gate: Gate | undefined) {
  const target = car.lane * 1000;
  car.x += Math.max(-75, Math.min(75, target - car.x));
  const top = tick < car.brakeUntil ? 475 : tick < car.boostUntil ? 1530 : 1100;
  const acceleration = tick < car.boostUntil ? 42 : 8;
  car.speed += Math.max(tick < car.brakeUntil ? -70 : -14, Math.min(acceleration, top - car.speed));
  car.distance += car.speed;

  if (gate && car.distance >= gate.distance) {
    car.nextGate++;
    const lane = Math.round(car.x / 1000);
    if (gate.blocked.includes(lane)) {
      car.speed = Math.min(410, car.speed);
      car.boostUntil = 0;
      car.crashUntil = tick + 32;
    } else if (gate.pad === lane) {
      car.boostUntil = Math.max(tick + 50, car.boostUntil);
      car.brakeUntil = 0;
    }
  }
  if (car.distance >= FINISH) {
    car.finishMs = Math.round((tick + 1 - (car.distance - FINISH) / car.speed) * STEP_MS);
    car.distance = FINISH;
    car.speed = 0;
  }
}

export function advanceRace(race: Race, now: number): Race {
  if (race.startAt === null || now <= race.now || isOver(race)) return race;
  const goal = Math.floor((now - race.startAt) / STEP_MS);
  const next = { ...race, now, cars: race.cars.map(car => ({ ...car })) };
  while (next.tick < goal && !isOver(next)) {
    for (const [i, car] of next.cars.entries()) {
      if (car.finishMs !== null) continue;
      const gate = next.course[car.nextGate];
      if (car.bot) driveBot(car, i, gate, next.tick);
      moveCar(car, next.tick, gate);
      if (car.finishMs !== null) next.endTick = Math.min(next.endTick, next.tick + GRACE_TICKS);
    }
    next.tick++;
  }
  return next;
}
