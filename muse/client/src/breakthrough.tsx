import { useCallback, useEffect, useRef, useState } from "react";
import { Shield, Sparkles, X, Zap } from "lucide-react";
import { api, type ApiResponse } from "./api";
import { derived, fmt, uid } from "./game";
// The shared tribulation formula — the same module the server settles
// with (windows, per-bolt damage, shield reduction, HP floors, death
// thresholds, versioned). The live HP bar must never drift from
// settlement, so there is no client-side copy of these numbers.
import {
  classifyBolt, damagePercent, liveHpAfterBolts, partialLateMs,
  tribulationFormula,
} from "../../server/src/tribulation";
import type { GameCtx } from "./ui";
import { playSfx, setBgmScene } from "./audio";
import tribulationImg from "./assets/tribulation.webp";

type Session = ApiResponse<typeof api, "startBreakthrough">;
type Result = ApiResponse<typeof api, "completeBreakthrough">;
type Phase = "loading" | "prep" | "playing" | "settling" | "result" | "error";

/**
 * Cross-realm tribulation （渡劫護體小遊戲） only, modelled on the
 * original stickman game's tribulation: bolts warn, then fall; raise
 * 護體真氣 in the instant before impact — too early and the shield
 * dissipates. Preparation sets the base chance on the server; timing
 * only adjusts it within a bounded band. Each press is reported the
 * instant it happens and the server records its own arrival time;
 * settlement scores only those server-witnessed presses (with a
 * bounded latency allowance measured at begin), never a
 * client-submitted log. A
 * failed tribulation burns HP per unblocked bolt and may end the life
 * （身死道消）, with the risk shown up front.
 *
 * Small breakthroughs have no minigame (like the original): one button
 * press, the server rolls and settles, and SmallBreakthroughResult
 * shows success/failure directly.
 */
export function BreakthroughModal({ ctx, onClose }: { ctx: GameCtx; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [session, setSession] = useState<Session | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [shieldUntil, setShieldUntil] = useState(0);
  const [feedback, setFeedback] = useState("");
  // Live HP during the tribulation: each bolt burns HP the instant it
  // lands (same windows/damage the server settles with), so the bar
  // moves bolt by bolt instead of only changing in the result.
  const [liveHp, setLiveHp] = useState<number | null>(null);
  const [beginning, setBeginning] = useState(false);
  const [hpDelta, setHpDelta] = useState<{ amount: number; key: number } | null>(null);
  const startRef = useRef(0);
  const pressesRef = useRef<number[]>([]);
  const evaluatedRef = useRef<Set<number>>(new Set());
  const warnedRef = useRef<Set<number>>(new Set());
  const startHpRef = useRef(0);
  const maxHpRef = useRef(1);
  const boltDamageRef = useRef<number[]>([]);
  const claimedPressRef = useRef<Set<number>>(new Set());
  const boltOutcomeRef = useRef<string[]>([]);
  const rafRef = useRef(0);
  const submittedRef = useRef(false);

  useEffect(() => {
    const img = new Image();
    img.src = tribulationImg;
    setBgmScene("tribulation");
    return () => setBgmScene("cultivate");
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await ctx.saveNow();
        const res = await api.startBreakthrough({ opId: uid() });
        if (cancelled) return;
        if (!res.ok || !res.sessionId) {
          setError(res.error ?? "無法引動突破。");
          setPhase("error");
          return;
        }
        setSession(res);
        setPhase("prep");
      } catch {
        if (!cancelled) {
          setError("連線不穩，無法引動突破，請稍後再試。");
          setPhase("error");
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = useCallback(async () => {
    if (!session?.sessionId || submittedRef.current) return;
    submittedRef.current = true;
    setPhase("settling");
    try {
      await ctx.saveNow();
      // No press log is submitted: the server scores only the
      // presses it witnessed arriving during the run
      // (reportShieldPress), so settlement cannot be fabricated.
      const res = await api.completeBreakthrough({
        opId: uid(),
        sessionId: session.sessionId,
      });
      if (!res.ok) {
        setError(res.error ?? "結算失敗。");
        setPhase("error");
        submittedRef.current = false;
        return;
      }
      if (res.stateJson) ctx.replaceState(res.stateJson);
      setResult(res);
      setPhase("result");
      playSfx(res.success ? "breakthrough" : "fail");
    } catch {
      setError("結算連線中斷，操作紀錄已保留，可重新送出結算。");
      setPhase("error");
      submittedRef.current = false;
    }
  }, [ctx, session]);

  const begin = async () => {
    if (beginning || !session) return;
    setBeginning(true);
    // Refresh the server-issued HP base at the moment of beginning:
    // the session keeps its locked formula version, schedule and
    // secret roll, but the frozen HP (and per-bolt damage) is
    // re-issued from current server state, so healing/regen during
    // prep counts and regen during the bolts cannot move settlement.
    let sess = session;
    let rttMs = 120;
    try {
      await ctx.saveNow();
      const t0 = performance.now();
      const res = await api.startBreakthrough({ opId: uid() });
      rttMs = performance.now() - t0;
      if (res.ok && res.sessionId) {
        sess = res;
        setSession(res);
      } else if (res.error) {
        setError(res.error);
        setPhase("error");
        setBeginning(false);
        return;
      }
    } catch {
      // The bolts are witnessed by the server as they fall, so a
      // tribulation cannot be played offline and settled later.
      setError("連線不穩，天劫需即時護體，請恢復連線後再引動。");
      setPhase("error");
      setBeginning(false);
      return;
    }
    if (!sess.sessionId) {
      setError("無法引動突破。");
      setPhase("error");
      setBeginning(false);
      return;
    }
    // Stamp the start on the server clock. The server gives a short
    // lead-in; align the local bolt clock to that same zero using
    // the measured round trip, so warnings, the live HP bar and the
    // server-witnessed press times all share one timeline.
    let beginRes: ApiResponse<typeof api, "beginTribulation">;
    const beginT0 = performance.now();
    try {
      beginRes = await api.beginTribulation({ sessionId: sess.sessionId, rttMs });
    } catch {
      setError("連線不穩，天劫需即時護體，請恢復連線後再引動。");
      setPhase("error");
      setBeginning(false);
      return;
    }
    if (!beginRes.ok) {
      setError(beginRes.error ?? "無法引動天劫。");
      setPhase("error");
      setBeginning(false);
      return;
    }
    const beginRtt = performance.now() - beginT0;
    const estServerNow = beginRes.serverNow + beginRtt / 2;
    const elapsedAtStart = estServerNow - beginRes.startedAt; // negative during lead-in
    setBeginning(false);
    pressesRef.current = [];
    evaluatedRef.current = new Set();
    warnedRef.current = new Set();
    claimedPressRef.current = new Set();
    boltDamageRef.current = [];
    boltOutcomeRef.current = [];
    startHpRef.current = sess.hp;
    maxHpRef.current = Math.max(1, sess.maxHp);
    setLiveHp(sess.hp);
    setHpDelta(null);
    submittedRef.current = false;
    setFeedback("雷雲匯聚……");
    setElapsed(elapsedAtStart);
    startRef.current = performance.now() - elapsedAtStart;
    setPhase("playing");
    playSfx("thunder");
  };

  useEffect(() => {
    if (phase !== "playing" || !session) return;
    const loop = () => {
      const now = performance.now() - startRef.current;
      setElapsed(now);
      session.schedule.forEach((bolt, i) => {
        if (now >= bolt.warnAt && now < bolt.strikeAt && !warnedRef.current.has(i)) {
          warnedRef.current.add(i);
          playSfx("rumble");
        }
        if (now >= bolt.strikeAt && !evaluatedRef.current.has(i)) {
          // Shared formula at the session's locked version, with the
          // server-issued per-bolt damage: the live HP bar matches
          // settlement bolt by bolt. A press counts for one bolt
          // only, claimed in bolt order. Provisional until the
          // partial window ends: a slightly late press can still
          // upgrade the outcome, and the bar corrects itself.
          const { outcome, pressIdx: bestIdx } = classifyBolt(
            bolt, pressesRef.current, claimedPressRef.current, session.formulaVersion,
          );
          const rawDamage = outcome === "missed" ? bolt.missedDamage
            : outcome === "partial" ? bolt.partialDamage
            : outcome === "good" ? (bolt.goodDamage ?? 0)
            : 0;
          const prevRaw = boltDamageRef.current[i] ?? 0;
          if (rawDamage !== prevRaw || boltOutcomeRef.current[i] === undefined) {
            const totalBefore = boltDamageRef.current.reduce((a, b) => a + (b ?? 0), 0);
            boltDamageRef.current[i] = rawDamage;
            const totalAfter = boltDamageRef.current.reduce((a, b) => a + (b ?? 0), 0);
            setLiveHp(liveHpAfterBolts(
              startHpRef.current, boltDamageRef.current, session.formulaVersion,
            ));
            const change = Math.round(totalAfter) - Math.round(totalBefore);
            if (change !== 0) setHpDelta({ amount: -change, key: Date.now() * 100 + i });
          }
          if (boltOutcomeRef.current[i] !== outcome) {
            if (boltOutcomeRef.current[i] === undefined) playSfx("thunder");
            boltOutcomeRef.current[i] = outcome;
            setFeedback(
              outcome === "perfect" ? "完美護體！無傷"
                : outcome === "good" ? (rawDamage > 0 ? `護體成功，受微傷 -${fmt(Math.round(rawDamage))} 氣血` : "護體成功")
                : outcome === "partial" ? `勉強護住 -${fmt(Math.round(rawDamage))} 氣血`
                : bolt.purple ? `紫雷未擋下 -${fmt(Math.round(rawDamage))} 氣血`
                : `未擋下 -${fmt(Math.round(rawDamage))} 氣血`,
            );
          }
          if (now >= bolt.strikeAt + partialLateMs(session.formulaVersion)) {
            evaluatedRef.current.add(i);
            if (bestIdx >= 0) claimedPressRef.current.add(bestIdx);
          }
        }
      });
      const last = session.schedule[session.schedule.length - 1];
      if (last && now > last.strikeAt + 800) {
        void submit();
        return;
      }
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [phase, session, submit]);

  const pressShield = useCallback(() => {
    if (phase !== "playing") return;
    const now = performance.now() - startRef.current;
    const lastPress = pressesRef.current[pressesRef.current.length - 1] ?? -9999;
    if (now - lastPress < 160) return; // debounce double-taps / 斷觸
    pressesRef.current = [...pressesRef.current, Math.round(now)];
    setShieldUntil(now + 480);
    playSfx("shield");
    // Report the press immediately: the server records its own
    // arrival time and settlement scores only witnessed presses.
    // Fire-and-forget with one quick retry; the local log above is
    // only for the live HP bar/feedback display.
    const sessionId = session?.sessionId;
    if (sessionId) {
      void api.reportShieldPress({ sessionId }).catch(() =>
        api.reportShieldPress({ sessionId }).catch(() => undefined),
      );
    }
  }, [phase, session]);

  useEffect(() => {
    if (phase !== "playing") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        pressShield();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, pressShield]);

  const schedule = session?.schedule ?? [];
  // Per-bolt damage at the session's locked formula, for the prep
  // screen: every number printed there is the number settlement uses.
  const dmg = tribulationFormula(session?.formulaVersion).damageFraction;
  const perBoltHp = (fraction: number) => fmt(Math.round((session?.maxHp ?? 0) * fraction));
  const currentIdx = schedule.findIndex((b) => elapsed < b.strikeAt + 340);
  const current = currentIdx >= 0 ? schedule[currentIdx] : undefined;
  const warning = !!current && elapsed >= current.warnAt && elapsed < current.strikeAt;
  const striking = !!current && elapsed >= current.strikeAt && elapsed < current.strikeAt + 340;
  const warnProgress = current && warning
    ? Math.min(1, Math.max(0, (elapsed - current.warnAt) / Math.max(1, current.strikeAt - current.warnAt)))
    : 0;
  const shieldActive = elapsed < shieldUntil;
  const boltsDone = schedule.filter((b) => elapsed >= b.strikeAt).length;
  // Before/during the bolts the bar shows the server-issued frozen HP
  // base (then live bolt-by-bolt); after settlement it shows the
  // server-settled state document.
  const settled = phase === "result" || phase === "error";
  const displayHp = settled
    ? ctx.state.hp
    : liveHp ?? session?.hp ?? ctx.state.hp;
  const displayMaxHp = settled
    ? Math.max(1, derived(ctx.state).maxHp)
    : Math.max(1, session?.maxHp ?? maxHpRef.current);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/80 sm:items-center sm:p-4"
      role="dialog"
      aria-label="渡劫護體"
    >
      <div className={`flex h-[min(94dvh,760px)] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[#101a22] p-4 pb-safe-offset-4 text-[#ece7d8] sm:rounded-3xl ${striking ? "shake" : ""}`}>
        <div className="flex h-11 shrink-0 items-center justify-between">
          <h2 className="name-ellipsis font-display flex-1 text-lg font-black leading-7 tracking-wide text-amber-100">
            ⚡ 天劫護體
            {session ? `・${session.fromLabel} → ${session.toLabel}` : ""}
          </h2>
          {phase !== "playing" && phase !== "settling" && (
            <button type="button" onClick={onClose} aria-label="關閉突破" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10">
              <X size={18} />
            </button>
          )}
        </div>

        {/* Fixed-size tribulation scene: nothing moves as text changes. */}
        <div className="relative h-60 shrink-0 overflow-hidden rounded-2xl bg-[#16222e]">
          <img
            src={tribulationImg}
            alt="修士盤坐山巔運功護體，天雷與紫霄心魔雷劈向金色護體光罩"
            className={`absolute inset-0 h-full w-full object-cover object-[62%_center] transition-[filter] duration-300 ${
              phase === "result" && result?.success ? "brightness-125 saturate-125"
              : phase === "result" && result?.died ? "brightness-[0.35] saturate-50"
              : phase === "result" ? "brightness-[0.55] saturate-75"
              : striking ? "brightness-125"
              : warning ? "brightness-105"
              : "brightness-90"}`}
          />
          <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/55" aria-hidden="true" />
          {phase === "result" && result?.success && (
            <div className="absolute inset-0 bg-gradient-to-t from-amber-400/25 via-transparent to-sky-200/20" aria-hidden="true" />
          )}
          <div className={`absolute left-1/2 top-1 h-14 w-64 -translate-x-1/2 rounded-full bg-black/50 blur-md ${warning ? "breathe" : ""}`} aria-hidden="true" />
          {warning && current?.purple && (
            <p className="absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap font-display text-sm font-black tracking-[0.06em] text-purple-300">
              紫霄心魔雷將至！
            </p>
          )}
          {warning && !current?.purple && (
            <p className="absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap font-display text-sm font-black tracking-[0.06em] text-amber-200">
              天雷將落……
            </p>
          )}
          {striking && current && (
            <svg viewBox="0 0 60 150" className="flash-hit absolute left-1/2 top-2 h-36 -translate-x-1/2" aria-hidden="true">
              <path d="M34 0 L14 66 L28 66 L18 150 L48 58 L32 58 L46 0 Z"
                fill={current.purple ? "#d8b4fe" : "#ffe98a"}
                stroke={current.purple ? "#f3e8ff" : "#fff6c9"} strokeWidth="2" />
            </svg>
          )}
          {phase === "result" && result?.success && (
            <div className="glow-pulse absolute inset-0 flex items-center justify-center bg-amber-300/10" aria-hidden="true">
              <Sparkles size={72} className="text-amber-200" />
            </div>
          )}
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 text-center" aria-hidden="true">
            <div className={`relative mx-auto flex h-24 w-24 items-center justify-center rounded-full border-2 transition-all duration-150 ${shieldActive ? "border-amber-200 bg-amber-200/15 shadow-[0_0_28px_rgba(253,224,71,0.55)]" : "border-white/25 bg-black/25"}`}>
              <span className="font-display text-4xl font-black text-emerald-100">修</span>
              {shieldActive && <Shield size={30} className="absolute -right-2 -top-2 text-amber-200" />}
            </div>
            <div className="name-ellipsis mx-auto mt-1 max-w-[9rem] text-xs leading-5 text-white/75" title={ctx.state.name}>{ctx.state.name}</div>
          </div>
          {hpDelta && phase === "playing" && (
            <span
              key={hpDelta.key}
              className={`float-up pointer-events-none absolute bottom-16 right-4 font-display text-lg font-black drop-shadow ${hpDelta.amount < 0 ? "text-red-300" : "text-emerald-300"}`}
              aria-hidden="true"
            >
              {hpDelta.amount > 0 ? `+${fmt(hpDelta.amount)}` : `-${fmt(-hpDelta.amount)}`}
            </span>
          )}
          <div
            className="absolute bottom-9 left-3 right-3 flex h-6 items-center gap-2 rounded-full bg-black/45 px-2.5 text-xs text-white/90"
            role="status"
            aria-label={`氣血 ${fmt(displayHp)} / ${fmt(displayMaxHp)}`}
          >
            <span className="shrink-0 font-bold">氣血</span>
            <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-black/60" aria-hidden="true">
              <div
                className={`h-full rounded-full transition-[width] duration-300 ${displayHp < displayMaxHp * 0.35 ? "bg-red-400" : "bg-emerald-400"}`}
                style={{ width: `${Math.max(0, Math.min(100, (displayHp / displayMaxHp) * 100))}%` }}
              />
            </div>
            <span className="min-w-[104px] shrink-0 whitespace-nowrap text-right font-bold tabular-nums" aria-hidden="true">
              {fmt(displayHp)} / {fmt(displayMaxHp)}
            </span>
          </div>
          <div className="absolute bottom-2 left-3 right-3 flex h-6 items-center justify-between gap-2 text-xs leading-6 text-white/90">
            <span className="shrink-0 whitespace-nowrap tabular-nums">天雷 {Math.min(boltsDone + (warning ? 1 : 0), schedule.length)}/{schedule.length}</span>
            <span className="name-ellipsis flex-1 px-1 text-center font-bold text-amber-100">{phase === "playing" ? feedback : ""}</span>
            <span className="shrink-0 whitespace-nowrap tabular-nums">{session ? `基礎 ${fmt(session.baseChance)}%` : ""}</span>
          </div>
          <div className="absolute inset-x-3 top-[52px] h-2 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
            {warning && (
              <div
                className="h-full rounded-full"
                style={{
                  width: `${(1 - warnProgress) * 100}%`,
                  background: current?.purple ? "#d8b4fe" : "#ffe98a",
                }}
              />
            )}
          </div>
        </div>

        <div className="fixed-scroll min-h-0 flex-1 py-3 pr-1">
          {phase === "loading" && <p className="text-center text-sm text-white/75">雷雲匯聚……</p>}
          {phase === "error" && (
            <div className="text-center">
              <p className="text-sm leading-6 text-red-200">{error}</p>
              {session && pressesRef.current.length > 0 && (
                <button type="button" onClick={() => void submit()} aria-label="重新送出結算" className="mt-3 h-11 rounded-xl bg-amber-600 px-5 font-bold text-white">
                  重新送出結算
                </button>
              )}
            </div>
          )}
          {phase === "prep" && session && (
            <div className="space-y-2 text-sm leading-6">
              <p>
                共 <b>{schedule.length} 道天雷</b>。預警條縮盡、落雷前一瞬按「運功護體」；
                <b className="text-amber-200">判定嚴苛，須貼近落雷一瞬</b>——太早按真氣消散、稍偏只算勉強護住，紫霄心魔雷窗口更窄，亂按扣護體表現。
              </p>
              <div className="rounded-xl bg-white/5 p-3">
                <div className="flex items-baseline justify-between gap-3">
                  <span>基礎成功率</span>
                  <b className="font-display shrink-0 text-2xl tabular-nums text-amber-200">{fmt(session.baseChance)}%</b>
                </div>
                <div className="text-xs text-white/70">護體表現 ±{fmt(session.maxModifier)}%</div>
                <ul className="mt-2 space-y-0.5 text-xs leading-5 text-white/80">
                  {session.factors.map((f) => (
                    <li key={f.label} className="flex justify-between gap-3">
                      <span className="min-w-0">{f.label}</span>
                      <span className={`shrink-0 tabular-nums ${f.value > 0 ? "text-emerald-300" : f.value < 0 ? "text-red-300" : "text-white/50"}`}>
                        {f.value > 0 ? `+${f.value}` : f.value}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="rounded-xl border border-red-400/50 bg-red-950/50 p-3 text-xs leading-5 text-red-100">
                <p className="font-display text-sm font-black tracking-wide text-red-300">⚠ 未擋雷扣氣血・失敗可能身死</p>
                <p className="mt-1">
                  每道傷害：普通雷未擋 -{perBoltHp(dmg.missed.normal)}（上限 {damagePercent(dmg.missed.normal)}%）、紫雷未擋 -{perBoltHp(dmg.missed.purple)}（{damagePercent(dmg.missed.purple)}%）；
                  勉強護住減至 -{perBoltHp(dmg.partial.normal)}／-{perBoltHp(dmg.partial.purple)}（約減半），普通護體成功仍受微傷 -{perBoltHp(dmg.good?.normal ?? 0)}／-{perBoltHp(dmg.good?.purple ?? 0)}，只有完美護體才無傷，落雷當下即扣氣血條。
                  預估總傷害：全完美 0、全普通護體約 {fmt(Math.round(schedule.reduce((a, b) => a + (b.goodDamage ?? 0), 0)))}、全勉強約 {fmt(Math.round(schedule.reduce((a, b) => a + b.partialDamage, 0)))}、全未擋約 {fmt(Math.round(schedule.reduce((a, b) => a + b.missedDamage, 0)))}（現有氣血 {fmt(session.hp)}）。
                  失敗：修為折損、心魔 +12、休養 8 分鐘；<b className="text-red-300">身死機率約 {fmt(session.deathChance)}%</b>
                  （未擋雷越多、氣血越低越高，境界越高越險）。護劫丹、護身法寶、道侶護法陣可降風險。公式 v{session.formulaVersion} 已鎖定。
                </p>
              </div>
            </div>
          )}
          {phase === "playing" && (
            <div className="flex h-full flex-col items-center justify-center gap-2">
              <div className="flex flex-wrap justify-center gap-1.5" aria-hidden="true">
                {schedule.map((bolt, i) => (
                  <span
                    key={i}
                    className="h-2.5 w-2.5 rounded-full"
                    style={{
                      background: elapsed >= bolt.strikeAt
                        ? bolt.purple ? "#d8b4fe" : "#ffe98a"
                        : "rgba(255,255,255,0.25)",
                    }}
                  />
                ))}
              </div>
              <p className="text-center text-sm text-white/75">
                {warning ? "落雷前一瞬護體！" : "等待預警……"}
              </p>
            </div>
          )}
          {phase === "settling" && <p className="text-center text-sm text-white/75">雷雲散去……</p>}
          {phase === "result" && result && session && (
            <div className="space-y-2 text-center">
              <p className={`font-display text-3xl font-black tracking-[0.06em] ${result.success ? "text-amber-200" : "text-red-300"}`}>
                {result.success ? `晉入${session.toLabel}！` : result.died ? "身 死 道 消" : "渡劫未成"}
              </p>
              <p className="text-sm text-white/80">
                基礎 {fmt(result.baseChance)}% {result.modifier >= 0 ? "+" : ""}{fmt(result.modifier)}%（護體表現）
                = 最終 {fmt(result.finalChance)}%・完美 {result.perfect} 道・護住 {result.good} 道
                {result.partial > 0 ? `・勉強 ${result.partial} 道` : ""}
                {result.missed > 0 ? `・未擋下 ${result.missed} 道` : ""}
              </p>
              {result.success ? (
                <p className="text-sm leading-6 text-emerald-200">
                  {result.heartDemonDelta < 0 ? `心魔 ${result.heartDemonDelta}。` : ""}
                  {result.karmaDelta < 0 ? `業障 ${result.karmaDelta}。` : ""}
                  {result.hpLost > 0 ? `天雷燒掉氣血 ${fmt(result.hpLost)}，記得療傷。` : "氣血無損。"}
                </p>
              ) : result.died ? (
                <div className="space-y-1.5 text-left text-sm leading-6">
                  <p className="text-red-200">
                    身死道消（本次殞落機率約 {fmt(result.deathChance)}%）。關閉後領靈玉轉世。
                  </p>
                  {result.reasons.map((r) => <p key={r} className="text-white/85">死因：{r}</p>)}
                  {result.advice.map((a) => <p key={a} className="text-emerald-200/90">下次建議：{a}</p>)}
                </div>
              ) : (
                <div className="space-y-1.5 text-left text-sm leading-6">
                  <p className="text-red-200">
                    修為折損 {fmt(result.cultivationLost)}，心魔 +{fmt(result.heartDemonDelta)}，氣血損失 {fmt(result.hpLost)}，負傷休養
                    {result.recoveryUntil > Date.now() ? `約 ${Math.ceil((result.recoveryUntil - Date.now()) / 60000)} 分鐘` : ""}
                    （殞落機率約 {fmt(result.deathChance)}%，撿回一命）
                  </p>
                  {result.reasons.map((r) => <p key={r} className="text-white/85">・{r}</p>)}
                  {result.advice.map((a) => <p key={a} className="text-emerald-200/90">補法：{a}</p>)}
                  <p className="text-emerald-200/90">回春丹／宗門療傷／打坐回血，氣血回九成可再試。</p>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="shrink-0 pt-2">
          {phase === "prep" && session && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => void begin()}
                disabled={beginning}
                aria-label="引動天劫開始護體"
                className="font-display h-16 w-full rounded-2xl bg-gradient-to-br from-red-600 to-amber-700 text-xl font-black tracking-[0.12em] text-white active:scale-[0.99] disabled:opacity-60"
              >
                {beginning ? "雷 雲 匯 聚 …" : "引 動 天 劫"}
              </button>
              <button type="button" onClick={onClose} aria-label="先回去準備" className="h-11 w-full rounded-2xl border border-white/25 font-bold text-white/85">
                先回去準備
              </button>
            </div>
          )}
          {phase === "playing" && (
            <button
              type="button"
              aria-label="運功護體"
              onPointerDown={(e) => { e.preventDefault(); pressShield(); }}
              onContextMenu={(e) => e.preventDefault()}
              className={`font-display h-20 w-full touch-none select-none rounded-2xl text-2xl font-black tracking-[0.12em] text-white active:scale-[0.99] ${warning ? "bg-gradient-to-br from-red-500 to-amber-600 glow-pulse" : "bg-gradient-to-br from-slate-600 to-slate-800"}`}
              style={{ WebkitTouchCallout: "none" }}
            >
              <span className="inline-flex items-center gap-2">
                <Zap size={24} /> 運 功 護 體
              </span>
            </button>
          )}
          {(phase === "result" || phase === "error") && (
            <button
              type="button"
              onClick={onClose}
              aria-label="繼續修行"
              className="font-display h-14 w-full rounded-2xl bg-gradient-to-br from-teal-500 to-emerald-700 text-lg font-black tracking-[0.06em] text-white"
            >
              {result?.died ? "前 往 殞 落 結 算" : "繼 續 修 行"}
            </button>
          )}
          {(phase === "loading" || phase === "settling") && (
            <div className="flex h-14 items-center justify-center rounded-2xl bg-white/5 text-sm text-white/70">
              {phase === "loading" ? "雷雲匯聚中……" : "結算中……"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export type SmallBreakthroughResultData = ApiResponse<typeof api, "attemptBreakthrough">;

/**
 * Small-breakthrough result: shown immediately after the single button
 * press (no minigame, no prep screen). Fixed-size panel so success and
 * failure never shift the layout; heart-demon change is spelled out.
 */
export function SmallBreakthroughResult({
  result, error, retryable, busy, onRetry, onClose,
}: {
  result: SmallBreakthroughResultData | null;
  error: string;
  retryable: boolean;
  busy: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const success = result?.success === true;
  const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/80 sm:items-center sm:p-4"
      role="dialog"
      aria-label={result ? (success ? "突破成功" : "突破失敗") : "突破判定"}
    >
      <div className={`rise-in flex h-[min(92dvh,600px)] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[#101a22] p-4 pb-safe-offset-4 text-[#ece7d8] sm:rounded-3xl ${result && !success ? "shake" : ""}`}>
        <div className="flex h-11 shrink-0 items-center justify-between">
          <h2 className="name-ellipsis font-display flex-1 text-lg font-black leading-7 tracking-wide text-amber-100">
            ✨ 突破境界{result ? `・${result.fromLabel} → ${result.toLabel}` : ""}
          </h2>
          <button type="button" onClick={onClose} aria-label="關閉突破結果" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10">
            <X size={18} />
          </button>
        </div>

        <div className="flex h-28 shrink-0 flex-col items-center justify-center gap-1">
          {result ? (
            <>
              <div className={`flex h-16 w-16 items-center justify-center rounded-full border-2 ${success ? "glow-pulse border-amber-200 bg-amber-200/15" : "border-red-400/60 bg-red-950/50"}`} aria-hidden="true">
                {success ? <Sparkles size={34} className="text-amber-200" /> : <Zap size={34} className="text-red-300" />}
              </div>
              <p className={`font-display text-3xl font-black tracking-[0.06em] ${success ? "text-amber-200" : "text-red-300"}`}>
                {success ? `突破成功！晉入${result.toLabel}` : "突破失敗"}
              </p>
            </>
          ) : (
            <p className="font-display text-2xl font-black tracking-[0.06em] text-white/85">判定未完成</p>
          )}
        </div>

        <div className="fixed-scroll min-h-0 flex-1 py-2 pr-1">
          {result ? (
            <div className="space-y-3 text-sm leading-6">
              <p className="text-center text-white/80">
                成功率 <b className="text-amber-200">{fmt(result.chance)}%</b>
              </p>
              <div className="space-y-1 rounded-xl bg-white/5 p-3">
                <p className="flex justify-between gap-3">
                  <span>心魔變化</span>
                  <b className={result.heartDemonDelta > 0 ? "text-red-300" : result.heartDemonDelta < 0 ? "text-emerald-300" : "text-white/70"}>
                    {result.heartDemonDelta === 0 ? "無變化" : signed(result.heartDemonDelta)}
                  </b>
                </p>
                {success ? (
                  <>
                    <p className="flex justify-between gap-3"><span>修為</span><span>圓滿修為化入新境界</span></p>
                    <p className="flex justify-between gap-3"><span>氣血・靈力</span><span className="text-emerald-300">盡復</span></p>
                  </>
                ) : (
                  <>
                    <p className="flex justify-between gap-3"><span>修為折損</span><b className="text-red-300">-{fmt(result.cultivationLost)}</b></p>
                    <p className="flex justify-between gap-3"><span>氣血損失</span><b className="text-red-300">-{fmt(result.hpLost)}</b></p>
                    <p className="flex justify-between gap-3">
                      <span>負傷休養</span>
                      <span>{result.recoveryUntil > Date.now() ? `約 ${Math.ceil((result.recoveryUntil - Date.now()) / 60000)} 分鐘` : "已可再試"}（氣血回九成可提前）</span>
                    </p>
                    {result.reasons.map((r) => <p key={r} className="text-white/85">・{r}</p>)}
                    {result.advice.map((a) => <p key={a} className="text-emerald-200/90">補法：{a}</p>)}
                  </>
                )}
              </div>
              <div className="rounded-xl bg-white/5 p-3">
                <p className="text-xs font-bold text-white/70">成功率由來</p>
                <ul className="mt-1 space-y-0.5 text-xs leading-5 text-white/80">
                  {result.factors.map((f) => (
                    <li key={f.label} className="flex justify-between gap-3">
                      <span className="min-w-0">{f.label}</span>
                      <span className={`shrink-0 tabular-nums ${f.value > 0 ? "text-emerald-300" : f.value < 0 ? "text-red-300" : "text-white/50"}`}>
                        {f.value > 0 ? `+${f.value}` : f.value}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : (
            <p className="text-center text-sm leading-6 text-red-200">{error}</p>
          )}
        </div>

        <div className="shrink-0 space-y-2 pt-2">
          {!result && retryable && (
            <button
              type="button"
              onClick={onRetry}
              disabled={busy}
              aria-label="重新送出突破判定"
              className="font-display h-14 w-full rounded-2xl bg-gradient-to-br from-amber-500 to-yellow-700 text-lg font-black tracking-[0.06em] text-white disabled:opacity-50"
            >
              {busy ? "判定中……" : "重新送出判定（同一按）"}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="繼續修行"
            className="font-display h-14 w-full rounded-2xl bg-gradient-to-br from-teal-500 to-emerald-700 text-lg font-black tracking-[0.06em] text-white"
          >
            繼 續 修 行
          </button>
        </div>
      </div>
    </div>
  );
}
