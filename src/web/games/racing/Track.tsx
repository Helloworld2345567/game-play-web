import { ArrowDown, ArrowLeft, ArrowRight, Pause, Play, RotateCcw, Volume2, VolumeX, Zap } from "lucide-preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  advanceRace, controlRace, isOver, rankOf, standings, STEP_MS,
  type Control, type Race,
} from "../../../games/racing/engine";
import { readRace } from "../../../games/racing/rules";
import type { GameRendererProps } from "../types";
import { createScene, formatTime } from "./scene";
import { useRaceSound } from "./sound";
import "./track.css";

export function RaceBoard(props: GameRendererProps) {
  const race = readRace(props.position);
  return <Track key={race.startAt ?? "grid"} initial={race} room={props} />;
}

type Maneuver = "left" | "right" | "brake" | "boost";
const keys: Record<string, Maneuver> = {
  ArrowLeft: "left", KeyA: "left", ArrowRight: "right", KeyD: "right",
  ArrowDown: "brake", KeyS: "brake", Space: "boost", ArrowUp: "boost", KeyW: "boost",
};

export function Track({ initial, room, onRestart }: {
  initial: Race;
  room?: GameRendererProps;
  onRestart?: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const race = useRef(initial);
  const lastFrame = useRef(performance.now());
  const scene = useRef<ReturnType<typeof createScene> | null>(null);
  const latestRoom = useRef(room);
  latestRoom.current = room;
  const [view, setView] = useState(initial);
  const [paused, setPaused] = useState(false);
  const seat = room ? room.selfSeat : initial.cars[0]!.seat;
  const focus = Math.max(0, initial.cars.findIndex(car => car.seat === seat));
  const driver = view.cars[focus]!;
  const waiting = initial.startAt === null;
  const done = isOver(initial) || (!room && isOver(view));
  const countdown = view.startAt === null ? null : Math.ceil((view.startAt - view.now) / 1000);
  const enabled = !paused && !room?.disabled && !waiting && driver.finishMs === null &&
    !isOver(view) && countdown !== null && countdown <= 0;
  const sound = useRaceSound(driver, countdown, paused);
  const receivedAt = useRef(0);

  // Authoritative snapshots replace predictions. Between them, use the same
  // fixed-step model on a monotonic clock, independent of browser clock skew.
  useLayoutEffect(() => {
    race.current = initial;
    receivedAt.current = lastFrame.current = performance.now();
    setView(initial);
  }, [initial]);

  useEffect(() => {
    if (!room || waiting || done || seat === null || room.disabled) return;
    // Any driver can advance a quiet room, including after the leader has
    // finished. Stagger requests to avoid polling once per car per frame.
    // A restored snapshot can be arbitrarily old after all players disconnect.
    if (race.current.tick > 0 && !room.pending) room.onAction({ type: "sync" });
    const timer = window.setInterval(() => {
      const active = latestRoom.current;
      if (!active || active.pending || active.disabled) return;
      const idle = performance.now() - receivedAt.current;
      const interval = isOver(race.current) ? 150 : 1250 + focus * 260;
      if (idle >= interval) active.onAction({ type: "sync" });
    }, 200);
    return () => clearInterval(timer);
  }, [waiting, done, seat, focus, room?.disabled]);

  const control = (move: Maneuver) => {
    if (!enabled || seat === null) return;
    const current = race.current;
    const car = current.cars[focus]!;
    let action: Control;
    if (move === "left" || move === "right") {
      const lane = car.lane + (move === "left" ? -1 : 1);
      if (lane < 0 || lane > 3) return;
      action = { type: "lane", lane };
    } else {
      if (move === "boost" && (current.tick < car.nitroAt || current.tick < car.crashUntil)) return;
      action = { type: move };
    }
    race.current = controlRace(current, seat, action);
    room?.onAction(action);
  };

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.ctrlKey ||
        (event.target instanceof Element && event.target.closest("input, textarea, dialog, [contenteditable]"))) return;
      if (!room && !done && (event.code === "KeyP" || event.code === "Escape")) {
        if (!event.repeat) setPaused(value => !value);
        return;
      }
      const move = keys[event.code];
      if (move && enabled) {
        event.preventDefault();
        if (!event.repeat) control(move);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [enabled, done, room?.disabled]);

  useEffect(() => {
    if (!canvas.current) return;
    const draw = scene.current ??= createScene(canvas.current);
    draw(race.current, focus);
    if (paused || waiting || done) return;
    let frame = 0, updated = 0;
    lastFrame.current = performance.now();
    const animate = (time: number) => {
      const current = race.current;
      const delta = Math.max(0, time - lastFrame.current);
      lastFrame.current = time;
      const next = advanceRace(current, current.now + delta);
      race.current = next;
      if (next.tick !== current.tick || updated === 0) draw(next, focus);
      if (time - updated >= 60 || isOver(next)) {
        setView(next);
        updated = time;
      }
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [paused, done, waiting, focus]);

  return (
    <section class="race-track" aria-label="海岸公路竞速">
      <div class="race-screen">
        <canvas ref={canvas} width="1440" height="810" aria-label="四车道海岸公路" />
        {waiting ? (
          <div class="race-overlay">
            <h2>起跑准备</h2>
            <p>自动加速，避开红色路障，驶上蓝色加速带</p>
            {seat !== null && !driver.ready ? (
              <button disabled={room?.disabled || room?.pending} onClick={() => room?.onAction({ type: "ready" })}>
                准备发车
              </button>
            ) : <strong>等待其他车手 · {view.cars.filter(c => c.ready).length} / {view.cars.length}</strong>}
          </div>
        ) : done ? (
          <div class="race-overlay">
            <h2>{room ? "比赛结果" : `第 ${rankOf(view, driver)} 名`}</h2>
            <ol>
              {standings(view).map(car => (
                <li key={car.seat} class={car.seat === seat ? "race-me" : ""}>
                  <b>{rankOf(view, car)}</b>
                  <span>{car.seat === seat ? "你" : room?.seats?.[car.seat]?.displayName ?? car.seat}</span>
                  <strong>{car.finishMs === null ? "未完赛" : formatTime(car.finishMs)}</strong>
                </li>
              ))}
            </ol>
            {onRestart && <button onClick={onRestart}>再来一局</button>}
          </div>
        ) : paused ? (
          <div class="race-overlay"><h2>已暂停</h2><button onClick={() => setPaused(false)}>继续比赛</button></div>
        ) : countdown !== null && countdown >= 0 ? (
          <strong class="race-count" role="status">{countdown || "GO!"}</strong>
        ) : driver.finishMs !== null || isOver(view) ? (
          <strong class="race-finished" role="status">
            {isOver(view) ? "正在确认成绩…" :
              `已冲线 · 等待其他车手 ${Math.ceil((view.endTick - view.tick) * STEP_MS / 1000)} s`}
          </strong>
        ) : null}
      </div>
      <div class="race-controls">
        {seat !== null && <>
          <button disabled={!enabled} aria-label="向左换道" onClick={() => control("left")}><ArrowLeft /><kbd>A</kbd></button>
          <button disabled={!enabled} aria-label="向右换道" onClick={() => control("right")}><ArrowRight /><kbd>D</kbd></button>
          <button disabled={!enabled} aria-label="刹车" onClick={() => control("brake")}><ArrowDown /> 刹车 <kbd>S</kbd></button>
          <button class="race-nitro" disabled={!enabled || driver.nitroAt > view.tick || driver.crashUntil > view.tick}
            onClick={() => control("boost")}><Zap /> 氮气 <kbd>空格</kbd></button>
        </>}
        {!room && <>
          <button aria-label={paused ? "继续" : "暂停"} disabled={done}
            onClick={() => setPaused(!paused)}>{paused ? <Play /> : <Pause />}</button>
          <button aria-label="重新开始" onClick={onRestart}><RotateCcw /></button>
        </>}
        <button aria-label={sound.enabled ? "关闭音效" : "开启音效"} onClick={sound.toggle}>
          {sound.enabled ? <Volume2 /> : <VolumeX />}
        </button>
      </div>
    </section>
  );
}
