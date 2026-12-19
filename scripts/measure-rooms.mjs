// A small two-browser protocol benchmark. Run only against authorized services.
// No room links, session data, names, payloads or client addresses in output.
import { chromium } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const targets = process.argv.slice(2).map(argument => {
  const [label, url] = argument.split("=");
  if (!label || !url || new URL(url).origin !== url) throw Error("Expected label=https://example.com");
  return { label, url };
});
if (!targets.length) throw Error("Pass at least one label=origin pair");
const modes = (process.env.MODES || "ws,sse,long,short").split(",");
if (modes.some(mode => !["ws", "sse", "long", "short"].includes(mode))) throw Error("Unknown MODES");

// Evaluate in a real same-origin page with a separate cookie jar for each player.
async function install({ cid, mode }) {
  const time = () => performance.timeOrigin + performance.now();
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  let path, ws, stopped = false, failure, revision = -1, snapshotRevision;
  const seen = new Map();
  const envelope = { v: 1, connectionId: cid };
  const accept = message => {
    if (message.type === "error") throw Error(message.code);
    if (message.type === "snapshot") {
      revision = message.revision;
      snapshotRevision = message.snapshotRevision;
      if (!seen.has(revision)) seen.set(revision, time());
    }
    return message;
  };
  async function post(url, body, raw = false) {
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(raw ? 30000 : 10000),
    });
    if (!response.ok) throw Error("HTTP-" + response.status);
    if (raw) return response;
    return response.status === 204 ? null : accept(await response.json());
  }
  const sync = () => post(path + "sync", envelope);
  async function stream() {
    do {
      const response = await post(path + "events", envelope, true);
      if (!response.headers.get("content-type")?.startsWith("text/event-stream")) throw Error("no-SSE");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "", renewed = false;
      while (!stopped && !renewed) {
        const { done, value } = await reader.read();
        if (done) throw Error("stream-ended");
        buffer += value;
        let i;
        while ((i = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (frame.startsWith("data: ")) renewed = accept(JSON.parse(frame.slice(6))).type === "renew";
        }
      }
      await reader.cancel();
    } while (!stopped);
  }
  window.player = {
    create: async () => (await post("/api/rooms", { gameType: "gomoku", ruleSetId: "gomoku.freestyle15.v1" })).roomId,
    async join(id) {
      path = "/api/rooms/" + id + "/";
      const start = time();
      if (mode === "ws") {
        ws = new WebSocket(location.origin.replace(/^http/, "ws") + path + "websocket?connectionId=" + cid);
        ws.onmessage = event => {
          try { accept(JSON.parse(event.data)); } catch (error) { failure = error; }
        };
        ws.onclose = () => { failure ??= Error("socket-closed"); };
      } else if (mode === "sse") {
        stream().catch(error => { failure = error; });
      } else {
        await sync();
        if (mode === "long") {
          const r = await post(path + "sync", { ...envelope, sinceSnapshotRevision: snapshotRevision, waitMs: 200 }, true);
          if (r.headers.get("X-Room-Poll") !== "1") throw Error("no-long-poll");
          await r.arrayBuffer();
        }
      }
      while (revision < 0) {
        if (failure) throw failure;
        if (time() - start > 10000) throw Error("join-timeout");
        await pause(5);
      }
      return seen.get(revision) - start;
    },
    async observe(target, phase) {
      const start = time();

      while (!seen.has(target)) {
        if (failure) throw failure;
        if (time() - start > 10000) throw Error("observation-timeout");
        if (mode === "short" || mode === "long") {
          if (mode === "short" && target > 1) await pause(phase ? 1000 : 200);
          const wait = mode === "long" ? { waitMs: 5000 } : {};
          await post(path + "sync", { ...envelope, sinceSnapshotRevision: snapshotRevision, ...wait });
        } else await pause(5);
      }
      return seen.get(target);
    },
    async send(command) {
      const start = time();
      if (ws) {
        ws.send(JSON.stringify(command));
        await this.observe(command.expectedRevision + 1);
      } else await post(path + "command", { ...envelope, command });
      return { start, ack: (ws ? seen.get(command.expectedRevision + 1) : time()) - start };
    },
    async leave() {
      stopped = true;
      if (path) await post(path + "leave", envelope);
      ws?.close();
    },
  };
  await post("/api/session", { displayName: "联机测量" });
}

const round = value => Math.round(value * 10) / 10;
function summary(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: round((sorted[3] + sorted[4]) / 2), max: round(sorted.at(-1)), samples: values.map(round) };
}

async function run(browser, { label, url }, mode) {
  const result = { utc: new Date().toISOString(), label, mode };
  const pages = [];
  try {
    for (let i = 0; i < 2; ++i) {
      const page = await browser.newPage();
      pages.push(page);
      // Request a real document so Chromium sees the correct LAN address space.
      await page.route("**/*.js", route => route.abort());
      await page.goto(url + "/");
      await page.evaluate(install, { cid: randomUUID(), mode });
    }
    const room = await pages[0].evaluate(() => player.create());
    result.joinMs = [];
    for (const page of pages) result.joinMs.push(round(await page.evaluate(id => player.join(id), room)));
    await pages[0].evaluate(() => player.observe(1, false));
    const receipts = [], opponent = [];
    // Eight moves without a winning line. Deterministic phases vary where an
    // action falls within the one-second short polling interval.
    for (let i = 0; i < 10; ++i) {
      const expectedRevision = i + 1;
      const command = i < 2
        ? { v: 1, type: "prepare_role", roleId: i ? "white" : "black", expectedRevision }
        : { v: 1, type: "game_action", gameType: "gomoku", ruleSetId: "gomoku.freestyle15.v1",
            expectedRevision, payload: { type: "place", x: (i - 2) >> 1, y: i % 2 } };
      const [seen, { start, ack }] = await Promise.all([
        pages[1 - i % 2].evaluate(r => player.observe(r, r > 3), expectedRevision + 1),
        delay(i < 2 ? 100 : 100 + ((i - 2) * 300) % 800).then(() => pages[i % 2].evaluate(cmd => player.send(cmd), command)),
      ]);
      if (i >= 2) { receipts.push(ack); opponent.push(seen - start); }
    }
    result.ackMs = summary(receipts);
    result.opponentMs = summary(opponent);
  } catch (e) {
    result.error = e.message.split("\n")[0].replace(/^page.evaluate: /, "").slice(0, 90);
    process.exitCode = 1;
  } finally {
    for (const page of pages) {
      await page.evaluate(() => window.player?.leave()).catch(() => { result.leaveFailed = true; });
      await page.close();
    }
  }
  console.log(JSON.stringify(result));
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const mode of modes) for (const target of targets) await run(browser, target, mode);
} finally {
  await browser.close();
}
