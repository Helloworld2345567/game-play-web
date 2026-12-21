import { ArrowLeft, ChevronRight, KeyRound, Trophy, Users, X } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { createRace, type Race } from "../../../games/racing/engine";
import { openNewRoom, roomCreationError } from "../../create-room";
import { ProfileMenu } from "../../ProfileMenu";
import type { LocalGamePageProps } from "../types";
import { Track } from "./Track";
import "./menu.css";

type DialogMode = "create" | "join";

export function inviteId(value: string): string | null {
  const input = value.trim();
  if (/^[a-zA-Z0-9_-]{16}$/u.test(input)) return input;
  return input.match(/^(?:https?:\/\/[^/]+)?\/r\/([a-zA-Z0-9_-]{16})\/?$/u)?.[1] ?? null;
}

function RaceDialog({ mode, name, close }: { mode: DialogMode; name: string; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [count, setCount] = useState(2);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const joining = mode === "join";

  useEffect(() => { dialog.current?.showModal(); }, []);

  const enter = async (form: HTMLFormElement) => {
    if (creating) return;
    if (joining) {
      const id = inviteId(String(new FormData(form).get("code") ?? ""));
      if (!id) {
        setError("请输入 16 位邀请码或完整的房间链接");
        return;
      }
      location.assign(`/r/${id}`);
      return;
    }
    setCreating(true);
    setError("");
    try {
      await openNewRoom(name, "racing", `racing.coast.${count}p.v1`);
    } catch (err) {
      setCreating(false);
      setError(roomCreationError(err));
    }
  };

  return (
    <dialog class="race-modal" ref={dialog} aria-labelledby="race-mode" onClose={close}
      onCancel={event => { if (creating) event.preventDefault(); }}>
      <button type="button" class="race-close" aria-label="关闭" onClick={close} disabled={creating}><X /></button>
      <h2 id="race-mode">{joining ? "邀请码加入" : "创建房间"}</h2>
      <form onSubmit={event => { event.preventDefault(); void enter(event.currentTarget); }}>
        {joining ? (
          <label>邀请码或房间链接
            <input name="code" required autoComplete="off" autoCapitalize="off" spellcheck={false}
              placeholder="输入区分大小写的 16 位邀请码" onInput={() => setError("")} autofocus />
          </label>
        ) : (
          <fieldset disabled={creating}>
            <legend>参赛人数（含自己）</legend>
            <div>
              {[2, 3, 4].map(n =>
                <label key={n}>
                  <input type="radio" name="players" checked={count === n} onChange={() => setCount(n)} />
                  <span>{n} 人</span>
                </label>)}
            </div>
            <p>建房后把邀请码发给朋友，满员并全部准备后发车。</p>
          </fieldset>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={creating}>
          {joining ? "加入房间" : creating ? "正在建房…" : `创建 ${count} 人房间`} <ChevronRight />
        </button>
      </form>
    </dialog>
  );
}

export function RacingPage({ displayName, onDisplayNameChange }: LocalGamePageProps) {
  const [dialog, setDialog] = useState<DialogMode | null>(null);
  const [solo, setSolo] = useState<Race | null>(null);
  const start = () => setSolo(createRace(["你", "流星", "闪电", "极光"], performance.now(), "coast", true));
  return (
    <main class={solo ? "race-page race-solo" : "race-page race-menu"}>
      <nav class="race-nav">
        {solo ? <button onClick={() => setSolo(null)}><ArrowLeft />返回菜单</button>
          : <a href="/"><ArrowLeft />游戏大厅</a>}
        {solo ? <strong>海岸飞驰  /  单人挑战</strong> :
          <ProfileMenu displayName={displayName} onSave={onDisplayNameChange} />}
      </nav>
      {solo ? (
        <Track key={solo.startAt!} initial={solo} onRestart={start} />
      ) : (
        <section class="race-title">
          <div class="race-wordmark">
            <div aria-hidden="true"><i /> COAST RUSH</div>
            <h1>海岸<span>飞驰</span></h1>
          </div>
          <div class="race-choices">
            <button onClick={() => setDialog("create")}>
              <Users /> 创建房间 <small>2–4 人</small> <ChevronRight />
            </button>
            <button onClick={() => setDialog("join")}><KeyRound /> 邀请码加入 <ChevronRight /></button>
            <button onClick={start}><Trophy /> 单人挑战 <small>对战电脑</small> <ChevronRight /></button>
          </div>
        </section>
      )}
      <footer class="race-guide">
        <span><kbd>←</kbd> <kbd>→</kbd> 换道</span>
        <span><kbd>↓</kbd> 刹车</span>
        <span><kbd>空格</kbd> 氮气加速</span>
        <span>自动给油，避开路障，抢蓝色加速带</span>
      </footer>
      {dialog && <RaceDialog mode={dialog} name={displayName} close={() => setDialog(null)} />}
    </main>
  );
}
