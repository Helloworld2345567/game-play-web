import { FINISH, RECHARGE_TICKS, STEP_MS, rankOf, type Race, type Car } from "../../../games/racing/engine";

const paint = [
  ["#ff453a", "#a31731", "#ff9970"],
  ["#32bbff", "#2347c4", "#b6fffb"],
  ["#ffd740", "#de651b", "#fffcc4"],
  ["#39ebae", "#008877", "#c6ff9f"],
] as const;
const ink = "#100e29";
const horizon = 202;
const laneWidth = 178;

export function formatTime(ms: number) {
  return Math.floor(ms / 60000) + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
}

export function createScene(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d", { alpha: false })!;
  ctx.setTransform(canvas.width / 960, 0, 0, canvas.height / 540, 0, 0);
  const rect = (color: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  const poly = (color: string, ...points: number[]) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < points.length; i += 2) ctx.lineTo(points[i]!, points[i + 1]!);
    ctx.closePath();
    ctx.fill();
  };
  const oval = (color: string, x: number, y: number, rx: number, ry: number) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  const text = (label: string, x: number, y: number, size: number, color = "white", align: CanvasTextAlign = "center") => {
    ctx.fillStyle = color;
    ctx.font = `italic 900 ${size}px Arial, sans-serif`;
    ctx.textAlign = align;
    ctx.fillText(label, x, y);
  };

  // The skyline is painted once, behind the scrolling road and roadside props.
  const sky = document.createElement("canvas");
  sky.width = canvas.width;
  sky.height = Math.ceil(canvas.height * 0.55);
  const gradient = ctx.createLinearGradient(0, 0, 0, horizon);
  ["#282059", "#6055b3", "#fc7997", "#ffa163", "#ffe79b"].forEach((color, i) =>
    gradient.addColorStop(i / 4, color));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 960, horizon);
  const halo = ctx.createRadialGradient(660, 156, 38, 660, 156, 180);
  halo.addColorStop(0, "#ffcc65");
  halo.addColorStop(1, "#ff985000");
  ctx.fillStyle = halo;
  ctx.fillRect(480, 0, 360, horizon);
  oval("#ffefab", 660, 157, 58, 58);
  for (let i = 0; i < 5; i++) rect("#ffad65", 600, 157 + i * 10, 120, 1 + i);
  for (let i = 0; i < 18; i++) {
    const x = (i * 233) % 1020 - 80, y = 65 + (i * 29) % 90;
    poly(i % 2 ? "#ffdb9b90" : "#ff9b9488", x, y, x + 58, y - 3, x + 74, y - 8, x + 120, y - 4, x + 153, y - 4, x + 190, y);
  }
  for (let layer = 0; layer < 3; layer++) {
    const color = ["#b05b87", "#754777", "#453665"][layer]!;
    let y = 135;
    for (let x = 0; x < 1050; x += 42) {
      const h = (0.55 + 0.42 * Math.sin(x * 0.026 + layer) + 0.18 * Math.cos(x)) *
        (Math.abs(x - 610) / 6 + 25);
      const next = 193 - h + layer * 13;
      poly(color, x - 42, y, x, next, x, 210, x - 42, 210);
      poly("#ffb37566", x, next, x - 28, next + 12, x - 15, next + 10);
      y = next;
    }
  }
  for (let i = 0; i < 43; i++) {
    const x = i * 11, y = 194 - (i * 19 + i * i) % 41 - (i % 7 === 0 ? 20 : 0);
    if (i % 7 === 0) rect(ink, x + 6, y - 12, 1, 16);
    rect(i % 3 ? "#352b58" : "#635083", x, y, 13, 210 - y);
    rect("#ffad75", x + 10, y, 2, 200 - y);
    for (let j = y + 4; j < 200; j += 6) rect("#ffc585", x + 4, j, 3, 2);
  }
  rect("#397ca5", 0, horizon, 960, 100);
  for (let i = 0; i < 54; i++) {
    rect("#a7e8e966", (i * 157) % 960, 203 + (i * 31) % 68, 35 + i, 1);
    rect("#ffdd91", 600 + Math.sin(i * 12) * 54, 202 + i, 118, 1);
  }
  sky.getContext("2d")!.drawImage(canvas, 0, 0);

  function palm(side: number) {
    ctx.scale(side, 1);
    poly("#251631", -9, 0, 6, 0, -7, -99, -37, -202, -44, -202, -17, -97);
    ctx.translate(-40, -197);
    for (let j = 0; j < 9; j++) {
      ctx.save();
      ctx.rotate(j * 0.72);
      const length = 94 - j % 3 * 12;
      poly("#231835", 0, 0, 28, -22, 57, -20, length, 4, 60, -9, 64, -2, 46, -11, 52, -3, 21, -5, 15, 1);
      ctx.restore();
    }
  }

  function barrier() {
    oval("#15112a88", 0, 0, 80, 9);
    rect(ink, -58, -58, 9, 58);
    rect(ink, 49, -58, 9, 58);
    rect("#661631", -74, -56, 148, 42);
    rect("#ffefe0", -72, -54, 144, 36);
    for (let i = -72; i < 62; i += 36) poly("#ff392d", i, -18, i + 17, -54, i + 35, -54, i + 18, -18);
    for (const side of [-1, 1]) {
      oval("#ff5500", side * 54, -62, 9, 9);
      oval("#fff586", side * 54, -62, 5, 5);
    }
  }

  function carSprite(car: Car, index: number, tick: number, self: boolean) {
    const [body, shade, shine] = paint[index]!;
    const tilt = Math.sign(car.lane * 1000 - car.x);
    oval("#0c071fc0", 0, 0, 78, 10);
    ctx.translate(0, tick < car.crashUntil ? Math.sin(tick * 2) * 4 : 0);
    ctx.transform(1, tilt * 0.035, -tilt * 0.12, 1, 0, 0);
    for (const side of [-1, 1]) {
      rect("#0b0a14", side * 52 - 13, -34, 26, 37);
      rect(shade, side * 70 - 8, -49, 16, 8);
      rect(shine, side * 70 - 7, -49, 13, 2);
    }
    poly(ink, -72, -14, -72, -43, -53, -56, -39, -76, -28, -79, 28, -79, 39, -76, 53, -56, 72, -43, 72, -14, 58, -4, -58, -4);
    poly(body, -70, -16, -70, -42, -49, -56, -36, -74, -27, -77, 27, -77, 36, -74, 49, -56, 70, -42, 70, -16);
    poly("#282143", -45, -53, -33, -73, 33, -73, 45, -53);
    poly("#735780", -43, -54, -32, -72, -9, -72, 12, -54);
    poly("#ffc28f", 9, -72, 32, -72, 43, -55, 34, -57);
    poly(shine, -70, -42, -48, -51, 48, -51, 70, -42);
    rect(shade, -69, -40, 138, 23);
    poly(shade, -64, -16, 64, -16, 61, -10, 22, -10, 17, -7, -17, -7, -22, -10, -61, -10);
    rect(body, -69, -19, 138, 4);
    for (const sign of [-1, 1]) {
      poly(shine, sign * 68, -43, sign * 49, -56, sign * 53, -46);
      rect("#ff6559", sign * 56 - 5, -19, 10, 3);
    }
    rect("#1a1028", -64, -39, 128, 19);
    for (const side of [-1, 1]) {
      rect(ink, side * 50 - 3, -59, 6, 17);
      for (const x of [36, 54]) {
        oval("#ff2936", side * x, -30, 8, 8);
        oval(car.brakeUntil > tick ? "#fff195" : "#8c142c", side * x, -30, 5, 5);
        oval("#ffb494", side * x, -33, 3, 1.7);
      }
      oval("#77708a", side * 44, -10, 9, 6);
      oval(ink, side * 44, -10, 7, 4);
      if (tick < car.boostUntil) {
        const x = side * 44, length = 28 + 17 * Math.abs(Math.sin(tick));
        poly("#36a5ff", x - 9, -11, x + 9, -11, x + 14, 13, x, length, x - 14, 13);
        poly("#ceffff", x - 7, -10, x + 7, -10, x, length * 0.7);
      }
    }
    rect(ink, -70, -61, 140, 7);
    rect(ink, -72, -65, 5, 13);
    rect(ink, 67, -65, 5, 13);
    rect(shine, -69, -62, 138, 2);
    rect(shine, -67, -20, 134, 2);
    rect("#fff3c4", -17, -29, 34, 16);
    text("0" + (index + 1), 0, -16, 14, ink);
    if (!self) {
      rect("#120e2ccb", -21, -116, 42, 30);
      text("P" + (index + 1), 0, -92, 22, shine);
    }
  }

  function draw(race: Race, focus: number) {
    const car = race.cars[focus]!;
    const distance = car.distance / 1000;
    const camera = (car.x / 1000 - 1.5) * 0.48;
    const turn = Math.sin(distance / 108) * 112 + Math.sin(distance / 56) * 32;
    const project = (z: number) => {
      const scale = 18 / (18 + z);
      return {
        scale, y: horizon + scale * 240,
        x: 480 - camera * laneWidth * scale + turn * (1 - scale) ** 2,
      };
    };
    const sprite = (z: number, lane: number, render: () => void) => {
      const p = project(z);
      ctx.save();
      ctx.translate(p.x + p.scale * laneWidth * lane, p.y);
      ctx.scale(p.scale, p.scale);
      render();
      ctx.restore();
    };
    const pan = 14 * Math.cos(distance / 58) + 10 * camera;
    ctx.drawImage(sky, pan - 30, -12, 1020, 315);
    rect("#34638c", 0, 280, 960, 260);
    let far = project(600);
    const start = Math.floor(distance / 4);
    for (let i = start + 84; i >= start - 2; i--) {
      const z = i * 4 - distance;
      const near = project(z);
      const strip = (color: string, left: number, right: number) => {
        poly(color, far.x + left * far.scale, far.y - 0.7, far.x + right * far.scale, far.y - 0.7,
          near.x + right * near.scale, near.y, near.x + left * near.scale, near.y);
      };
      // The concrete causeway, lane wear and kerbs recede to the same horizon.
      strip(i % 2 ? "#954f62" : "#934858", -505, 505);
      strip(i % 2 ? "#393752" : "#36344d", -360, 360);
      if (z < 120) {
        for (const center of [-267, -89, 89, 267]) {
          strip("#16183820", center - 54, center - 27);
          strip("#16183820", center + 27, center + 54);
        }
      }
      for (const side of [-1, 1]) {
        strip(i % 2 ? "#fc464c" : "#ffead0", side * 357, side * 386);
        strip("#ffc248", side * 343, side * 350);
        strip("#ffb29c", side * 386, side * 398);
        strip("#473452", side * 399, side * 416);
        strip("#f09875", side * 482, side * 504);
        if (i % 3 === 0) strip("#ffd788", side * 400, side * 412);
      }
      if (i % 3 === 0) {
        for (const x of [-178, 0, 178]) strip("#fff0de", x - 3, x + 3);
      }
      far = near;
    }

    for (let i = start + 55; i >= start - 1; i--) {
      const z = i * 4 - distance;
      if (i % 6 === 0) sprite(z, -2.58, () => palm(-1));
      if (i % 6 === 3) sprite(z, 2.58, () => palm(1));
      if (i % 3 === 0) {
        for (const side of [-1, 1]) sprite(z, side * 2.24, () => {
          rect(ink, -5, -56, 10, 56);
          rect("#fff5b4", -5, -54, 10, 16);
          rect("#ff5a35", -5, -40, 10, 12);
        });
      }
    }
    const objects: { z: number; draw: () => void }[] = [];
    for (const gate of race.course) {
      const z = gate.distance / 1000 - distance;
      if (z < -6 || z > 210) continue;
      if (gate.pad !== null) {
        const lane = gate.pad - 1.5;
        sprite(z, lane, () => {
          rect("#1ee9ff", -76, -22, 152, 46);
          rect("#075edb", -73, -20, 146, 42);
          for (let y = -19; y < 21; y += 14) {
            poly("#aaffff", -68, y + 6, 0, y, 68, y + 6, 68, y + 11, 0, y + 5, -68, y + 11);
          }
        });
      }
      for (const lane of gate.blocked) {
        objects.push({ z, draw: () => sprite(z, lane - 1.5, barrier) });
      }
    }
    const finish = (FINISH - car.distance) / 1000;
    if (finish < 230) sprite(finish, 0, () => {
      rect(ink, -380, -300, 760, 68);
      rect(ink, -380, -250, 16, 250);
      rect(ink, 364, -250, 16, 250);
      for (let i = 0; i < 32; i++) {
        for (let j = 0; j < 3; j++) {
          const color = (i + j) % 2 ? "white" : ink;
          rect(color, -352 + i * 22, -15 + j * 10, 22, 10);
          if (i < 10 || i > 21) rect(color, -352 + i * 22, -300 + j * 22, 22, 22);
        }
      }
      text("FINISH", 0, -244, 60, "#ffcd47");
    });
    race.cars.forEach((other, index) => {
      const z = (other.distance - car.distance) / 1000;
      if (z < -6 || z > 200 || (other.finishMs !== null && other !== car)) return;
      objects.push({ z, draw: () => sprite(z, other.x / 1000 - 1.5, () => {
        if (other !== car && z < 10 && Math.abs(car.x - other.x) < 900) ctx.globalAlpha = 0.3;
        carSprite(other, index, race.tick, other === car);
      }) });
    });
    objects.sort((a, b) => b.z - a.z).forEach(item => item.draw());

    if (car.boostUntil > race.tick) {
      for (let i = 0; i < 20; i++) {
        const x = (i % 2 ? -1 : 1) * (345 + (race.tick * 23 + i * 51) % 215);
        const y = (i * 127) % 324;
        poly("#affcff99", 480 + x, 180 + y, 480 + x * 1.27, 182 + y * 1.31, 480 + x * 1.27, 187 + y * 1.31);
      }
    }
    if (car.crashUntil > race.tick) {
      rect("#ff2a2233", 0, 0, 960, 540);
      text("撞上路障！", 480, 333, 32, "#ffebbf");
    }
    // HUD
    poly("#100d29de", 0, 0, 212, 0, 190, 69, 0, 69);
    text(String(Math.round(car.speed * 3.6 / STEP_MS)).padStart(3, "0"), 16, 51, 47, "#fff", "left");
    text("KM/H", 122, 49, 18, "#ffda54", "left");
    poly("#100d29de", 755, 0, 960, 0, 960, 69, 733, 69);
    text(formatTime(car.finishMs ?? race.tick * STEP_MS), 848, 48, 36);
    rect(ink, 276, 30, 408, 8);
    rect("#ffcf4b", 276, 30, car.distance / FINISH * 408, 8);
    for (const [i, rival] of race.cars.entries()) {
      const x = 276 + rival.distance / FINISH * 408;
      oval(paint[i]![0], x, 34, 8, 8);
    }
    oval("#fff", 276 + car.distance / FINISH * 408, 34, 5, 5);
    text(`${Math.floor(distance)} / 2400 m`, 480, 66, 21);
    poly("#100d29dc", 0, 475, 252, 475, 228, 540, 0, 540);
    const ready = race.tick >= car.nitroAt;
    text(ready ? "N₂O   READY" : "N₂O   " + ((car.nitroAt - race.tick) * STEP_MS / 1000).toFixed(1) + " s",
      21, 504, 22, ready ? "#67ffff" : "white", "left");
    rect("#454065", 20, 515, 188, 9);
    rect("#56ffff", 20, 515, 188 * Math.min(1, 1 + (race.tick - car.nitroAt) / RECHARGE_TICKS), 9);
    const rank = rankOf(race, car);
    poly("#100d29dc", 826, 475, 960, 475, 960, 540, 804, 540);
    text(String(rank), 867, 526, 50, "#ffda54");
    text("/ " + race.cars.length, 916, 525, 28);
  }
  return draw;
}
