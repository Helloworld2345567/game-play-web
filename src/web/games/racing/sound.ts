import { useEffect, useRef, useState } from "preact/hooks";
import type { Car } from "../../../games/racing/engine";

function tone(audio: AudioContext, frequency: number, endFrequency: number, length: number, offset = 0) {
  const oscillator = audio.createOscillator();
  const volume = audio.createGain();
  const start = audio.currentTime + offset;
  oscillator.type = "triangle";
  oscillator.frequency.setValueAtTime(frequency, start);
  oscillator.frequency.exponentialRampToValueAtTime(endFrequency, start + length);
  volume.gain.setValueAtTime(0.09, start);
  volume.gain.exponentialRampToValueAtTime(0.0001, start + length);
  oscillator.connect(volume).connect(audio.destination);
  oscillator.start(start);
  oscillator.stop(start + length);
}

export function useRaceSound(car: Car, countdown: number | null, paused: boolean) {
  const audio = useRef<AudioContext | null>(null);
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem("racing.muted") !== "1"; } catch { return true; }
  });
  useEffect(() => {
    if (!enabled || countdown === null || !window.AudioContext) return;
    const context = new AudioContext();
    audio.current = context;
    const resume = () => { void context.resume().catch(() => undefined); };
    if (context.state === "suspended") window.addEventListener("pointerdown", resume, { once: true });
    return () => {
      window.removeEventListener("pointerdown", resume);
      audio.current = null;
      void context.close();
    };
  }, [enabled, countdown === null]);

  const previous = useRef(car);
  useEffect(() => {
    const old = previous.current;
    previous.current = car;
    const context = audio.current;
    if (!context || paused || context.state !== "running") return;
    if (old.crashUntil < car.crashUntil) tone(context, 150, 28, 0.42);
    if (old.boostUntil < car.boostUntil) tone(context, 220, 1200, 0.55);
    if (old.finishMs === null && car.finishMs !== null) {
      [523, 659, 784, 1046].forEach((note, i) => tone(context, note, note, 0.55, i * 0.1));
    }
  }, [car, paused]);
  useEffect(() => {
    if (countdown === null || countdown < 0 || !audio.current || audio.current.state !== "running") return;
    const pitch = countdown === 0 ? 880 : 440;
    tone(audio.current, pitch, pitch, countdown === 0 ? 0.6 : 0.25);
  }, [countdown]);

  return {
    enabled,
    toggle() {
      setEnabled(!enabled);
      try { localStorage.setItem("racing.muted", enabled ? "1" : "0"); } catch { /* Session only. */ }
    },
  };
}
