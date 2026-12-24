import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { ITEMS, TECHNIQUES, effectivePower, fmt, uid } from "./game";
import { Bar, type GameCtx } from "./ui";
import { ItemIcon, TechniqueIcon } from "./icons";
import { playSfx, setBgmScene } from "./audio";
import battleImg from "./assets/battle.webp";

type DuelData = ApiResponse<typeof api, "getDuel">;
export type DuelPayload = NonNullable<DuelData["duel"]>;

export function useDuelQuery(enabled = true) {
  return useQuery({
    queryKey: ["duel"],
    queryFn: () => api.getDuel({}),
    enabled,
    refetchInterval: (query) => {
      const d = query.state.data;
      const busy =
        (d?.incoming.length ?? 0) > 0 ||
        (d?.duel != null && ["invited", "ready", "active"].includes(d.duel.status));
      // Idle poll is the invite-notification latency (server
      // invalidateQueries usually beats it); busy poll drives the
      // room/round sync. Invites live 10 minutes server-side, so an
      // offline return within the window still sees the banner.
      return busy ? 2000 : 4000;
    },
    staleTime: 1000,
  });
}

const DUEL_ITEM_DESC: Record<string, string> = {
  pill_huichun: "氣血全復",
  food_ganliang: "氣血+40",
  pill_juqi: "靈力+35%上限（演武效果）",
  herb_zhuguo: "靈力+20%上限（演武效果）",
};

function kindLabel(kind: string): string {
  return kind === "gomoku" ? "五子棋" : "切磋";
}

/** Seconds left until a server deadline, using the server clock offset
 *  from the latest payload so a skewed device clock cannot lie. */
function useCountdown(deadline: number, serverNow: number): number {
  const [, setTick] = useState(0);
  const offsetRef = useRef(0);
  if (serverNow > 0) offsetRef.current = serverNow - Date.now();
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 250);
    return () => clearInterval(t);
  }, []);
  if (!deadline) return 0;
  return Math.max(0, Math.ceil((deadline - (Date.now() + offsetRef.current)) / 1000));
}

/**
 * Optional WebRTC direct connection. Challenger offers, accepter
 * answers, signaling rides the duel row. When the direct channel is
 * up, each operation (move choice / stone placement, with its round
 * number and unique op id — never a result) is sent peer-to-peer so
 * the opponent sees it instantly; the same operation also goes to
 * the server, which validates and settles. Any handshake failure
 * silently falls back to server sync. Never blocks the room.
 */
export interface DirectOp {
  t: "op";
  game: string;
  round: number;
  opId: string;
  moveKind: string;
  index: number;
}

function useDirectLink(
  duel: DuelPayload | null,
  onOp: (op: DirectOp | null) => void,
): "connecting" | "direct" | "server" {
  const [mode, setMode] = useState<"connecting" | "direct" | "server">("server");
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const sessionRef = useRef("");
  const onPingRef = useRef(onOp);
  onPingRef.current = onOp;

  const duelId = duel?.id ?? "";
  const status = duel?.status ?? "";
  const role = duel?.role ?? "";
  const offer = duel?.signalOffer ?? "";
  const answer = duel?.signalAnswer ?? "";

  useEffect(() => {
    if (!duelId || (status !== "ready" && status !== "active")) {
      sessionRef.current = "";
      pcRef.current?.close();
      pcRef.current = null;
      dcRef.current = null;
      setMode("server");
      return;
    }
    if (typeof RTCPeerConnection === "undefined") {
      setMode("server");
      return;
    }
    const session = `${duelId}:${role}`;
    if (sessionRef.current === session && pcRef.current) return;
    sessionRef.current = session;
    setMode("connecting");
    let cancelled = false;
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    pcRef.current = pc;
    const failTimer = setTimeout(() => {
      if (!cancelled && dcRef.current?.readyState !== "open") setMode("server");
    }, 6000);
    const wireChannel = (dc: RTCDataChannel) => {
      dcRef.current = dc;
      dc.onopen = () => { if (!cancelled) setMode("direct"); };
      dc.onmessage = (e) => {
        try { onPingRef.current(JSON.parse(String(e.data)) as DirectOp); }
        catch { onPingRef.current(null); }
      };
      dc.onclose = () => { if (!cancelled) setMode("server"); };
    };
    const waitIce = () =>
      new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const t = setTimeout(resolve, 2500);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(t);
            resolve();
          }
        };
      });
    void (async () => {
      try {
        if (role === "challenger") {
          wireChannel(pc.createDataChannel("duel"));
          await pc.setLocalDescription(await pc.createOffer());
          await waitIce();
          if (cancelled || !pc.localDescription) return;
          await api.duelSignal({ duelId, signalKind: "offer", sdp: pc.localDescription.sdp });
        }
      } catch {
        if (!cancelled) setMode("server");
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(failTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duelId, status, role]);

  // Accepter answers once the offer lands; challenger applies the answer.
  useEffect(() => {
    const pc = pcRef.current;
    if (!pc || !duelId) return;
    void (async () => {
      try {
        if (role === "accepter" && offer && !pc.remoteDescription) {
          pc.ondatachannel = (e) => {
            const dc = e.channel;
            dcRef.current = dc;
            dc.onopen = () => setMode("direct");
            dc.onmessage = (e) => {
              try { onPingRef.current(JSON.parse(String(e.data)) as DirectOp); }
              catch { onPingRef.current(null); }
            };
            dc.onclose = () => setMode("server");
          };
          await pc.setRemoteDescription({ type: "offer", sdp: offer });
          await pc.setLocalDescription(await pc.createAnswer());
          await new Promise<void>((resolve) => {
            if (pc.iceGatheringState === "complete") return resolve();
            const t = setTimeout(resolve, 2500);
            pc.onicegatheringstatechange = () => {
              if (pc.iceGatheringState === "complete") {
                clearTimeout(t);
                resolve();
              }
            };
          });
          if (pc.localDescription) {
            await api.duelSignal({ duelId, signalKind: "answer", sdp: pc.localDescription.sdp });
          }
        } else if (role === "challenger" && answer && !pc.remoteDescription) {
          await pc.setRemoteDescription({ type: "answer", sdp: answer });
        }
      } catch {
        setMode("server");
      }
    })();
  }, [duelId, role, offer, answer]);

  // Expose a ping sender for move submissions.
  useEffect(() => {
    (window as unknown as { __duelPing?: (op?: DirectOp) => void }).__duelPing = (op) => {
      try {
        if (dcRef.current?.readyState === "open") {
          dcRef.current.send(JSON.stringify(op ?? { t: "op", game: "", round: 0, opId: "", moveKind: "ping", index: -1 }));
        }
      } catch { /* server sync still covers it */ }
    };
  }, []);

  return mode;
}

function pingOpponent(op?: DirectOp) {
  try {
    (window as unknown as { __duelPing?: (op?: DirectOp) => void }).__duelPing?.(op);
  } catch { /* ignore */ }
}

export function DuelOverlay({
  ctx,
  exploreLocked,
  onLockChange,
}: {
  ctx: GameCtx;
  exploreLocked: boolean;
  onLockChange: (locked: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const duelQuery = useDuelQuery();
  const duel = duelQuery.data?.duel ?? null;
  const incoming = duelQuery.data?.incoming ?? [];
  const record = duelQuery.data?.record;
  const [busy, setBusy] = useState(false);
  const [ackedId, setAckedId] = useState<string>(() => {
    try { return localStorage.getItem("xiu-duel-ack") ?? ""; } catch { return ""; }
  });
  const readySentRef = useRef("");
  const toastedRef = useRef("");

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["duel"] });
  };
  const [directOp, setDirectOp] = useState<DirectOp | null>(null);
  const linkMode = useDirectLink(duel, (op) => {
    if (op && op.t === "op") setDirectOp(op);
    invalidate();
  });

  const locked = !!duel && (duel.status === "active" || duel.status === "ready");
  useEffect(() => {
    onLockChange(locked);
    ctx.setBattleActive(!!duel && duel.status === "active" && duel.kind === "duel");
    if (duel && duel.status === "active") setBgmScene("battle");
    return () => {
      onLockChange(false);
      ctx.setBattleActive(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked, duel?.id, duel?.status, duel?.kind]);

  // Ready handshake: as soon as the room is ready, announce presence;
  // the server starts the game when both sides are in.
  useEffect(() => {
    if (!duel || duel.status !== "ready") return;
    if (readySentRef.current === duel.id) return;
    readySentRef.current = duel.id;
    void api.duelReady({ opId: uid(), duelId: duel.id })
      .then(() => invalidate())
      .catch(() => { readySentRef.current = ""; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duel?.id, duel?.status]);

  // Cancelled / declined / expired outgoing invites: toast once, no modal.
  useEffect(() => {
    if (!duel) return;
    if (!["cancelled", "declined", "expired"].includes(duel.status)) return;
    if (toastedRef.current === duel.id || ackedId === duel.id) return;
    toastedRef.current = duel.id;
    ctx.toast(duel.resultText || "對局已取消。");
    try { localStorage.setItem("xiu-duel-ack", duel.id); } catch { /* ignore */ }
    setAckedId(duel.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duel?.id, duel?.status]);

  const act = async (fn: () => Promise<{ ok: boolean; error: string | null }>, okMsg?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fn();
      if (res.ok) {
        if (okMsg) ctx.toast(okMsg);
        pingOpponent();
      } else ctx.toast(res.error ?? "操作失敗，請再試一次。");
    } catch {
      ctx.toast("連線中斷，操作尚未送出，請再試一次。");
    } finally {
      setBusy(false);
      invalidate();
    }
  };

  const invite = incoming[0];
  const inviteLeft = useCountdown(invite?.expiresAt ?? 0, invite?.serverNow ?? 0);
  const showResult = !!duel && duel.status === "finished" && ackedId !== duel.id;
  // Notify once per invite (sound + banner mount); polling refreshes
  // the same banner in place, never re-pops it. Only the accepter
  // ever receives this payload (server getDuel is identity-scoped),
  // so the notification cannot leak to anyone else.
  const notifiedInviteRef = useRef("");
  useEffect(() => {
    if (!invite || locked || exploreLocked) return;
    if (notifiedInviteRef.current === invite.id) return;
    notifiedInviteRef.current = invite.id;
    playSfx("ceremony");
  }, [invite?.id, locked, exploreLocked]);
  const inviteClock = `${Math.floor(inviteLeft / 60)}:${String(inviteLeft % 60).padStart(2, "0")}`;

  return (
    <>
      {/* Incoming invite: a bottom notification bar above the tab
          bar — never a blocking modal. The page and bottom tabs stay
          usable. During exploration it does not pop at all: the
          invite queues server-side and the banner presents after
          the run ends if still unexpired (no forced jump, no loss).
          It disappears on its own at expiry (inviteLeft hits 0,
          server advances the row), and an unexpired invite is still
          here after offline time. */}
      {invite && !locked && !exploreLocked && inviteLeft > 0 && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-safe-offset-20 z-[65] flex justify-center px-3"
          role="alertdialog"
          aria-label={`${invite.fromName}邀請你${kindLabel(invite.kind)}，剩${inviteClock}`}
        >
          <div
            key={invite.id}
            className="rise-in pointer-events-auto w-full max-w-md rounded-2xl border border-[var(--gold)]/60 bg-[var(--surface)]/97 p-3 shadow-2xl"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-xl" aria-hidden="true">{invite.kind === "gomoku" ? "♟" : "⚔️"}</span>
              <p className="min-w-0 flex-1 text-sm leading-6">
                <b className="name-ellipsis inline-block max-w-[9rem] align-bottom" title={invite.fromName}>{invite.fromName}</b>
                <span className="phrase text-[var(--dim)]">（{invite.fromRealm}）邀請你{kindLabel(invite.kind)}</span>
                {incoming.length > 1 && (
                  <span className="phrase text-xs text-[var(--dim)]">・還有{incoming.length - 1}封排隊</span>
                )}
              </p>
              <span className={`tag-nowrap shrink-0 rounded-full px-2 py-0.5 text-xs font-bold leading-5 tabular-nums ${inviteLeft <= 60 ? "bg-rose-950/70 text-rose-200" : "bg-black/40 text-amber-100"}`}>
                剩 {inviteClock}
              </span>
            </div>
            <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
              {invite.kind === "gomoku"
                ? "15×15 輪流落子先連五勝，每步 60 秒（寬限 30 秒一次）。逾時邀請自動消失。"
                : "回合制同時選招，點到為止不致死，30 秒未選招自動普攻。逾時邀請自動消失。"}
            </p>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                aria-label={`接受${invite.fromName}的${kindLabel(invite.kind)}邀請`}
                disabled={busy}
                onClick={() => void act(
                  () => api.respondDuelInvite({ opId: uid(), duelId: invite.id, accept: true }),
                  "已接受邀請，進入對局房……",
                )}
                className="font-display h-11 min-w-0 flex-1 rounded-xl bg-gradient-to-br from-teal-500 to-emerald-700 font-black tracking-[0.06em] text-white disabled:opacity-40"
              >
                <span className="phrase">{`接受${kindLabel(invite.kind)}`}</span>
              </button>
              <button
                type="button"
                aria-label={`婉拒${invite.fromName}的${kindLabel(invite.kind)}邀請`}
                disabled={busy}
                onClick={() => void act(
                  () => api.respondDuelInvite({ opId: uid(), duelId: invite.id, accept: false }),
                  "已婉拒邀請。",
                )}
                className="h-11 w-24 shrink-0 rounded-xl bg-[var(--surface2)] font-bold disabled:opacity-40"
              >
                婉拒
              </button>
            </div>
          </div>
        </div>
      )}

      {duel && (duel.status === "invited" || duel.status === "ready") && (
        <WaitingRoom
          duel={duel}
          busy={busy}
          onCancel={() => void act(
            () => api.cancelDuel({ opId: uid(), duelId: duel.id }),
            "已取消對局邀請。",
          )}
        />
      )}

      {duel && duel.status === "active" && duel.kind === "duel" && duel.duelState && (
        <DuelBattle ctx={ctx} duel={duel} linkMode={linkMode} directOp={directOp} onDone={invalidate} />
      )}
      {duel && duel.status === "active" && duel.kind === "gomoku" && duel.gomokuState && (
        <GomokuBoard ctx={ctx} duel={duel} linkMode={linkMode} directOp={directOp} onDone={invalidate} />
      )}

      {showResult && duel && (
        <div className="fixed inset-0 z-[66] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-label={`${kindLabel(duel.kind)}結果`}>
          <div className="rise-in max-h-[92dvh] w-full max-w-sm overflow-y-auto rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 text-center">
            <div className={`font-display text-3xl font-black tracking-[0.06em] ${duel.isWinner ? "text-[var(--gold)]" : duel.isDraw ? "text-[var(--dim)]" : "text-rose-300"}`}>
              {duel.isWinner ? "勝" : duel.isDraw ? "平 手" : "敗"}
            </div>
            <p className="mt-1 text-sm text-[var(--dim)]">
              {kindLabel(duel.kind)}・對手 {duel.opponentName}（{duel.opponentRealm}）
            </p>
            <p className="mt-3 text-left text-sm leading-6">{duel.resultText}</p>
            {duel.reveal && (
              <p className="mt-3 rounded-2xl bg-teal-950/50 p-3 text-left text-sm leading-6">
                已察看對方：靈根 <b className="text-emerald-300">{duel.reveal.rootGrade}</b>・體質 <b className="text-emerald-300">{duel.reveal.physiqueName}</b>
                <span className="block text-xs text-[var(--dim)]">排行榜中此道友的靈根體質已對你解鎖（只給勝者）。</span>
              </p>
            )}
            {record && (
              <p className="mt-3 text-xs leading-5 text-[var(--dim)]">
                切磋 {record.duelWins} 勝 {record.duelLosses} 敗・五子棋 {record.gomokuWins} 勝 {record.gomokuLosses} 敗
              </p>
            )}
            <button
              type="button"
              aria-label="關閉對局結果"
              onClick={() => {
                try { localStorage.setItem("xiu-duel-ack", duel.id); } catch { /* ignore */ }
                setAckedId(duel.id);
                void ctx.refreshFromServer();
                void queryClient.invalidateQueries({ queryKey: ["rankings"] });
                void queryClient.invalidateQueries({ queryKey: ["inbox"] });
                invalidate();
              }}
              className="font-display mt-4 h-12 w-full rounded-2xl bg-[var(--accent)] font-black tracking-[0.06em] text-[var(--on-accent)]"
            >
              收功返回
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function WaitingRoom({ duel, busy, onCancel }: { duel: DuelPayload; busy: boolean; onCancel: () => void }) {
  const left = useCountdown(
    duel.status === "invited" ? duel.expiresAt : duel.readyDeadline,
    duel.serverNow,
  );
  return (
    <div className="fixed inset-0 z-[66] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-label={`${kindLabel(duel.kind)}等待房`}>
      <div className="rise-in w-full max-w-sm rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 text-center">
        <div className="font-display text-2xl font-black tracking-[0.06em] text-[var(--gold)]">
          {duel.kind === "gomoku" ? "♟ 五子棋" : "⚔️ 切磋"}・等待對手
        </div>
        <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
          對手 <b className="text-[var(--text)]">{duel.opponentName}</b>（{duel.opponentRealm}）
          <span className="tag-nowrap ml-1">{duel.opponentOnline ? "・在線" : "・離線"}</span>
          <br />
          {duel.status === "invited"
            ? `邀請已送進對方信箱，等待接受（剩 ${left} 秒，逾時作廢）。對方離線也會保留到逾時。`
            : `對方已接受，雙方進入對局房中（剩 ${left} 秒，未進入自動解散）。直連握手中，失敗自動改伺服器同步，不會卡房。`}
        </p>
        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
          {duel.kind === "gomoku"
            ? "規則：15×15 輪流落子先連五勝，每步 60 秒，逾時寬限 30 秒一次；落子無悔，和棋為棋盤下滿。勝者 40% 機率察看對方靈根體質。"
            : "規則：雙方同時選招一起結算，30 秒未選招自動普攻，連續兩回合逾時視同棄權；點到為止不致死、不掉裝備。勝者察看對方靈根體質。"}
          同對手 15 分鐘內獎勵冷卻。
        </p>
        <button
          type="button"
          aria-label="取消對局等待"
          disabled={busy}
          onClick={onCancel}
          className="mt-4 h-11 w-full rounded-2xl bg-[var(--surface2)] font-bold disabled:opacity-40"
        >
          取消等待
        </button>
      </div>
    </div>
  );
}

function DuelBattle({
  ctx, duel, linkMode, directOp, onDone,
}: {
  ctx: GameCtx;
  duel: DuelPayload;
  linkMode: "connecting" | "direct" | "server";
  directOp: DirectOp | null;
  onDone: () => void;
}) {
  const st = duel.duelState!;
  const me = duel.role === "challenger" ? st.a : st.b;
  const foe = duel.role === "challenger" ? st.b : st.a;
  const [menu, setMenu] = useState<"main" | "skills" | "bag">("main");
  const [busy, setBusy] = useState(false);
  const [confirmSurrender, setConfirmSurrender] = useState(false);
  const left = useCountdown(duel.roundDeadline, duel.serverNow);
  const submitted = duel.myMoveKind !== "";
  const oppDirectMoved =
    directOp?.game === "duel" && directOp.round === duel.round;

  const submit = async (moveKind: "attack" | "skill" | "item", skillId = "", itemId = "") => {
    if (busy || submitted) return;
    setBusy(true);
    setMenu("main");
    const opId = uid();
    // Direct channel carries the operation event (round + op id) so
    // the opponent sees the lock instantly — but never the move kind:
    // simultaneous choices stay secret until the server settles both.
    pingOpponent({ t: "op", game: "duel", round: duel.round, opId, moveKind: "locked", index: -1 });
    try {
      const res = await api.submitDuelMove({
        opId, duelId: duel.id, round: duel.round, moveKind, skillId, itemId,
      });
      if (!res.ok) ctx.toast(res.error ?? "出招失敗，請再試一次。");
      else playSfx("hit");
    } catch {
      ctx.toast("連線中斷，出招尚未送出，請再試一次。");
    } finally {
      setBusy(false);
      onDone();
    }
  };

  const surrender = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.surrenderDuel({ opId: uid(), duelId: duel.id });
      if (!res.ok) ctx.toast(res.error ?? "棄權失敗，請再試一次。");
      else pingOpponent();
    } catch {
      ctx.toast("連線中斷，棄權尚未送出，請再試一次。");
    } finally {
      setBusy(false);
      setConfirmSurrender(false);
      onDone();
    }
  };

  const usableItems = Object.keys(me.items).filter((id) => (me.items[id] ?? 0) > 0);

  return (
    <div className="fixed inset-0 z-[66] flex items-end justify-center bg-black/80 sm:items-center sm:p-4" role="dialog" aria-label={`與${foe.name}切磋`}>
      <div className="rise-in flex h-[min(96dvh,760px)] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] pb-safe-offset-2 sm:rounded-3xl">
        <div className="relative min-h-36 shrink-0 overflow-hidden">
          <img src={battleImg} alt="修士對峙切磋" className="absolute inset-0 h-full w-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-[var(--surface)] via-transparent to-black/30" />
          <div className="relative flex items-start justify-between gap-2 p-3">
          <div className="min-w-0 rounded-xl bg-black/55 px-3 py-2 backdrop-blur-sm">
            <div className="flex flex-wrap items-center gap-x-1.5">
              <span className="break-words font-display font-bold leading-6 text-white">{foe.name}</span>
              <span className="tag-nowrap rounded-full bg-teal-900/80 px-2 py-px text-[11px] font-bold leading-4 text-teal-100">{foe.realmLabel}</span>
              <span className="tag-nowrap rounded-full bg-black/50 px-2 py-px text-[11px] leading-4 text-amber-100">
                {linkMode === "direct" ? "端對端直連" : linkMode === "connecting" ? "直連握手中" : "伺服器同步"}
              </span>
              <span className="tag-nowrap rounded-full bg-black/50 px-2 py-px text-[11px] leading-4 text-white/85">
                {duel.opponentOnline ? "對方在線" : "對方離線"}
              </span>
            </div>
            <div className="mt-1 h-2 w-48 max-w-full overflow-hidden rounded-full bg-black/60">
              <div className="h-full rounded-full bg-red-500 transition-all duration-500" style={{ width: `${Math.max(0, (foe.hp / foe.maxHp) * 100)}%` }} />
            </div>
            <div className="flex flex-wrap items-center gap-x-1 text-xs leading-5 text-white/90">
              <span className="tag-nowrap tabular-nums">氣血 {fmt(foe.hp)}／{fmt(foe.maxHp)}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap tabular-nums">靈力 {fmt(foe.mp)}／{fmt(foe.maxMp)}</span>
              {foe.shield > 0 && <><span aria-hidden="true">・</span><span className="tag-nowrap">護罩 {fmt(foe.shield)}</span></>}
              {foe.dotRounds > 0 && <><span aria-hidden="true">・</span><span className="tag-nowrap">藤蔓纏繞 {foe.dotRounds} 回合</span></>}
            </div>
          </div>
          <div className="shrink-0 rounded-xl bg-black/55 px-2.5 py-1.5 text-center backdrop-blur-sm">
            <div className="phrase text-[11px] leading-4 text-white/75">第{duel.round}回合</div>
            <div className={`phrase font-display text-lg font-black leading-6 tabular-nums ${left <= 5 ? "text-red-300" : "text-white"}`}>{left}秒</div>
          </div>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 pt-3">
          <div className="grid grid-cols-2 gap-3">
            <Bar label={`${me.name}・氣血${me.shield > 0 ? `（護罩${fmt(me.shield)}）` : ""}`} value={me.hp} max={me.maxHp} color="#e05545" />
            <Bar label="靈力" value={me.mp} max={me.maxMp} color="#38bdf8" />
          </div>
          <p className="mt-1.5 min-h-5 shrink-0 text-xs leading-5 text-[var(--dim)]">
            {submitted
              ? `已選招，等待對方${duel.oppMoveSubmitted ? "（對方也已選招，結算中）" : ""}…${left} 秒未選招自動普攻，連續兩回合逾時視同棄權。`
              : duel.oppMoveSubmitted || oppDirectMoved
                ? `對方已選招${oppDirectMoved && !duel.oppMoveSubmitted ? "（直連同步）" : ""}，輪到你了（剩 ${left} 秒，逾時自動普攻）。`
                : `雙方同時選招一起結算，剩 ${left} 秒。回合結束氣血+0.5%、靈力+1.5%，普攻另回靈力 6。`}
          </p>
          <div className="fixed-scroll scroll-fade mt-1.5 h-20 shrink-0 space-y-1 pr-1">
            {st.log.map((line, i) => (
              <p key={`${i}-${line}`} className={`flex min-h-6 items-center text-sm leading-6 ${i === 0 ? "text-[var(--text)]" : "text-[var(--dim)]"}`}>{line}</p>
            ))}
          </div>

          <div className="mt-2 min-h-0 flex-1">
            {confirmSurrender ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 rounded-2xl border border-rose-900/60 bg-rose-950/30 p-4 text-center">
                <p className="text-sm leading-6">確定棄權？棄權判負，勝負與獎勵由伺服器結算一次。</p>
                <button type="button" aria-label="確定棄權" disabled={busy} onClick={() => void surrender()} className="h-12 w-full rounded-xl bg-rose-700 font-display font-black text-white disabled:opacity-40">
                  確定棄權
                </button>
                <button type="button" aria-label="取消棄權繼續切磋" disabled={busy} onClick={() => setConfirmSurrender(false)} className="h-11 w-full rounded-xl bg-[var(--surface2)] font-bold disabled:opacity-40">
                  繼續切磋
                </button>
              </div>
            ) : menu === "main" ? (
              <div className="grid h-full grid-cols-2 gap-2">
                <button type="button" aria-label={`進攻，普通攻擊威力乘${fmt(me.normalMul)}，回靈力6`} disabled={busy || submitted} onClick={() => void submit("attack")} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-red-700 px-2 py-2 font-display text-lg font-black leading-6 text-white disabled:opacity-40">
                  <span>⚔️ 進攻</span>
                  <span className="text-xs font-bold leading-5 opacity-90">普攻×{fmt(me.normalMul)}{me.artifactName ? `・《${me.artifactName}》` : ""}・回靈力 6</span>
                </button>
                <button type="button" aria-label={`技能，技能傷害乘${fmt(me.skillMul)}`} disabled={busy || submitted} onClick={() => setMenu("skills")} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-teal-700 px-2 py-2 font-display text-lg font-black leading-6 text-white disabled:opacity-40">
                  <span>✨ 技能</span>
                  <span className="text-xs font-bold leading-5 opacity-90">技能傷害×{fmt(me.skillMul)}・耗靈力</span>
                </button>
                <button type="button" aria-label="背包" disabled={busy || submitted} onClick={() => setMenu("bag")} className="h-full rounded-xl bg-amber-700 font-display text-lg font-black text-white disabled:opacity-40">
                  🎒 背包
                  <span className="block text-xs font-bold leading-5 opacity-90">演武丹藥・每場最多 2 次</span>
                </button>
                <button type="button" aria-label="棄權" disabled={busy} onClick={() => setConfirmSurrender(true)} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-[var(--surface2)] font-display text-lg font-black disabled:opacity-40">
                  <span>🏳️ 棄權</span>
                  <span className="text-xs font-bold leading-5 text-[var(--dim)]">認輸判負・二次確認</span>
                </button>
              </div>
            ) : menu === "skills" ? (
              <div className="flex h-full flex-col gap-2">
                {me.skills.map((id, i) => {
                  const t = id ? TECHNIQUES.find((x) => x.id === id) : undefined;
                  if (!t) return (
                    <div key={i} className="flex min-h-11 flex-1 items-center justify-between gap-2 rounded-xl bg-[var(--surface2)]/60 px-3 py-2 text-sm text-[var(--dim)]">
                      <span>第{["一", "二", "三", "四"][i]}式 — 空 —</span>
                      <span className="text-xs">至修煉頁配置功法</span>
                    </div>
                  );
                  const cd = me.cds[t.id] ?? 0;
                  const reason = submitted
                    ? "已選招"
                    : cd > 0
                      ? `冷卻中・還需 ${cd} 回合`
                      : me.mp < t.mp
                        ? `靈力不足（需 ${t.mp}・現有 ${fmt(me.mp)}）`
                        : null;
                  return (
                    <button
                      key={i}
                      type="button"
                      aria-label={reason ? `${t.name}，${reason}` : `施展${t.name}`}
                      disabled={busy || !!reason}
                      onClick={() => void submit("skill", t.id)}
                      className="flex min-h-11 w-full flex-1 items-center justify-between gap-3 rounded-xl bg-[var(--surface2)] px-3 py-2 text-left disabled:opacity-50"
                    >
                      <TechniqueIcon id={t.id} size={40} />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-display text-base font-bold leading-6">{t.name}</span>
                        <span className="block text-xs leading-5 text-[var(--dim)]">{reason ?? t.desc}</span>
                      </span>
                      <span className="shrink-0 text-right text-xs leading-5 text-[var(--dim)]">
                        <span className="tag-nowrap">{t.element}系</span>
                        <span className="tag-nowrap block tabular-nums">威力×{fmt(effectivePower(t, me.realmIdx ?? 0) * ((t.effect === "damage" || t.effect === "dot") ? me.skillMul : 1))}</span>
                        <span className="block">耗靈力 {t.mp}{cd > 0 ? `・冷卻 ${cd}` : ""}</span>
                      </span>
                    </button>
                  );
                })}
                <button type="button" aria-label="返回切磋選單" onClick={() => setMenu("main")} className="min-h-11 w-full shrink-0 rounded-xl bg-black/30 py-2 text-sm leading-6 text-[var(--dim)]">← 返回</button>
              </div>
            ) : (
              <div className="fixed-scroll h-full space-y-1.5 pr-1">
                <p className="text-xs leading-5 text-[var(--dim)]">
                  演武背包依持有數量帶入，點到為止不實際消耗真丹藥；每場最多使用 2 次（已用 {me.itemUses} 次）。
                </p>
                {usableItems.length === 0 && <p className="text-sm text-[var(--dim)]">背包中沒有切磋可用丹藥（回春丹／乾糧／聚氣丹／朱果）。</p>}
                {usableItems.map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-label={`服用${ITEMS[id]?.name ?? id}`}
                    disabled={busy || submitted || me.itemUses >= 2}
                    onClick={() => void submit("item", "", id)}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg bg-[var(--surface2)] px-3 py-2 text-left disabled:opacity-40"
                  >
                    <ItemIcon id={id} size={36} />
                    <span className="min-w-0 flex-1 break-words font-display font-bold leading-6">{ITEMS[id]?.name ?? id} ×{me.items[id]}</span>
                    <span className="max-w-[55%] break-words text-right text-xs leading-5 text-[var(--dim)]">{DUEL_ITEM_DESC[id] ?? ""}</span>
                  </button>
                ))}
                <button type="button" aria-label="返回切磋選單" onClick={() => setMenu("main")} className="min-h-11 w-full rounded-lg bg-black/30 py-2 text-sm leading-6 text-[var(--dim)]">← 返回</button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function GomokuBoard({
  ctx, duel, linkMode, directOp, onDone,
}: {
  ctx: GameCtx;
  duel: DuelPayload;
  linkMode: "connecting" | "direct" | "server";
  directOp: DirectOp | null;
  onDone: () => void;
}) {
  const st = duel.gomokuState!;
  const isBlack = duel.role === "challenger";
  const myTurn = (st.turn === "a") === isBlack;
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmSurrender, setConfirmSurrender] = useState(false);
  const left = useCountdown(duel.roundDeadline, duel.serverNow);
  const myGraceUsed = isBlack ? st.graceUsedA : st.graceUsedB;

  useEffect(() => {
    setSelected(null);
  }, [st.moves]);

  const place = async () => {
    if (selected === null || busy || !myTurn) return;
    setBusy(true);
    const opId = uid();
    pingOpponent({ t: "op", game: "gomoku", round: st.moves, opId, moveKind: "place", index: selected });
    try {
      const res = await api.submitGomokuMove({
        opId, duelId: duel.id, moveNo: st.moves, index: selected,
      });
      if (!res.ok) ctx.toast(res.error ?? "落子失敗，請再試一次。");
      else {
        playSfx("click");
        setSelected(null);
      }
    } catch {
      ctx.toast("連線中斷，落子尚未送出，請再試一次。");
    } finally {
      setBusy(false);
      onDone();
    }
  };

  const surrender = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.surrenderDuel({ opId: uid(), duelId: duel.id });
      if (!res.ok) ctx.toast(res.error ?? "認輸失敗，請再試一次。");
      else pingOpponent();
    } catch {
      ctx.toast("連線中斷，認輸尚未送出，請再試一次。");
    } finally {
      setBusy(false);
      setConfirmSurrender(false);
      onDone();
    }
  };

  return (
    <div className="fixed inset-0 z-[66] flex items-end justify-center bg-black/80 sm:items-center sm:p-4" role="dialog" aria-label={`與${duel.opponentName}下五子棋`}>
      <div className="rise-in flex h-[min(96dvh,780px)] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] px-4 pb-safe-offset-2 pt-3 sm:rounded-3xl">
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-display text-lg font-black">♟ 五子棋</span>
          <span className="tag-nowrap rounded-full bg-black/40 px-2 py-0.5 text-[11px] leading-4 text-amber-100">
            {linkMode === "direct" ? "端對端直連" : linkMode === "connecting" ? "直連握手中" : "伺服器同步"}
          </span>
          <span className="tag-nowrap rounded-full bg-black/40 px-2 py-0.5 text-[11px] leading-4 text-white/85">
            {duel.opponentOnline ? "對方在線" : "對方離線"}
          </span>
          <span className={`ml-auto font-display text-lg font-black tabular-nums ${left <= 10 ? "text-red-300" : ""}`}>
            {left} 秒
          </span>
        </div>
        <div className="mt-1 grid shrink-0 grid-cols-2 gap-2 text-sm leading-6">
          <div className={`flex min-w-0 items-center gap-1.5 rounded-xl px-3 py-1.5 ${st.turn === "a" ? "bg-[var(--accent)]/20 ring-1 ring-[var(--accent)]" : "bg-[var(--surface2)]"}`}>
            <span className="h-3.5 w-3.5 shrink-0 rounded-full bg-zinc-900 ring-1 ring-zinc-500" />
            <b className="name-ellipsis" title={st.aName}>{st.aName}</b>
            <span className="phrase text-xs text-[var(--dim)]">（{st.aRealm}）{isBlack ? "・你" : ""}</span>
          </div>
          <div className={`flex min-w-0 items-center gap-1.5 rounded-xl px-3 py-1.5 ${st.turn === "b" ? "bg-[var(--accent)]/20 ring-1 ring-[var(--accent)]" : "bg-[var(--surface2)]"}`}>
            <span className="h-3.5 w-3.5 shrink-0 rounded-full bg-zinc-100 ring-1 ring-zinc-400" />
            <b className="name-ellipsis" title={st.bName}>{st.bName}</b>
            <span className="phrase text-xs text-[var(--dim)]">（{st.bRealm}）{!isBlack ? "・你" : ""}</span>
          </div>
        </div>
        <p className="mt-1.5 min-h-5 shrink-0 text-xs leading-5 text-[var(--dim)]">
          {myTurn
            ? selected === null
              ? `輪到你落${isBlack ? "黑" : "白"}子：點棋盤選位置，再確認落子（防誤觸）。剩 ${left} 秒${myGraceUsed ? "，寬限已用，逾時判負" : "，逾時寬限 30 秒一次"}。`
              : `已選 (${(selected % 15) + 1}, ${Math.floor(selected / 15) + 1})，確認後落子無悔。`
            : directOp?.game === "gomoku" && directOp.round === st.moves
              ? "對方已落子（直連同步），棋盤更新中…"
              : `等待對方落子…剩 ${left} 秒。斷線重連可回棋局，倒數不暫停。`}
        </p>

        <div className="flex min-h-0 flex-1 items-center justify-center py-2">
          <div
            className="grid aspect-square w-[min(100%,400px,54dvh)] shrink-0 grid-cols-[repeat(15,minmax(0,1fr))] grid-rows-[repeat(15,minmax(0,1fr))] rounded-xl bg-[#c9a15c] p-1.5 shadow-inner"
            role="grid"
            aria-label="五子棋棋盤"
          >
            {st.board.map((cell, i) => {
              const x = (i % 15) + 1;
              const y = Math.floor(i / 15) + 1;
              const isLast = i === st.lastMove;
              const isSel = i === selected;
              return (
                <button
                  key={i}
                  type="button"
                  role="gridcell"
                  aria-label={cell === 1 ? `黑子 ${x},${y}` : cell === 2 ? `白子 ${x},${y}` : `空位 ${x},${y}${myTurn ? "，點選落子" : ""}`}
                  disabled={!myTurn || cell !== 0 || busy}
                  onClick={() => setSelected(i)}
                  className="relative flex min-h-0 items-center justify-center"
                  style={{ minHeight: 0 }}
                >
                  <span className="pointer-events-none absolute inset-0 border-[0.5px] border-[#8a6a35]/70" aria-hidden="true" />
                  {cell !== 0 && (
                    <span
                      className={`pointer-events-none relative h-[86%] w-[86%] rounded-full shadow ${cell === 1 ? "bg-zinc-900" : "bg-zinc-50"} ${isLast ? "ring-2 ring-red-500" : ""}`}
                      aria-hidden="true"
                    />
                  )}
                  {cell === 0 && isSel && (
                    <span
                      className={`pointer-events-none relative h-[86%] w-[86%] rounded-full opacity-60 ring-2 ring-red-600 ${isBlack ? "bg-zinc-900" : "bg-zinc-50"}`}
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="fixed-scroll scroll-fade h-14 shrink-0 space-y-0.5 pr-1">
          {st.log.slice(0, 3).map((line, i) => (
            <p key={`${i}-${line}`} className={`text-sm leading-6 ${i === 0 ? "text-[var(--text)]" : "text-[var(--dim)]"}`}>{line}</p>
          ))}
        </div>

        {confirmSurrender ? (
          <div className="mt-2 grid shrink-0 grid-cols-2 gap-2">
            <button type="button" aria-label="確定認輸" disabled={busy} onClick={() => void surrender()} className="h-12 rounded-xl bg-rose-700 font-display font-black text-white disabled:opacity-40">
              確定認輸
            </button>
            <button type="button" aria-label="取消認輸繼續下棋" disabled={busy} onClick={() => setConfirmSurrender(false)} className="h-12 rounded-xl bg-[var(--surface2)] font-bold disabled:opacity-40">
              繼續下棋
            </button>
          </div>
        ) : (
          <div className="mt-2 grid shrink-0 grid-cols-[1fr_auto] gap-2">
            <button
              type="button"
              aria-label="確認落子"
              disabled={busy || !myTurn || selected === null}
              onClick={() => void place()}
              className="h-12 rounded-xl bg-[var(--accent)] font-display text-lg font-black text-[var(--on-accent)] disabled:opacity-40"
            >
              {myTurn ? (selected === null ? "點棋盤選位置" : "確認落子") : "等待對方落子"}
            </button>
            <button
              type="button"
              aria-label="認輸"
              disabled={busy}
              onClick={() => setConfirmSurrender(true)}
              className="h-12 rounded-xl bg-[var(--surface2)] px-4 font-display font-black disabled:opacity-40"
            >
              🏳️ 認輸
            </button>
          </div>
        )}
        <p className="mt-1.5 shrink-0 text-center text-[11px] leading-4 text-[var(--dim)]">
          先連成五子勝・棋盤下滿和棋・落子無悔（無悔棋）・紅圈為最後一手
        </p>
      </div>
    </div>
  );
}
