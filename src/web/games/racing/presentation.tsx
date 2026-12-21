import { useRef, useState } from "preact/hooks";
import type { GameAdapterDefinition, GameRendererRegistration } from "../types";
import type { Race } from "../../../games/racing/engine";
import "./room.css";

function GridLobby({ roomId, occupied, capacity }: {
  roomId: string; occupied: number; capacity: number;
}) {
  const [notice, setNotice] = useState("");
  const code = useRef<HTMLElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(roomId);
      setNotice("已复制邀请码");
    } catch {
      // Clipboard access is unavailable on plain HTTP LAN origins.
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
      setNotice("已选中邀请码，请按 Ctrl+C 或 ⌘C 复制");
    }
  };
  return (
    <section class="race-lobby">
      <strong>已加入 {occupied} / {capacity} 人</strong>
      <p>让朋友打开「海岸飞驰」，选择「邀请码加入」</p>
      <div class="race-code">
        <code ref={code} aria-label="邀请码">{roomId}</code>
        <button type="button" onClick={copy}>复制邀请码</button>
      </div>
      <small role="status">{notice || "邀请码区分大小写，满员后全员准备发车"}</small>
    </section>
  );
}

const colors = ["红", "蓝", "黄", "绿"];
export const racingPresentations: GameAdapterDefinition[] = [2, 3, 4].map(count => ({
  gameType: "racing",
  ruleSetId: `racing.coast.${count}p.v1`,
  displayName: `海岸飞驰 · ${count} 人赛`,
  createRoomLabel: `创建 ${count} 人赛车房`,
  landingDescription: "2.4 公里海岸公路竞速",
  WaitingRoom: GridLobby,
  getSeatPresentations(position) {
    const race = position?.data as Race | undefined;
    return Object.fromEntries(Array.from({ length: count }, (_, i) => {
      const car = race?.cars[i];
      return [car?.seat ?? `seat-${"abcd"[i]}`, {
        label: `${colors[i]}车${car?.ready && race?.startAt === null ? " · 就绪" : ""}`,
        swatchClassName: `race-swatch-${i}`,
      }];
    }));
  },
  getStatusMessage(position) {
    return (position.data as Race).startAt === null ? "等待车手准备" : "海岸公路 · 2.4 km";
  },
  getErrorMessage(code) {
    if (code === "racing.finished") return "本场比赛已结束";
    if (code === "racing.waiting") return "请等待全员准备";
    return null;
  },
  getOutcomeMessage(outcome, viewer) {
    if (outcome.kind === "draw") return "并列冲线";
    return viewer.selfSeat === outcome.winner ? "你夺得了冠军！" : `${viewer.winnerDisplayName ?? "车手"} 获胜`;
  },
}));

export const racingRenderers: GameRendererRegistration[] = racingPresentations.map(({ ruleSetId }) => ({
  ruleSetId, load: () => import("./Track").then(({ RaceBoard }) => RaceBoard),
}));
