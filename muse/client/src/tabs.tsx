import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen, ChevronDown, Coins, Crown, Dumbbell, FlaskConical, Hammer, Heart, Leaf, Lock, Mail,
  MapPin, Package, ScrollText, Sparkles, Store, Swords, Trophy, Users, Zap
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import {
  BIRTHPLACES, FACILITIES, ITEMS, LOCATIONS, PHYSIQUES, REALMS, RECIPES, ROOTS,
  SECTS, TECHNIQUES, XINFAS, artifactBonusMul, artifactKindLabel,
  breakthroughChance, equipBonus, heartDemonPenalty,
  derived, equipSellPrice, eventChangeSummary, fmt, fmtAge, fmtExact, fmtInt, FACILITY_UNLOCK_COST, FOUNDING, foundingReady, foundingStatus, INTEL_PRICE_MUL, isFacilityUnlocked, layerReq, learnPriceMul, sectFacilityPool, surplusBonusFor,
  backlashRisk, deathJadeReward, effectiveEquipStats, enemyPowerFor, enemyStatsFor, equipFromDefId, equipRealmLabel, equipRealmReq, fleeChanceFor, forgeSuccessRate,
  markEventSeen, overLevelFactor, randomDropEquip, realmLabel, regionStoneBase, soulStatus, topEnemiesFor,
  AFFLICTION_INFO, REPUTATION_MILESTONES, aptitudePreview, codexMilestone,
  discipleAptitude, easeAffliction, effectivePower, loyaltyLabel,
  manualGate, manualSourceLabel, reputationStatus, sanitizedAffliction,
  sectRankFor, syncOwnDisciples,
  techniqueFalloff, xisuiCraftRate,
  type Technique, type Xinfa,
  regionStoneYield, regionSuitability, uid,
  type EquipInstance, type MapLocation, type Recipe, type SaveState,
} from "./game";
import { Bar, ExpandText, Modal, PurchaseConfirm, SectionTitle, type ExploreLockPhase, type GameCtx } from "./ui";
import { aptitudeExploreEvent, fateManualExploreEvent, exploreFlavor, pickExploreEvent, topEncounterEvent, type ExploreResolvedChoice, type ResolvedExploreEvent } from "./events";
import { playSfx, setBgmScene } from "./audio";
import { BreakthroughModal, SmallBreakthroughResult, type SmallBreakthroughResultData } from "./breakthrough";
import { MarketPanel } from "./market";
import { useDuelQuery } from "./duel";
import { EquipIcon, ItemIcon, MentionIcons, StoneIcon, TechniqueIcon, XinfaIcon } from "./icons";
import heroImg from "./assets/hero.webp";
import sectImg from "./assets/sect.webp";
import mapImg from "./assets/map.webp";
import battleImg from "./assets/battle.webp";

const FIELDS = actionFields<typeof Actions>();

export const SLOT_NAMES: Record<string, string> = {
  weapon: "武器", armor: "防具", accessory: "飾品", artifact: "法寶",
};

export function useItemOnState(s: SaveState, itemId: string): string | null {
  const def = ITEMS[itemId];
  if (!def?.use || (s.items[itemId] ?? 0) <= 0) return null;
  s.items[itemId] = (s.items[itemId] ?? 0) - 1;
  if (s.items[itemId]! <= 0) delete s.items[itemId];
  const d = derived(s);
  const u = def.use;
  if (u.hp) s.hp = Math.min(d.maxHp, s.hp + u.hp);
  if (u.mp) s.mp = Math.min(d.maxMp, s.mp + u.mp);
  if (u.cultivation) s.cultivation += u.cultivation * Math.pow(1.8, s.realmIdx);
  if (u.heartDemon) s.heartDemon = Math.max(0, s.heartDemon + u.heartDemon);
  if (u.breakBuff) s.breakBuff = Math.max(s.breakBuff, u.breakBuff);
  if (u.tribBuff) s.tribBuff = Math.max(s.tribBuff, u.tribBuff);
  // 回春丹/凝神丹也能調理負面後遺（經脈暗傷/丹毒/寒毒）。
  let eased = false;
  if (itemId === "pill_huichun" || itemId === "pill_ningshen") {
    eased = easeAffliction(s, 1);
  }
  return eased ? `服用${def.name}，後遺緩了大半。` : `服用${def.name}。`;
}

function pushLog(s: SaveState, line: string) {
  s.log = [line, ...s.log].slice(0, 30);
}

// ================= 修 (main cultivation tab) =================

export function CultivateTab({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const d = derived(s);
  const req = layerReq(s.realmIdx, s.layer);
  const full = s.cultivation >= req && s.realmIdx < 9;
  const crossRealm = s.layer >= 9;
  // Exact cultivation readout: current value, threshold, remaining /
  // surplus, progress % and the surplus chance bonus, all derived
  // straight from state so idle ticks, auto-cultivation taps and
  // offline gains show up the moment they land — never abbreviated
  // to k/m and never clamped at the threshold.
  const cult = Math.max(0, s.cultivation);
  const isMaxRealm = s.realmIdx >= 9;
  const surplus = Math.max(0, cult - req);
  const remaining = Math.max(0, req - cult);
  const cultPct = req > 0 ? (cult / req) * 100 : 0;
  const cultMultiple = req > 0 ? cult / req : 0;
  const surplusBonus = surplusBonusFor(cult, req);
  const [floaters, setFloaters] = useState<{ id: string; x: number; text: string }[]>([]);
  const [skillSlot, setSkillSlot] = useState<number | null>(null);
  const [skillDetail, setSkillDetail] = useState<string | null>(null);
  const [confirmDie, setConfirmDie] = useState(false);
  const [showBreakthrough, setShowBreakthrough] = useState(false);
  // Small breakthrough: one press -> server rolls -> result panel.
  // Guarded against double-taps; a lost response retries the same op id
  // so the server returns the recorded result instead of rerolling.
  const [attempting, setAttempting] = useState(false);
  const [autoCult, setAutoCult] = useState(false);
  const [smallResult, setSmallResult] = useState<SmallBreakthroughResultData | null>(null);
  const [smallError, setSmallError] = useState("");
  const [smallRetryable, setSmallRetryable] = useState(false);
  const attemptOpRef = useRef<string | null>(null);
  const attemptSmall = async () => {
    if (attempting) return;
    // Auto-cultivation stays switched on across the breakthrough; it
    // only pauses while the attempt/result is open (see autoPaused)
    // and resumes by itself once the result panel closes.
    setAttempting(true);
    try {
      await ctx.saveNow();
      const opId = attemptOpRef.current ?? uid();
      attemptOpRef.current = opId;
      const res = await api.attemptBreakthrough({ opId });
      if (!res.ok) {
        attemptOpRef.current = null;
        setSmallResult(null);
        setSmallError(res.error ?? "無法突破。");
        setSmallRetryable(false);
        return;
      }
      attemptOpRef.current = null;
      if (res.stateJson) ctx.replaceState(res.stateJson);
      setSmallError("");
      setSmallRetryable(false);
      setSmallResult(res);
      playSfx(res.success ? "breakthrough" : "fail");
    } catch {
      setSmallResult(null);
      setSmallError("連線中斷。重新送出同一按即可取回結果。");
      setSmallRetryable(true);
    } finally {
      setAttempting(false);
    }
  };
  // Auto-cultivation pause (not stop): while cultivation is full and
  // waiting for a breakthrough, or while a breakthrough attempt /
  // tribulation / result panel is open, the auto ticker holds off so
  // it neither spins up surplus behind the modal nor races the
  // server settlement saves. The switch itself stays on, so closing
  // the result (success or failure, small layer or cross-realm)
  // resumes it automatically at the new realm's click gain.
  const breakthroughOpen = showBreakthrough || attempting || smallResult !== null || smallError !== "";
  const autoPaused = full || breakthroughOpen;
  const recoveryRawLeft = Math.max(0, Math.ceil(((s.cooldowns["breakthrough-recovery"] ?? 0) - Date.now()) / 1000));
  // Active recovery: HP back to 90%+ ends the wait early.
  const recoveryLeft = recoveryRawLeft > 0 && s.hp < d.maxHp * 0.9 ? recoveryRawLeft : 0;
  const birth = BIRTHPLACES[s.birthplace];

  const lastTapSfx = useRef(0);
  const tap = (auto = false) => {
    if (Date.now() - lastTapSfx.current > (auto ? 900 : 140)) {
      lastTapSfx.current = Date.now();
      playSfx("cultivate");
    }
    const gain = d.clickGain * (0.9 + Math.random() * 0.2);
    ctx.update((st) => {
      st.cultivation += gain;
    });
    const id = uid();
    setFloaters((f) => [...f.slice(-8), { id, x: 35 + Math.random() * 30, text: `+${fmt(gain)} 修為` }]);
    setTimeout(() => setFloaters((f) => f.filter((x) => x.id !== id)), 1150);
  };

  // Long-press auto-cultivation: hold the 打坐 button ~0.55s to start;
  // it then repeats the normal click gain every 0.4s (2.5/s — slower
  // than fast manual tapping, and far under the server's cultivation
  // token-bucket cap in validate.ts, which refills by server time, so
  // neither auto mode nor a clicker can outrun the cap). Short press
  // stays a single tap. Pressing the button again (or the 停止 pill)
  // stops it. Switching tabs unmounts this tab, and hiding the page /
  // leaving the window stops it too; returning never resumes it — a
  // fresh long-press is required, so auto gains can never overlap
  // offline gains. A breakthrough is the one exception: it only
  // pauses the ticker (full cultivation / attempt / tribulation /
  // result panel, see autoPaused) and the same switch resumes it
  // afterwards, reading the latest derived click gain via tapRef so
  // the new realm's value applies from the first resumed tick.
  const tapRef = useRef(tap);
  tapRef.current = tap;
  const autoPausedRef = useRef(autoPaused);
  autoPausedRef.current = autoPaused;
  const pressTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const clearPressTimer = () => {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  };
  const startAutoCult = (fromLongPress: boolean) => {
    // A long-press release still fires click; swallow that one so it
    // does not immediately stop the auto mode it just started.
    if (fromLongPress) suppressClickRef.current = true;
    setAutoCult(true);
    // Switched on while already full: stay armed for after the
    // breakthrough instead of tapping surplus into a full bar.
    if (!autoPausedRef.current) tapRef.current(true);
    try { navigator.vibrate?.(30); } catch { /* unsupported */ }
  };
  const onCultPointerDown = () => {
    if (autoCult) return; // the release click stops auto mode
    clearPressTimer();
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = null;
      startAutoCult(true);
    }, 550);
  };
  const onCultClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (autoCult) {
      setAutoCult(false);
      return;
    }
    tap();
  };
  useEffect(() => {
    // Paused (full / breakthrough open): no interval at all, so no
    // state churn or save traffic while waiting. Unpausing — result
    // panel closed, cultivation below the new requirement — restarts
    // the ticker on its own; no fresh long-press needed.
    if (!autoCult || autoPaused) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible") {
        setAutoCult(false);
        return;
      }
      if (autoPausedRef.current) return;
      tapRef.current(true);
    }, 400);
    return () => window.clearInterval(t);
  }, [autoCult, autoPaused]);
  useEffect(() => {
    const stop = () => setAutoCult(false);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      clearPressTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (s.dead) setAutoCult(false);
  }, [s.dead]);

  const attrRows: [string, number][] = [
    ["根骨", s.attrs.gen], ["悟性", s.attrs.wu], ["氣運", s.attrs.yun], ["心性", s.attrs.xin],
  ];

  return (
    <div className="pb-4">
      <div className="relative overflow-hidden rounded-b-3xl">
        <img src={heroImg} alt="修士於雲海仙山打坐" className="h-64 w-full object-cover object-[50%_30%]" />
        <div className="absolute inset-0 bg-gradient-to-t from-[var(--bg)] via-transparent to-black/30" />
        {floaters.map((f) => (
          <span key={f.id} className="float-up pointer-events-none absolute top-24 font-bold text-emerald-200" style={{ left: `${f.x}%` }}>
            {f.text}
          </span>
        ))}
        <div className="absolute bottom-2 left-4 right-4 flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="name-ellipsis font-display text-2xl font-black leading-8 text-white drop-shadow" title={s.name}>{s.name}</div>
            <div className="text-sm leading-6 text-emerald-100/90"><span className="flex flex-wrap items-center gap-x-1">{[realmLabel(s), `第${s.soul?.cycleLife ?? s.life}世`, `${fmtAge(s.age, s.ageSec)}歲`, s.gender].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></div>
          </div>
          <div className="shrink-0 whitespace-nowrap text-right text-xs leading-5 text-white/90">
            <div><span className="phrase tabular-nums">攻擊 {fmt(d.atk)}</span></div>
            <div><span className="phrase tabular-nums">戰力 {fmt(d.power)}</span></div>
            <div><span className="phrase tabular-nums">修煉 {fmt(d.cultRate)}/秒</span></div>
          </div>
        </div>
      </div>

      <div className="px-4">
        <div className="mt-3 space-y-2">
          <div>
            <div className="flex min-h-5 flex-wrap items-baseline justify-between gap-x-2 text-xs leading-5 text-[var(--dim)]">
              <span className="tag-nowrap">{isMaxRealm ? "修為（已臻真仙）" : `修為（${realmLabel(s)} → ${crossRealm ? REALMS[s.realmIdx + 1]?.name : `${REALMS[s.realmIdx]?.name}${["一","二","三","四","五","六","七","八","九"][s.layer]}層`}）`}</span>
              <span className="tag-nowrap tabular-nums">{isMaxRealm ? "長生久視" : `進度 ${cultPct.toFixed(1)}%`}</span>
            </div>
            <div className="flex min-h-6 flex-wrap items-baseline gap-x-2 text-sm leading-6">
              <span className="tag-nowrap tabular-nums">當前修為 <b className="text-base text-emerald-200">{fmtExact(cult)}</b></span>
              {!isMaxRealm && <span className="tag-nowrap tabular-nums text-[var(--dim)]">/ 圓滿需求 {fmtExact(req)}</span>}
            </div>
            <div
              className="flex h-2.5 overflow-hidden rounded-full bg-black/50"
              role="img"
              aria-label={isMaxRealm
                ? `當前修為 ${fmtExact(cult)}，已臻真仙`
                : full
                  ? `當前修為 ${fmtExact(cult)}，圓滿需求 ${fmtExact(req)}，盈餘 ${fmtExact(surplus)}，為需求的 ${cultMultiple.toFixed(2)} 倍`
                  : `當前修為 ${fmtExact(cult)}，圓滿需求 ${fmtExact(req)}，還差 ${fmtExact(remaining)} 圓滿，進度 ${cultPct.toFixed(1)}%`}
            >
              {surplus > 0 && !isMaxRealm ? (
                <>
                  {/* Whole bar = current cultivation; teal up to the
                      threshold, gold past it, so the surplus share
                      stays visible however far it accumulates. */}
                  <div className="h-full bg-gradient-to-r from-teal-400 to-emerald-400 transition-all duration-300" style={{ width: `${(req / cult) * 100}%` }} />
                  <div className="h-full border-l-2 border-black/60 bg-gradient-to-r from-amber-300 to-yellow-500 transition-all duration-300" style={{ width: `${(surplus / cult) * 100}%` }} />
                </>
              ) : (
                <div className="h-full rounded-full transition-all duration-300" style={{ width: `${Math.min(100, cultPct)}%`, background: "linear-gradient(90deg,#2dd4bf,#d4af37)" }} />
              )}
            </div>
            <p className="mt-1 flex min-h-5 flex-wrap items-baseline gap-x-2 text-xs font-bold leading-5 tabular-nums">
              {isMaxRealm ? (
                <span className="tag-nowrap text-amber-300">道行日深，修為持續累積</span>
              ) : full ? (
                <>
                  <span className="tag-nowrap text-amber-300">已圓滿・盈餘 +{fmtExact(surplus)}</span>
                  <span className="tag-nowrap text-amber-300">需求的 {cultMultiple.toFixed(2)} 倍</span>
                  <span className="tag-nowrap text-amber-300">盈餘加成 +{surplusBonus}%（上限 +8%）</span>
                </>
              ) : (
                <span className="tag-nowrap text-emerald-200">還差 {fmtExact(remaining)} 圓滿</span>
              )}
            </p>
            <p className="flex min-h-10 items-start text-xs leading-5 text-[var(--dim)]">
              {isMaxRealm
                ? "已臻真仙，無需突破；放置與打坐的修為仍持續累積顯示。"
                : full
                  ? `${surplus > 0 ? "金色段是超出門檻的盈餘。" : "繼續放置或打坐可累積盈餘（金色段）提高成功率。"}突破成功只扣圓滿需求 ${fmtExact(req)}，盈餘全數保留至下一${crossRealm ? "境界" : "層"}，不會被吃掉；失敗折損需求的 ${crossRealm ? 42 : 28}%。`
                  : "圓滿後放置與打坐仍可累積盈餘（金色段），提高突破機率最高 +8%；突破成功只扣圓滿需求，盈餘全數保留至下一層／境界。"}
            </p>
          </div>
          <p className={`flex min-h-5 items-center text-xs font-bold leading-5 ${crossRealm && s.realmIdx < 9 ? "text-red-300" : "text-amber-300"}`}>
            {s.realmIdx < 9 && crossRealm
              ? `⚠ 下次突破需渡劫（→${REALMS[s.realmIdx + 1]?.name}期）：備護劫丹・護身法寶・補滿氣血。`
              : s.realmIdx < 9 && s.layer === 8
                ? "⚠ 升至九層後，下次跨大境界需渡劫，先備護劫丹與護身法寶。"
                : ""}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Bar label="氣血" value={s.hp} max={d.maxHp} color="#e05545" />
            <Bar label="靈力" value={s.mp} max={d.maxMp} color="#38bdf8" />
          </div>
          {(() => {
            const aff = sanitizedAffliction(s.affliction);
            if (!aff || aff.until <= Date.now()) return null;
            const info = AFFLICTION_INFO[aff.kind];
            const mins = Math.max(1, Math.ceil((aff.until - Date.now()) / 60000));
            const pill = (s.items.pill_huichun ?? 0) > 0 ? "pill_huichun"
              : (s.items.pill_ningshen ?? 0) > 0 ? "pill_ningshen" : null;
            return (
              <div className="rounded-xl border border-red-900/60 bg-red-950/30 px-3 py-2 text-sm leading-6">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="tag-nowrap font-bold text-red-300">⚠ {info.name}（{aff.level}級）</span>
                  <span className="tag-nowrap tabular-nums text-red-200/90">修煉-{aff.level * 5}%</span>
                  <span className="tag-nowrap tabular-nums text-[var(--dim)]">約 {mins} 分鐘自癒</span>
                </div>
                <p className="text-xs leading-5 text-[var(--dim)]">
                  {info.desc}。恢復：等它自癒、服回春丹/凝神丹、宗門療傷，或事件靜養調理。
                </p>
                {pill && (
                  <button
                    type="button"
                    aria-label={`服用${ITEMS[pill]?.name ?? "丹藥"}調理後遺`}
                    onClick={() => ctx.update((st) => {
                      const msg = useItemOnState(st, pill);
                      if (msg) pushLog(st, msg);
                    }, true)}
                    className="mt-1 rounded-full bg-red-800 px-3 py-1 text-xs font-bold leading-5 text-white active:scale-[0.98]"
                  >
                    服{ITEMS[pill]?.name}調理（後遺-1級）
                  </button>
                )}
              </div>
            );
          })()}
        </div>

        <button
          type="button"
          onClick={onCultClick}
          onPointerDown={onCultPointerDown}
          onPointerUp={clearPressTimer}
          onPointerLeave={clearPressTimer}
          onPointerCancel={clearPressTimer}
          onContextMenu={(e) => e.preventDefault()}
          aria-label={autoCult
            ? autoPaused && !breakthroughOpen
              ? "自動修煉已開啟，修為圓滿待突破，突破後自動繼續，再按一次停止"
              : "自動修煉中，再按一次停止"
            : "打坐修煉，長按開啟自動修煉"}
          aria-pressed={autoCult}
          className={`font-display mt-4 h-16 w-full touch-manipulation select-none rounded-2xl text-white shadow-lg shadow-teal-900/50 [-webkit-touch-callout:none] active:scale-[0.98] ${autoCult ? "glow-pulse bg-gradient-to-br from-amber-500 to-emerald-700 text-lg font-black tracking-[0.15em]" : "breathe bg-gradient-to-br from-teal-500 to-emerald-700 text-xl font-black tracking-[0.12em]"}`}
        >
          {autoCult
            ? autoPaused && !breakthroughOpen
              ? "自動修煉中・待突破"
              : "自動修煉中・再按停止"
            : "打坐修煉"}
        </button>
        <div className="mt-1 flex min-h-10 items-center justify-between gap-2">
          <p className={`min-w-0 flex-1 text-left text-xs leading-5 ${autoCult ? "font-bold text-amber-300" : "text-[var(--dim)]"}`} aria-live="polite">
            {autoCult
              ? breakthroughOpen
                ? "自動修煉已開啟：突破結束、關閉結果後自動繼續，切分頁或離開視窗即停。"
                : full
                  ? "自動修煉已開啟：修為已圓滿，放置仍累積盈餘（見上方金色段），突破後以新境界點擊值自動繼續。"
                  : `自動修煉中：每 0.4 秒 +${fmt(d.clickGain)} 修為，突破後自動繼續；切分頁或離開視窗即停。`
              : `點擊 +${fmt(d.clickGain)} 修為・放置 ${fmt(d.cultRate)}/秒${Date.now() < s.secretUntil ? "・秘境×3" : ""}・長按自動修煉`}
          </p>
          <button
            type="button"
            aria-label={autoCult ? "停止自動修煉" : "開啟自動修煉"}
            aria-pressed={autoCult}
            onClick={() => (autoCult ? setAutoCult(false) : startAutoCult(false))}
            className={`h-9 shrink-0 whitespace-nowrap rounded-full border px-3 text-xs font-bold leading-5 ${autoCult ? "border-amber-400/70 bg-amber-950/60 text-amber-200" : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"}`}
          >
            {autoCult ? "停止" : "自動修煉"}
          </button>
        </div>

        <div className="mt-3 flex min-h-[104px] flex-col justify-start">
          {full ? (
            <>
              <button
                type="button"
                onClick={() => { if (crossRealm) setShowBreakthrough(true); else void attemptSmall(); }}
                disabled={recoveryLeft > 0 || attempting}
                aria-label={crossRealm
                  ? `渡天劫，基礎成功率 ${fmt(breakthroughChance(s))}%`
                  : `突破境界，成功率 ${fmt(breakthroughChance(s))}%`}
                className="glow-pulse font-display min-h-14 w-full shrink-0 rounded-2xl bg-gradient-to-br from-amber-500 to-yellow-700 px-3 py-2 text-base font-black leading-snug tracking-wide text-white active:scale-[0.98] disabled:opacity-50 disabled:[animation:none]"
              >
                {recoveryLeft > 0
                  ? `負傷休養中（約 ${Math.ceil(recoveryLeft / 60)} 分鐘）`
                  : attempting
                    ? "判定中……"
                    : crossRealm
                      ? `⚡ 渡天劫 → ${REALMS[s.realmIdx + 1]?.name}期（基礎 ${fmt(breakthroughChance(s))}%）`
                      : `✨ 突破 → ${REALMS[s.realmIdx]?.name}${["一","二","三","四","五","六","七","八","九"][s.layer]}層（${fmt(breakthroughChance(s))}%）`}
              </button>
              <p className="mt-1 flex min-h-10 items-start justify-center text-center text-xs leading-5 text-red-300/90">
                {recoveryLeft > 0
                  ? "氣血回九成可提前再突破。"
                  : crossRealm
                    ? "未擋雷扣氣血，失敗可能身死道消。"
                    : `失敗：修為折損・心魔 +${s.birthplace === "royal" ? 8 : 6}・休養 3 分鐘`}
              </p>
            </>
          ) : (
            <div className="flex min-h-14 items-center justify-center rounded-2xl border border-dashed border-[var(--border)] px-3 py-2 text-center text-sm leading-snug text-[var(--dim)]">
              {s.realmIdx >= 9 ? "已臻真仙，長生久視" : crossRealm ? `修為圓滿後渡天劫（基礎 ${fmt(breakthroughChance(s))}%）` : `修為圓滿後突破（成功率 ${fmt(breakthroughChance(s))}%）`}
            </div>
          )}
        </div>

        <SectionTitle>自身資訊</SectionTitle>
        {(() => {
          const eq = equipBonus(s);
          const xinfa = XINFAS.find((x) => x.id === s.xinfa);
          const sectNow = s.sectId ? SECTS[s.sectId] : undefined;
          const critPct = 12 + s.attrs.yun / 6;
          // 數值與身分合併成一處：每項只出現一次（年齡/壽元、心法、
          // 宗門、靈根體質不再在兩個面板各寫一份）。
          const rows: [string, string, string][] = [
            ["攻擊力", fmt(d.atk), eq.atk > 0 ? `含裝備攻+${fmt(eq.atk)}` : "尚未有裝備攻擊加成"],
            ["戰力", fmt(d.power), "攻擊・氣血・境界綜合"],
            ["氣血", `${fmt(Math.max(0, s.hp))} / ${fmt(d.maxHp)}`, eq.hp > 0 ? `上限含裝備+${fmt(eq.hp)}` : "目前 / 上限"],
            ["靈力", `${fmt(Math.max(0, s.mp))} / ${fmt(d.maxMp)}`, "目前 / 上限"],
            ["普攻傷害", `約 ${fmt(d.atk * d.normalMul)}`, d.normalMul > 1 ? `普攻×${fmt(d.normalMul)}${d.artifactName ? `・《${d.artifactName}》` : ""}` : "未計浮動與暴擊・普攻另回靈力 6"],
            ["技能傷害", `×${fmt(d.skillMul)}`, d.skillMul > 1 ? `法寶技能加成${d.artifactName ? `・《${d.artifactName}》` : ""}` : "功法威力再乘此倍率"],
            ["暴擊率", `${fmt(critPct)}%`, "暴擊傷害×1.8・氣運影響"],
            ["防禦", "—", "無固定防禦值，靠氣血上限與護盾功法"],
            ["修煉速度", `${fmt(d.cultRate)}/秒`, `打坐點擊 +${fmt(d.clickGain)}`],
            ["機緣倍率", `×${fmt(d.luckMul)}`, "體質・出生・氣運等綜合"],
            [crossRealm ? "渡劫成功率" : "突破成功率", `${fmt(breakthroughChance(s))}%`, crossRealm ? "基礎值，護體表現再±20%" : "下一次小境界突破"],
            ["年齡 / 壽元", `${fmtAge(s.age, s.ageSec)} / ${d.lifespan >= 999999 ? "無盡" : fmtInt(d.lifespan)} 歲`, "壽元將盡會預警"],
            ["靈根", `${s.root.name}（${s.root.elements.join("・")}）`, `修煉×${fmt(ROOTS[s.root.name]?.cult ?? 1)}`],
            ["體質", s.physique.name, `修煉×${fmt(PHYSIQUES[s.physique.name]?.cult ?? 1)}・攻擊×${fmt(PHYSIQUES[s.physique.name]?.atk ?? 1)}`],
            ["出生", birth?.name ?? s.birthplace, "出生優點與代價見下方說明"],
            ["宗門", `${s.sectName}・${s.sectRank}`, sectNow ? `修煉×${fmt(sectNow.cult)}${sectNow.tax > 0 ? `・歷練上繳 ${Math.round(sectNow.tax * 100)}%` : "・歷練不抽成"}` : "散修，無宗門加成"],
            ["心法", xinfa?.name ?? "無", xinfa ? `修煉×${fmt(xinfa.cult)}・攻擊×${fmt(xinfa.atk)}・氣血×${fmt(xinfa.hp)}` : "尚未運轉心法"],
            ["心魔", `${fmt(s.heartDemon)}／100`, `下次突破${heartDemonPenalty(s)}%${s.heartDemon >= 50 ? "・危險" : ""}`],
            ["業障", `${fmt(s.karma)}`, "業障高招心魔劫"],
            ["聲望", `${fmtInt(s.reputation ?? 0)}`, reputationStatus(s.reputation).current ? `稱號「${reputationStatus(s.reputation).current!.title}」` : "20 點得稱號"],
            ["圖鑑稱號", codexMilestone(s.codex).current?.title ?? "尚無", codexMilestone(s.codex).current
              ? `收集 ${codexMilestone(s.codex).count}・修煉+${Math.round((codexMilestone(s.codex).cultMul - 1) * 1000) / 10}%`
              : `收集 ${codexMilestone(s.codex).count}（30 件得稱號小加成）`],
            ["靈寵羈絆", (s.petBond ?? 0) > 0 ? `Lv.${s.petBond}` : "尚無靈寵", (s.petBond ?? 0) > 0 ? "機緣提升" : "歷練機緣可結緣"],
            ["道侶", s.daoCompanion ? "雙修共進" : "獨行修行", s.daoCompanion ? "修煉+5%" : "機緣事件可結道侶"],
            ["功法殘頁", s.techniqueFragment ? "已修煉" : "未得殘頁", s.techniqueFragment ? "修煉+8%・突破-3%" : "機緣事件可得"],
            ["魂魄", s.soul ? `${soulStatus(s.soul.integrity).label}（${s.soul.integrity}）` : "凝實", s.soul ? `第${s.soul.cycle}輪第${s.soul.cycleLife}世・約還可轉世${soulStatus(s.soul.integrity).estLivesLeft}世` : ""],
            ["前世積累", `Lv.${s.legacy?.level ?? 0}`, `修煉×${fmt(s.legacy?.cultMul ?? 1)}・機緣×${fmt(s.legacy?.luckMul ?? 1)}`],
          ];
          return (
            <>
              <div className="grid grid-cols-2 gap-2 text-sm">
                {rows.map(([k, v, note]) => (
                  <div key={k} className="min-h-[68px] rounded-xl bg-[var(--surface)] px-3 py-2">
                    <div className="phrase text-xs leading-4 text-[var(--dim)]">{k}</div>
                    <div className="break-words tabular-nums text-base font-bold leading-6 text-emerald-100" style={k === "靈根" ? { color: ROOTS[s.root.name]?.color } : undefined}>{v}</div>
                    {note && <div className="text-xs leading-4 text-[var(--dim)]">{note}</div>}
                  </div>
                ))}
              </div>
              <p className="mt-2 rounded-xl bg-[var(--surface)] px-3 py-2 text-xs leading-5 text-[var(--dim)]">
                <span className="phrase font-bold text-[var(--text)]">數值來源</span>：境界{realmLabel(s)}為底數；裝備合計攻擊+{fmt(eq.atk)}・氣血上限+{fmt(eq.hp)}{eq.cultMul > 1 ? `・修煉×${fmt(eq.cultMul)}` : ""}{d.artifactName ? `；法寶《${d.artifactName}》${d.artifactKind === "normal" ? `普攻×${fmt(d.normalMul)}` : `技能×${fmt(d.skillMul)}`}` : "；尚無法寶加成"}。換裝備、學心法功法後即時更新。
              </p>
            </>
          );
        })()}

        <ExpandText text={`${ROOTS[s.root.name]?.desc ?? ""}${PHYSIQUES[s.physique.name]?.desc ?? ""}${birth?.desc ?? ""}${s.soul ? soulStatus(s.soul.integrity).desc : ""}`} defaultOpen={s.settings.expandText} />

        <div className="mt-3 grid min-h-16 grid-cols-2 content-center gap-x-4 gap-y-2">
          {attrRows.map(([k, v]) => (
            <div key={k} className="flex items-center gap-2 text-sm">
              <span className="w-9 shrink-0 text-[var(--dim)]">{k}</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-black/50">
                <div className="h-full rounded-full bg-[var(--gold)]" style={{ width: `${v}%` }} />
              </div>
              <span className="w-10 text-right tabular-nums">{fmt(v)}</span>
            </div>
          ))}
        </div>

        <SectionTitle>裝備欄</SectionTitle>
        <div className="grid grid-cols-4 gap-2">
          {(["weapon", "armor", "accessory", "artifact"] as const).map((slot) => {
            const eq = s.equipment.find((e) => e.id === s.equipped[slot]);
            return (
              <button
                key={slot}
                type="button"
                aria-label={`${SLOT_NAMES[slot]}欄${eq ? eq.name : "空"}`}
                onClick={() => ctx.goTab("包")}
                className="flex h-[96px] flex-col items-center justify-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-1 py-1.5 text-center"
              >
                <div className="text-[11px] leading-4 text-[var(--dim)]">{SLOT_NAMES[slot]}</div>
                {eq && <EquipIcon slot={slot} grade={eq.grade} size={30} name={eq.name} variant={eq.iconVariant} />}
                <div className={`line-clamp-2 w-full break-words text-xs font-bold leading-4 ${eq ? "text-[var(--gold)]" : "text-[var(--dim)]"}`} title={eq?.name}>{eq?.name ?? "— 空 —"}</div>
                {eq && equipRealmReq(eq) > s.realmIdx && <span className="tag-nowrap rounded-full bg-red-950/80 px-1.5 py-px text-[10px] font-bold leading-4 text-red-200">跨境界強穿</span>}
              </button>
            );
          })}
        </div>

        <SectionTitle>攜帶功法（四式）</SectionTitle>
        <div className="grid grid-cols-4 gap-2">
          {s.skills.map((id, i) => {
            const t = TECHNIQUES.find((x) => x.id === id);
            return (
              <button
                key={i}
                type="button"
                aria-label={`技能欄${i + 1}${t ? t.name : "空"}，點選更換`}
                onClick={() => setSkillSlot(i)}
                className="flex h-[96px] flex-col items-center justify-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-1 py-1.5 text-center"
              >
                <div className="text-[11px] leading-4 text-[var(--dim)]">第{["一", "二", "三", "四"][i]}式</div>
                {t && <TechniqueIcon id={t.id} size={30} />}
                <div className={`line-clamp-2 w-full break-words text-xs font-bold leading-4 ${t ? "text-teal-200" : "text-[var(--dim)]"}`} title={t?.name}>{t?.name ?? "— 空 —"}</div>
              </button>
            );
          })}
        </div>

        <SectionTitle>修行日誌</SectionTitle>
        <div className="fixed-scroll scroll-fade h-64 space-y-1.5 pr-1">
          {s.log.map((line, i) => (
            <p key={i} className="flex min-h-10 items-center gap-2 rounded-lg bg-[var(--surface)] px-3 py-2 text-sm leading-6 text-[var(--dim)]">
              <MentionIcons text={line} />
              <span className="min-w-0 flex-1">{line.replace(/^[🌿💎🏆]\s*/u, "")}</span>
            </p>
          ))}
        </div>

        <div className="mt-6 text-center">
          {!confirmDie ? (
            <button type="button" onClick={() => setConfirmDie(true)} aria-label="主動兵解" className="text-xs text-[var(--dim)] underline">
              主動兵解（結束此世，靈玉金丹起結算）
            </button>
          ) : (
            <div className="rounded-xl border border-red-900/60 bg-red-950/30 p-3">
              <p className="text-sm leading-6 text-red-200">
                確定兵解歸天？不可反悔。
                {s.realmIdx < 2
                  ? "未達金丹，兵解不給靈玉。"
                  : `靈玉結算約 +${deathJadeReward({ ...s, deathCause: "主動兵解" })}（兵解七成，自然死亡全額）。`}
                肉身殞落，靈魂尚存，可轉世；{s.soul ? soulStatus(s.soul.integrity).label : "魂魄凝實"}
                {s.soul && s.soul.integrity <= 36 ? "，再死可能魂飛魄散、無法轉世！" : "。"}
              </p>
              <div className="mt-2 flex justify-center gap-2">
                <button type="button" aria-label="確認兵解" onClick={() => ctx.die("主動兵解，魂歸天地")} className="rounded-full bg-red-700 px-4 py-2 text-sm font-bold text-white">確認兵解</button>
                <button type="button" aria-label="取消兵解" onClick={() => setConfirmDie(false)} className="rounded-full bg-[var(--surface2)] px-4 py-2 text-sm">再想想</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {showBreakthrough && (
        <BreakthroughModal ctx={ctx} onClose={() => setShowBreakthrough(false)} />
      )}
      {(smallResult || smallError) && (
        <SmallBreakthroughResult
          result={smallResult}
          error={smallError}
          retryable={smallRetryable}
          busy={attempting}
          onRetry={() => void attemptSmall()}
          onClose={() => { setSmallResult(null); setSmallError(""); setSmallRetryable(false); }}
        />
      )}
      {skillSlot !== null && (() => {
        const detail = skillDetail ? TECHNIQUES.find((x) => x.id === skillDetail) : undefined;
        const close = () => { setSkillSlot(null); setSkillDetail(null); };
        const equip = (id: string) => {
          ctx.update((st) => {
            const dup = st.skills.indexOf(id);
            if (dup >= 0 && dup !== skillSlot) st.skills[dup] = st.skills[skillSlot] ?? null;
            st.skills[skillSlot] = id;
          }, true);
          close();
        };
        return (
          <Modal title={detail ? `功法《${detail.name}》` : `選擇第${["一", "二", "三", "四"][skillSlot]}式功法`} onClose={close}>
            {detail ? (
              <div className="space-y-3 text-sm leading-6">
                <div className="flex items-center gap-3">
                  <TechniqueIcon id={detail.id} size={56} />
                  <div className="min-w-0 flex-1 break-words font-display text-base font-bold leading-6">{detail.name}</div>
                  <span className="tag-nowrap shrink-0 rounded-full bg-emerald-900/70 px-2.5 py-0.5 text-xs font-bold text-emerald-200">
                    {s.skills.indexOf(detail.id) >= 0 ? `已配置第${["一", "二", "三", "四"][s.skills.indexOf(detail.id)]}式` : "已學"}
                  </span>
                </div>
                <p>{detail.desc}</p>
                <div className="space-y-1.5">
                  {([
                    ["來源", manualSourceLabel(detail)],
                    ["系別", `${detail.element}系`],
                    ["目前威力", `×${fmt(effectivePower(detail, s.realmIdx))}${techniqueFalloff(s.realmIdx, detail.realmReq) < 1 ? "（低境界衰減）" : ""}`],
                    ["消耗靈力", `${detail.mp}`],
                    ["冷卻", detail.cd > 0 ? `${detail.cd} 回合` : "無"],
                  ] as [string, string][]).map(([label, value]) => (
                    <p key={label} className="flex items-center justify-between gap-3 rounded-lg bg-[var(--surface2)] px-3 py-1.5">
                      <span className="tag-nowrap text-[var(--dim)]">{label}</span>
                      <b className="tag-nowrap tabular-nums">{value}</b>
                    </p>
                  ))}
                </div>
                <div className="flex gap-2">
                  <button type="button" aria-label="返回功法清單" onClick={() => setSkillDetail(null)} className="min-h-12 rounded-xl bg-black/30 px-4 py-2 font-bold leading-6 text-[var(--dim)]">返回</button>
                  <button
                    type="button"
                    aria-label={`配置功法${detail.name}到第${["一", "二", "三", "四"][skillSlot]}式`}
                    disabled={s.skills[skillSlot] === detail.id}
                    onClick={() => equip(detail.id)}
                    className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40"
                  >
                    {s.skills[skillSlot] === detail.id ? "已在此式" : `配置到第${["一", "二", "三", "四"][skillSlot]}式`}
                  </button>
                </div>
              </div>
            ) : (
              <div className="fixed-scroll h-[52dvh] pr-1">
                <div className="grid grid-cols-4 content-start gap-2">
                  <button
                    type="button"
                    aria-label="清空此技能欄"
                    className="flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-[var(--border)] px-1 py-1.5 text-center text-sm text-[var(--dim)]"
                    onClick={() => {
                      ctx.update((st) => { st.skills[skillSlot] = null; }, true);
                      close();
                    }}
                  >
                    <span className="flex min-h-8 items-center font-bold leading-4">— 空置 —</span>
                    <span className="tag-nowrap rounded-full bg-black/30 px-2 py-0.5 text-[11px] font-bold leading-4">清空此式</span>
                  </button>
                  {s.techniques.map((id) => {
                    const tech = TECHNIQUES.find((x) => x.id === id);
                    if (!tech) return null;
                    const slotIdx = s.skills.indexOf(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-label={`查看功法${tech.name}，${slotIdx >= 0 ? `已配置第${["一", "二", "三", "四"][slotIdx]}式` : "已學"}`}
                        className="flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl bg-[var(--surface2)] px-1 py-1.5 text-center"
                        onClick={() => setSkillDetail(id)}
                      >
                        <TechniqueIcon id={tech.id} size={40} />
                        <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={tech.name}>{tech.name}</span>
                        <span className={`tag-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-4 ${slotIdx === skillSlot ? "bg-amber-950/80 text-amber-200" : "bg-emerald-900/70 text-emerald-200"}`}>
                          {slotIdx >= 0 ? `第${["一", "二", "三", "四"][slotIdx]}式` : "已學"}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {s.techniques.length === 0 && <p className="py-3 text-center text-sm leading-6 text-[var(--dim)]">尚未學得任何功法，去藏經閣或坊市看看。</p>}
                <p className="mt-2 text-xs leading-5 text-[var(--dim)]">點格看詳情，再確認配置。</p>
              </div>
            )}
          </Modal>
        );
      })()}
    </div>
  );
}

// ================= 包 (inventory tab) =================

type BagEntry =
  | { type: "item"; id: string }
  | { type: "equip"; id: string }
  | { type: "technique"; id: string }
  | { type: "xinfa"; id: string };

const ITEM_KIND_LABEL: Record<string, string> = {
  pill: "丹藥", herb: "靈草", material: "素材", loot: "戰利品",
};

/** Rarity tier/frame from sell price / grade / realm requirement. */
function rarityOf(price: number): { tier: number; label: string; frame: string; text: string } {
  if (price >= 400) return { tier: 3, label: "珍稀", frame: "border-amber-400/80", text: "text-amber-300" };
  if (price >= 120) return { tier: 2, label: "稀有", frame: "border-purple-400/70", text: "text-purple-300" };
  if (price >= 35) return { tier: 1, label: "少見", frame: "border-teal-400/60", text: "text-teal-300" };
  return { tier: 0, label: "常見", frame: "border-[var(--border)]", text: "text-[var(--dim)]" };
}

function itemUseText(id: string): string {
  const def = ITEMS[id];
  if (!def) return "";
  if (def.aptitudePill) {
    return "服用走伺服器結算，二次確認攤開成功率與風險：靈根升一階（最高雙靈根）或體質改善／凡體覺醒（最高純陽之體），一生成功次數有限；失敗重傷、心魔大增、修為折損，極低機率身死。戰鬥中不可服用";
  }
  const parts: string[] = [];
  const u = def.use;
  if (u?.hp) parts.push(u.hp >= 999999 ? "氣血全復" : `氣血 +${u.hp}`);
  if (u?.mp) parts.push(`靈力 +${u.mp}`);
  if (u?.cultivation) parts.push(`修為 +${u.cultivation}（隨境界放大）`);
  if (u?.heartDemon) parts.push(`心魔 ${u.heartDemon}`);
  if (u?.breakBuff) parts.push(`下一次小境界突破成功率 +${u.breakBuff}%`);
  if (u?.tribBuff) parts.push(`下一次渡劫成功率 +${u.tribBuff}%`);
  const asInput = RECIPES.filter((r) => (r.inputs[id] ?? 0) > 0)
    .map((r) => r.name.replace("煉製", "").replace("鍛造", ""))
    .join("、");
  if (asInput) parts.push(`煉丹鍛造材料（${asInput}）`);
  if (parts.length === 0) parts.push("可出售換靈石，或留待任務繳交");
  return parts.join("；");
}

function itemSourceText(id: string): string {
  const places = LOCATIONS.filter((l) => l.loot.includes(id)).map((l) => l.name);
  const recipe = RECIPES.find((r) => r.outputItem === id);
  const parts: string[] = [];
  if (places.length > 0) parts.push(`歷練產出：${places.join("、")}`);
  if (recipe) parts.push(`宗門${recipe.facility === "alchemy" ? "丹房" : "鐵匠鋪"}煉製`);
  if (id === "pill_xisui") {
    parts.push("坊市珍稀低機率上架（金丹以上險地、價格昂貴、需聲望120或貢獻600）、古修洗髓傳承機緣可得");
    return parts.join("；");
  }
  parts.push("坊市輪換上架、事件機緣亦可獲得");
  return parts.join("；");
}

export function BagTab({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const [kind, setKind] = useState<string>("all");
  const [sortMode, setSortMode] = useState<"rarity-desc" | "rarity-asc" | "default">("rarity-desc");
  const [selected, setSelected] = useState<BagEntry | null>(null);
  const [sellQty, setSellQty] = useState(1);
  const [confirmForce, setConfirmForce] = useState(false);
  const [equipBusy, setEquipBusy] = useState(false);
  // 洗髓丹：二次確認（攤開成功率/上限/剩次/風險）→ 伺服器結算。
  // opId retained until a response lands, so a lost connection replays
  // the same result instead of consuming a second pill.
  const [xisuiTarget, setXisuiTarget] = useState<"root" | "physique" | null>(null);
  const [xisuiBusy, setXisuiBusy] = useState(false);
  const [xisuiResult, setXisuiResult] = useState<{
    message: string; success: boolean; died: boolean;
    beforeCult: number; beforePower: number; beforeBreak: number;
    beforeRoot: string; beforePhys: string;
  } | null>(null);
  const xisuiOpRef = useRef<string | null>(null);
  const useXisui = async (target: "root" | "physique") => {
    if (xisuiBusy) return;
    setXisuiBusy(true);
    const before = {
      beforeCult: derived(s).cultRate,
      beforePower: derived(s).power,
      beforeBreak: breakthroughChance(s),
      beforeRoot: s.root.name,
      beforePhys: s.physique.name,
    };
    try {
      await ctx.saveNow();
      const opId = xisuiOpRef.current ?? uid();
      xisuiOpRef.current = opId;
      const res = await api.useXisuiPill({ opId, target });
      if (!res.ok) {
        xisuiOpRef.current = null;
        ctx.toast(res.error ?? "無法服用洗髓丹。");
        setXisuiTarget(null);
        return;
      }
      xisuiOpRef.current = null;
      if (res.stateJson) ctx.replaceState(res.stateJson);
      playSfx(res.success ? "breakthrough" : "fail");
      setXisuiTarget(null);
      setXisuiResult({ message: res.message, success: res.success, died: res.died, ...before });
      if (res.died) setSelected(null);
    } catch {
      ctx.toast("連線中斷，洗髓丹結果尚未取回；再按一次確認即可取回同一結果，不會多扣一枚。");
    } finally {
      setXisuiBusy(false);
    }
  };
  const kinds: [string, string][] = [
    ["all", "全部"], ["pill", "丹藥"], ["herb", "靈草"], ["material", "素材"],
    ["loot", "戰利品"], ["equip", "裝備"], ["technique", "功法"],
  ];

  // 新物品標記：counts/ids seen on the last bag visit (per character).
  const seenKey = `xiu-bag-seen-${s.name}-${s.life}`;
  const [seen] = useState<{ items: Record<string, number>; equip: string[]; techniques: string[] }>(() => {
    try {
      const raw = localStorage.getItem(seenKey);
      if (raw) return JSON.parse(raw) as { items: Record<string, number>; equip: string[]; techniques: string[] };
    } catch { /* storage unavailable */ }
    return { items: {}, equip: [], techniques: [] };
  });
  const stateRef = useRef(s);
  stateRef.current = s;
  useEffect(() => {
    return () => {
      try {
        const cur = stateRef.current;
        localStorage.setItem(seenKey, JSON.stringify({
          items: cur.items,
          equip: cur.equipment.map((e) => e.id),
          techniques: cur.techniques,
        }));
      } catch { /* storage unavailable */ }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const entries: BagEntry[] = [];
  if (kind === "all" || kind === "equip") {
    for (const eq of s.equipment) entries.push({ type: "equip", id: eq.id });
  }
  if (kind === "all" || kind === "technique") {
    for (const id of s.techniques) entries.push({ type: "technique", id });
    for (const id of s.learnedXinfas ?? (s.xinfa ? [s.xinfa] : [])) {
      entries.push({ type: "xinfa", id });
    }
  }
  if (kind !== "equip" && kind !== "technique") {
    for (const id of Object.keys(s.items)) {
      if ((s.items[id] ?? 0) <= 0) continue;
      if (kind !== "all" && ITEMS[id]?.kind !== kind) continue;
      entries.push({ type: "item", id });
    }
  }
  // Rarity sort is stable: equal rarity keeps the original entry order
  // (explicit index tiebreak), so switching sort/category never makes
  // same-rarity cells jump around.
  const entryRarity = (e: BagEntry): number => {
    if (e.type === "item") return rarityOf(ITEMS[e.id]?.price ?? 0).tier;
    if (e.type === "equip") {
      const eq = s.equipment.find((x) => x.id === e.id);
      return rarityOf(eq?.grade === "仙器" ? 2000 : eq?.grade === "寶器" ? 500 : eq?.grade === "靈器" ? 150 : 10).tier;
    }
    if (e.type === "technique") return rarityOf(TECHNIQUES.find((x) => x.id === e.id)?.price ?? 0).tier;
    return rarityOf(XINFAS.find((x) => x.id === e.id)?.price ?? 0).tier;
  };
  const ordered = entries.map((e, i) => ({ e, i }));
  if (sortMode !== "default") {
    const dir = sortMode === "rarity-desc" ? -1 : 1;
    ordered.sort((a, b) => dir * (entryRarity(a.e) - entryRarity(b.e)) || a.i - b.i);
  }
  const sortedEntries = ordered.map((x) => x.e);
  const emptyCells = Math.max(0, 12 - entries.length) + ((4 - (entries.length % 4)) % 4);

  const cellInfo = (e: BagEntry) => {
    if (e.type === "item") {
      const def = ITEMS[e.id];
      if (!def) return null;
      const rarity = rarityOf(def.price);
      return {
        name: def.name,
        count: s.items[e.id] ?? 0,
        frame: rarity.frame,
        isNew: (s.items[e.id] ?? 0) > (seen.items[e.id] ?? 0),
        icon: <ItemIcon id={def.id} size={36} />,
        badge: "",
      };
    }
    if (e.type === "equip") {
      const eq = s.equipment.find((x) => x.id === e.id);
      if (!eq) return null;
      const rarity = rarityOf(eq.grade === "仙器" ? 2000 : eq.grade === "寶器" ? 500 : eq.grade === "靈器" ? 150 : 10);
      return {
        name: eq.name,
        count: 1,
        frame: rarity.frame,
        isNew: !seen.equip.includes(eq.id),
        icon: <EquipIcon slot={eq.slot} grade={eq.grade} size={36} name={eq.name} variant={eq.iconVariant} />,
        badge: equipRealmReq(eq) > s.realmIdx ? "跨境界" : s.equipped[eq.slot] === eq.id ? "已裝備" : "",
      };
    }
    if (e.type === "technique") {
      const t = TECHNIQUES.find((x) => x.id === e.id);
      if (!t) return null;
      const rarity = rarityOf(t.price);
      const slotIdx = s.skills.indexOf(t.id);
      return {
        name: t.name,
        count: 1,
        frame: rarity.frame,
        isNew: !seen.techniques.includes(t.id),
        icon: <TechniqueIcon id={t.id} size={36} />,
        badge: slotIdx >= 0 ? `第${["一", "二", "三", "四"][slotIdx]}式` : "已學",
      };
    }
    const x = XINFAS.find((v) => v.id === e.id);
    if (!x) return null;
    return {
      name: x.name,
      count: 1,
      frame: rarityOf(x.price).frame,
      isNew: false,
      icon: <XinfaIcon id={x.id} size={36} />,
      badge: s.xinfa === x.id ? "運轉中" : "已學",
    };
  };

  const openDetail = (e: BagEntry) => {
    setSellQty(1);
    setConfirmForce(false);
    setSelected(e);
  };

  const detailItem = selected?.type === "item" ? ITEMS[selected.id] : undefined;
  const detailEquip = selected?.type === "equip"
    ? s.equipment.find((x) => x.id === selected.id)
    : undefined;
  const detailTech = selected?.type === "technique"
    ? TECHNIQUES.find((x) => x.id === selected.id)
    : undefined;
  const detailXinfa = selected?.type === "xinfa"
    ? XINFAS.find((x) => x.id === selected.id)
    : undefined;
  const detailCount = selected?.type === "item" ? (s.items[selected.id] ?? 0) : 1;

  return (
    <div className="px-4 pb-4 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 className="font-display text-xl font-black leading-7">儲物袋</h2>
        <span className="text-sm leading-6 text-[var(--dim)]"><span className="flex flex-wrap items-center gap-x-1">{[`靈石 ${fmtInt(s.stones)}`, `貢獻 ${fmtInt(s.contribution)}`, `聲望 ${fmtInt(s.reputation ?? 0)}`].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></span>
      </div>

      <SectionTitle>裝備欄</SectionTitle>
      <div className="grid grid-cols-4 gap-2">
        {(["weapon", "armor", "accessory", "artifact"] as const).map((slot) => {
          const eq = s.equipment.find((e) => e.id === s.equipped[slot]);
          return (
            <button
              key={slot}
              type="button"
              aria-label={eq ? `查看${SLOT_NAMES[slot]}${eq.name}` : `${SLOT_NAMES[slot]}空缺`}
              disabled={!eq}
              onClick={() => eq && openDetail({ type: "equip", id: eq.id })}
              className="flex h-[96px] flex-col items-center justify-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-1 py-1.5 text-center disabled:opacity-70"
            >
              <span className="text-[11px] leading-4 text-[var(--dim)]">{SLOT_NAMES[slot]}</span>
              {eq ? (
                <>
                  <EquipIcon slot={slot} grade={eq.grade} size={30} name={eq.name} variant={eq.iconVariant} />
                  <span className="line-clamp-2 w-full break-words text-xs font-bold leading-4" title={eq.name}>{eq.name}</span>
                  {equipRealmReq(eq) > s.realmIdx && <span className="tag-nowrap rounded-full bg-red-950/80 px-1.5 py-px text-[10px] font-bold leading-4 text-red-200">跨境界強穿</span>}
                </>
              ) : (
                <span className="text-xs leading-5 text-[var(--dim)]">— 空 —</span>
              )}
            </button>
          );
        })}
      </div>

      <SectionTitle>物品格（點格看詳情）</SectionTitle>
      {/* Category/sort bar sticks under the header, outside the grid:
          always reachable, and grid swipes pass underneath it. */}
      <div className="sticky top-0 z-30 -mx-4 mb-2 bg-[var(--bg)]/95 px-4 pb-2 pt-1 backdrop-blur">
      <div className="mb-2 grid grid-cols-7 gap-1">
        {kinds.map(([k, label]) => (
          <button key={k} type="button" aria-label={`篩選${label}`} aria-pressed={kind === k} onClick={() => setKind(k)} className={`min-h-9 rounded-full px-0.5 py-1.5 text-[13px] leading-5 ${kind === k ? "bg-[var(--accent)] font-bold text-[var(--on-accent)]" : "bg-[var(--surface2)] text-[var(--dim)]"}`}>
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="背包排序">
        <span className="text-xs leading-5 text-[var(--dim)]">排序</span>
        {([["rarity-desc", "稀有度高→低"], ["rarity-asc", "稀有度低→高"], ["default", "預設"]] as const).map(([mode, label]) => (
          <button key={mode} type="button" aria-label={`排序${label}`} aria-pressed={sortMode === mode} onClick={() => setSortMode(mode)} className={`min-h-9 rounded-full px-2.5 py-1.5 text-[13px] leading-5 ${sortMode === mode ? "bg-[var(--gold)] font-bold text-black" : "bg-[var(--surface2)] text-[var(--dim)]"}`}>
            {label}
          </button>
        ))}
      </div>
      </div>
      {/* Page-flow grid (min height keeps category switches steady):
          one scroll surface, cells never trap or eat the swipe. */}
      <div className="min-h-[368px] rounded-2xl bg-[var(--surface)]/40 p-2">
        <div className="grid grid-cols-4 content-start gap-2">
          {sortedEntries.map((e) => {
            const info = cellInfo(e);
            if (!info) return null;
            return (
              <button
                key={`${e.type}-${e.id}`}
                type="button"
                aria-label={`查看${info.name}${info.count > 1 ? `，數量${info.count}` : ""}${info.isNew ? "，新物品" : ""}`}
                onClick={() => openDetail(e)}
                className={`relative flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border-2 bg-[var(--surface)] px-1 py-1.5 text-center ${info.frame}`}
              >
                {/* 角標固定在格子角落、層級在圖案之上，圖案縮小留邊，
                    新標記與數量永遠完整顯示、不被遮不被裁。 */}
                {info.isNew && (
                  <span className="absolute left-1 top-1 z-20 rounded-full bg-rose-500 px-1.5 py-px text-[10px] font-black leading-4 text-white shadow">新</span>
                )}
                {info.count > 1 && (
                  <span className="absolute right-1 top-1 z-20 min-w-7 rounded-full border border-white/25 bg-black/75 px-1.5 py-px text-center text-[11px] font-black leading-4 text-white shadow tabular-nums">×{fmtInt(info.count)}</span>
                )}
                <span className="relative z-0 flex h-9 shrink-0 items-center justify-center text-[var(--gold)] [&>span]:!h-9 [&>span]:!w-9">{info.icon}</span>
                <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={info.name}>{info.name}</span>
                <span className="flex min-h-5 shrink-0 items-center justify-center">
                  {info.badge && (
                    <span className={`tag-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-4 ${info.badge === "跨境界" ? "bg-red-950/80 text-red-200" : info.badge === "運轉中" ? "bg-amber-950/80 text-amber-200" : "bg-emerald-900/70 text-emerald-200"}`}>{info.badge}</span>
                  )}
                </span>
              </button>
            );
          })}
          {Array.from({ length: emptyCells }, (_, i) => (
            <div key={`empty-${i}`} aria-hidden="true" className="flex h-[112px] items-center justify-center rounded-xl border border-dashed border-[var(--border)]/60 text-xs text-[var(--dim)]/60">
              空
            </div>
          ))}
        </div>
        {entries.length === 0 && (
          <p className="py-3 text-center text-sm leading-6 text-[var(--dim)]">此類物品空空如也。歷練、坊市、煉丹鍛造皆可獲得。</p>
        )}
      </div>

      {selected && (detailItem || detailEquip || detailTech || detailXinfa) && (
        <Modal
          title={detailItem?.name ?? detailEquip?.name ?? detailTech?.name ?? detailXinfa?.name ?? ""}
          onClose={() => setSelected(null)}
        >
          <div className="fixed-scroll max-h-[52dvh] pr-1">
            {detailItem && selected.type === "item" && (
              <div className="space-y-2 text-sm leading-6">
                <div className="flex items-center gap-3">
                  <ItemIcon id={detailItem.id} size={56} />
                  <span className={rarityOf(detailItem.price).text}>
                    {rarityOf(detailItem.price).label}・{ITEM_KIND_LABEL[detailItem.kind]}
                  </span>
                  <span className="ml-auto rounded-full bg-[var(--surface2)] px-2.5 py-0.5 font-bold tabular-nums">
                    持有 ×{detailCount}
                  </span>
                </div>
                <p>{detailItem.desc}</p>
                <p><b className="text-[var(--gold)]">用途：</b>{itemUseText(detailItem.id)}</p>
                <p className="text-[var(--dim)]"><b className="text-[var(--text)]">來源：</b>{itemSourceText(detailItem.id)}</p>
                <p className="text-[var(--dim)]">出售價：{fmtInt(detailItem.price)} 靈石／件</p>
                {detailCount <= 0 && <p className="text-red-300">已用完／售完。</p>}
                {detailItem.aptitudePill && (
                  <div className="space-y-2 rounded-xl bg-[var(--surface2)] p-3">
                    <p className="font-bold text-[var(--gold)]">洗髓上限（洗不到最好）</p>
                    {(["root", "physique"] as const).map((target) => {
                      const o = aptitudePreview(s, target, "pill");
                      return (
                        <p key={target}>
                          {target === "root" ? "靈根" : "體質"}：目前 <b>{o.currentName}</b>
                          {o.nextName ? <> → 成功升至 <b>{o.nextName}</b></> : null}
                          ；洗髓丹最高 <b>{o.capName}</b>；本世還可成功 <b className="tabular-nums">{o.remaining}</b> 次
                          {o.eligible
                            ? <>；成功率 <b className="tabular-nums">{o.successChance.toFixed(1)}%</b>、身死 <b className="tabular-nums">{o.deathChance.toFixed(1)}%</b>；失敗氣血-{o.failHpLossPct}%上限、修為折損{o.failCultLossPct}%、心魔+{o.failHeartDemon}</>
                            : <span className="text-amber-200">；{o.reason}</span>}
                        </p>
                      );
                    })}
                    <p className="text-[var(--dim)]">
                      天靈根以上、變異／混沌靈根與先天道體以上只能出生或稀有機緣；洗髓丹價格昂貴也買不到滿資質。改資質只限本世，轉世重骰。
                    </p>
                    {xisuiResult && (
                      <div className={`rounded-lg p-2.5 ${xisuiResult.success ? "bg-emerald-950/60 text-emerald-100" : "bg-red-950/50 text-red-100"}`} aria-live="polite">
                        <p>{xisuiResult.message}</p>
                        {xisuiResult.success && (
                          <p className="tabular-nums">
                            修煉 {fmt(xisuiResult.beforeCult)}/秒 → {fmt(derived(s).cultRate)}/秒；戰力 {fmtInt(xisuiResult.beforePower)} → {fmtInt(derived(s).power)}；突破成功率 {fmt(xisuiResult.beforeBreak)}% → {fmt(breakthroughChance(s))}%
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {detailEquip && (
              <div className="space-y-2 text-sm leading-6">
                <div className="flex items-center gap-3">
                  <EquipIcon slot={detailEquip.slot} grade={detailEquip.grade} size={56} name={detailEquip.name} variant={detailEquip.iconVariant} />
                  <span className="text-[var(--gold)]">{detailEquip.rarity}・{equipRealmLabel(detailEquip)}・{detailEquip.grade}・{SLOT_NAMES[detailEquip.slot]}{artifactKindLabel(detailEquip) ? `・${artifactKindLabel(detailEquip)}` : ""}{s.equipped[detailEquip.slot] === detailEquip.id ? "・已裝備" : ""}</span>
                  <span className="ml-auto rounded-full bg-[var(--surface2)] px-2.5 py-0.5 font-bold">持有 ×1</span>
                </div>
                <p>{detailEquip.desc || "歷練或鍛造所得的法器。"}</p>
                <p><b className="text-[var(--gold)]">效果：</b>攻擊 +{fmt(detailEquip.atk)}、氣血上限 +{fmt(detailEquip.hp)}{detailEquip.cultMul > 1 ? `、修煉速度 +${fmt((detailEquip.cultMul - 1) * 100)}%` : ""}{artifactKindLabel(detailEquip) === "普通攻擊類" ? `；普通攻擊類：普攻傷害 +${fmt((artifactBonusMul(detailEquip) - 1) * 100)}%，普攻另回靈力` : artifactKindLabel(detailEquip) === "技能傷害類" ? `；技能傷害類：技能傷害 +${fmt((artifactBonusMul(detailEquip) - 1) * 100)}%` : ""}{detailEquip.slot === "artifact" ? "；護身法寶可降低渡劫身死機率" : ""}</p>
                {equipRealmReq(detailEquip) > s.realmIdx ? (
                  <p className="rounded-xl bg-red-950/50 p-3 text-red-200">
                    ⚠ 跨境界裝備：需{equipRealmLabel(detailEquip)}，你目前{REALMS[s.realmIdx]?.name}期。
                    強行穿戴只發揮 {fmt(effectiveEquipStats(detailEquip, s.realmIdx).factor * 100)}% 威力
                    （實際攻+{fmt(effectiveEquipStats(detailEquip, s.realmIdx).atk)}、氣血+{fmt(effectiveEquipStats(detailEquip, s.realmIdx).hp)}），
                    反噬機率 {backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx, heartDemon: s.heartDemon, karma: s.karma, hpFrac: s.hp / Math.max(1, derived(s).maxHp) }).backlashChance}%：
                    扣氣血 {backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx }).hpLossPct}% 上限、心魔 +{backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx }).heartDemonGain}、負傷休養，
                    其中身死機率 {backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx, heartDemon: s.heartDemon, karma: s.karma, hpFrac: s.hp / Math.max(1, derived(s).maxHp) }).deathChance}%。判定由伺服器結算。
                  </p>
                ) : (
                  <p className="text-emerald-300">可正常穿戴，發揮全威力。</p>
                )}
                <p className="text-[var(--dim)]"><b className="text-[var(--text)]">來源：</b>{detailEquip.source || "歷練機緣"}</p>
                <p className="text-[var(--dim)]">出售價：{fmtInt(equipSellPrice(detailEquip, s.realmIdx))} 靈石{equipRealmReq(detailEquip) > s.realmIdx ? `（跨境界壓價，境界到了回升；還差 ${equipRealmReq(detailEquip) - s.realmIdx} 個大境界）` : ""}</p>
              </div>
            )}
            {detailTech && (
              <div className="space-y-2 text-sm leading-6">
                <div className="flex items-center gap-3">
                  <TechniqueIcon id={detailTech.id} size={56} />
                  <span className={rarityOf(detailTech.price).text}>{rarityOf(detailTech.price).label}・功法</span>
                  <span className="ml-auto rounded-full bg-[var(--surface2)] px-2.5 py-0.5 font-bold">
                    {s.skills.indexOf(detailTech.id) >= 0 ? `已配置第${["一", "二", "三", "四"][s.skills.indexOf(detailTech.id)]}式` : "未配置"}
                  </span>
                </div>
                <p>{detailTech.desc}</p>
                <p><b className="text-[var(--gold)]">效果：</b>{detailTech.element}系・基礎威力×{fmt(detailTech.power)}・目前威力×{fmt(effectivePower(detailTech, s.realmIdx))}{techniqueFalloff(s.realmIdx, detailTech.realmReq) < 1 ? `（低境界功法衰減至 ${Math.round(techniqueFalloff(s.realmIdx, detailTech.realmReq) * 100)}%）` : ""}・耗靈力 {detailTech.mp}{detailTech.cd > 0 ? `・冷卻 ${detailTech.cd} 回合` : "・無冷卻"}</p>
                <p className="text-[var(--dim)]"><b className="text-[var(--text)]">來源：</b>{manualSourceLabel(detailTech)}{detailTech.source === "common" ? "（藏經閣、坊市、出生傳承）" : detailTech.source === "fate" ? "（歷練奇遇參悟）" : "（宗門藏經閣傳授）"}</p>
              </div>
            )}
            {detailXinfa && (
              <div className="space-y-2 text-sm leading-6">
                <div className="flex items-center gap-3">
                  <XinfaIcon id={detailXinfa.id} size={56} />
                  <span className="text-[var(--gold)]">心法・{s.xinfa === detailXinfa.id ? "運轉中" : "已學（可免費切換）"}</span>
                  <span className="ml-auto rounded-full bg-[var(--surface2)] px-2.5 py-0.5 font-bold">{s.xinfa === detailXinfa.id ? "運轉中" : "已學"}</span>
                </div>
                <p>{detailXinfa.desc}</p>
                <p><b className="text-[var(--gold)]">效果：</b>修煉速度×{fmt(detailXinfa.cult)}、氣血×{fmt(detailXinfa.hp)}、攻擊×{fmt(detailXinfa.atk)}</p>
                <p className="text-[var(--dim)]"><b className="text-[var(--text)]">來源：</b>{manualSourceLabel(detailXinfa)}{detailXinfa.source === "common" ? "（藏經閣參悟）" : detailXinfa.source === "fate" ? "（歷練奇遇參悟）" : "（宗門藏經閣傳授）"}・已學心法可在背包免費切換運轉</p>
              </div>
            )}
          </div>

          {/* Actions update counts in place; closing returns to the
              same grid position (the page never scrolls). */}
          <div className="mt-3 flex min-h-12 flex-wrap items-center gap-2">
            {detailXinfa && selected.type === "xinfa" && (
              <button
                type="button"
                aria-label={s.xinfa === detailXinfa.id
                  ? `心法${detailXinfa.name}運轉中`
                  : `運轉心法${detailXinfa.name}（免費切換）`}
                disabled={s.xinfa === detailXinfa.id}
                className="min-h-12 flex-1 rounded-xl bg-emerald-600 px-3 py-2 font-bold leading-6 text-white disabled:opacity-40"
                onClick={() => {
                  ctx.update((st) => {
                    st.xinfa = detailXinfa.id;
                    pushLog(st, `改運心法《${detailXinfa.name}》。`);
                  }, true);
                  ctx.toast(`心法改為《${detailXinfa.name}》`);
                }}
              >
                {s.xinfa === detailXinfa.id ? "運轉中" : "運轉此心法（免費切換）"}
              </button>
            )}
            {detailItem && selected.type === "item" && detailItem.use && (
              <button
                type="button"
                aria-label={`服用${detailItem.name}`}
                disabled={detailCount <= 0}
                className="min-h-12 flex-1 rounded-xl bg-emerald-600 px-3 py-2 font-bold leading-6 text-white disabled:opacity-40"
                onClick={() => {
                  let msg: string | null = null;
                  ctx.update((st) => { msg = useItemOnState(st, detailItem.id); }, true);
                  if (msg) ctx.toast(msg);
                }}
              >
                服用（剩 {detailCount}）
              </button>
            )}
            {detailItem && selected.type === "item" && detailItem.aptitudePill && !xisuiTarget && (
              <>
                {(["root", "physique"] as const).map((target) => {
                  const o = aptitudePreview(s, target, "pill");
                  return (
                    <button
                      key={target}
                      type="button"
                      aria-label={target === "root" ? "服用洗髓丹改善靈根" : "服用洗髓丹改善體質"}
                      disabled={detailCount <= 0 || !o.eligible || xisuiBusy}
                      className="min-h-12 flex-1 rounded-xl bg-emerald-600 px-3 py-2 font-bold leading-6 text-white disabled:opacity-40"
                      onClick={() => setXisuiTarget(target)}
                    >
                      {target === "root" ? "洗靈根" : s.physique.name === "凡體" ? "覺醒體質" : "洗體質"}
                      {o.eligible ? `（${o.successChance.toFixed(1)}%）` : "（已達上限）"}
                    </button>
                  );
                })}
              </>
            )}
            {detailItem && selected.type === "item" && detailItem.aptitudePill && xisuiTarget && (() => {
              const o = aptitudePreview(s, xisuiTarget, "pill");
              return (
                <div className="w-full space-y-2 rounded-xl bg-red-950/50 p-3 text-sm leading-6 text-red-100">
                  <p>
                    ⚠ 二次確認：服用洗髓丹改善{xisuiTarget === "root" ? "靈根" : "體質"}，
                    {o.currentName} → {o.nextName}，成功率 <b className="tabular-nums">{o.successChance.toFixed(1)}%</b>、
                    身死 <b className="tabular-nums">{o.deathChance.toFixed(1)}%</b>；
                    失敗消耗丹藥、氣血-{o.failHpLossPct}%上限、修為折損{o.failCultLossPct}%、心魔+{o.failHeartDemon}、負傷休養。
                    本世還可成功 {o.remaining} 次，洗髓丹最高{o.capName}。判定由伺服器結算，只結算一次。
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={xisuiBusy || detailCount <= 0 || !o.eligible}
                      className="min-h-12 flex-1 rounded-xl bg-red-600 px-3 py-2 font-bold text-white disabled:opacity-40"
                      onClick={() => void useXisui(xisuiTarget)}
                    >
                      {xisuiBusy ? "洗髓結算中…" : "確認服用（消耗1枚）"}
                    </button>
                    <button
                      type="button"
                      disabled={xisuiBusy}
                      className="min-h-12 flex-1 rounded-xl bg-[var(--surface2)] px-3 py-2 font-bold text-[var(--text)] disabled:opacity-40"
                      onClick={() => setXisuiTarget(null)}
                    >
                      再想想
                    </button>
                  </div>
                </div>
              );
            })()}
            {detailItem && selected.type === "item" && (
              <>
                <div className="flex items-center gap-1" aria-label="出售數量">
                  <button type="button" aria-label="減少出售數量" disabled={sellQty <= 1} onClick={() => setSellQty(Math.max(1, sellQty - 1))} className="h-11 w-10 rounded-full bg-[var(--surface2)] text-lg font-bold disabled:opacity-40">−</button>
                  <span className="w-10 text-center font-bold tabular-nums" aria-live="polite">{Math.min(sellQty, Math.max(1, detailCount))}</span>
                  <button type="button" aria-label="增加出售數量" disabled={sellQty >= detailCount} onClick={() => setSellQty(Math.min(detailCount, sellQty + 1))} className="h-11 w-10 rounded-full bg-[var(--surface2)] text-lg font-bold disabled:opacity-40">＋</button>
                </div>
                <button
                  type="button"
                  aria-label={`賣出${detailItem.name}`}
                  disabled={detailCount <= 0}
                  className="min-h-12 flex-1 rounded-xl bg-[var(--surface2)] px-3 py-2 font-bold leading-6 disabled:opacity-40"
                  onClick={() => {
                    const qty = Math.min(sellQty, detailCount);
                    ctx.update((st) => {
                      st.items[detailItem.id] = (st.items[detailItem.id] ?? 0) - qty;
                      if (st.items[detailItem.id]! <= 0) delete st.items[detailItem.id];
                      st.stones += detailItem.price * qty;
                    }, true);
                    ctx.toast(`賣出${detailItem.name}×${qty}，得靈石 ${fmtInt(detailItem.price * qty)}`);
                    setSellQty(1);
                  }}
                >
                  賣 {fmtInt(detailItem.price * Math.min(sellQty, Math.max(1, detailCount)))} 靈石
                </button>
              </>
            )}
            {detailEquip && s.equipped[detailEquip.slot] !== detailEquip.id && !confirmForce && (
              <button
                type="button"
                aria-label={equipRealmReq(detailEquip) > s.realmIdx ? `強行穿戴${detailEquip.name}` : `裝備${detailEquip.name}`}
                disabled={equipBusy}
                className={`min-h-12 flex-1 rounded-xl px-3 py-2 font-bold leading-6 disabled:opacity-40 ${equipRealmReq(detailEquip) > s.realmIdx ? "bg-red-700 text-white" : "bg-[var(--accent)] text-[var(--on-accent)]"}`}
                onClick={() => {
                  if (equipRealmReq(detailEquip) > s.realmIdx) {
                    setConfirmForce(true);
                    return;
                  }
                  setEquipBusy(true);
                  void ctx.equipItem(detailEquip.id, detailEquip.slot, false)
                    .then((res) => ctx.toast(res.message))
                    .catch(() => ctx.toast("穿戴失敗，請稍後再試。"))
                    .finally(() => setEquipBusy(false));
                }}
              >
                {equipBusy ? "穿戴中……" : equipRealmReq(detailEquip) > s.realmIdx ? "⚠ 強行穿戴（有反噬風險）" : "裝備"}
              </button>
            )}
            {detailEquip && confirmForce && (
              <div className="w-full rounded-xl border border-red-800/70 bg-red-950/40 p-3">
                <p className="text-sm font-bold leading-6 text-red-200">
                  二次確認：強行穿戴{detailEquip.name}（{equipRealmLabel(detailEquip)}）？
                  反噬 {backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx, heartDemon: s.heartDemon, karma: s.karma, hpFrac: s.hp / Math.max(1, derived(s).maxHp) }).backlashChance}%、
                  身死 {backlashRisk({ realmReq: equipRealmReq(detailEquip), realmIdx: s.realmIdx, heartDemon: s.heartDemon, karma: s.karma, hpFrac: s.hp / Math.max(1, derived(s).maxHp) }).deathChance}%，
                  只發揮 {fmt(effectiveEquipStats(detailEquip, s.realmIdx).factor * 100)}% 威力。
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    aria-label="確定強行穿戴"
                    disabled={equipBusy}
                    className="min-h-12 flex-1 rounded-xl bg-red-700 px-3 py-2 font-bold text-white disabled:opacity-40"
                    onClick={() => {
                      setEquipBusy(true);
                      void ctx.equipItem(detailEquip.id, detailEquip.slot, true)
                        .then((res) => {
                          ctx.toast(res.message);
                          setConfirmForce(false);
                          if (res.outcome === "died") setSelected(null);
                        })
                        .catch(() => ctx.toast("穿戴失敗，請稍後再試。"))
                        .finally(() => setEquipBusy(false));
                    }}
                  >
                    {equipBusy ? "判定中……" : "確定強穿，承擔反噬"}
                  </button>
                  <button
                    type="button"
                    aria-label="取消強行穿戴"
                    className="min-h-12 rounded-xl bg-[var(--surface2)] px-4 py-2 font-bold"
                    onClick={() => setConfirmForce(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
            {detailEquip && s.equipped[detailEquip.slot] === detailEquip.id && (
              <button
                type="button"
                aria-label={`卸下${detailEquip.name}`}
                disabled={equipBusy}
                className="min-h-12 flex-1 rounded-xl bg-[var(--surface2)] px-3 py-2 font-bold leading-6 disabled:opacity-40"
                onClick={() => {
                  setEquipBusy(true);
                  void ctx.equipItem(null, detailEquip.slot, false)
                    .then((res) => ctx.toast(res.message))
                    .catch(() => ctx.toast("卸下失敗，請稍後再試。"))
                    .finally(() => setEquipBusy(false));
                }}
              >
                卸下
              </button>
            )}
            {detailEquip && (
              <button
                type="button"
                aria-label={`賣出${detailEquip.name}`}
                className="min-h-12 flex-1 rounded-xl bg-[var(--surface2)] px-3 py-2 font-bold leading-6"
                onClick={() => {
                  const price = equipSellPrice(detailEquip, s.realmIdx);
                  ctx.update((st) => {
                    st.equipment = st.equipment.filter((e) => e.id !== detailEquip.id);
                    if (st.equipped[detailEquip.slot] === detailEquip.id) st.equipped[detailEquip.slot] = null;
                    st.stones += price;
                    st.power = derived(st).power;
                  }, true);
                  ctx.toast(`賣出${detailEquip.name}，得靈石 ${fmtInt(price)}`);
                  setSelected(null);
                }}
              >
                賣 {fmtInt(equipSellPrice(detailEquip, s.realmIdx))} 靈石
              </button>
            )}
            {detailTech && (
              <button
                type="button"
                aria-label="至修煉頁配置功法"
                className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)]"
                onClick={() => { setSelected(null); ctx.goTab("修"); }}
              >
                至修煉頁配置技能欄
              </button>
            )}
            <button
              type="button"
              aria-label="關閉詳情"
              className="min-h-12 rounded-xl bg-black/30 px-4 py-2 font-bold leading-6 text-[var(--dim)]"
              onClick={() => setSelected(null)}
            >
              關閉
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ================= 宗 (sect tab) =================

const FACILITY_ICONS: Record<string, typeof BookOpen> = {
  library: BookOpen, alchemy: FlaskConical, smithy: Hammer, garden: Leaf,
  arena: Dumbbell, disciples: Users, tasks: ScrollText, secret: Sparkles,
  market: Store, palace: Crown,
};

function cooldownLeft(s: SaveState, key: string): number {
  return Math.max(0, Math.ceil(((s.cooldowns[key] ?? 0) - Date.now()) / 1000));
}
function cdText(sec: number): string {
  if (sec <= 0) return "";
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.ceil(sec / 60)} 分鐘`;
  return `${(sec / 3600).toFixed(1)} 小時`;
}


/** 宗門聲望里程碑：聲望跨門檻得稱號與被動好處（機緣、收徒大典
 *  來投、弟子供奉），不需領取。顯示目前稱號、下一階還差多少。 */
function ReputationMilestones({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const st = reputationStatus(s.reputation);
  return (
    <div className="mt-2 rounded-xl bg-[var(--surface)] px-3 py-2.5 text-sm leading-6">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-display font-bold text-[var(--gold)]">聲望里程碑</span>
        <span className="tag-nowrap tabular-nums text-[var(--dim)]">聲望 {fmtInt(st.rep)}</span>
        <span className="tag-nowrap font-bold text-emerald-300">
          {st.current ? `稱號「${st.current.title}」` : "尚無稱號"}
        </span>
        {st.next ? (
          <span className="tag-nowrap tabular-nums text-[var(--dim)]">
            距「{st.next.title}」還差 {fmtInt(st.next.rep - st.rep)}
          </span>
        ) : (
          <span className="tag-nowrap text-[var(--dim)]">已達最高稱號</span>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {REPUTATION_MILESTONES.map((m) => {
          const done = st.rep >= m.rep;
          return (
            <span
              key={m.rep}
              className={`rounded-full border px-2 py-0.5 text-xs leading-5 ${done ? "border-amber-400/60 bg-amber-950/50 text-amber-200" : "border-[var(--border)] text-[var(--dim)]"}`}
              title={`${m.title}：聲望 ${m.rep}・${m.perk}`}
            >
              <span className="phrase">{done ? "✓ " : ""}{m.title}</span>
              <span className="phrase tabular-nums"> {m.rep}</span>
            </span>
          );
        })}
      </div>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        目前好處：機緣+{st.tier}%
        {st.fairBonus > 0 && <span className="phrase">・收徒大典+{st.fairBonus}人</span>}
        {st.tributeMul > 1 && <span className="phrase">・弟子供奉+{Math.round((st.tributeMul - 1) * 100)}%</span>}
        。{st.next ? `下一階「${st.next.title}」：${st.next.perk}。` : ""}
        行善、救人、宗門任務與弟子突破都能漲聲望。
      </p>
    </div>
  );
}

export function SectTab({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const sect = s.sectId ? SECTS[s.sectId] : undefined;
  const isRoyal = s.birthplace === "royal";
  // The reserved tab slot shows only the market (and palace for royalty)
  // until a sect opportunity triggers — an invitation letter, founding
  // readiness, or actual membership reveals the sect content. There is
  // no seek/join entry to hunt for.
  const offerQuery = useQuery({
    queryKey: ["sect-offer"],
    queryFn: () => api.getSectOffer({}),
    enabled: !sect,
    refetchInterval: 30000,
    staleTime: 15000,
  });
  const offer = !sect ? offerQuery.data?.offer ?? null : null;
  const canFound = foundingReady(s);
  const facilities: string[] = [...new Set(sect
    ? [...sect.facilities, ...(sect.secretName ? ["secret"] : []), "market", ...(isRoyal ? ["palace"] : [])]
    : isRoyal
      ? ["palace", "market"]
      : ["market"])];
  const [selected, setSelected] = useState<string>(
    sect ? facilities.find((f) => isFacilityUnlocked(s, f)) ?? "market" : "market",
  );
  const [confirmLeave, setConfirmLeave] = useState(false);
  // 宗門上方詳情預設收合：每次進頁/重登都收起，不存設定，
  // 只留一行預覽，玩家按「展開」才在框內捲動看完整說明。
  const [sectInfoOpen, setSectInfoOpen] = useState(false);
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const active = facilities.includes(selected) ? selected : (facilities[0] ?? "market");
  useEffect(() => {
    setBgmScene(active === "market" ? "market" : "sect");
  }, [active]);

  return (
    <div className="pb-4">
      <div className="relative overflow-hidden rounded-b-3xl">
        <img src={sectImg} alt="雲端宗門建築群" className="h-36 w-full object-cover object-[50%_35%]" />
        <div className="absolute inset-0 bg-gradient-to-t from-[var(--bg)] via-transparent to-black/25" />
        <div className="absolute bottom-2 left-4 right-4 flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="name-ellipsis font-display text-2xl font-black leading-8 text-white drop-shadow" title={sect ? s.sectName : undefined}>
              {sect ? s.sectName : offer ? "長老傳音" : canFound ? "開宗立派" : isRoyal ? "帝國皇宮" : "江湖坊市"}
            </div>
            <div className="text-sm leading-6 text-emerald-100/90">
              {sect ? `${sect.style}・${s.sectRank}` : offer ? `${offer.sectName}邀請信已至` : canFound ? "條件已足，可立一宗" : isRoyal ? "皇族子弟・內廷行走" : "無門無派・市井修行"}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-x-1 rounded-2xl bg-black/45 px-3 py-1 text-xs leading-5 text-amber-100 sm:text-sm">{sect && <span className="phrase tabular-nums">貢獻 {fmtInt(s.contribution)}</span>}<span className="phrase tabular-nums">聲望 {fmtInt(s.reputation ?? 0)}</span></div>
        </div>
      </div>

      <div className="px-4">
        {sect && (
          <div className="mt-2 flex min-h-14 items-center gap-2 rounded-xl bg-[var(--surface)] px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 text-sm leading-6">
                <span className="phrase font-display font-bold text-[var(--gold)]">{s.sectName}</span>
                <span className="phrase font-medium">{s.sectRank}</span>
                {s.sectId !== "founded" && (
                  <span className="phrase tabular-nums text-[var(--dim)]">貢獻 {fmtInt(s.contribution)}</span>
                )}
                <span className="phrase tabular-nums text-[var(--dim)]">
                  聲望 {fmtInt(s.reputation ?? 0)}
                  {reputationStatus(s.reputation).current ? `・${reputationStatus(s.reputation).current!.title}` : ""}
                </span>
              </div>
              <p className="name-ellipsis text-xs leading-5 text-[var(--dim)]" title={`${sect.trait}・修煉×${fmt(sect.cult)}${sect.tax > 0 ? `・歷練上繳 ${Math.round(sect.tax * 100)}%` : "・歷練不抽成"}`}>
                <span className="phrase">{sect.trait}</span>
                <span className="phrase tabular-nums">・修煉×{fmt(sect.cult)}</span>
                <span className="phrase tabular-nums">{sect.tax > 0 ? `・歷練上繳 ${Math.round(sect.tax * 100)}%` : "・歷練不抽成"}</span>
              </p>
            </div>
            <button
              type="button"
              aria-expanded={sectInfoOpen}
              aria-controls="sect-info-detail"
              aria-label={sectInfoOpen ? "收合宗門詳情" : "展開宗門詳情"}
              onClick={() => setSectInfoOpen((v) => !v)}
              className="flex min-h-11 min-w-[84px] shrink-0 items-center justify-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3 text-sm font-bold leading-6 text-[var(--accent)] active:scale-[0.98]"
            >
              {sectInfoOpen ? "收合" : "展開"}
              <ChevronDown size={16} className={sectInfoOpen ? "rotate-180 transition-transform" : "transition-transform"} />
            </button>
          </div>
        )}
        {!sect && !offer && !canFound && (() => {
          const until = offerQuery.data?.declineCooldownUntil ?? 0;
          const offset = (offerQuery.data?.serverNow ?? 0) - offerQuery.dataUpdatedAt;
          const left = until > 0 ? Math.ceil((until - (Date.now() + offset)) / 1000) : 0;
          return (
            <p className="mt-2 flex min-h-12 items-center text-sm leading-6 text-[var(--dim)]">
              {left > 0
                ? `婉拒冷卻中（各宗門共用）：約 ${cdText(left)} 後機緣才可能再至，散修聯盟保底不受影響。先逛坊市修行。`
                : isRoyal ? "宗門機緣未至，先逛坊市、皇宮。" : "宗門機緣未至，先逛坊市修行。"}
            </p>
          );
        })()}
        {!sect && offer && (
          <>
            <SectionTitle>邀請信・{offer.kind}</SectionTitle>
            <SectInvitation ctx={ctx} offer={offer} />
          </>
        )}
        {!sect && (
          <>
            <SectionTitle>開宗立派・條件</SectionTitle>
            <FoundSectPanel ctx={ctx} />
          </>
        )}
        {sect && sectInfoOpen && (
          <div id="sect-info-detail" className="fixed-scroll scroll-fade mt-2 max-h-[52dvh] rounded-xl border border-[var(--border)] bg-black/20 px-2 pb-2">
            <p className="mt-2 px-1 text-sm leading-6 text-[var(--dim)]">
              {sect.desc}門規提醒：歷練收益上繳宗門{sect.tax > 0 ? `${Math.round(sect.tax * 100)}%` : "不抽成"}換取貢獻，調息時間較散修長；做宗門任務、論道皆可累積貢獻，宗門有的設施內外門弟子皆可直接使用；貢獻用於晉升、本宗限定功法與藏經閣折扣。
            </p>
          <p className="mt-2 flex min-h-10 items-center gap-2 rounded-xl bg-[var(--surface)] px-3 py-2 text-sm leading-6 text-[var(--dim)]">
            <span className="tag-nowrap font-bold text-emerald-300">✓ 已入宗</span>
            <span className="min-w-0">你已是「{s.sectName}」{s.sectRank}，開宗立派需先離開現有宗門。</span>
          </p>
        {sect && s.sectId !== "founded" && (() => {
          const contrib = Math.floor(s.contribution);
          const rank = sectRankFor(contrib);
          const next = rank === "外門弟子"
            ? { name: "內門弟子", need: 500, perk: "可學本宗限定功法心法" }
            : rank === "內門弟子"
              ? { name: "核心弟子", need: 1500, perk: "可學鎮派絕學" }
              : null;
          const prevNeed = rank === "核心弟子" ? 1500 : rank === "內門弟子" ? 500 : 0;
          const pct = next
            ? Math.min(100, Math.max(0, ((contrib - prevNeed) / (next.need - prevNeed)) * 100))
            : 100;
          return (
            <div className="mt-2 rounded-xl bg-[var(--surface)] px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-2 text-sm leading-6">
                <span className="tag-nowrap font-bold text-[var(--gold)]">{rank}</span>
                <span className="tag-nowrap tabular-nums text-[var(--dim)]">貢獻 {fmtInt(contrib)}</span>
                {next ? (
                  <span className="min-w-0 text-[var(--dim)]">
                    距<span className="phrase font-bold text-[var(--text)]">{next.name}</span>還差
                    <span className="phrase tabular-nums font-bold text-[var(--text)]">{fmtInt(next.need - contrib)}</span>
                    貢獻（{next.perk}）
                  </span>
                ) : (
                  <span className="text-[var(--dim)]">已達最高階，鎮派絕學也可學了。</span>
                )}
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-black/40" role="progressbar" aria-label={next ? `晉升${next.name}進度` : "晉升進度"} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full rounded-full bg-gradient-to-r from-teal-500 to-amber-400" style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-1 text-xs leading-5 text-[var(--dim)]">宗門原有設施內外門皆可直接使用，不必等晉升。貢獻 500 晉升內門（學本宗限定功法心法）、1500 晉升核心（學鎮派絕學）；任務堂、弟子堂互動、論道與歷練上繳都能累積。貢獻 200 以上藏經閣八五折。</p>
            </div>
          );
        })()}

        {sect && (() => {
          const pool = sectFacilityPool(sect);
          const nameOf = (f: string) => f === "secret" && sect.secretName ? sect.secretName : FACILITIES[f]?.name ?? f;
          const allFacilities = ["library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret"];
          const missing = allFacilities.filter((f) => !pool.includes(f));
          return (
            <div className="mt-2 rounded-xl bg-[var(--surface)] px-3 py-2.5 text-sm leading-6">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-display font-bold text-[var(--gold)]">{sect.trait}</span>
                <span className="text-xs text-[var(--dim)]">修煉×{fmt(sect.cult)}{sect.tax > 0 ? `・歷練上繳 ${Math.round(sect.tax * 100)}%` : "・歷練不抽成"}</span>
              </div>
              <p className="text-[var(--dim)]">{sect.traitDesc}</p>
              <p className="text-[var(--dim)]"><span className="font-bold text-amber-200">代價：</span>{sect.tradeoff}</p>
              {sect.id === "founded" ? (
                <p className="mt-1 text-[var(--dim)]">
                  <span className="phrase font-bold text-[var(--text)]">已興建 {pool.filter((f) => isFacilityUnlocked(s, f)).length}/{pool.length} 座</span>
                  ：{pool.filter((f) => isFacilityUnlocked(s, f)).map(nameOf).join("、") || "尚無"}。
                  {pool.some((f) => !isFacilityUnlocked(s, f)) && <>未興建的點下方設施，由你這位宗主花靈石興建。</>}
                </p>
              ) : (
                <>
                  <p className="mt-1 text-[var(--dim)]">
                    <span className="font-bold text-[var(--text)]">本宗原有設施</span>（宗門自己的，內外門弟子皆可直接使用，不必花靈石開啟）：
                    {pool.map(nameOf).join("、") || "無"}。
                  </p>
                  {missing.length > 0 && (
                    <p className="text-[var(--dim)]">本宗沒有：{missing.map((f) => FACILITIES[f]?.name ?? f).join("、")}——弟子無權出資增建，想用靠坊市買成品或改投他宗。</p>
                  )}
                </>
              )}
            </div>
          );
        })()}

            <ReputationMilestones ctx={ctx} />
          </div>
        )}
        {!sect && <ReputationMilestones ctx={ctx} />}

        <div className="mt-3 grid grid-cols-4 gap-2">
          {facilities.map((f) => {
            const Icon = FACILITY_ICONS[f] ?? Sparkles;
            const name = f === "secret" && sect?.secretName ? sect.secretName : FACILITIES[f]?.name ?? f;
            const locked = !!sect && !isFacilityUnlocked(s, f);
            const isSpecialty = !!sect && sect.id !== "founded" && sect.specialty === f;
            const lockLabel = !locked || !sect ? ""
              : `未興建 ${fmtInt(FACILITY_UNLOCK_COST[f] ?? 0)} 靈石`;
            return (
              <button
                key={f}
                type="button"
                aria-label={locked ? `設施${name}尚未開放，${lockLabel}` : `設施${name}${isSpecialty ? "，本宗專長" : ""}`}
                onClick={() => setSelected(f)}
                className={`flex min-h-[76px] flex-col items-center justify-center gap-1 rounded-2xl border px-1 py-2 ${active === f ? "border-[var(--accent)] bg-teal-900/50 text-teal-100" : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"} ${locked ? "opacity-60 grayscale" : ""}`}
              >
                {locked ? <Lock size={24} /> : <Icon size={24} />}
                <span className="w-full break-words text-center text-xs font-medium leading-4 line-clamp-2" title={name}>{name}</span>
                {locked ? (
                  <span className="phrase text-center text-[11px] leading-4 text-amber-200">{lockLabel}</span>
                ) : isSpecialty ? (
                  <span className="phrase text-center text-[11px] font-bold leading-4 text-[var(--gold)]">★ 本宗專長</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="mt-3 flex min-h-[560px] flex-col rounded-2xl bg-[var(--surface)] p-3">
          <h3 className="flex min-h-7 shrink-0 items-center break-words font-display text-base font-bold leading-6 text-[var(--gold)]">
            {active === "secret" && sect?.secretName ? sect.secretName : FACILITIES[active]?.name}
          </h3>
          <p className="mb-2 shrink-0 break-words text-sm leading-6 text-[var(--dim)]">
            {active === "secret" ? sect?.secretDesc : FACILITIES[active]?.desc}
          </p>
          <div className="min-h-0 flex-1">
            {sect && !isFacilityUnlocked(s, active) ? (
              <LockedFacilityPanel
                ctx={ctx}
                facility={active}
                name={active === "secret" && sect.secretName ? sect.secretName : FACILITIES[active]?.name ?? active}
              />
            ) : (
              <FacilityPanel ctx={ctx} facility={active} />
            )}
          </div>
        </div>

        {sect && s.sectId === "founded" && (
          <>
            <SectionTitle>宗門經營</SectionTitle>
            <FoundedManagement ctx={ctx} />
          </>
        )}

        {sect && (
          <div className="mt-6 text-center">
            {!confirmLeave ? (
              <button type="button" aria-label="離開宗門" onClick={() => setConfirmLeave(true)} className="text-xs text-[var(--dim)] underline">
                {s.sectId === "founded" ? `解散${s.sectName}` : `離開${sect.name}（請辭下山）`}
              </button>
            ) : (
              <div className="rounded-xl border border-amber-900/60 bg-amber-950/30 p-3">
                <p className="text-sm text-amber-100">{s.sectId === "founded" ? `確定解散${s.sectName}？弟子、宗門等級與秘境將一併消散，境界與隨身之物保留。` : `確定離開${sect.name}？宗門設施、秘境與未用貢獻將留在山門，境界與隨身之物保留，之後可再拜入他宗。`}</p>
                <div className="mt-2 flex justify-center gap-2">
                  <button
                    type="button" aria-label="確認離開宗門"
                    className="rounded-full bg-amber-700 px-4 py-2 text-sm font-bold text-white"
                    onClick={() => {
                      ctx.update((st) => {
                        st.sectId = null;
                        st.sectName = st.birthplace === "royal" ? "帝國皇族" : "散修";
                        st.sectRank = st.birthplace === "royal" ? "皇族子弟" : "散修";
                        st.contribution = 0;
                        st.secretUntil = 0;
                        st.sectDisciples = 0;
                        st.ownDisciples = [];
                        st.sectLevel = 0;
                        st.sectFacilities = null;
                        pushLog(st, `請辭下山，離開${s.sectName}，重為散修。`);
                      }, true);
                      setConfirmLeave(false);
                      ctx.toast("已離開宗門，江湖路遠，保重。");
                    }}
                  >
                    {s.sectId === "founded" ? "確認解散" : "確認離開"}
                  </button>
                  <button type="button" aria-label="取消離開" onClick={() => setConfirmLeave(false)} className="rounded-full bg-[var(--surface2)] px-4 py-2 text-sm">留下</button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function SectInvitation({ ctx, offer }: {
  ctx: GameCtx;
  offer: { sectId: string; sectName: string; kind: string; expiresAt: number };
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState("");
  const accept = async () => {
    setBusy("join");
    try {
      await ctx.saveNow();
      const res = await api.joinSect({ opId: uid() });
      if (!res.ok) {
        ctx.toast(res.error ?? "拜入失敗。");
        await queryClient.invalidateQueries({ queryKey: ["sect-offer"] });
        return;
      }
      await ctx.refreshFromServer(true);
      await queryClient.invalidateQueries({ queryKey: ["sect-offer"] });
      playSfx("ceremony");
      ctx.toast(`已拜入${res.sectName ?? "宗門"}，自外門弟子做起！本宗原有設施內外門皆可直接使用！`);
    } catch {
      ctx.toast("拜入失敗，請稍後再試。");
    } finally {
      setBusy("");
    }
  };
  const decline = async () => {
    setBusy("decline");
    try {
      const res = await api.declineSectOffer({ opId: uid() });
      ctx.toast(res.ok
        ? "已婉拒邀請信。各宗門共用 30 分鐘冷卻，之後機緣或再至；散修聯盟保底不受影響。"
        : (res.error ?? "婉拒失敗。"));
      await queryClient.invalidateQueries({ queryKey: ["sect-offer"] });
    } catch {
      ctx.toast("婉拒失敗，請稍後再試。");
    } finally {
      setBusy("");
    }
  };
  const left = Math.max(0, Math.ceil((offer.expiresAt - Date.now()) / 1000));
  const offerSect = SECTS[offer.sectId];
  const offerPool = offerSect ? sectFacilityPool(offerSect) : [];
  const offerNameOf = (f: string) => f === "secret" && offerSect?.secretName ? offerSect.secretName : FACILITIES[f]?.name ?? f;
  const offerMissing = ["library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret"]
    .filter((f) => !offerPool.includes(f));
  return (
    <div className="rounded-2xl border border-amber-700/50 bg-amber-950/25 p-3">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <span className="min-w-0 break-words font-display font-bold leading-6 text-[var(--gold)]">✉ {offer.sectName}邀請信</span>
        <span className="shrink-0 whitespace-nowrap text-xs leading-5 text-[var(--dim)]">剩 {cdText(left)} 過期</span>
      </div>
      <div className="fixed-scroll scroll-fade max-h-44 space-y-1 pr-1 text-sm leading-6 text-[var(--dim)]">
        <p>
          {offer.kind === "收徒大典"
            ? `收徒大典之上，${offer.sectName}長老看中你的資質，親筆邀請你拜入山門。`
            : offer.kind === "散修聯盟引薦"
              ? "散修聯盟執事聽聞你的事蹟，願引薦你入盟互助，來去自由。"
              : `${offer.sectName}長老聽聞你的事蹟，傳音相邀：機緣已至，入門不收靈石，靠的是緣分與表現。`}
        </p>
        {offerSect && (
          <>
            <p><span className="font-bold text-[var(--gold)]">{offerSect.trait}</span>：{offerSect.traitDesc}</p>
            <p><span className="font-bold text-amber-200">代價：</span>{offerSect.tradeoff}修煉×{fmt(offerSect.cult)}，歷練上繳 {Math.round(offerSect.tax * 100)}%。</p>
            <p>
              本宗原有設施（宗門自己的，內外門弟子皆可直接使用，不必花靈石開啟）：
              {offerPool.map(offerNameOf).join("、") || "無"}。
              {offerMissing.length > 0 && <>本宗沒有 {offerMissing.map((f) => FACILITIES[f]?.name ?? f).join("、")}，也不能出資增建。</>}
            </p>
          </>
        )}
        <p>接受：外門弟子起，貢獻 +20。婉拒：各宗門共用 30 分鐘冷卻（防刷邀請挑宗門），冷卻後機緣才可能再至；散修聯盟保底引薦不受冷卻卡死。</p>
      </div>
      <div className="grid grid-cols-2 gap-2 pt-2">
        <button type="button" aria-label={`接受${offer.sectName}邀請信拜入`} disabled={busy !== ""} onClick={() => void accept()} className="min-h-11 rounded-xl bg-[var(--accent)] px-2 py-2 font-bold leading-snug text-[var(--on-accent)] disabled:opacity-40">
          {busy === "join" ? "拜入中…" : "接受邀請・拜入"}
        </button>
        <button type="button" aria-label="婉拒邀請信" disabled={busy !== ""} onClick={() => void decline()} className="min-h-11 rounded-xl bg-[var(--surface2)] px-2 py-2 font-bold leading-snug disabled:opacity-40">
          {busy === "decline" ? "婉拒中…" : "婉拒邀請"}
        </button>
      </div>
    </div>
  );
}

function LockedFacilityPanel({ ctx, facility, name }: {
  ctx: GameCtx; facility: string; name: string;
}) {
  const s = ctx.state;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const cost = FACILITY_UNLOCK_COST[facility] ?? 0;
  const afford = s.stones >= cost;
  const unlock = async () => {
    setBusy(true);
    try {
      await ctx.saveNow();
      const res = await api.unlockFacility({ opId: uid(), facility });
      if (!res.ok) {
        ctx.toast(res.error ?? "興建設施失敗。");
        setConfirming(false);
        return;
      }
      await ctx.refreshFromServer(true);
      playSfx("ceremony");
      ctx.toast(`「${res.facilityName ?? name}」已興建，花費 ${fmtInt(res.cost)} 靈石！`);
    } catch {
      ctx.toast("興建設施失敗，請稍後再試。");
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-64 flex-col items-center justify-center gap-3 px-2 py-6 text-center">
      <Lock size={40} className="text-amber-200" />
      <p className="min-h-12 text-sm leading-6 text-[var(--dim)]">
        「{name}」尚未興建。自建宗門沒有祖產，你是宗主，
        設施由你斥資興建；興建後永久可用、重登保留。
        靈石靠歷練、坊市賣物與弟子供奉攢。
      </p>
      <p className="text-sm leading-6">
        興建需靈石 <b className="tabular-nums text-[var(--gold)]">{fmtInt(cost)}</b>
        （目前 <span className="tabular-nums">{fmtInt(s.stones)}</span>
        {afford ? `，興建後剩 ${fmtInt(s.stones - cost)}` : `，還差 ${fmtInt(cost - s.stones)}`}）
      </p>
      {confirming ? (
        <div className="grid w-full max-w-sm grid-cols-2 gap-2">
          <button type="button" aria-label="取消興建設施" disabled={busy} onClick={() => setConfirming(false)} className="min-h-11 rounded-xl bg-black/30 px-3 py-2 font-bold leading-6 text-[var(--dim)] disabled:opacity-40">
            再想想
          </button>
          <button type="button" aria-label={`確認興建${name}`} disabled={busy || !afford} onClick={() => void unlock()} className="min-h-11 rounded-xl bg-gradient-to-br from-amber-500 to-yellow-700 px-3 py-2 font-display font-black leading-6 text-white disabled:opacity-40">
            {busy ? "興建中…" : `確認興建（${fmtInt(cost)} 靈石）`}
          </button>
        </div>
      ) : (
        <button
          type="button"
          aria-label={`興建${name}`}
          disabled={!afford}
          onClick={() => setConfirming(true)}
          className="min-h-12 rounded-xl bg-gradient-to-br from-amber-500 to-yellow-700 px-5 py-2 font-display font-black leading-6 text-white disabled:opacity-40"
        >
          {afford ? `花 ${fmtInt(cost)} 靈石興建${name}` : `靈石不足，還差 ${fmtInt(cost - s.stones)}`}
        </button>
      )}
    </div>
  );
}

function FoundSectPanel({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // 四擇三隨時可查：境界／聲望／靈石儲備／弟子意願任三項達成
  // 即可開宗，沒有暗藏的第四必備；每項顯示目前值、門檻、還差
  // 多少與未達成的影響。弟子意願 = 聲望÷10 + 擊殺÷8 取整
  // （與伺服器判定同一公式，見 game.ts FOUNDING）。
  const st = foundingStatus(s);
  const { followers } = st;
  const rows: { label: string; value: string; lack: string; ok: boolean; pct: number }[] = [
    {
      label: "境界",
      value: `${realmLabel(s)} / 金丹期`,
      lack: st.items.realm
        ? "已達成"
        : `還差 ${FOUNDING.realmIdx - s.realmIdx} 個大境界；未達也可由其他三項補足開宗`,
      ok: st.items.realm,
      pct: Math.min(100, (s.realmIdx / FOUNDING.realmIdx) * 100),
    },
    {
      label: "聲望",
      value: `${fmtInt(s.reputation ?? 0)} / ${FOUNDING.reputation}`,
      lack: st.items.reputation
        ? "已達成"
        : `還差 ${fmtInt(FOUNDING.reputation - (s.reputation ?? 0))}（任務、事件、歷練揚名、切磋下棋皆可漲）；未達也可開宗，只是慕名來投較慢`,
      ok: st.items.reputation,
      pct: Math.min(100, ((s.reputation ?? 0) / FOUNDING.reputation) * 100),
    },
    {
      label: "靈石儲備",
      value: `${fmtInt(s.stones)} / ${fmtInt(FOUNDING.stonesReserve)}`,
      lack: st.items.stones
        ? `已達成（開宗耗 ${fmtInt(FOUNDING.cost)}）`
        : `還差 ${fmtInt(FOUNDING.stonesReserve - s.stones)}；未達也可開宗，耗費不足 ${fmtInt(FOUNDING.cost)} 的部分由追隨者出資補足`,
      ok: st.items.stones,
      pct: Math.min(100, (s.stones / FOUNDING.stonesReserve) * 100),
    },
    {
      label: "弟子意願",
      value: `${followers} / ${FOUNDING.followers} 人`,
      lack: st.items.followers
        ? "已達成"
        : `還差 ${FOUNDING.followers - followers} 人（聲望÷10＋擊殺 ${fmtInt(s.stats.kills)}÷8）；未達也可開宗，只是初始弟子較少`,
      ok: st.items.followers,
      pct: Math.min(100, (followers / FOUNDING.followers) * 100),
    },
  ];
  const allOk = st.ready;
  const ready = allOk && name.trim().length >= 2;
  const found = async () => {
    setBusy(true);
    try {
      await ctx.saveNow();
      const res = await api.foundSect({ opId: uid(), name: name.trim() });
      if (!res.ok) {
        ctx.toast(res.error ?? "開宗失敗。");
        setConfirming(false);
        return;
      }
      await ctx.refreshFromServer(true);
      playSfx("ceremony");
      ctx.toast(`「${res.sectName}」開宗立派，自此你為一宗之主！已有任務堂、弟子堂，其餘設施由你花靈石興建。`);
    } catch {
      ctx.toast("開宗失敗，請稍後再試。");
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-2xl bg-[var(--surface)] p-3">
      <p className="text-sm leading-6 text-[var(--dim)]">
        {allOk
          ? `四擇三已達成 ${st.metCount}/4，可取名開宗；開宗後可招募弟子、升級山門、收取供奉。`
          : `境界／聲望／靈石儲備／弟子意願四擇三，目前達成 ${st.metCount}/4，還差 ${FOUNDING.needOfFour - st.metCount} 項；不必等機緣觸發，也沒有暗藏的第四必備。`}
      </p>
      <div className="grid grid-cols-2 gap-2 py-2">
        {rows.map((r) => (
          <div key={r.label} className="min-h-[76px] rounded-xl bg-[var(--surface2)] px-3 py-2">
            <div className="flex items-center justify-between gap-1 text-xs leading-5 text-[var(--dim)]">
              <span className="tag-nowrap">{r.label}</span>
              {r.ok
                ? <span className="tag-nowrap font-black text-emerald-300">✓ 達成</span>
                : <span className="tag-nowrap font-bold text-amber-200">未達成</span>}
            </div>
            <div className={`phrase text-sm font-bold leading-5 tabular-nums ${r.ok ? "text-emerald-300" : "text-[var(--text)]"}`}>{r.value}</div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/40" aria-hidden="true">
              <div
                className={`h-full rounded-full ${r.ok ? "bg-emerald-400" : "bg-amber-400/80"}`}
                style={{ width: `${Math.max(0, Math.min(100, r.pct))}%` }}
              />
            </div>
            <div className="mt-1 break-words text-[11px] leading-4 text-[var(--dim)]">{r.lack}</div>
          </div>
        ))}
      </div>
      {allOk ? (
        confirming ? (
          <div className="rounded-xl border border-amber-400/50 bg-amber-950/40 p-3">
            <p className="text-sm leading-6">
              確認開宗「<b>{name.trim()}</b>」？四擇三達成 {st.metCount}/4
              （{rows.filter((r) => r.ok).map((r) => r.label).join("、")}），
              將消耗靈石 <b className="tabular-nums">{fmtInt(st.costActual)}</b>
              （目前儲備 <span className="tabular-nums">{fmtInt(s.stones)}</span>，開宗後剩 <span className="tabular-nums">{fmtInt(s.stones - st.costActual)}</span>
              {st.costActual < FOUNDING.cost ? `，不足 ${fmtInt(FOUNDING.cost)} 的部分由追隨者出資補足` : ""}），
              {followers > 0 ? `${followers} 名追隨者拜入門下` : "先無弟子，開宗後再招募"}，你為宗主。條件由伺服器再次判定。
            </p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button type="button" aria-label="取消開宗" disabled={busy} onClick={() => setConfirming(false)} className="min-h-11 rounded-xl bg-black/30 px-3 py-2 font-bold leading-6 text-[var(--dim)] disabled:opacity-40">
                再想想
              </button>
              <button type="button" aria-label="確認開宗立派" disabled={busy} onClick={() => void found()} className="min-h-11 rounded-xl bg-gradient-to-br from-amber-500 to-yellow-700 px-3 py-2 font-display font-black leading-6 text-white disabled:opacity-40">
                {busy ? "開宗中…" : "確認開宗"}
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-[1fr_auto] gap-2">
            <input
              {...FIELDS.foundSect.name}
              aria-label="自建宗門名稱"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="宗門名稱（2–12字）"
              className="h-12 min-w-0 rounded-xl border border-[var(--border)] bg-[var(--surface2)] px-3 text-base text-[var(--text)] outline-none"
            />
            <button type="button" aria-label="開宗立派" disabled={!ready || busy} onClick={() => setConfirming(true)} className="h-12 shrink-0 rounded-xl bg-gradient-to-br from-amber-500 to-yellow-700 px-4 font-display font-black text-white disabled:opacity-40">
              開宗立派
            </button>
          </div>
        )
      ) : (
        <p className="flex min-h-11 items-center rounded-xl bg-black/25 px-3 py-2 text-sm leading-6 text-[var(--dim)]">
          達成 {st.metCount}/4，還差 {FOUNDING.needOfFour - st.metCount} 項即可開宗；挑最接近的補：聲望靠行俠仗義與歷練揚名，靈石靠歷練與坊市累積，弟子意願隨聲望與擊殺上升。
        </p>
      )}
    </div>
  );
}

function FoundedManagement({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const level = s.sectLevel ?? 1;
  const disciples = s.sectDisciples ?? 0;
  const upgradeCost = 800 * level;
  const tributeLeft = cooldownLeft(s, "sect-tribute");
  const fairLeft = cooldownLeft(s, "sect-recruit-fair");
  const repStatus = reputationStatus(s.reputation);
  const fairGain = Math.min(9, 2 + Math.floor((s.reputation ?? 0) / 60) + Math.floor(level / 3) + repStatus.fairBonus);
  const tribute = Math.round(Math.min(600, disciples * 2 + level * 10) * repStatus.tributeMul);
  const roster = syncOwnDisciples({ ...s, ownDisciples: [...(s.ownDisciples ?? [])] });
  const mentorLeft = cooldownLeft(s, "mentor-disciple");
  return (
    <div className="flex min-h-64 flex-col rounded-2xl bg-[var(--surface)] p-3">
      <div className="grid shrink-0 grid-cols-3 gap-2">
        {[
          ["宗門等級", `Lv.${level}`],
          ["門下弟子", `${disciples} 人`],
          ["修煉加成", `+${Math.round(Math.min(0.25, Math.max(0, level - 1) * 0.03 + disciples * 0.002) * 100)}%`],
        ].map(([k, v]) => (
          <div key={k} className="min-h-14 rounded-xl bg-[var(--surface2)] px-2 py-2 text-center">
            <div className="text-xs text-[var(--dim)]">{k}</div>
            <div className="break-words font-display font-black leading-6 text-[var(--gold)]">{v}</div>
          </div>
        ))}
      </div>
      <p className="my-2 text-sm leading-6 text-[var(--dim)]">弟子與山門等級提升修煉加成（上限 +25%）；弟子每小時上繳供奉{repStatus.tributeMul > 1 ? `（聲望稱號供奉+${Math.round((repStatus.tributeMul - 1) * 100)}%）` : ""}。收弟子不只花錢招募：開收徒大典、慕名來投與救人拜師等事件、歷練救人、聲望愈高來投愈多。</p>
      <div className="grid shrink-0 grid-cols-3 gap-2">
        <button
          type="button" aria-label="招募弟子" disabled={s.stones < 150 || disciples >= 500}
          className="min-h-12 rounded-xl bg-[var(--accent)] px-1 py-2 text-sm font-bold leading-snug text-[var(--on-accent)] disabled:opacity-40"
          onClick={() => {
            ctx.update((st) => {
              st.stones -= 150;
              st.sectDisciples = Math.min(500, (st.sectDisciples ?? 0) + 1);
              pushLog(st, "新弟子拜入山門，宗門又壯大一分。");
            }, true);
            ctx.toast("招募弟子成功！");
          }}
        >招募弟子<br />150 靈石</button>
        <button
          type="button" aria-label="升級山門" disabled={s.stones < upgradeCost || level >= 20}
          className="min-h-12 rounded-xl bg-[var(--surface2)] px-1 py-2 text-sm font-bold leading-snug disabled:opacity-40"
          onClick={() => {
            ctx.update((st) => {
              st.stones -= upgradeCost;
              st.sectLevel = Math.min(20, (st.sectLevel ?? 1) + 1);
              pushLog(st, `山門升級至 Lv.${st.sectLevel}，靈氣更盛。`);
            }, true);
            ctx.toast("山門升級成功！");
          }}
        >升級山門<br />{fmtInt(upgradeCost)} 靈石</button>
        <button
          type="button" aria-label="收取弟子供奉" disabled={tributeLeft > 0}
          className="min-h-12 rounded-xl bg-[var(--surface2)] px-1 py-2 text-sm font-bold leading-snug disabled:opacity-40"
          onClick={() => {
            ctx.update((st) => {
              st.stones += tribute;
              st.cooldowns["sect-tribute"] = Date.now() + 3600 * 1000;
              pushLog(st, `弟子上繳供奉，靈石 +${tribute}。`);
            }, true);
            playSfx("reward");
            ctx.toast(`供奉到帳，靈石 +${tribute}`);
          }}
        >{tributeLeft > 0 ? `供奉籌備中\n${cdText(tributeLeft)}` : `收取供奉\n+${tribute} 靈石`}</button>
      </div>
      <button
        type="button" aria-label="開收徒大典" disabled={s.stones < 400 || fairLeft > 0 || disciples >= 500}
        className="mt-2 min-h-12 w-full rounded-xl bg-gradient-to-br from-teal-600 to-emerald-800 px-3 py-2 font-display font-black leading-6 text-white disabled:opacity-40"
        onClick={() => {
          ctx.update((st) => {
            st.stones -= 400;
            const gain = Math.max(1, fairGain + (Math.random() < 0.4 ? 1 : 0));
            st.sectDisciples = Math.min(500, (st.sectDisciples ?? 0) + gain);
            st.cooldowns["sect-recruit-fair"] = Date.now() + 12 * 3600 * 1000;
            pushLog(st, `收徒大典圓滿，${gain} 名新弟子拜入山門。`);
          }, true);
          playSfx("ceremony");
          ctx.toast("收徒大典圓滿，新弟子入門！");
        }}
      >
        {fairLeft > 0 ? `收徒大典籌備中 ${cdText(fairLeft)}` : `開收徒大典（400 靈石，約收 ${fairGain}–${fairGain + 1} 名，聲望與山門等級愈高愈多）`}
      </button>

      <div className="mt-3 shrink-0">
        <div className="flex flex-wrap items-baseline gap-x-2 text-sm leading-6">
          <span className="font-display font-bold text-[var(--gold)]">核心弟子名冊</span>
          <span className="tag-nowrap tabular-nums text-[var(--dim)]">有名弟子 {roster.length} 名</span>
          {disciples > roster.length && (
            <span className="tag-nowrap tabular-nums text-[var(--dim)]">其餘 {disciples - roster.length} 名外圍弟子</span>
          )}
        </div>
        <p className="text-xs leading-5 text-[var(--dim)]">
          輔導弟子（50 靈石，10 分鐘一次）提升成長與忠誠，性格與資質影響效果；忠誠太低會生去意，資質太好會被他宗挖角。忠心又資質好的名冊還能提升全宗修煉（上限 +3%）。
        </p>
        {roster.length === 0 ? (
          <p className="mt-1 rounded-xl bg-[var(--surface2)] px-3 py-2 text-sm leading-6 text-[var(--dim)]">門下尚無弟子：招募、開收徒大典，或救人結緣，都能收徒。</p>
        ) : (
          <div className="fixed-scroll scroll-fade mt-1 max-h-80 space-y-1.5 pr-1">
            {roster.map((dsc) => {
              const apt = discipleAptitude(dsc.root);
              const realmName = REALMS[dsc.realmIdx]?.name ?? "練氣";
              const layerName = ["一", "二", "三", "四", "五", "六", "七", "八", "九"][dsc.layer - 1] ?? "一";
              return (
                <div key={dsc.slot} className="rounded-xl bg-[var(--surface2)] px-3 py-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-sm leading-6">
                    <span className="name-ellipsis max-w-28 font-bold" title={dsc.name}>{dsc.name}</span>
                    <span className="tag-nowrap text-[var(--gold)]">{dsc.root}</span>
                    <span className="tag-nowrap text-[var(--dim)]">{dsc.trait}</span>
                    <span className="tag-nowrap tabular-nums text-[var(--dim)]">{realmName}{layerName}層</span>
                    <span className={`tag-nowrap tabular-nums font-bold ${dsc.loyalty >= 70 ? "text-emerald-300" : dsc.loyalty >= 55 ? "text-[var(--dim)]" : "text-red-300"}`}>
                      忠誠 {dsc.loyalty}（{loyaltyLabel(dsc.loyalty)}）
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-2">
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-black/50" role="progressbar" aria-label={`${dsc.name}修煉進度`} aria-valuenow={dsc.progress} aria-valuemin={0} aria-valuemax={100}>
                      <div className="h-full rounded-full bg-gradient-to-r from-teal-500 to-amber-400" style={{ width: `${dsc.progress}%` }} />
                    </div>
                    <span className="tag-nowrap tabular-nums text-xs text-[var(--dim)]">進度 {dsc.progress}%・輔導 {dsc.mentored} 次</span>
                    <button
                      type="button"
                      aria-label={`輔導弟子${dsc.name}`}
                      disabled={mentorLeft > 0 || s.stones < 50}
                      className="h-9 shrink-0 rounded-full bg-[var(--accent)] px-3 text-xs font-bold leading-5 text-[var(--on-accent)] disabled:opacity-40"
                      onClick={() => {
                        let msg = "";
                        ctx.update((st) => {
                          syncOwnDisciples(st);
                          const target = (st.ownDisciples ?? []).find((x) => x.slot === dsc.slot);
                          if (!target || st.stones < 50) return;
                          st.stones -= 50;
                          st.cooldowns["mentor-disciple"] = Date.now() + 10 * 60 * 1000;
                          const traitMul = target.trait === "勤勉" ? 1.25
                            : target.trait === "悟道" ? 1.2
                            : target.trait === "機敏" ? 1.1
                            : 1;
                          const gain = Math.round((16 + apt * 4) * traitMul * (0.9 + Math.random() * 0.2));
                          target.progress += gain;
                          const loyaltyGain = target.trait === "溫厚" ? 7
                            : target.trait === "勤勉" ? 6
                            : target.trait === "豪爽" ? 4
                            : 5;
                          target.loyalty = Math.min(100, target.loyalty + loyaltyGain);
                          target.mentored += 1;
                          let broke = false;
                          while (target.progress >= 100) {
                            target.progress -= 100;
                            broke = true;
                            if (target.layer >= 9 && target.realmIdx < 9) {
                              target.realmIdx += 1;
                              target.layer = 1;
                            } else {
                              target.layer = Math.min(9, target.layer + 1);
                            }
                          }
                          if (broke) {
                            st.reputation = (st.reputation ?? 0) + 2;
                            msg = `${target.name}在你輔導下突破，忠誠+${loyaltyGain}，聲望+2！`;
                          } else {
                            msg = `輔導${target.name}：進度+${gain}%、忠誠+${loyaltyGain}`;
                          }
                          pushLog(st, msg);
                        }, true);
                        if (msg) ctx.toast(msg);
                      }}
                    >
                      {mentorLeft > 0 ? `輔導冷卻 ${cdText(mentorLeft)}` : s.stones < 50 ? "靈石不足" : "輔導 50 靈石"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}


function learningGate(s: SaveState, price: number, facility: string): string | null {
  const rep = (s.reputation ?? 0) + (facility === "palace" ? 40 : 0);
  if (price >= 3000 && rep < 100 && s.contribution < 800) return "需聲望100或貢獻800";
  if (price >= 1000 && rep < 50 && s.contribution < 300) return "需聲望50或貢獻300";
  if (price >= 400 && rep < 20 && s.contribution < 100) return "需聲望20或貢獻100";
  return null;
}

/** 宗門療傷靜心： active recovery after a failed breakthrough. */
function SectHealPanel({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const d = derived(s);
  const left = cooldownLeft(s, "sect-heal");
  const aff = sanitizedAffliction(s.affliction);
  const needHeal = s.hp < d.maxHp * 0.9 || s.heartDemon >= 10 ||
    (!!aff && aff.until > Date.now());
  const canHeal = left <= 0 && s.contribution >= 20 && needHeal;
  return (
    <div className="mb-2 flex min-h-16 items-center gap-2 rounded-lg border border-emerald-700/50 bg-emerald-950/40 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="font-display text-sm font-bold text-emerald-100">療傷靜心</div>
        <div className="break-words text-xs leading-5 text-emerald-200/80">
          {needHeal ? "氣血全復、心魔-5、後遺全消，負傷休養可提前再衝關（貢獻20）" : "氣血充盈、心境平穩，無須療傷"}
        </div>
      </div>
      <button
        type="button" aria-label="宗門療傷靜心" disabled={!canHeal}
        className="h-9 shrink-0 rounded-full bg-emerald-500 px-3 text-xs font-bold text-emerald-950 disabled:opacity-40"
        onClick={() => {
          ctx.update((st) => {
            st.contribution = Math.max(0, st.contribution - 20);
            st.hp = derived(st).maxHp;
            st.heartDemon = Math.max(0, st.heartDemon - 5);
            st.affliction = null;
            st.cooldowns["sect-heal"] = Date.now() + 30 * 60 * 1000;
          }, true);
          ctx.toast("宗門長老療傷靜心，氣血全復、心魔-5、後遺全消");
        }}
      >
        {left > 0 ? cdText(left) : s.contribution < 20 ? "貢獻不足" : "療傷"}
      </button>
    </div>
  );
}


/** 煉丹/鍛造： grid preview like the bag — icon, name, and only whether
 *  the materials suffice （材料齊全/材料不足）; the recipe and what is
 *  missing live in the detail sheet, never squeezed into the cell. */
function CraftPanel({ ctx, facility }: { ctx: GameCtx; facility: "alchemy" | "smithy" }) {
  const s = ctx.state;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const recipes = RECIPES.filter((r) => r.facility === facility);
  const [craftBusy, setCraftBusy] = useState(false);
  // Sect specialties: 丹霞谷丹房煉丹 +8%, 萬獸山鐵匠鋪鍛造 +8%
  // (server settles forge/xisui with the same bonus).
  const alchemyBonus = facility === "alchemy" && s.sectId === "danxia" ? 0.08 : 0;
  const successRate = Math.min(0.98, 0.82 + s.attrs.wu / 500 + alchemyBonus);
  const rateOf = (r: Recipe) => r.outputEquip
    ? Math.min(0.97, forgeSuccessRate(s.attrs.wu, r.outputEquip.realmReq) + (s.sectId === "wanshou" ? 0.08 : 0))
    : r.outputItem === "pill_xisui"
      ? Math.min(0.75, xisuiCraftRate(s.attrs.wu) + alchemyBonus)
      : successRate;
  const craftOpRef = useRef<string | null>(null);
  const missingOf = (r: Recipe) =>
    Object.entries(r.inputs)
      .map(([id, n]) => ({ id, need: n, have: s.items[id] ?? 0 }))
      .filter((x) => x.have < x.need);
  const outputName = (r: Recipe) =>
    r.outputItem ? (ITEMS[r.outputItem]?.name ?? r.name)
    : r.name.replace("煉製", "").replace("鍛造", "");
  const outputIcon = (r: Recipe, size: number) =>
    r.outputItem
      ? <ItemIcon id={r.outputItem} size={size} />
      : r.outputEquip
        ? <EquipIcon slot={r.outputEquip.slot} grade={r.outputEquip.grade} size={size} name={outputName(r)} variant={r.outputEquip.iconVariant} />
        : <Package size={size} />;
  const selected = recipes.find((r) => r.id === selectedId) ?? null;
  const selectedMissing = selected ? missingOf(selected) : [];

  const craft = (r: Recipe) => {
    if (r.outputItem === "pill_xisui") {
      // 珍稀洗髓丹：材料與成功率伺服器結算，opId 保留到回應落地，
      // 斷線重按取回同一結果，不重扣稀有材料。
      setCraftBusy(true);
      void (async () => {
        try {
          await ctx.saveNow();
          const opId = craftOpRef.current ?? uid();
          craftOpRef.current = opId;
          const res = await api.craftXisuiPill({ opId });
          if (!res.ok) {
            craftOpRef.current = null;
            ctx.toast(res.error ?? "無法煉製洗髓丹。");
            return;
          }
          craftOpRef.current = null;
          if (res.stateJson) ctx.replaceState(res.stateJson);
          playSfx(res.success ? "item" : "fail");
          ctx.toast(res.message);
        } catch {
          ctx.toast("連線中斷，煉丹結果尚未取回；再按一次煉製即可取回同一結果。");
        } finally {
          setCraftBusy(false);
        }
      })();
      return;
    }
    if (r.outputEquip) {
      // Fixed product, server-settled success/materials.
      setCraftBusy(true);
      void ctx.forgeEquip(r.outputEquip.id)
        .then((res) => {
          playSfx(res.success ? "item" : "fail");
          ctx.toast(res.message);
        })
        .catch(() => ctx.toast("鍛造失敗，請稍後再試。"))
        .finally(() => setCraftBusy(false));
      return;
    }
    const ok = Math.random() < successRate;
    let madeName = "";
    ctx.update((st) => {
      for (const [id, n] of Object.entries(r.inputs)) {
        const take = ok ? n : Math.ceil(n / 2);
        st.items[id] = (st.items[id] ?? 0) - take;
        if (st.items[id]! <= 0) delete st.items[id];
      }
      if (ok && r.outputItem) {
        st.items[r.outputItem] = (st.items[r.outputItem] ?? 0) + 1;
        madeName = ITEMS[r.outputItem]?.name ?? "";
      }
    }, true);
    playSfx(ok ? "item" : "fail");
    ctx.toast(ok ? `成功！獲得${madeName}` : "失敗了，材料損耗一半。");
  };

  return (
    <div>
      <div className="min-h-[368px] rounded-2xl bg-[var(--surface)]/40 p-2">
        <div className="grid grid-cols-4 content-start gap-2">
          {recipes.map((r) => {
            const can = missingOf(r).length === 0;
            const rarity = rarityOf(r.outputItem ? (ITEMS[r.outputItem]?.price ?? 0)
              : r.outputEquip?.grade === "寶器" ? 500 : 150);
            return (
              <button
                key={r.id}
                type="button"
                aria-label={`查看配方${r.name}，${can ? "材料齊全" : "材料不足"}`}
                onClick={() => setSelectedId(r.id)}
                className={`relative flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border-2 bg-[var(--surface)] px-1 py-1.5 text-center ${rarity.frame} ${can ? "" : "opacity-75"}`}
              >
                {outputIcon(r, 40)}
                <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={outputName(r)}>{outputName(r)}</span>
                <span className={`tag-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-4 ${can ? "bg-emerald-900/70 text-emerald-200" : "bg-red-950/80 text-red-200"}`}>
                  {can ? "材料齊全" : "材料不足"}
                </span>
              </button>
            );
          })}
          {Array.from({ length: Math.max(0, 12 - recipes.length) }, (_, i) => (
            <div key={`empty-${i}`} aria-hidden="true" className="flex h-[112px] items-center justify-center rounded-xl border border-dashed border-[var(--border)]/60 text-xs text-[var(--dim)]/60">空</div>
          ))}
        </div>
      </div>
      <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
        {facility === "smithy"
          ? `鐵匠鋪固定配方：成品名稱、境界、數值全固定，不隨機。點格看材料、成功率與失敗損耗。${s.sectId === "wanshou" ? "萬獸山鍛體煉器：鍛造成功率 +8%。" : ""}`
          : `點格看配方詳情。成功率約 ${fmt(successRate * 100)}%（悟性 ${fmt(s.attrs.wu)}${alchemyBonus ? "＋丹霞谷丹道 8%" : ""}），失敗損耗一半材料；洗髓丹珍稀，成功率較低並由伺服器結算。`}
      </p>

      {selected && (
        <Modal title={selected.name} onClose={() => setSelectedId(null)}>
          <div className="space-y-3 text-sm leading-6">
            <div className="flex items-center gap-3">
              {outputIcon(selected, 56)}
              <div className="min-w-0">
                <div className="font-display text-base font-bold leading-6">{outputName(selected)}</div>
                <div className="text-xs leading-5 text-[var(--dim)]">
                  {selected.outputItem
                    ? `${rarityOf(ITEMS[selected.outputItem]?.price ?? 0).label}・${ITEM_KIND_LABEL[ITEMS[selected.outputItem]?.kind ?? ""] ?? ""}・持有 ×${s.items[selected.outputItem] ?? 0}`
                    : selected.outputEquip
                      ? `${selected.outputEquip.rarity}・${REALMS[selected.outputEquip.realmReq]?.name}期・${selected.outputEquip.grade}・${SLOT_NAMES[selected.outputEquip.slot]}${selected.outputEquip.kind ? `・${selected.outputEquip.kind === "normal" ? "普通攻擊類" : "技能傷害類"}` : ""}`
                      : ""}
                </div>
              </div>
              <span className={`ml-auto shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold ${selectedMissing.length === 0 ? "bg-emerald-900/70 text-emerald-200" : "bg-red-950/80 text-red-200"}`}>
                {selectedMissing.length === 0 ? "材料齊全" : "材料不足"}
              </span>
            </div>
            <p>
              {selected.outputItem
                ? `${ITEMS[selected.outputItem]?.desc ?? ""}用途：${itemUseText(selected.outputItem)}`
                : selected.outputEquip
                  ? `${selected.outputEquip.desc}攻擊 +${fmt(selected.outputEquip.atk)}、氣血上限 +${fmt(selected.outputEquip.hp)}${selected.outputEquip.cultMul > 1 ? `、修煉速度 +${fmt((selected.outputEquip.cultMul - 1) * 100)}%` : ""}。${selected.outputEquip.realmReq > s.realmIdx ? "高於你目前境界，強穿有反噬風險。" : "可正常穿戴。"}`
                  : selected.desc}
            </p>
            <div>
              <div className="mb-1.5 font-bold text-[var(--gold)]">所需材料</div>
              <div className="space-y-1.5">
                {Object.entries(selected.inputs).map(([id, n]) => {
                  const have = s.items[id] ?? 0;
                  const lack = have < n;
                  return (
                    <div key={id} className={`flex min-h-12 items-center gap-2.5 rounded-lg px-2.5 py-1.5 ${lack ? "bg-red-950/50" : "bg-[var(--surface2)]"}`}>
                      <ItemIcon id={id} size={32} />
                      <span className="name-ellipsis flex-1 font-bold" title={ITEMS[id]?.name}>{ITEMS[id]?.name}</span>
                      <span className="flex shrink-0 flex-wrap items-center justify-end gap-x-2 tabular-nums">
                        <span className="tag-nowrap text-[var(--dim)]">持有 {have}／需 {n}</span>
                        {lack && <span className="tag-nowrap font-bold text-red-300">缺 {n - have}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
            <p className="text-[var(--dim)]">
              成功率 <b className="text-[var(--text)]">{fmt(rateOf(selected) * 100)}%</b>（悟性 {fmt(s.attrs.wu)}）；失敗損耗一半材料（每種材料向上取整），不產出成品。{selected.outputEquip ? "成品固定，成功必得上列裝備。" : ""}
            </p>
            <div className="flex gap-2">
              <button type="button" aria-label="關閉配方詳情" onClick={() => setSelectedId(null)} className="min-h-12 rounded-xl bg-black/30 px-4 py-2 font-bold leading-6 text-[var(--dim)]">關閉</button>
              <button
                type="button"
                aria-label={selected.name}
                disabled={selectedMissing.length > 0 || craftBusy}
                onClick={() => craft(selected)}
                className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40"
              >
                {selectedMissing.length > 0
                  ? "材料不足"
                  : craftBusy ? "開爐結算中……" : `${facility === "alchemy" ? "開爐煉製" : `鍛造${outputName(selected)}`}（成功率 ${fmt(rateOf(selected) * 100)}%）`}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// 任務堂： server-rotated board (15-minute buckets, deterministic —
// refreshing never rerolls). Submit tasks confirm before deducting,
// hunt tasks accept first and lock their kill baseline server-side,
// rewards settle exactly once on the server.
function SectTasksPanel({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const queryClient = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmSubmit, setConfirmSubmit] = useState<{
    key: string; itemName: string; need: number; have: number;
    contrib: number; stones: number;
  } | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const board = useQuery({
    queryKey: ["sect-tasks", s.sectId, s.life],
    queryFn: () => api.listSectTasks({}),
    refetchInterval: 30000,
  });
  const claim = async (key: string) => {
    if (busyKey) return;
    setBusyKey(key);
    try {
      await ctx.saveNow();
      const res = await api.claimSectTask({ opId: uid(), taskKey: key });
      if (res.stateJson) ctx.replaceState(res.stateJson);
      ctx.toast(res.message);
      if (res.ok && res.status === "claimed") playSfx("reward");
      await queryClient.invalidateQueries({ queryKey: ["sect-tasks"] });
    } catch {
      ctx.toast("連線中斷，任務尚未結算，請再試一次。");
    } finally {
      setBusyKey(null);
      setConfirmSubmit(null);
    }
  };
  const tasks = board.data?.tasks ?? [];
  const rotateLeft = board.data
    ? Math.max(0, Math.ceil((board.data.nextRotateAt - Date.now()) / 1000))
    : 0;
  const kindIcon = (kind: string, itemId: string) =>
    itemId ? <ItemIcon id={itemId} size={36} />
      : kind === "hunt" ? <Swords size={30} className="text-red-300" />
        : kind === "mentor" ? <Users size={30} className="text-teal-300" />
          : <Sparkles size={30} className="text-amber-300" />;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 text-xs leading-5 text-[var(--dim)]">
        <span className="tag-nowrap font-bold text-[var(--gold)]">任務榜每 15 分鐘輪換</span>
        <span className="tag-nowrap tabular-nums">下次刷新 {cdText(rotateLeft)}</span>
        <span>刷新不重骰，過期任務自動清除；懸賞接取後有寬限期結算。</span>
      </div>
      {board.isPending && <p className="text-sm text-[var(--dim)]">載入任務榜……</p>}
      {board.isError && (
        <button type="button" aria-label="重新載入任務榜" onClick={() => void board.refetch()} className="min-h-11 w-full rounded-xl bg-[var(--surface2)] px-3 py-2 text-sm font-bold">
          任務榜載入失敗，點此重試
        </button>
      )}
      {tasks.map((t) => {
        const claimed = t.status === "claimed";
        const accepted = t.status === "accepted";
        const expireLeft = Math.max(0, Math.ceil((t.expiresAt - Date.now()) / 1000));
        const submitShort = (t.kind === "submit_material" || t.kind === "submit_pill") && t.have < t.need;
        const huntReady = t.kind === "hunt" && accepted && t.killProgress >= t.kills;
        const label = claimed ? "已完成"
          : busyKey === t.key ? "結算中…"
            : t.kind === "hunt" && !accepted ? "接取懸賞"
              : t.kind === "hunt" ? (huntReady ? "結算獎勵" : `討伐中 ${t.killProgress}/${t.kills}`)
                : submitShort ? `${t.itemName}不足`
                  : t.kind === "mentor" ? "輔導弟子"
                    : t.kind === "patrol" ? "巡山護陣"
                      : "上繳";
        return (
          <div key={t.key} className="flex min-h-16 items-center gap-2 rounded-lg bg-[var(--surface2)] px-3 py-2">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center">{kindIcon(t.kind, t.itemId)}</span>
            <div className="min-w-0 flex-1">
              <div className="break-words text-sm font-bold leading-6">
                {t.title}
                {(t.kind === "submit_material" || t.kind === "submit_pill") && (
                  <span className="text-xs font-normal text-[var(--dim)]">（持有 {t.have}）</span>
                )}
                {t.kind === "hunt" && accepted && (
                  <span className="text-xs font-normal text-[var(--dim)]">（進度 {t.killProgress}/{t.kills}）</span>
                )}
              </div>
              <div className="break-words text-xs leading-5 text-[var(--dim)]">{t.desc}</div>
              <div className="flex flex-wrap items-center gap-x-1 text-xs leading-5 text-[var(--dim)]">
                <span className="tag-nowrap">獎勵：貢獻+{t.contrib}、</span>
                <StoneIcon size={16} />
                <span className="tag-nowrap tabular-nums">靈石+{fmtInt(t.stones)}、聲望+{t.reputation}</span>
                <span aria-hidden="true">・</span>
                <span className="tag-nowrap tabular-nums">{claimed ? "已結算" : `期限 ${cdText(expireLeft)}`}</span>
              </div>
              {t.kind === "hunt" && !claimed && (
                <div className="text-xs leading-5 text-amber-200/90">
                  建議前往適合{REALMS[s.realmIdx]?.name}期的地區歷練；敵不過就繞道，命比懸賞重要。
                </div>
              )}
            </div>
            <button
              type="button"
              aria-label={`${label}：${t.title}`}
              disabled={claimed || busyKey !== null || submitShort || (t.kind === "hunt" && accepted && !huntReady)}
              className="min-h-10 shrink-0 whitespace-nowrap rounded-full bg-[var(--accent)] px-3 py-2 text-xs font-bold leading-5 text-[var(--on-accent)] disabled:opacity-40"
              onClick={() => {
                if (t.kind === "submit_material" || t.kind === "submit_pill") {
                  setConfirmSubmit({
                    key: t.key, itemName: t.itemName, need: t.need, have: t.have,
                    contrib: t.contrib, stones: t.stones,
                  });
                } else {
                  void claim(t.key);
                }
              }}
            >
              {label}
            </button>
          </div>
        );
      })}
      {confirmSubmit && (
        <Modal title="確認上繳" onClose={() => setConfirmSubmit(null)}>
          <div className="space-y-3 text-sm leading-6">
            <p>
              上繳<span className="phrase font-bold">{confirmSubmit.itemName}×{confirmSubmit.need}</span>
              （持有 {confirmSubmit.have}，上繳後剩 {confirmSubmit.have - confirmSubmit.need}），
              換取貢獻+{confirmSubmit.contrib}、靈石+{fmtInt(confirmSubmit.stones)}。
            </p>
            <div className="flex gap-2">
              <button type="button" aria-label="取消上繳" onClick={() => setConfirmSubmit(null)} className="min-h-12 rounded-xl bg-black/30 px-4 py-2 font-bold text-[var(--dim)]">取消</button>
              <button
                type="button"
                aria-label="確認上繳任務物品"
                disabled={busyKey !== null}
                onClick={() => void claim(confirmSubmit.key)}
                className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold text-[var(--on-accent)] disabled:opacity-40"
              >
                確認上繳
              </button>
            </div>
          </div>
        </Modal>
      )}
      <IntelShop ctx={ctx} source="tasks" />
    </div>
  );
}

// 弟子堂： rotating fellow disciples (30-minute server rotation,
// closest relationships pinned), three interaction tradeoffs each,
// affinity and cooldowns settled on the server.
function SectDisciplesPanel({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const queryClient = useQueryClient();
  const [busyName, setBusyName] = useState<string | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const hall = useQuery({
    queryKey: ["sect-disciples", s.sectId, s.life],
    queryFn: () => api.listSectDisciples({}),
    refetchInterval: 30000,
  });
  const interact = async (name: string, mode: "talk" | "spar" | "chat" | "mentor") => {
    if (busyName) return;
    setBusyName(name);
    try {
      await ctx.saveNow();
      const res = await api.discipleInteract({ opId: uid(), name, mode });
      if (res.stateJson) ctx.replaceState(res.stateJson);
      ctx.toast(res.message);
      await queryClient.invalidateQueries({ queryKey: ["sect-disciples"] });
    } catch {
      ctx.toast("連線中斷，互動尚未結算，請再試一次。");
    } finally {
      setBusyName(null);
    }
  };
  const disciples = hall.data?.disciples ?? [];
  const rotateLeft = hall.data?.nextRotateAt
    ? Math.max(0, Math.ceil((hall.data.nextRotateAt - Date.now()) / 1000))
    : 0;
  return (
    <div className="space-y-1.5">
      <SectHealPanel ctx={ctx} />
      <div className="flex flex-wrap items-center gap-x-2 text-xs leading-5 text-[var(--dim)]">
        <span className="tag-nowrap font-bold text-[var(--gold)]">弟子堂每 30 分鐘輪換</span>
        <span className="tag-nowrap tabular-nums">下次輪換 {cdText(rotateLeft)}</span>
        <span>熟識的同門常駐不被輪換洗掉；每位互動後冷卻 30 分鐘。</span>
      </div>
      {hall.isPending && <p className="text-sm text-[var(--dim)]">載入弟子堂……</p>}
      {hall.isError && (
        <button type="button" aria-label="重新載入弟子堂" onClick={() => void hall.refetch()} className="min-h-11 w-full rounded-xl bg-[var(--surface2)] px-3 py-2 text-sm font-bold">
          弟子堂載入失敗，點此重試
        </button>
      )}
      {disciples.map((dsc) => {
        const senior = dsc.realmIdx * 10 + dsc.layer >= s.realmIdx * 10 + s.layer;
        const title = senior ? (dsc.female ? "師姐" : "師兄") : (dsc.female ? "師妹" : "師弟");
        const cdLeft = Math.ceil(dsc.cooldownLeftMs / 1000);
        const busy = busyName === dsc.name;
        return (
          <div key={dsc.name} className="rounded-lg bg-[var(--surface2)] px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="font-display text-sm font-bold leading-6">{title} {dsc.name}</span>
              <span className="tag-nowrap text-xs leading-5 text-[var(--dim)]">
                {REALMS[dsc.realmIdx]?.name}{["一", "二", "三", "四", "五", "六", "七", "八", "九"][dsc.layer - 1]}層
              </span>
              <span className="tag-nowrap rounded-full bg-teal-900/70 px-2 py-0.5 text-[11px] font-bold leading-4 text-teal-100">{dsc.trait}</span>
              <span className="tag-nowrap rounded-full bg-indigo-950/80 px-2 py-0.5 text-[11px] font-bold leading-4 text-indigo-200">資質 {dsc.aptitude}</span>
              <span className="tag-nowrap rounded-full bg-amber-950/80 px-2 py-0.5 text-[11px] font-bold leading-4 text-amber-200">
                {dsc.tier}・好感 {dsc.affinity}
              </span>
              {dsc.pinned && <span className="tag-nowrap text-[11px] leading-4 text-[var(--gold)]">常駐</span>}
            </div>
            <div className="break-words text-xs leading-5 text-[var(--dim)]">{dsc.note}</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {([
                ["talk", "論道", "修為＋貢獻，心魔-2"],
                ["spar", "切磋指點", "耗氣血靈力，修為貢獻較多"],
                ["chat", "談心", "心魔-6，好感+2"],
                ...(!senior ? [["mentor", "輔導", "指點師弟妹成長，資質愈好進境愈快，好感+2"] as const] : []),
              ] as const).map(([mode, label, hint]) => (
                <button
                  key={mode}
                  type="button"
                  aria-label={`與${dsc.name}${label}：${hint}`}
                  title={hint}
                  disabled={cdLeft > 0 || busyName !== null}
                  onClick={() => void interact(dsc.name, mode)}
                  className="min-h-10 whitespace-nowrap rounded-full bg-[var(--accent)] px-3 py-2 text-xs font-bold leading-5 text-[var(--on-accent)] disabled:opacity-40"
                >
                  {busy ? "互動中…" : cdLeft > 0 ? cdText(cdLeft) : label}
                </button>
              ))}
              <span className="flex items-center text-[11px] leading-4 text-[var(--dim)]">
                論道穩、切磋進境快但耗損、談心養好感降心魔、輔導師弟妹養成長與忠誠
              </span>
            </div>
          </div>
        );
      })}
      {s.sectId === "founded" && (
        <p className="text-xs leading-5 text-[var(--dim)]">
          門下弟子 {s.sectDisciples ?? 0} 人。核心弟子名冊（資質/性格/忠誠/成長）與輔導在下方「宗門經營」；招募、升級山門與收取供奉也在那裡。
        </p>
      )}
    </div>
  );
}

function FacilityPanel({ ctx, facility }: { ctx: GameCtx; facility: string }) {
  const s = ctx.state;
  const [pendingLearn, setPendingLearn] = useState<{ kind: "technique" | "xinfa"; id: string; name: string; price: number } | null>(null);
  const [selectedLearn, setSelectedLearn] = useState<{ kind: "technique" | "xinfa"; id: string } | null>(null);
  const [manualFilter, setManualFilter] = useState<"all" | "common" | "sect" | "exclusive" | "learned">("all");
  const sect = s.sectId ? SECTS[s.sectId] : undefined;

  if (facility === "library" || facility === "palace") {
    const discount = facility === "palace" ? 0.7 : (s.contribution >= 200 ? 0.85 : 1) * (s.sectId === "xuantian" ? 0.9 : 1);
    const learnedXinfas = s.learnedXinfas ?? (s.xinfa ? [s.xinfa] : []);
    const d = derived(s);
    type ManualFilter = "all" | "common" | "sect" | "exclusive" | "learned";
    // 藏經閣只列本宗可學：通用、宗門傳授、本宗限定。他宗限定與
    // 機緣秘籍直接不顯示、不占格（圖鑑仍有紀錄）；已學的機緣/
    // 他宗心法在背包切換。皇宮只列通用。
    const inScope = (m: Technique | Xinfa) => {
      if (m.source === "fate") return false;
      if (facility === "palace") return m.source === "common";
      if (m.source === "common") return true;
      if (!s.sectId) return false;
      if (m.source === "sect") return true;
      return m.source === "exclusive" && m.sectId === s.sectId;
    };
    const hasOwnExclusive = [...TECHNIQUES, ...XINFAS].some(
      (m) => m.source === "exclusive" && m.sectId === s.sectId,
    );
    const FILTERS: { id: ManualFilter; label: string }[] = [
      { id: "all", label: "全部" },
      { id: "common", label: "通用" },
      ...(facility === "library" && s.sectId
        ? [{ id: "sect" as const, label: "宗門傳授" }]
        : []),
      ...(facility === "library" && hasOwnExclusive
        ? [{ id: "exclusive" as const, label: "本宗限定" }]
        : []),
      { id: "learned", label: "已學" },
    ];
    const activeFilter = FILTERS.some((f) => f.id === manualFilter)
      ? manualFilter
      : "all";
    const techVisible = TECHNIQUES.filter((t) => {
      if (!inScope(t)) return false;
      if (activeFilter === "all") return true;
      if (activeFilter === "learned") return s.techniques.includes(t.id);
      return t.source === activeFilter;
    });
    const xinfaVisible = XINFAS.filter((x) => {
      if (!inScope(x)) return false;
      if (activeFilter === "all") return true;
      if (activeFilter === "learned") return learnedXinfas.includes(x.id);
      return x.source === activeFilter;
    });
    const gateOf = (m: Technique | Xinfa) => manualGate(m, s, facility);
    const statusOf = (m: Technique | Xinfa, owned: boolean, active = false) => {
      const price = Math.round(m.price * learnPriceMul(m.price) * discount);
      const locked = s.realmIdx < m.realmReq;
      const gate = gateOf(m);
      const priceGate = learningGate(s, m.price, facility);
      if (active) return { text: "運轉中", tone: "active" as const, price, locked, gate, priceGate };
      if (owned) return { text: "已學", tone: "owned" as const, price, locked, gate, priceGate };
      if (m.source === "fate") return { text: "機緣未至", tone: "fate" as const, price, locked, gate, priceGate };
      if (locked) return { text: `需${REALMS[m.realmReq]?.name}期`, tone: "locked" as const, price, locked, gate, priceGate };
      if (gate) return { text: gate.includes("限定") ? "他宗限定" : gate.includes("晉升") ? `需${m.rankReq === 2 ? "核心" : "內門"}` : gate.includes("貢獻") ? "貢獻不足" : "資格不足", tone: "locked" as const, price, locked, gate, priceGate };
      if (priceGate) return { text: "資格不足", tone: "locked" as const, price, locked, gate, priceGate };
      return { text: price === 0 ? "免費學習" : `${fmtInt(price)} 靈石`, tone: "buy" as const, price, locked, gate, priceGate };
    };
    const toneClass = (tone: string) =>
      tone === "owned" ? "bg-emerald-900/70 text-emerald-200"
        : tone === "active" ? "bg-amber-950/80 text-amber-200"
          : tone === "fate" ? "bg-violet-950/80 text-violet-200"
            : tone === "locked" ? "bg-red-950/80 text-red-200"
              : "bg-teal-900/70 text-teal-100";
    return (
      <div className="space-y-3">
        {facility === "palace" && <PalacePanel ctx={ctx} />}
        {pendingLearn && (
          <PurchaseConfirm
            title={`${pendingLearn.kind === "technique" ? "學習功法" : "修煉心法"}《${pendingLearn.name}》`}
            price={pendingLearn.price}
            stones={s.stones}
            confirmLabel="確認學習"
            onCancel={() => setPendingLearn(null)}
            onConfirm={() => {
              const p = pendingLearn;
              setPendingLearn(null);
              setSelectedLearn(null);
              ctx.update((st) => {
                st.stones -= p.price;
                if (p.kind === "technique") {
                  if (!st.techniques.includes(p.id)) st.techniques.push(p.id);
                  const empty = st.skills.indexOf(null);
                  if (empty >= 0) st.skills[empty] = p.id;
                  pushLog(st, `學得功法《${p.name}》，花費靈石 ${fmtInt(p.price)}。`);
                } else {
                  st.xinfa = p.id;
                  st.learnedXinfas = [...new Set([...(st.learnedXinfas ?? []), p.id])];
                  pushLog(st, `改修心法《${p.name}》，花費靈石 ${fmtInt(p.price)}。`);
                }
              }, true);
              ctx.toast(p.kind === "technique" ? `學得《${p.name}》！` : `心法改為《${p.name}》`);
            }}
          />
        )}
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="功法心法來源篩選">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-label={`篩選${f.label}`}
              aria-pressed={activeFilter === f.id}
              onClick={() => setManualFilter(f.id)}
              className={`min-h-9 rounded-full px-3 py-1.5 text-xs font-bold leading-5 ${activeFilter === f.id ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)] text-[var(--dim)]"}`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <p className="text-xs leading-5 text-[var(--dim)]">
          這裡只列本宗可學：通用功法誰都能買；宗門傳授需貢獻、價格穩定；本宗限定內門傳授、核心鎮派，離宗後已學保留。他宗限定與機緣秘籍不在此列（圖鑑有紀錄，已學心法在背包切換）。低境界功法用到後期威力衰減。
        </p>
        <div>
          <div className="mb-1.5 text-sm font-bold">功法{discount < 1 ? `（${facility === "palace" ? "皇室" : s.sectId === "xuantian" ? "玄天道藏" : "貢獻"}折扣 ${Math.round(discount * 100)}%）` : ""}</div>
          {techVisible.length === 0 && <p className="text-sm text-[var(--dim)]">此分類暫無功法。</p>}
          <div className="grid grid-cols-4 content-start gap-2">
            {techVisible.map((t) => {
              const owned = s.techniques.includes(t.id);
              const st = statusOf(t, owned);
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-label={`查看功法${t.name}，${st.text}`}
                  onClick={() => setSelectedLearn({ kind: "technique", id: t.id })}
                  className={`flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border px-1 py-1.5 text-center ${t.source === "exclusive" && t.sectId === s.sectId ? "border-amber-500/50 bg-[var(--surface2)]" : t.source === "fate" ? "border-violet-500/40 bg-[var(--surface2)]" : "border-[var(--border)]/70 bg-[var(--surface2)]"} ${owned ? "" : st.tone === "locked" || st.tone === "fate" ? "opacity-80" : ""}`}
                >
                  <TechniqueIcon id={t.id} size={40} />
                  <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={t.name}>{t.name}</span>
                  <span className={`tag-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-4 ${toneClass(st.tone)}`}>{st.text}</span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">點格看詳情：來源、系別、威力（目前境界實際值）、消耗與學習條件。</p>
        </div>
        <div>
          <div className="mb-1.5 text-sm font-bold">心法（運轉一種，已學可免費切換）</div>
          {xinfaVisible.length === 0 && <p className="text-sm text-[var(--dim)]">此分類暫無心法。</p>}
          <div className="grid grid-cols-4 content-start gap-2">
            {xinfaVisible.map((x) => {
              const active = s.xinfa === x.id;
              const owned = learnedXinfas.includes(x.id);
              const st = statusOf(x, owned, active);
              return (
                <button
                  key={x.id}
                  type="button"
                  aria-label={`查看心法${x.name}，${st.text}`}
                  onClick={() => setSelectedLearn({ kind: "xinfa", id: x.id })}
                  className={`flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border px-1 py-1.5 text-center ${x.source === "exclusive" && x.sectId === s.sectId ? "border-amber-500/50 bg-[var(--surface2)]" : x.source === "fate" ? "border-violet-500/40 bg-[var(--surface2)]" : "border-[var(--border)]/70 bg-[var(--surface2)]"} ${active || owned ? "" : st.tone === "locked" || st.tone === "fate" ? "opacity-80" : ""}`}
                >
                  <XinfaIcon id={x.id} size={40} />
                  <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={x.name}>{x.name}</span>
                  <span className={`tag-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-4 ${toneClass(st.tone)}`}>{st.text}</span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">點格看詳情：來源、修煉/攻擊/氣血倍率與修煉條件。</p>
        </div>
        {selectedLearn && (() => {
          const isTech = selectedLearn.kind === "technique";
          const t = isTech ? TECHNIQUES.find((v) => v.id === selectedLearn.id) : undefined;
          const x = !isTech ? XINFAS.find((v) => v.id === selectedLearn.id) : undefined;
          const entry = t ?? x;
          if (!entry) return null;
          const owned = isTech ? s.techniques.includes(entry.id) : learnedXinfas.includes(entry.id);
          const active = !isTech && s.xinfa === entry.id;
          const st = statusOf(entry, owned, active);
          const { price, locked, gate } = st;
          const priceGate = st.priceGate;
          const canLearn = !owned && !locked && !gate && !priceGate && entry.source !== "fate" && s.stones >= price;
          const effectLabel = t ? ({ damage: "傷害", dot: "持續傷害", heal: "恢復氣血", shield: "護盾" } as const)[t.effect] : "";
          const falloff = t ? techniqueFalloff(s.realmIdx, t.realmReq) : 1;
          const eff = t ? effectivePower(t, s.realmIdx) : 0;
          const estDamage = t && (t.effect === "damage" || t.effect === "dot")
            ? Math.round(d.atk * eff * d.skillMul)
            : 0;
          const rows: [string, string][] = t
            ? [
                ["來源", manualSourceLabel(t)],
                ["系別", `${t.element}系`],
                ["效果", effectLabel],
                ["基礎威力", `×${fmt(t.power)}`],
                ["目前威力", falloff < 1 ? `×${fmt(eff)}（境界落差衰減至 ${Math.round(falloff * 100)}%）` : `×${fmt(eff)}`],
                ...(estDamage > 0 ? [[t.effect === "dot" ? "預估每回合傷害" : "預估傷害", `約 ${fmtInt(t.effect === "dot" ? Math.round(estDamage * 0.35) : estDamage)}（含法寶技能加成×${fmt(d.skillMul)}，未計暴擊/弱點）`] as [string, string]] : []),
                ...(t.effect === "heal" ? [["預估恢復", `約 ${fmtInt(d.maxHp * eff)} 氣血`] as [string, string]] : []),
                ...(t.effect === "shield" ? [["預估護罩", `約 ${fmtInt(d.maxHp * eff)}`] as [string, string]] : []),
                ["消耗靈力", `${t.mp}`],
                ["冷卻", t.cd > 0 ? `${t.cd} 回合` : "無"],
                ["學習境界", `${REALMS[t.realmReq]?.name}期`],
                ...(t.contribReq ? [["貢獻需求", `${t.contribReq}（現有 ${fmtInt(s.contribution)}）`] as [string, string]] : []),
              ]
            : x
              ? [
                  ["來源", manualSourceLabel(x)],
                  ["修煉速度", `×${fmt(x.cult)}`],
                  ...(x.atk !== 1 ? [[x.atk > 1 ? "攻擊" : "攻擊（代價）", `×${fmt(x.atk)}`] as [string, string]] : []),
                  ...(x.hp !== 1 ? [[x.hp > 1 ? "氣血上限" : "氣血上限（代價）", `×${fmt(x.hp)}`] as [string, string]] : []),
                  ["學習境界", `${REALMS[x.realmReq]?.name}期`],
                  ...(x.contribReq ? [["貢獻需求", `${x.contribReq}（現有 ${fmtInt(s.contribution)}）`] as [string, string]] : []),
                ]
              : [];
          return (
            <Modal title={`${isTech ? "功法" : "心法"}《${entry.name}》`} onClose={() => setSelectedLearn(null)}>
              <div className="space-y-3 text-sm leading-6">
                <div className="flex items-center gap-3">
                  {t ? <TechniqueIcon id={t.id} size={56} /> : x ? <XinfaIcon id={x.id} size={56} /> : null}
                  <div className="min-w-0 flex-1 break-words font-display text-base font-bold leading-6">{entry.name}</div>
                  {(owned || active || st.tone === "locked" || st.tone === "fate") && (
                    <span className={`tag-nowrap shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold ${toneClass(st.tone)}`}>
                      {st.text}
                    </span>
                  )}
                </div>
                <p>{entry.desc}</p>
                <div className="space-y-1.5">
                  {rows.map(([label, value]) => (
                    <p key={label} className="flex items-center justify-between gap-3 rounded-lg bg-[var(--surface2)] px-3 py-1.5">
                      <span className="tag-nowrap text-[var(--dim)]">{label}</span>
                      <b className="min-w-0 text-right tabular-nums">{value}</b>
                    </p>
                  ))}
                  {!owned && entry.source !== "fate" && (
                    <p className="flex items-center justify-between gap-3 rounded-lg bg-[var(--surface2)] px-3 py-1.5">
                      <span className="tag-nowrap text-[var(--dim)]">價格</span>
                      <b className="tag-nowrap tabular-nums">{price === 0 ? "免費" : `${fmtInt(price)} 靈石`}</b>
                    </p>
                  )}
                  {!owned && entry.source !== "fate" && price > 0 && (
                    <p className="flex items-center justify-between gap-3 rounded-lg bg-[var(--surface2)] px-3 py-1.5">
                      <span className="tag-nowrap text-[var(--dim)]">現有靈石</span>
                      <b className={`tag-nowrap tabular-nums ${s.stones >= price ? "" : "text-red-300"}`}>{fmtInt(s.stones)}</b>
                    </p>
                  )}
                </div>
                {entry.source === "fate" && !owned && (
                  <p className="text-violet-200">機緣秘籍不可購買：深入歷練（深入 6 層以上）或有奇遇，參悟有風險，失敗經脈逆亂。</p>
                )}
                {locked && entry.source !== "fate" && <p className="text-red-300">境界不足：需達{REALMS[entry.realmReq]?.name}期才能{isTech ? "學習" : "修煉"}。</p>}
                {gate && entry.source !== "fate" && <p className="text-red-300">{gate}。</p>}
                {!gate && priceGate && !owned && entry.source !== "fate" && <p className="text-red-300">資格不足：{priceGate}。</p>}
                {!owned && !locked && !gate && !priceGate && entry.source !== "fate" && s.stones < price && <p className="text-red-300">靈石不足，還差 {fmtInt(price - s.stones)}。</p>}
                <div className="flex gap-2">
                  <button type="button" aria-label="關閉詳情" onClick={() => setSelectedLearn(null)} className="min-h-12 rounded-xl bg-black/30 px-4 py-2 font-bold leading-6 text-[var(--dim)]">關閉</button>
                  {!isTech && owned && !active && (
                    <button
                      type="button"
                      aria-label={`運轉心法${entry.name}`}
                      onClick={() => {
                        ctx.update((st2) => {
                          st2.xinfa = entry.id;
                          pushLog(st2, `改運心法《${entry.name}》。`);
                        }, true);
                        ctx.toast(`心法改為《${entry.name}》`);
                        setSelectedLearn(null);
                      }}
                      className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)]"
                    >
                      運轉此心法（免費切換）
                    </button>
                  )}
                  {!owned && entry.source !== "fate" && (
                    <button
                      type="button"
                      aria-label={isTech ? `學習${entry.name}` : `修煉心法${entry.name}`}
                      disabled={!canLearn}
                      onClick={() => {
                        if (price === 0) {
                          ctx.update((st2) => {
                            if (isTech) {
                              if (!st2.techniques.includes(entry.id)) st2.techniques.push(entry.id);
                              const empty = st2.skills.indexOf(null);
                              if (empty >= 0) st2.skills[empty] = entry.id;
                              pushLog(st2, `學得功法《${entry.name}》。`);
                            } else {
                              st2.xinfa = entry.id;
                              st2.learnedXinfas = [...new Set([...(st2.learnedXinfas ?? []), entry.id])];
                              pushLog(st2, `改修心法《${entry.name}》。`);
                            }
                          }, true);
                          ctx.toast(isTech ? `學得《${entry.name}》！` : `心法改為《${entry.name}》`);
                          setSelectedLearn(null);
                        } else {
                          setPendingLearn({ kind: selectedLearn.kind, id: entry.id, name: entry.name, price });
                        }
                      }}
                      className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40"
                    >
                      {locked ? `需${REALMS[entry.realmReq]?.name}期` : gate ? "資格不足" : priceGate ? "資格不足" : s.stones < price ? "靈石不足" : price === 0 ? "免費學習" : `${isTech ? "學習" : "修煉"}・${fmtInt(price)} 靈石`}
                    </button>
                  )}
                </div>
              </div>
            </Modal>
          );
        })()}
        <IntelShop ctx={ctx} source={facility === "palace" ? "palace" : "library"} />
      </div>
    );
  }

  if (facility === "alchemy" || facility === "smithy") {
    return <CraftPanel ctx={ctx} facility={facility} />;
  }

  if (facility === "garden") {
    const left = cooldownLeft(s, "garden");
    return (
      <div>
        <p className="mb-2 text-sm text-[var(--dim)]">{s.sectId === "danxia" ? "丹霞谷藥園靈氣最盛：每 6 分鐘成熟一茬，且產雪蓮、火靈芝等珍稀靈草。" : "藥園靈草每 10 分鐘成熟一茬，宗門不同、產出不同。"}</p>
        <button
          type="button" aria-label="收穫藥園" disabled={left > 0}
          className="h-12 w-full rounded-xl bg-emerald-700 font-bold text-white disabled:opacity-40"
          onClick={() => {
            const pool = s.sectId === "danxia"
              ? ["herb_lingcao", "herb_zhuguo", "herb_huolingzhi", "herb_xuelian"]
              : ["herb_lingcao", "herb_lingcao", "herb_zhuguo"];
            const gains: Record<string, number> = {};
            const count = 3 + Math.floor(Math.random() * 3);
            for (let i = 0; i < count; i++) {
              const id = pool[Math.floor(Math.random() * pool.length)]!;
              gains[id] = (gains[id] ?? 0) + 1;
            }
            ctx.update((st) => {
              for (const [id, n] of Object.entries(gains)) st.items[id] = (st.items[id] ?? 0) + n;
              st.cooldowns.garden = Date.now() + (st.sectId === "danxia" ? 6 : 10) * 60 * 1000;
            }, true);
            playSfx("item");
            ctx.toast(`收穫 ${Object.entries(gains).map(([id, n]) => `${ITEMS[id]?.name}×${n}`).join("、")}`);
          }}
        >
          <span className="flex items-center justify-center gap-2">
            <ItemIcon id="herb_lingcao" size={26} />
            {left > 0 ? `靈草生長中（${cdText(left)}）` : "收穫藥園"}
          </span>
        </button>
      </div>
    );
  }

  if (facility === "arena") {
    const left = cooldownLeft(s, "arena");
    const cost = 30 + s.realmIdx * 40;
    return (
      <div className="space-y-2">
        <button
          type="button" aria-label="演武場苦練" disabled={left > 0 || s.stones < cost}
          className="h-12 w-full rounded-xl bg-[var(--accent)] font-bold text-[var(--on-accent)] disabled:opacity-40"
          onClick={() => {
            const gain = Math.round(derived(s).cultRate * 240);
            ctx.update((st) => {
              st.stones -= cost;
              st.cultivation += gain;
              st.hp = Math.max(1, st.hp - derived(st).maxHp * (st.sectId === "qingyun" ? 0.04 : 0.08));
              st.cooldowns.arena = Date.now() + (st.sectId === "qingyun" ? 3 : 5) * 60 * 1000;
              pushLog(st, `演武場苦練，修為+${fmt(gain)}。`);
            }, true);
            ctx.toast(`苦練完成，修為 +${fmt(gain)}`);
          }}
        >
          {left > 0 ? `調息中（${cdText(left)}）` : `苦練招式（${cost} 靈石，修為大漲）`}
        </button>
        <p className="text-xs leading-5 text-[var(--dim)]">{s.sectId === "qingyun" ? "青雲試劍台：耗靈石與少許氣血（損耗減半），換約 4 分鐘修為，冷卻 3 分鐘。" : "耗靈石與少許氣血，換約 4 分鐘修為，冷卻 5 分鐘。"}</p>
      </div>
    );
  }

  if (facility === "disciples" && sect) {
    return <SectDisciplesPanel ctx={ctx} />;
  }

  if (facility === "tasks") {
    return <SectTasksPanel ctx={ctx} />;
  }

  if (facility === "secret" && sect?.secretName) {
    const left = cooldownLeft(s, "secret");
    const inSecret = Date.now() < s.secretUntil;
    // Core disciples pay contribution; a founding master pays none
    // (their contribution is always 0 in their own sect).
    const cost = s.sectId === "founded" ? 0 : 50;
    return (
      <div>
        <p className="mb-2 text-sm text-[var(--dim)]">
          入{sect.secretName}修煉 10 分鐘，修煉速度×3。{cost > 0 ? `核心弟子入場需貢獻 ${cost}` : "宗主入場不收貢獻"}，冷卻 2 小時，偶有意外收穫。
        </p>
        <button
          type="button" aria-label={`進入${sect.secretName}`} disabled={inSecret || left > 0 || s.contribution < cost}
          className="h-12 w-full rounded-xl bg-gradient-to-br from-violet-600 to-indigo-800 font-bold text-white disabled:opacity-40"
          onClick={() => {
            const lucky = Math.random() < 0.25;
            ctx.update((st) => {
              st.contribution -= cost;
              st.secretUntil = Date.now() + 10 * 60 * 1000;
              st.cooldowns.secret = Date.now() + 2 * 3600 * 1000;
              if (lucky) {
                const eq = randomDropEquip(4, st.realmIdx);
                st.equipment.push(eq);
                pushLog(st, `在${sect.secretName}中尋得${eq.grade}《${eq.name}》！`);
              } else {
                pushLog(st, `進入${sect.secretName}閉關修煉。`);
              }
            }, true);
            ctx.toast(lucky ? "秘境中尋得寶物！修煉速度×3（10分鐘）" : "進入秘境，修煉速度×3（10分鐘）");
          }}
        >
          {inSecret ? `秘境修煉中（剩 ${cdText(Math.ceil((s.secretUntil - Date.now()) / 1000))}）` : left > 0 ? `秘境封閉中（${cdText(left)}）` : s.contribution < cost ? `貢獻不足（需 ${cost}）` : cost > 0 ? `進入${sect.secretName}（貢獻 ${cost}）` : `進入${sect.secretName}`}
        </button>
      </div>
    );
  }

  if (facility === "market") {
    return <MarketPanel ctx={ctx} />;
  }

  return <p className="text-sm text-[var(--dim)]">此設施暫未開放。</p>;
}

function PalacePanel({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const left = cooldownLeft(s, "stipend");
  const stipend = 200 + s.realmIdx * 300;
  return (
    <div className="mb-1">
      <button
        type="button" aria-label="領取皇族俸祿" disabled={left > 0}
        className="h-12 w-full rounded-xl bg-gradient-to-br from-amber-600 to-yellow-800 font-bold text-white disabled:opacity-40"
        onClick={() => {
          ctx.update((st) => {
            st.stones += stipend;
            st.cooldowns.stipend = Date.now() + 3600 * 1000;
            pushLog(st, `領取皇族俸祿靈石 ${stipend}。`);
          }, true);
          playSfx("reward");
            ctx.toast(`俸祿到帳，靈石 +${stipend}`);
        }}
      >
        {left > 0 ? `俸祿下次發放（${cdText(left)}）` : `👑 領取皇族俸祿（${stipend} 靈石）`}
      </button>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">皇室功法七折，心魔年年滋生。</p>
    </div>
  );
}

function IntelShop({ ctx, source }: { ctx: GameCtx; source: "market" | "library" | "tasks" | "palace" }) {
  const s = ctx.state;
  const [pendingIntel, setPendingIntel] = useState<{ loc: MapLocation; fresh: boolean; price: number } | null>(null);
  const anchors = LOCATIONS.filter((l) => s.explored.includes(l.id));
  const range = source === "market" ? 42
    : source === "tasks" ? 85
    : source === "palace" ? 90
    : s.sectId === "tianji" ? 100
    : s.sectId === "founded" ? 55 + (s.sectLevel ?? 1) * 4
    : s.sectId === "alliance" ? 50
    : 70;
  const maxDanger = source === "market" || s.sectId === "alliance" ? 5
    : source === "library" && s.sectId === "tianji" ? 8
    : source === "tasks" || source === "palace" ? 7
    : 6;
  const clue = cooldownLeft(s, "intel-clue") > 0;
  const candidates = LOCATIONS
    .filter((l) => !s.explored.includes(l.id) || (s.intelStale ?? []).includes(l.id))
    .map((l) => ({
      loc: l,
      dist: Math.min(...anchors.map((a) => Math.hypot(a.x - l.x, a.y - l.y)), 999),
      staleKnown: s.explored.includes(l.id),
    }))
    .filter((x) => x.dist <= range && x.loc.danger <= maxDanger)
    .sort((a, b) => a.dist - b.dist);
  const sourceText = source === "market"
    ? "路邊坊市只賣本地鄰近的舊情報，便宜但可能不準；遠方情報要去當地、向宗門買或親自探索。"
    : source === "tasks"
      ? "任務堂情報較新，但遠方險地需貢獻擔保；舊情報不在此出售。"
      : source === "palace"
        ? "皇室情報網較廣，可買新情報，也可買便宜舊情報核實。"
        : s.sectId === "tianji"
          ? "天機閣情報最廣，天下險地皆有卷宗，弟子買情報七折；新情報準確，舊情報便宜但可能過時。"
          : "藏經閣只供應宗門勢力範圍內的情報；新情報準確，舊情報便宜但可能過時。";
  const buy = (loc: MapLocation, fresh: boolean, price: number) => {
    ctx.update((st) => {
      st.stones -= price;
      if (!st.explored.includes(loc.id)) st.explored.push(loc.id);
      st.intelStale = (st.intelStale ?? []).filter((id) => id !== loc.id);
      if (!fresh) st.intelStale.push(loc.id);
      pushLog(st, fresh ? `購得新情報：${loc.name}——${loc.desc}` : `購得舊情報：${loc.name}一帶，記載可能已過時，親自歷練才能核實。`);
    }, true);
    ctx.toast(fresh ? `新情報揭曉：${loc.name}` : `舊情報：${loc.name}（待核實）`);
  };
  return (
    <div>
      {pendingIntel && (
        <PurchaseConfirm
          title={`購買${pendingIntel.fresh ? "新" : "舊"}情報（鄰近未知之地）`}
          price={pendingIntel.price}
          stones={s.stones}
          confirmLabel="確認購買"
          onCancel={() => setPendingIntel(null)}
          onConfirm={() => {
            const p = pendingIntel;
            setPendingIntel(null);
            buy(p.loc, p.fresh, p.price);
          }}
        />
      )}
      <div className="mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-2">
        <span className="text-sm font-bold">地區情報</span>
        {clue && <span className="text-xs text-emerald-300">握有線索，情報折扣中</span>}
      </div>
      <p className="mb-2 text-xs leading-5 text-[var(--dim)]">{sourceText}</p>
      {candidates.length === 0 ? (
        <div className="flex min-h-24 items-center justify-center rounded-lg bg-[var(--surface2)] px-4 py-3 text-center text-sm leading-6 text-[var(--dim)]">
          此處暫無可售的鄰近情報。先歷練鄰近地區、向宗門藏經閣或任務堂打聽，或親自前往探索。
        </div>
      ) : (
        <div className="space-y-1.5">
          {candidates.map(({ loc, dist, staleKnown }) => {
            const tianjiMul = s.sectId === "tianji" ? 0.7 : 1;
            const freshPrice = Math.ceil(loc.intelPrice * INTEL_PRICE_MUL * (clue ? 0.85 : 1) * (staleKnown ? 0.5 : 1) * tianjiMul);
            const stalePrice = Math.ceil(loc.intelPrice * INTEL_PRICE_MUL * (clue ? 0.5 : 0.65) * tianjiMul);
            const contribNeed = source === "tasks" && loc.danger >= 5 ? loc.danger * 20 : 0;
            return (
              <div key={loc.id} className="flex min-h-[104px] flex-col rounded-lg bg-[var(--surface2)] px-3 py-2">
                <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <MapPin size={16} className="shrink-0 text-[var(--dim)]" />
                  <span className="min-w-0 break-words text-sm font-bold leading-5">{staleKnown ? `${loc.name}舊情報待核實` : "鄰近未知之地情報"}</span>
                  <span className="ml-auto shrink-0 whitespace-nowrap text-xs leading-5 text-[var(--dim)]">兇險 {"◆".repeat(loc.danger)}・距 {Math.round(dist)}</span>
                </div>
                <p className="break-words text-xs leading-5 text-[var(--dim)]">
                  {staleKnown ? "舊記載可能不準，買新情報或親自歷練可核實。" : "買下後揭曉名稱；舊情報的兇險與產出可能已變。"}
                  {contribNeed > 0 ? ` 任務堂需貢獻 ${contribNeed} 擔保。` : ""}
                </p>
                <div className="mt-auto grid grid-cols-2 gap-2 pt-1">
                  {source !== "market" ? (
                    <button type="button" aria-label={`購買新情報${freshPrice}靈石`} disabled={s.stones < freshPrice || s.contribution < contribNeed} onClick={() => setPendingIntel({ loc, fresh: true, price: freshPrice })} className="min-h-10 rounded-full bg-[var(--accent)] px-2 py-2 text-xs font-bold leading-4 text-[var(--on-accent)] disabled:opacity-40">
                      新情報 {fmtInt(freshPrice)} 靈石
                    </button>
                  ) : <span className="flex min-h-10 items-center justify-center rounded-full bg-black/25 px-2 py-2 text-center text-xs leading-4 text-[var(--dim)]">坊市無新情報</span>}
                  {source !== "tasks" && !staleKnown ? (
                    <button type="button" aria-label={`購買舊情報${stalePrice}靈石`} disabled={s.stones < stalePrice} onClick={() => setPendingIntel({ loc, fresh: false, price: stalePrice })} className="min-h-10 rounded-full bg-[var(--surface)] px-2 py-2 text-xs font-bold leading-4 disabled:opacity-40">
                      舊情報 {fmtInt(stalePrice)} 靈石
                    </button>
                  ) : <span className="flex min-h-10 items-center justify-center rounded-full bg-black/25 px-2 py-2 text-center text-xs leading-4 text-[var(--dim)]">{staleKnown ? "親自歷練也可核實" : "任務堂不賣舊情報"}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ================= 緣 (exploration map + battle) =================

interface Enemy {
  name: string;
  hp: number;
  maxHp: number;
  atk: number;
  /** 戰力：與玩家同一公式（enemyPowerFor），顯示即實際。 */
  power: number;
  danger: number;
  /** 區域適合境界：敵人強度是區域絕對值，不隨玩家境界縮放。 */
  tier: number;
  weakness: string;
  bonusStones?: number;
  bonusItems?: Record<string, number>;
  top?: boolean;
  dropDefId?: string;
}

const WEAKNESS_ELEMENTS = ["金", "火", "水", "木", "土", "雷", "冰", "風"];
function weaknessOf(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return WEAKNESS_ELEMENTS[h % WEAKNESS_ELEMENTS.length] ?? "火";
}

/** 機緣選項的代價／風險線索（不劇透隨機結果，只助決策）。 */
function choiceClue(o: ExploreResolvedChoice): string {
  const parts: string[] = [];
  if (o.disabledReason) parts.push(o.disabledReason);
  else if (o.hint) parts.push(o.hint);
  const label = o.label;
  const price = label.match(/(\d+)\s*靈石/);
  if (price && !parts.some((x) => x.includes("靈石"))) parts.push(`代價：靈石 ${price[1]}`);
  if (/強行|冒險|硬闖|潛入|追去|出手|迎戰|放出氣息|入塚|開採|搜刮/.test(label)) parts.push("風險：可能受傷或觸發戰鬥，收穫較豐");
  else if (/買|拍|寄賣|賣/.test(label)) parts.push("收穫看運氣，可能撿漏也可能虧本");
  else if (/離開|繞道|放棄|不追|不感興趣|記下位置|改日/.test(label)) parts.push("較安全，但可能錯過收穫");
  else if (/小心|觀察|遠程|慢慢|謹慎|穩妥|警戒/.test(label)) parts.push("較穩妥，收穫可能較少");
  else if (parts.length === 0) parts.push("結果依屬性與運氣，可能得素材、靈石或聲望變化");
  return parts.join("・");
}

interface ExploreSession {
  loc: MapLocation;
  depth: number;
  log: string[];
  bag: Record<string, number>;
  bagStones: number;
  bagEquip: EquipInstance[];
  recent: string[];
  choiceGap: number;
  /** Life the run belongs to; a restored run from another life is
   *  discarded instead of resurrecting. */
  life?: number;
  /** Server-issued exploration session id (beginExploration):
   *  proves location/depth for 改資質機緣 and battle sessions. */
  serverSessionId?: string;
}

// While a run is live the bottom tab bar is locked to 緣/歷練 (App
// enforces it from the phase ExploreTab reports), so the player
// cannot slip away mid-choice/battle to heal, cultivate or shop.
// The session is also persisted to localStorage: leaving the window
// or reloading mid-run restores the run (and the lock) instead of
// losing the pending stones or stranding the player. Choice /
// encounter / battle sub-state is deliberately not persisted — a
// reload lands back on the safe exploration view, where 終止歷練 is
// available again. Loot itself is deposited into the save the
// moment it is gained (below), so nothing already won can be lost
// or duplicated by a restore.
const EXPLORE_SESSION_KEY = "xiu-explore-session-v1";

function loadPersistedExploreSession(): ExploreSession | null {
  try {
    const raw = localStorage.getItem(EXPLORE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const loc = LOCATIONS.find((l) => l.id === parsed.locId);
    if (!loc) return null;
    const num = (v: unknown, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    return {
      loc,
      depth: Math.max(0, Math.floor(num(parsed.depth, 0))),
      log: Array.isArray(parsed.log)
        ? parsed.log.filter((x): x is string => typeof x === "string").slice(0, 60)
        : [],
      bag: parsed.bag && typeof parsed.bag === "object"
        ? (parsed.bag as Record<string, number>)
        : {},
      bagStones: Math.max(0, Math.floor(num(parsed.bagStones, 0))),
      bagEquip: Array.isArray(parsed.bagEquip)
        ? (parsed.bagEquip as EquipInstance[])
        : [],
      recent: Array.isArray(parsed.recent)
        ? parsed.recent.filter((x): x is string => typeof x === "string")
        : [],
      choiceGap: Math.max(0, Math.floor(num(parsed.choiceGap, 0))),
      life: typeof parsed.life === "number" ? parsed.life : undefined,
      serverSessionId: typeof parsed.serverSessionId === "string" ? parsed.serverSessionId : undefined,
    };
  } catch {
    return null;
  }
}

let exploreSessionCache: ExploreSession | null = loadPersistedExploreSession();
/** True once after a reload restored a run, so ExploreTab can tell
 *  the player the run (and the tab lock) is back. */
let exploreRestoredPending = exploreSessionCache !== null;

/** A live (or restored) run exists: App starts on 緣, locked. */
export function hasExploreSession(): boolean {
  return exploreSessionCache !== null;
}

/** Direct new life / reset: the old life's run must never resurrect. */
export function clearExploreSession() {
  exploreSessionCache = null;
  exploreRestoredPending = false;
  try { localStorage.removeItem(EXPLORE_SESSION_KEY); } catch { /* ignore */ }
}

export function ExploreTab({ ctx }: { ctx: GameCtx }) {
  const s = ctx.state;
  const [selected, setSelected] = useState<MapLocation>(LOCATIONS[0]!);
  const [session, setSession] = useState<ExploreSession | null>(exploreSessionCache);
  useEffect(() => {
    exploreSessionCache = session;
    try {
      if (session) {
        localStorage.setItem(EXPLORE_SESSION_KEY, JSON.stringify({
          locId: session.loc.id,
          depth: session.depth,
          log: session.log,
          bag: session.bag,
          bagStones: session.bagStones,
          bagEquip: session.bagEquip,
          recent: session.recent,
          choiceGap: session.choiceGap,
          life: session.life,
          serverSessionId: session.serverSessionId,
        }));
      } else {
        localStorage.removeItem(EXPLORE_SESSION_KEY);
      }
    } catch { /* storage unavailable: run still lives in memory */ }
  }, [session]);
  useEffect(() => {
    // Death ends the run (loot already deposited; pending stones are
    // forfeited with the life) and a restored run from a previous
    // life is discarded — either way the tab lock releases.
    if (session && (s.dead || (session.life !== undefined && session.life !== s.life))) {
      exploreSessionCache = null;
      exploreRestoredPending = false;
      try { localStorage.removeItem(EXPLORE_SESSION_KEY); } catch { /* ignore */ }
      setSession(null);
    }
  }, [s.dead, s.life, session]);
  useEffect(() => {
    if (exploreRestoredPending && session && !s.dead) {
      exploreRestoredPending = false;
      ctx.toast("歷練已恢復：分頁鎖定中，終止歷練返回後解鎖。");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [enemy, setEnemy] = useState<Enemy | null>(null);
  const [enemyFirstStrike, setEnemyFirstStrike] = useState(false);
  // Wild beast encounter: ask 應戰 / 逃避 in an extra window first —
  // battle never starts without the player's say-so (ambushes from a
  // chosen risk and explicit challenges are the exception).
  const [encounter, setEncounter] = useState<Enemy | null>(null);
  const [fleeBusy, setFleeBusy] = useState(false);
  const [aptitudeBusy, setAptitudeBusy] = useState(false);
  const aptitudeOpRef = useRef<string | null>(null);
  // Server-issued 改資質機緣 token awaiting presentation / settlement.
  const pendingAptitudeRef = useRef<{ opportunityId: string; kind: string } | null>(null);
  const aptitudeRollInFlightRef = useRef(false);
  // Server-issued 機緣秘籍 token awaiting presentation / settlement.
  const pendingFateRef = useRef<{ opportunityId: string } | null>(null);
  const fateRollInFlightRef = useRef(false);
  const fateOpRef = useRef<string | null>(null);
  const [confirmDangerId, setConfirmDangerId] = useState<string | null>(null);
  const [choice, setChoice] = useState<ResolvedExploreEvent | null>(null);
  const [, setTick] = useState(0);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const busyRef = useRef(false);
  busyRef.current = !!enemy || !!choice || !!encounter;

  // Tab lock: report the live phase so App greys out every other
  // bottom tab until the run is terminated. No cleanup unlock on
  // unmount — going back to the menu or hiding the window must not
  // release the lock; only ending the run (or death / a new life,
  // handled in App) reports "none".
  const lockPhase: ExploreLockPhase = !session || s.dead
    ? "none"
    : enemy
      ? "battle"
      : encounter
        ? "encounter"
        : choice
          ? "choice"
          : "explore";
  useEffect(() => {
    ctx.setExploreLock(lockPhase);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockPhase]);

  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    setBgmScene(enemy ? "battle" : "explore");
  }, [enemy]);
  // Pause idle HP/MP regen while a beast is in front of you or battle
  // is running: waiting must not recover. Cleared on unmount/death.
  useEffect(() => {
    ctx.setBattleActive(!!enemy || !!encounter);
    return () => ctx.setBattleActive(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enemy, encounter]);
  const cdLeft = cooldownLeft(s, "explore");
  const known = s.explored.includes(selected.id);

  // Server exploration session: issued when a run starts (and
  // re-presented after a reload, preserving its depth proof).
  // 改資質機緣 and battle sessions present it; without it those
  // settlements cannot claim location/depth or full-value death.
  const exploreSessionReqRef = useRef<string>("");
  useEffect(() => {
    if (!session || session.serverSessionId || s.dead) return;
    const key = `${session.loc.id}:${session.life ?? s.life}`;
    if (exploreSessionReqRef.current === key) return;
    exploreSessionReqRef.current = key;
    void api.beginExploration({ opId: uid(), locationId: session.loc.id })
      .then((res) => {
        if (res.ok && res.sessionId) {
          const sid = res.sessionId;
          setSession((prev) => (prev && prev.loc.id === session.loc.id
            ? { ...prev, serverSessionId: sid }
            : prev));
        } else {
          exploreSessionReqRef.current = "";
        }
      })
      .catch(() => { exploreSessionReqRef.current = ""; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.loc.id, session?.serverSessionId, s.dead]);

  // Single-use battle session, issued when a battle starts inside
  // the exploration session. The promise is handed to BattleModal
  // so a lethal blow in the first round still presents it.
  const battleSessionPromiseRef = useRef<Promise<string>>(Promise.resolve(""));
  const battleSessionKeyRef = useRef<string>("");
  useEffect(() => {
    if (!enemy) {
      battleSessionKeyRef.current = "";
      battleSessionPromiseRef.current = Promise.resolve("");
      return;
    }
    const exploreId = session?.serverSessionId ?? "";
    if (!exploreId) return;
    const key = `${enemy.name}:${enemy.tier}:${enemy.top ? 1 : 0}:${exploreId}`;
    if (battleSessionKeyRef.current === key) return;
    battleSessionKeyRef.current = key;
    battleSessionPromiseRef.current = api.beginBattle({
      opId: uid(), exploreSessionId: exploreId,
      enemyName: enemy.name, enemyTier: enemy.tier, top: !!enemy.top,
    }).then((res) => (res.ok && res.sessionId ? res.sessionId : ""))
      .catch(() => "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enemy, session?.serverSessionId]);

  const startExplore = (loc: MapLocation) => {
    pendingAptitudeRef.current = null;
    pendingFateRef.current = null;
    setSession({
      loc,
      depth: 0,
      log: [`你踏入${s.explored.includes(loc.id) ? loc.name : "這片未知之地"}，${loc.danger >= 5 ? "煞氣撲面，兇險異常。" : "小心翼翼地探索起來。"}`],
      bag: {},
      bagStones: 0,
      bagEquip: [],
      recent: [],
      choiceGap: 0,
      life: s.life,
    });
  };

  const endExplore = () => {
    const sess = sessionRef.current;
    if (!sess) return;
    pendingAptitudeRef.current = null;
    pendingFateRef.current = null;
    const birth = BIRTHPLACES[s.birthplace];
    const tax = s.sectId ? (SECTS[s.sectId]?.tax ?? birth?.exploreTax ?? 0.15) : 0;
    const taxed = Math.floor(sess.bagStones * tax);
    const cdMul = s.sectId ? (birth?.exploreCdMul ?? 1.5) : (birth?.exploreCdMul ?? 1);
    // 調息整體降低（約舊制一半）：25 秒起、深入每層 +10 秒，
    // 宗門門規較久、散修較短，上限 5 分鐘；仍保留冷卻防無限刷。
    const cdSec = Math.min(300, Math.round((25 + sess.depth * 10) * cdMul));
    const wasStale = (s.intelStale ?? []).includes(sess.loc.id);
    const repGain = sess.depth >= 8 ? 2 : 1;
    const lootSummary = Object.entries(sess.bag)
      .map(([id, n]) => `${ITEMS[id]?.name ?? id}×${n}`)
      .join("、");
    ctx.update((st) => {
      // Items/equipment were deposited into the bag as they were
      // gained; only stones (with sect tax) settle on return, so
      // nothing is ever deposited twice.
      st.stones += sess.bagStones - taxed;
      if (taxed > 0) st.contribution += Math.ceil(taxed / 2);
      if (!st.explored.includes(sess.loc.id)) st.explored.push(sess.loc.id);
      st.intelStale = (st.intelStale ?? []).filter((id) => id !== sess.loc.id);
      st.reputation = (st.reputation ?? 0) + repGain;
      st.stats.explorations += 1;
      st.cooldowns.explore = Date.now() + cdSec * 1000;
      pushLog(st, `歷練${sess.loc.name}歸來，深入 ${sess.depth} 層，聲望+${repGain}${lootSummary ? `，收穫 ${lootSummary} 已入背包` : ""}。${wasStale ? "舊情報已親自核實修正。" : ""}`);
    }, true);
    setSession(null);
    playSfx("item");
    ctx.toast(
      `歷練歸來：靈石+${sess.bagStones - taxed}、聲望+${repGain}${lootSummary ? `，${lootSummary} 已在背包` : ""}${taxed ? `（上繳宗門 ${taxed}，貢獻+${Math.ceil(taxed / 2)}）` : ""}${wasStale ? "，舊情報已核實" : ""}，調息 ${cdText(cdSec)}`,
    );
  };

  type BattleSpec = { name: string; scale: number; dangerBonus?: number; bonusStones?: number; bonusItems?: Record<string, number>; tier?: number; weakness?: string; top?: boolean; dropDefId?: string; atkMul?: number };
  const makeEnemy = (sess: ExploreSession, depth: number, spec?: BattleSpec): Enemy => {
    const name = spec?.name ?? sess.loc.enemies[Math.floor(Math.random() * sess.loc.enemies.length)]!;
    const danger = sess.loc.danger + (spec?.dangerBonus ?? 0);
    // 敵人強度看區域適合境界（絕對值），不隨玩家境界縮放：
    // 低階區的妖獸對高境界玩家就是弱（但收益也低），高階區越級有真風險。
    const tier = spec?.tier ?? sess.loc.tier;
    // 共用校準公式（cultivation.ts enemyStatsFor）：同境有威脅打得過、
    // 跨大境界明顯危險、低境不一擊秒、頂尖明顯高；個體隨機 ±10% 左右，
    // 顯示的攻擊／戰力就是實際結算的數字。
    const base = enemyStatsFor({
      tier, danger: sess.loc.danger, depth,
      scale: spec?.scale ?? 1, top: !!spec?.top, atkMul: spec?.atkMul,
    });
    const maxHp = Math.round(base.maxHp * (0.9 + Math.random() * 0.2));
    const atk = Math.round(base.atk * (0.92 + Math.random() * 0.16));
    const weakness = spec?.weakness ?? weaknessOf(name);
    return {
      name, hp: maxHp, maxHp, atk,
      power: enemyPowerFor(tier, maxHp, atk),
      danger,
      tier,
      weakness,
      bonusStones: spec?.bonusStones,
      bonusItems: spec?.bonusItems,
      top: spec?.top,
      dropDefId: spec?.dropDefId,
    };
  };

  const startBattle = (sess: ExploreSession, depth: number, spec?: BattleSpec, firstStrike = false) => {
    const foe = makeEnemy(sess, depth, spec);
    setSession((prev) => (prev ? { ...prev, depth, log: [`⚔️ ${spec?.top ? "頂尖敵人" : ""}${foe.name}攔住去路（約${REALMS[foe.tier]?.name}期實力，弱點${foe.weakness}系），戰鬥一觸即發！`, ...prev.log].slice(0, 60) } : prev));
    setEnemyFirstStrike(firstStrike);
    setEnemy(foe);
  };

  /** Wild encounter: extra window asks 應戰 or 逃避 before any battle. */
  const askEncounter = (sess: ExploreSession, depth: number) => {
    const foe = makeEnemy(sess, depth);
    setSession((prev) => (prev ? { ...prev, depth, log: [`👀 前方出現${foe.name}（約${REALMS[foe.tier]?.name}期實力，弱點${foe.weakness}系），牠尚未發現你。應戰還是逃避？`, ...prev.log].slice(0, 60) } : prev));
    setEncounter(foe);
  };

  const fleeEncounter = async () => {
    const foe = encounter;
    if (!foe || fleeBusy) return;
    setFleeBusy(true);
    try {
      // Server rolls the escape; the chance shown came from the same
      // shared formula. Failure = beast strikes first in battle.
      const res = await api.attemptFlee({
        opId: uid(), enemyTier: foe.tier, danger: foe.danger,
        top: !!foe.top, attempts: 0,
      });
      if (!res.ok) {
        ctx.toast(res.error ?? "逃跑判定失敗，請再試一次。");
        return;
      }
      setEncounter(null);
      if (res.escaped) {
        playSfx("flee");
        setSession((p) => (p ? { ...p, choiceGap: 2, log: [`🏃 你屏息繞開${foe.name}，成功逃避，繼續歷練。`, ...p.log].slice(0, 60) } : p));
      } else {
        setSession((p) => (p ? { ...p, log: [`⚠️ 逃避失敗！${foe.name}察覺你的氣息，搶先撲來——被迫應戰！`, ...p.log].slice(0, 60) } : p));
        setEnemyFirstStrike(true);
        setEnemy(foe);
      }
    } catch {
      ctx.toast("連線中斷，逃跑尚未判定，請再試一次。");
    } finally {
      setFleeBusy(false);
    }
  };

  const chooseExplore = (event: ResolvedExploreEvent, option: ExploreResolvedChoice) => {
    const sess = sessionRef.current;
    if (!sess || option.disabledReason || aptitudeBusy) return;
    if (option.aptitude) {
      // 改資質機緣：伺服器結算（地點/深入/冷卻/上限/成功與身死判定），
      // 前端不直接改靈根體質。opId 保留到回應落地，斷線重選取回同一結果。
      const { kind, target } = option.aptitude;
      const locId = sess.loc.id;
      const depth = sess.depth;
      setAptitudeBusy(true);
      void (async () => {
        try {
          await ctx.saveNow();
          const opId = aptitudeOpRef.current ?? uid();
          aptitudeOpRef.current = opId;
          let exploreSessionId = sess.serverSessionId ?? "";
          if (!exploreSessionId) {
            const issued = await api.beginExploration({ opId: uid(), locationId: locId })
              .catch(() => null);
            if (issued?.ok && issued.sessionId) {
              exploreSessionId = issued.sessionId;
              setSession((prev) => (prev && prev.loc.id === locId
                ? { ...prev, serverSessionId: exploreSessionId }
                : prev));
            }
          }
          const res = await api.attemptAptitudeEvent({
            opId,
            eventKind: kind as "spirit_spring" | "thunder_temper" | "dragon_blood" | "ancient_legacy",
            locationId: locId,
            depth,
            target,
            sessionId: exploreSessionId,
            opportunityId: pendingAptitudeRef.current?.opportunityId ?? "",
          });
          if (!res.ok) {
            aptitudeOpRef.current = null;
            pendingAptitudeRef.current = null;
            ctx.toast(res.error ?? "機緣無法結算。");
            return;
          }
          aptitudeOpRef.current = null;
          pendingAptitudeRef.current = null;
          if (res.stateJson) ctx.replaceState(res.stateJson);
          ctx.update((st) => markEventSeen(st, event.id, option.label), true);
          playSfx(res.success ? "breakthrough" : "fail");
          setSession((prev) => prev ? {
            ...prev,
            depth: Math.max(0, prev.depth + option.depthDelta),
            choiceGap: 2,
            recent: [...prev.recent, event.id].slice(-12),
            log: [`【${event.title}】${res.message}`, ...prev.log].slice(0, 60),
          } : prev);
          setChoice(null);
          ctx.toast(res.message);
        } catch {
          ctx.toast("連線中斷，機緣結果尚未取回；再選一次同一選項即可取回同一結果，不會重骰。");
        } finally {
          setAptitudeBusy(false);
        }
      })();
      return;
    }
    if (option.fateManual) {
      // 機緣秘籍：伺服器結算參悟（成功學得功法/心法、失敗重傷心魔），
      // 前端不直接寫入已學清單。opId 保留到回應落地，斷線重選取回同一結果。
      const depth = sess.depth;
      setAptitudeBusy(true);
      void (async () => {
        try {
          await ctx.saveNow();
          const opId = fateOpRef.current ?? uid();
          fateOpRef.current = opId;
          const res = await api.attemptFateManual({
            opId,
            opportunityId: pendingFateRef.current?.opportunityId ?? "",
            sessionId: sess.serverSessionId ?? "",
            depth,
          });
          if (!res.ok) {
            fateOpRef.current = null;
            pendingFateRef.current = null;
            ctx.toast(res.error ?? "機緣無法結算。");
            return;
          }
          fateOpRef.current = null;
          pendingFateRef.current = null;
          if (res.stateJson) ctx.replaceState(res.stateJson);
          ctx.update((st) => markEventSeen(st, event.id, option.label), true);
          playSfx(res.success ? "breakthrough" : "fail");
          setSession((prev) => prev ? {
            ...prev,
            choiceGap: 2,
            recent: [...prev.recent, event.id].slice(-12),
            log: [`【${event.title}】${res.message}`, ...prev.log].slice(0, 60),
          } : prev);
          setChoice(null);
          ctx.toast(res.message);
        } catch {
          ctx.toast("連線中斷，機緣結果尚未取回；再選一次同一選項即可取回同一結果，不會重骰。");
        } finally {
          setAptitudeBusy(false);
        }
      })();
      return;
    }
    if (event.category === "機緣秘籍" && pendingFateRef.current) {
      const opportunityId = pendingFateRef.current.opportunityId;
      pendingFateRef.current = null;
      void api.declineFateManual({ opportunityId }).catch(() => {});
    }
    if (event.category === "改資質機緣" && pendingAptitudeRef.current) {
      // Safe choice: spend the server token without settlement so
      // the same opportunity is not re-presented.
      const opportunityId = pendingAptitudeRef.current.opportunityId;
      pendingAptitudeRef.current = null;
      void api.declineAptitudeOpportunity({ opportunityId }).catch(() => {});
    }
    // Apply once on a clone: the 取得/失去明細 in the log is the
    // exact diff committed to the backpack (bag items/equipment
    // enter in the same transaction as the choice itself — never
    // held only in session memory; bag stones settle on return).
    const beforeChoice = structuredClone(ctx.state);
    const afterChoice = structuredClone(ctx.state);
    option.applyState(afterChoice);
    for (const [id, n] of Object.entries(option.bagItems)) {
      afterChoice.items[id] = (afterChoice.items[id] ?? 0) + n;
    }
    afterChoice.equipment.push(...option.bagEquip);
    afterChoice.hp = Math.max(1, Math.min(derived(afterChoice).maxHp, afterChoice.hp));
    afterChoice.mp = Math.max(0, Math.min(derived(afterChoice).maxMp, afterChoice.mp));
    afterChoice.stones = Math.max(0, afterChoice.stones);
    afterChoice.recentEvents = [...(afterChoice.recentEvents ?? []), event.id].slice(-12);
    markEventSeen(afterChoice, event.id, option.label);
    const choiceSummary = eventChangeSummary(beforeChoice, afterChoice, option.bagStones);
    ctx.update((st) => { Object.assign(st, afterChoice); }, true);
    const depth = Math.max(0, sess.depth + option.depthDelta);
    setSession((prev) => {
      if (!prev) return prev;
      const bag = { ...prev.bag };
      for (const [id, n] of Object.entries(option.bagItems)) bag[id] = (bag[id] ?? 0) + n;
      return {
        ...prev,
        depth,
        bag,
        bagStones: prev.bagStones + option.bagStones,
        bagEquip: [...prev.bagEquip, ...option.bagEquip],
        recent: [...prev.recent, event.id].slice(-12),
        choiceGap: 2,
        log: [choiceSummary ? `${option.outcome}（${choiceSummary}）` : option.outcome, ...prev.log].slice(0, 60),
      };
    });
    setChoice(null);
    if (choiceSummary) ctx.toast(choiceSummary);
    if (option.bagStones > 0 || Object.keys(option.bagItems).length > 0 || option.bagEquip.length > 0) playSfx("item");
    if (option.battle) {
      const nextSess = { ...sess, depth };
      setTimeout(() => startBattle(nextSess, depth, option.battle), 350);
    }
  };

  // Exploration ticker: narration and resource gains interspersed with
  // frequent choice events and battles; a short gap after each choice
  // keeps the density high without spamming decision screens.
  useEffect(() => {
    if (!session) return;
    const t = setInterval(() => {
      const sess = sessionRef.current;
      if (!sess || busyRef.current) return;
      // 改資質機緣：server-rolled rarity. Present an issued token as
      // soon as the player is free; otherwise ask the server to roll
      // (it rate-limits rolls per session, so tick-rate calls are
      // just polling for the next allowed roll).
      if (pendingAptitudeRef.current && sess.choiceGap <= 0) {
        const pending = pendingAptitudeRef.current;
        const ev = aptitudeExploreEvent(pending.kind, ctx.state, sess.loc, sess.depth);
        if (ev) {
          setSession((prev) => (prev ? { ...prev, log: [`【${ev.title}】${ev.text}`, ...prev.log].slice(0, 60) } : prev));
          setChoice(ev);
          return;
        }
        pendingAptitudeRef.current = null;
      }
      if (!pendingAptitudeRef.current && sess.serverSessionId && sess.depth >= 5
        && sess.choiceGap <= 0 && !aptitudeRollInFlightRef.current) {
        aptitudeRollInFlightRef.current = true;
        const sessionId = sess.serverSessionId;
        const rollDepth = sess.depth;
        void api.rollAptitudeOpportunity({ sessionId, depth: rollDepth })
          .then((res) => {
            if (res.ok && res.opportunityId && res.eventKind
              && sessionRef.current?.serverSessionId === sessionId) {
              pendingAptitudeRef.current = {
                opportunityId: res.opportunityId, kind: res.eventKind,
              };
            }
          })
          .catch(() => {})
          .finally(() => { aptitudeRollInFlightRef.current = false; });
      }
      // 機緣秘籍： same server-rolled rarity pattern as 改資質機緣.
      if (pendingFateRef.current && sess.choiceGap <= 0 && !pendingAptitudeRef.current) {
        const ev = fateManualExploreEvent(ctx.state, sess.loc, sess.depth);
        setSession((prev) => (prev ? { ...prev, log: [`【${ev.title}】${ev.text}`, ...prev.log].slice(0, 60) } : prev));
        setChoice(ev);
        return;
      }
      if (!pendingFateRef.current && sess.serverSessionId && sess.depth >= 6
        && sess.choiceGap <= 0 && !fateRollInFlightRef.current) {
        fateRollInFlightRef.current = true;
        const sessionId = sess.serverSessionId;
        const rollDepth = sess.depth;
        void api.rollFateManual({ sessionId, depth: rollDepth })
          .then((res) => {
            if (res.ok && res.opportunityId
              && sessionRef.current?.serverSessionId === sessionId) {
              pendingFateRef.current = { opportunityId: res.opportunityId };
            }
          })
          .catch(() => {})
          .finally(() => { fateRollInFlightRef.current = false; });
      }
      const d = derived(ctx.state);
      const luck = Math.min(1.8, d.luckMul);
      const roll = Math.random();
      const depth = sess.depth + 1;
      const gap = Math.max(0, sess.choiceGap - 1);
      const addLog = (line: string, patch?: Partial<ExploreSession>) =>
        setSession((prev) => (prev ? { ...prev, ...patch, depth, choiceGap: gap, log: [line, ...prev.log].slice(0, 60) } : prev));

      if (roll < 0.22) {
        addLog(exploreFlavor(sess.loc));
      } else if (roll < 0.22 + 0.2 * luck) {
        const itemId = sess.loc.loot[Math.floor(Math.random() * sess.loc.loot.length)]!;
        const n = 1 + (Math.random() < 0.3 ? 1 : 0);
        // Deposit straight into the bag (and save) at discovery.
        ctx.update((st) => {
          st.items[itemId] = (st.items[itemId] ?? 0) + n;
        }, true);
        addLog(`發現${ITEMS[itemId]?.name}×${n}，已入背包。`, {
          bag: { ...sess.bag, [itemId]: (sess.bag[itemId] ?? 0) + n },
        });
      } else if (roll < 0.56) {
        const stones = Math.max(1, Math.round(
          regionStoneBase(sess.loc.tier) * (0.85 + sess.loc.danger * 0.06) *
          overLevelFactor(ctx.state.realmIdx, sess.loc.tier) * (0.7 + Math.random() * 0.9),
        ));
        addLog(`在石縫中尋得靈石 ${stones}，收入行囊。`, { bagStones: sess.bagStones + stones });
      } else if (roll < 0.82 && sess.choiceGap <= 0) {
        const ev = pickExploreEvent(ctx.state, sess.loc, depth, [...sess.recent, ...(ctx.state.recentEvents ?? [])]);
        if (ev) {
          setSession((prev) => (prev ? { ...prev, depth, log: [`【${ev.title}】${ev.text}`, ...prev.log].slice(0, 60) } : prev));
          setChoice(ev);
        } else {
          addLog(exploreFlavor(sess.loc));
        }
      } else if (roll < 0.82) {
        addLog(exploreFlavor(sess.loc));
      } else if (sess.choiceGap <= 0 && Math.random() < 0.22 + sess.loc.danger * 0.02) {
        // 頂尖敵人先警告再抉擇，絕不無預警開戰。
        const topEv = topEncounterEvent(ctx.state, sess.loc, depth);
        if (topEv) {
          setSession((prev) => (prev ? { ...prev, depth, log: [`⚠️【${topEv.title}】${topEv.text}`, ...prev.log].slice(0, 60) } : prev));
          setChoice(topEv);
        } else {
          askEncounter(sess, depth);
        }
      } else {
        askEncounter(sess, depth);
      }
    }, 2600);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!session]);

  if (session) {
    const lootChips: { key: string; label: string; icon: ReactNode }[] = [
      { key: "stones", label: `靈石 ${fmtInt(session.bagStones)}（待結算）`, icon: <StoneIcon size={20} /> },
      ...Object.entries(session.bag).map(([id, n]) => ({
        key: `item-${id}`,
        label: `${ITEMS[id]?.name ?? id}×${n}`,
        icon: <ItemIcon id={id} size={20} />,
      })),
      ...session.bagEquip.map((e) => ({
        key: `equip-${e.id}`,
        label: `${e.grade}《${e.name}》${artifactKindLabel(e) ? `・${artifactKindLabel(e)}` : ""}`,
        icon: <EquipIcon slot={e.slot} grade={e.grade} size={20} name={e.name} variant={e.iconVariant} />,
      })),
    ];
    const suit = regionSuitability(session.loc, s.realmIdx);
    return (
      <div className="flex h-full min-h-[480px] flex-col px-4 pb-3 pt-3">
        <div className="flex min-h-8 shrink-0 items-center justify-between gap-2">
          <h2 className="min-w-0 break-words font-display text-xl font-black leading-7">{s.explored.includes(session.loc.id) ? session.loc.name : "未知之地"}{(s.intelStale ?? []).includes(session.loc.id) ? "（舊情報待核實）" : ""}</h2>
          <span className="flex shrink-0 flex-wrap items-center justify-end gap-x-1 text-sm leading-6 text-[var(--dim)]">
            <span className="tag-nowrap inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-950/50 px-2 py-0.5 text-xs font-bold leading-5 text-amber-200">
              <Lock size={12} aria-hidden="true" /> 分頁鎖定
            </span>
            <span className="tag-nowrap">適合{REALMS[session.loc.tier]?.name}期</span>
            <span aria-hidden="true">・</span>
            <span className="tag-nowrap tabular-nums">深入 {session.depth} 層</span>
          </span>
        </div>
        <div className="mt-1.5 grid shrink-0 grid-cols-2 gap-3">
          <Bar label="氣血" value={s.hp} max={derived(s).maxHp} color="#e05545" />
          <Bar label="靈力" value={s.mp} max={derived(s).maxMp} color="#38bdf8" />
        </div>
        {/* 收穫框：整詞標籤換行，長內容在固定框內捲動，不切字 */}
        <div className="mt-2.5 flex h-[84px] shrink-0 flex-col overflow-hidden rounded-2xl bg-[var(--surface)] p-3">
          <div className="shrink-0 text-xs leading-5 text-[var(--dim)]">本次收穫（丹藥・素材・裝備已入背包，靈石返回結算）</div>
          <div className="fixed-scroll scroll-fade mt-1 flex min-h-0 flex-1 flex-wrap content-start gap-1.5 pr-1">
            {lootChips.map((chip) => (
              <span key={chip.key} className="tag-nowrap inline-flex items-center gap-1.5 rounded-full bg-[var(--surface2)] py-0.5 pl-1 pr-2 text-[13px] font-medium leading-5 tabular-nums">
                {chip.icon}
                {chip.label}
              </span>
            ))}
            {session.bagStones === 0 && Object.keys(session.bag).length === 0 && session.bagEquip.length === 0 && (
              <span className="text-sm leading-6 text-[var(--dim)]">尚無收穫，繼續深入……</span>
            )}
          </div>
        </div>

        {/* 機緣／抉擇／妖獸遭遇一律在額外視窗呈現（下方 modal），
            歷練頁本身保持固定版面，選完回到原位繼續推進。 */}
        <div className="mt-2.5 flex min-h-[150px] flex-[1.15] flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center text-center">
            <div className="font-display text-lg font-bold text-[var(--dim)]">
              {choice ? "機緣抉擇中" : encounter ? "妖獸遭遇" : enemy ? "戰鬥中" : "歷練推進中"}
            </div>
            <div className="mt-1 flex max-w-sm items-start justify-center gap-2">
              <MentionIcons text={session.log[0] ?? ""} />
              <p className="fixed-scroll max-h-[96px] min-w-0 pr-1 text-left text-sm leading-6 text-[var(--dim)]">{(session.log[0] ?? "你小心翼翼地探索起來。").replace(/^[🌿💎🏆]\s*/u, "")}</p>
            </div>
            <p className={`mt-2 max-w-sm text-xs leading-5 ${suit.tone === "danger" ? "text-red-300" : suit.tone === "warn" ? "text-amber-200" : "text-[var(--dim)]"}`}>{suit.label}</p>
          </div>
        </div>

        <div className="fixed-scroll scroll-fade mt-2.5 min-h-[56px] flex-1 space-y-1.5 pr-1">
          {session.log.map((line, i) => (
            <p key={`${i}-${line}`} className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm leading-6 ${i === 0 ? "bg-[var(--surface2)] text-[var(--text)]" : "bg-[var(--surface)] text-[var(--dim)]"}`}>
              <MentionIcons text={line} />
              <span className="min-w-0 flex-1">{line.replace(/^[🌿💎🏆]\s*/u, "")}</span>
            </p>
          ))}
        </div>

        {/* 終止按鈕固定在底部分頁上方，完整顯示、不隨紀錄長短移動 */}
        <button
          type="button"
          aria-label="終止歷練返回"
          disabled={!!enemy || !!choice || !!encounter}
          onClick={endExplore}
          className="mt-2.5 h-14 w-full shrink-0 rounded-2xl bg-[var(--surface2)] font-bold leading-6 disabled:opacity-40"
        >
          {enemy ? "戰鬥中無法返回" : choice ? "抉擇中無法返回" : encounter ? "妖獸在前，無法返回" : "終止歷練，返回休整"}
        </button>
        <p className="mt-1 flex min-h-5 shrink-0 flex-wrap items-baseline justify-center gap-x-2 text-center text-xs leading-5 text-[var(--dim)]"><span className="phrase">分頁鎖定中，終止返回後解鎖</span><span className="phrase tabular-nums">返回後調息約25秒起・上限5分鐘</span></p>

        {choice && (
          <ExploreChoiceModal
            ctx={ctx}
            choice={choice}
            locName={session.loc.name}
            depth={session.depth}
            busy={aptitudeBusy}
            onChoose={(o) => chooseExplore(choice, o)}
          />
        )}

        {encounter && (
          <EncounterModal
            ctx={ctx}
            foe={encounter}
            loc={session.loc}
            fleeBusy={fleeBusy}
            onFight={() => {
              const foe = encounter;
              setEncounter(null);
              setSession((p) => (p ? { ...p, log: [`⚔️ 你主動迎向${foe.name}，應戰！`, ...p.log].slice(0, 60) } : p));
              setEnemyFirstStrike(false);
              setEnemy(foe);
            }}
            onFlee={() => void fleeEncounter()}
          />
        )}

        {enemy && (
          <BattleModal
            ctx={ctx}
            enemy={enemy}
            loc={session.loc}
            firstStrike={enemyFirstStrike}
            battleSession={() => battleSessionPromiseRef.current}
            onWin={(loot) => {
              setEnemy(null);
              // Battle loot enters the bag in one saved transaction.
              ctx.update((st) => {
                for (const [id, n] of Object.entries(loot.items)) {
                  st.items[id] = (st.items[id] ?? 0) + n;
                }
                if (loot.equip) st.equipment.push(loot.equip);
              }, true);
              setSession((p) => {
                if (!p) return p;
                const bag = { ...p.bag };
                for (const [id, n] of Object.entries(loot.items)) bag[id] = (bag[id] ?? 0) + n;
                return {
                  ...p,
                  bag,
                  bagStones: p.bagStones + loot.stones,
                  bagEquip: loot.equip ? [...p.bagEquip, loot.equip] : p.bagEquip,
                  log: [`戰勝${enemy.name}！戰利品：靈石${loot.stones}${Object.entries(loot.items).map(([id, n]) => `、${ITEMS[id]?.name}×${n}`).join("")}${loot.equip ? `、${loot.equip.grade}《${loot.equip.name}》${artifactKindLabel(loot.equip) ? `（${artifactKindLabel(loot.equip)}）` : ""}` : ""}。繼續歷練……`, ...p.log].slice(0, 60),
                };
              });
            }}
            onFlee={() => {
              setEnemy(null);
              setSession((p) => (p ? { ...p, log: [`成功逃離${enemy.name}的追擊，繼續歷練。`, ...p.log].slice(0, 60) } : p));
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="px-4 pb-4 pt-3">
      <h2 className="font-display text-xl font-black leading-7">天下大地圖</h2>
      <p className="mb-2 text-sm leading-6 text-[var(--dim)]">選一處歷練；未知之地可探索或買情報。靈石收益看區域，依境界換地方。</p>
      <div className="relative overflow-hidden rounded-2xl border border-[var(--border)]">
        <img src={mapImg} alt="修仙界大地圖" className="aspect-[4/3] w-full object-cover" />
        {LOCATIONS.map((l) => {
          const isKnown = s.explored.includes(l.id);
          const isSel = selected.id === l.id;
          // 標籤位置逐點調整，避免相鄰地點互相遮擋（碧波澤國標籤在上方，
          // 避開帝都天京圓鈕；右緣地點標籤向左收）。
          const labelAbove = l.id === "bibo" || l.id === "wanshoulin";
          const labelShift = l.id === "youming" ? "-translate-x-3" : l.id === "xueyu" ? "translate-x-2" : "";
          return (
            <button
              key={l.id}
              type="button"
              aria-label={`地點${isKnown ? l.name : "未知之地"}`}
              onClick={() => { setSelected(l); setConfirmDangerId(null); }}
              className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center"
              style={{ left: `${l.x}%`, top: `${l.y}%`, zIndex: isSel ? 3 : 2 }}
            >
              {isKnown && labelAbove && (
                <span className={`tag-nowrap mb-0.5 rounded bg-black/70 px-1 py-px text-[11px] font-medium leading-4 text-white ${labelShift}`}>{l.name}</span>
              )}
              <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 text-xs font-black shadow-lg ${isSel ? "border-[var(--gold)] bg-amber-500 text-white scale-110" : isKnown ? "border-white/70 bg-teal-700/90 text-white" : "border-white/50 bg-black/60 text-white/80"}`}>
                {isKnown ? l.name[0] : "?"}
              </span>
              {isKnown && !labelAbove && (
                <span className={`tag-nowrap mt-0.5 rounded bg-black/70 px-1 py-px text-[11px] font-medium leading-4 text-white ${labelShift}`}>{l.name}</span>
              )}
            </button>
          );
        })}
      </div>

      <div className="mt-3 flex min-h-72 flex-col rounded-2xl bg-[var(--surface)] p-3">
        <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="min-w-0 break-words font-display text-lg font-bold leading-7">{known ? `${selected.name}${(s.intelStale ?? []).includes(selected.id) ? "（舊情報待核實）" : ""}` : "？？？（未知之地）"}</span>
          <span className="tag-nowrap shrink-0 text-sm leading-6 text-red-300">兇險 {"◆".repeat(selected.danger)}{"◇".repeat(Math.max(0, 8 - selected.danger))}</span>
        </div>
        <div className="min-h-0 flex-1">
          {known ? (
            <>
              <ExpandText text={(s.intelStale ?? []).includes(selected.id) ? `舊情報記載：${selected.desc}記載可能已過時，兇險與產出以親自歷練為準，返回後自動核實。` : selected.desc} defaultOpen={s.settings.expandText} />
              <div className="mt-2 space-y-1.5 text-[13px] leading-6">
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="tag-nowrap font-bold text-[var(--gold)]">適合境界</span>
                  <span className="tag-nowrap">{REALMS[selected.tier]?.name}期前後</span>
                  <span aria-hidden="true">・</span>
                  <span className="tag-nowrap">妖獸約{REALMS[selected.tier]?.name}期實力</span>
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="tag-nowrap font-bold text-[var(--gold)]">裝備掉落</span>
                  <span className="tag-nowrap">主要{REALMS[Math.max(0, selected.tier - 1)]?.name}～{REALMS[Math.min(9, selected.tier + 1)]?.name}期</span>
                  <span aria-hidden="true">・</span>
                  <span className="tag-nowrap">跨境界稀有，越高越罕見</span>
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="tag-nowrap font-bold text-[var(--gold)]">靈石收益</span>
                  <span className="tag-nowrap tabular-nums">尋石約 {fmtInt(regionStoneYield(selected, s.realmIdx))}／次</span>
                  <span aria-hidden="true">・</span>
                  <span className="tag-nowrap tabular-nums">戰勝約 {fmtInt(Math.round(regionStoneYield(selected, s.realmIdx) * 2.2))}／場</span>
                  {overLevelFactor(s.realmIdx, selected.tier) < 1 && (
                    <span className="tag-nowrap text-amber-200">（境界過高，衰減至 {Math.round(overLevelFactor(s.realmIdx, selected.tier) * 100)}%）</span>
                  )}
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="tag-nowrap font-bold text-[var(--gold)]">妖獸</span>
                  {selected.enemies.map((name) => (
                    <span key={name} className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-px text-xs leading-5">{name}</span>
                  ))}
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="tag-nowrap font-bold text-[var(--gold)]">產出</span>
                  {selected.loot.map((id) => (
                    <span key={id} className="tag-nowrap inline-flex items-center gap-1 rounded-full bg-[var(--surface2)] py-px pl-0.5 pr-2 text-xs leading-5">
                      <ItemIcon id={id} size={18} />
                      {ITEMS[id]?.name ?? id}
                    </span>
                  ))}
                </p>
                {topEnemiesFor(selected.id).length > 0 && (
                  <p className="text-xs leading-5 text-red-200">
                    ⚠ 頂尖敵人：{topEnemiesFor(selected.id).map((t) => `${t.name}（約${REALMS[t.tier]?.name}期・弱點${t.weakness}系・${t.dropClue}）`).join("；")}。遭遇時先警告，可繞道保命，迎戰不敵可能身死道消。
                  </p>
                )}
                <p className={`text-xs leading-5 ${regionSuitability(selected, s.realmIdx).tone === "danger" ? "font-bold text-red-300" : regionSuitability(selected, s.realmIdx).tone === "warn" ? "text-amber-200" : "text-[var(--dim)]"}`}>
                  {regionSuitability(selected, s.realmIdx).label}
                </p>
              </div>
            </>
          ) : (
            <div className="space-y-1.5 text-sm leading-6 text-[var(--dim)]">
              <p>情報未明。可直接探索，或購買鄰近情報。</p>
              <p className="flex flex-wrap items-center gap-x-1.5">
                <span className="tag-nowrap font-bold text-[var(--gold)]">兇險評估</span>
                <span className="tag-nowrap">{"◆".repeat(selected.danger)}（{selected.danger >= 6 ? "極險" : selected.danger >= 4 ? "險地" : "尋常"}）</span>
                {selected.tier - s.realmIdx >= 2 && <span className="tag-nowrap font-bold text-red-300">遠超目前境界，慎入</span>}
              </p>
            </div>
          )}
        </div>
        {(() => {
          const overmatched = selected.tier - s.realmIdx >= 2;
          const confirming = overmatched && confirmDangerId === selected.id;
          return (
            <button
              type="button"
              aria-label={confirming ? `確認前往${known ? selected.name : "未知之地"}歷練，境界遠低於此區` : `前往${known ? selected.name : "未知之地"}歷練`}
              disabled={cdLeft > 0}
              onClick={() => {
                if (overmatched && !confirming) { setConfirmDangerId(selected.id); return; }
                setConfirmDangerId(null);
                startExplore(selected);
              }}
              className={`mt-3 min-h-14 w-full shrink-0 rounded-xl px-3 py-2 font-display text-lg font-black leading-snug tracking-wide text-white disabled:opacity-40 ${confirming ? "bg-gradient-to-br from-red-600 to-red-800" : "bg-gradient-to-br from-teal-500 to-emerald-700"}`}
            >
              {cdLeft > 0
                ? `調息中（${cdText(cdLeft)}）`
                : confirming
                  ? `⚠️ 此區約${REALMS[selected.tier]?.name}期實力，仍要前往？`
                  : "⚔️ 前往歷練"}
            </button>
          );
        })()}
        <p className="mt-1 flex min-h-5 shrink-0 items-center justify-center text-center text-xs leading-5 text-red-300">
          {s.hp < derived(s).maxHp * 0.35
            ? "⚠️ 氣血偏低，先療傷再歷練。"
            : selected.tier - s.realmIdx >= 2
              ? "越級歷練收益高，但妖獸可能重創你；戰鬥中可逃跑。"
              : ""}
        </p>
      </div>
    </div>
  );
}

/** 機緣／抉擇額外視窗：完整事件、狀態與選項代價，選完關閉回歷練原位。
 *  視窗不蓋住下方「終止歷練」按鈕（抉擇中該按鈕停用但仍可見）。 */
function ExploreChoiceModal({
  ctx, choice, locName, depth, onChoose, busy = false,
}: {
  ctx: GameCtx;
  choice: ResolvedExploreEvent;
  locName: string;
  depth: number;
  onChoose: (o: ExploreResolvedChoice) => void;
  busy?: boolean;
}) {
  const s = ctx.state;
  const d = derived(s);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 px-3 pt-safe-offset-12" role="dialog" aria-label={`機緣抉擇：${choice.title}`}>
      <div className="rise-in flex max-h-[calc(100dvh-15rem)] w-full max-w-md flex-col overflow-hidden rounded-3xl border border-[var(--gold)]/50 bg-[var(--surface)] p-4">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <h3 className="min-w-0 break-words font-display text-xl font-black leading-7 text-[var(--gold)]">{choice.title}</h3>
          <span className="flex shrink-0 flex-wrap items-center gap-x-1 text-xs leading-5 text-[var(--dim)]">
            <span className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5">{choice.category}</span>
            <span className="tag-nowrap">{locName}・深入{depth}層</span>
          </span>
        </div>
        <div className="mt-2.5 grid shrink-0 grid-cols-2 gap-3">
          <Bar label="氣血" value={s.hp} max={d.maxHp} color="#e05545" />
          <Bar label="靈力" value={s.mp} max={d.maxMp} color="#38bdf8" />
        </div>
        <p className="mt-1.5 shrink-0 text-xs leading-5 text-[var(--dim)]">
          <span className="tag-nowrap">靈石 {fmtInt(s.stones)}</span>
          <span aria-hidden="true">・</span>
          <span className="tag-nowrap">{realmLabel(s)}</span>
          <span className="block">選項下方為代價與風險線索，結果仍看屬性與運氣。</span>
        </p>
        <div className="fixed-scroll scroll-fade mt-2 min-h-16 flex-1 rounded-2xl bg-[var(--surface2)]/60 p-3 pr-2">
          <p className="text-[15px] leading-7">{choice.text}</p>
        </div>
        <div className="fixed-scroll scroll-fade mt-3 max-h-[38dvh] shrink-0 space-y-2 pr-1">
          {choice.choices.map((o) => (
            <button
              key={o.label}
              type="button"
              aria-label={o.label}
              disabled={!!o.disabledReason || busy}
              className="flex min-h-14 w-full flex-col items-start justify-center gap-0.5 rounded-2xl bg-[var(--accent)] px-3.5 py-3 text-left text-[15px] font-bold leading-snug text-[var(--on-accent)] disabled:opacity-40"
              onClick={() => onChoose(o)}
            >
              <span className="flex w-full items-center gap-2">
                <span className="min-w-0 flex-1 break-words">{busy && o.aptitude ? "機緣結算中…" : o.label}</span>
                <MentionIcons text={`${o.label} ${o.hint ?? ""}`} size={22} />
              </span>
              <span className="text-xs font-normal leading-5 opacity-85">{choiceClue(o)}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 妖獸遭遇額外視窗：先看清境界／氣血／威脅／弱點，再選應戰或逃避；
 *  逃避成功率攤開，失敗後果寫清（妖獸先手、進入戰鬥，不會直接死亡）。 */
function EncounterModal({
  ctx, foe, loc, fleeBusy, onFight, onFlee,
}: {
  ctx: GameCtx;
  foe: Enemy;
  loc: MapLocation;
  fleeBusy: boolean;
  onFight: () => void;
  onFlee: () => void;
}) {
  const s = ctx.state;
  const d = derived(s);
  const chance = fleeChanceFor({
    realmIdx: s.realmIdx, gen: s.attrs.gen, yun: s.attrs.yun,
    enemyTier: foe.tier, danger: foe.danger, top: !!foe.top, attempts: 0,
  });
  const threat = foe.tier - s.realmIdx >= 2
    ? "碾壓，宜繞道逃避"
    : foe.tier - s.realmIdx === 1
      ? "高你一個大境界，危險，宜繞道"
      : foe.tier - s.realmIdx <= -2
        ? "弱小"
        : foe.top
          ? "頂尖敵人，遠強於同境妖獸"
          : "勢均力敵";
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 px-3 pt-safe-offset-12" role="dialog" aria-label={`遭遇妖獸${foe.name}，應戰或逃避`}>
      <div className="rise-in flex max-h-[calc(100dvh-15rem)] w-full max-w-md flex-col overflow-hidden rounded-3xl border border-red-900/70 bg-[var(--surface)]">
        <div className="relative min-h-32 shrink-0 overflow-hidden">
          <img src={battleImg} alt="修士與妖獸對峙" className="absolute inset-0 h-full w-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-[var(--surface)] via-transparent to-black/30" />
          <div className="relative m-3 inline-block max-w-[calc(100%-1.5rem)] rounded-xl bg-black/55 px-3 py-2 backdrop-blur-sm">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="break-words font-display text-lg font-black leading-6 text-white">{foe.name}</span>
              {foe.top && <span className="tag-nowrap rounded-full bg-amber-500 px-2 py-px text-[11px] font-black leading-4 text-black">頂尖敵人</span>}
              <span className="tag-nowrap rounded-full bg-red-900/80 px-2 py-px text-[11px] font-bold leading-4 text-red-100">約{REALMS[foe.tier]?.name}期實力</span>
              <span className="tag-nowrap rounded-full bg-black/50 px-2 py-px text-[11px] leading-4 text-amber-100">弱點 {foe.weakness}系</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-1 text-xs leading-5 text-white/90">
              <span className="tag-nowrap tabular-nums">氣血 {fmt(foe.maxHp)}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap tabular-nums">攻擊約 {fmt(foe.atk)}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap tabular-nums">戰力 {fmt(foe.power)}（你 {fmt(d.power)}）</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap">威脅：{threat}</span>
            </div>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 pt-2">
          <p className="text-[15px] leading-7">
            {foe.name}在{loc.name}攔住去路，牠尚未完全鎖定你。
            戰勝約得靈石 {fmtInt(Math.round(regionStoneYield(loc, s.realmIdx) * 2.2))}，另有妖丹／材料／裝備掉落機會；{foe.weakness}系技能傷害 +25.0%。
          </p>
          <div className="mt-1.5 flex items-center gap-1.5" aria-hidden="true">
            <StoneIcon size={24} />
            <ItemIcon id="mat_yaodan" size={24} />
            <ItemIcon id="loot_pimao" size={24} />
            <EquipIcon slot="weapon" grade="靈器" size={24} name="掉落裝備" />
          </div>
          <div className="mt-2.5 grid shrink-0 grid-cols-2 gap-3">
            <Bar label={`${s.name}・氣血`} value={Math.max(0, s.hp)} max={d.maxHp} color="#e05545" />
            <Bar label="靈力" value={s.mp} max={d.maxMp} color="#38bdf8" />
          </div>
          <div className="mt-3 grid shrink-0 grid-cols-2 gap-2">
            <button
              type="button"
              aria-label={`應戰${foe.name}`}
              disabled={fleeBusy}
              onClick={onFight}
              className="flex min-h-16 flex-col items-center justify-center gap-0.5 rounded-2xl bg-red-700 px-2 py-2.5 font-display text-lg font-black leading-6 text-white disabled:opacity-40"
            >
              <span>⚔️ 應戰</span>
              <span className="text-xs font-bold leading-5 opacity-90">正面迎戰，爭取戰利品</span>
            </button>
            <button
              type="button"
              aria-label={`逃避${foe.name}，成功率 ${Math.round(chance * 100)}%`}
              disabled={fleeBusy}
              onClick={onFlee}
              className="flex min-h-16 flex-col items-center justify-center gap-0.5 rounded-2xl bg-[var(--surface2)] px-2 py-2.5 font-display text-lg font-black leading-6 disabled:opacity-40"
            >
              <span>🏃 逃避</span>
              <span className="text-xs font-bold leading-5 text-[var(--dim)]">
                {fleeBusy ? "判定中……" : `成功率 ${Math.round(chance * 100)}%（伺服器判定）`}
              </span>
            </button>
          </div>
          <p className="mt-2 shrink-0 text-xs leading-5 text-[var(--dim)]">
            逃避看境界差距、根骨與氣運；失敗不會直接死亡，但{foe.name}會搶先攻擊並進入戰鬥，戰鬥中仍可再逃跑。
          </p>
        </div>
      </div>
    </div>
  );
}

function BattleModal({
  ctx, enemy, loc, onWin, onFlee, firstStrike = false, battleSession,
}: {
  ctx: GameCtx;
  enemy: Enemy;
  loc: MapLocation;
  onWin: (loot: { stones: number; items: Record<string, number>; equip: EquipInstance | null }) => void;
  onFlee: () => void;
  /** 逃避失敗被追上：妖獸先手攻擊一次（不會直接致死判定）。 */
  firstStrike?: boolean;
  /** Server single-use battle session id (beginBattle), awaited
   *  before a lethal-defeat settlement presents it. */
  battleSession?: () => Promise<string>;
}) {
  const s = ctx.state;
  const d = derived(s);
  const [eHp, setEHp] = useState(enemy.hp);
  const [shield, setShield] = useState(0);
  const [dot, setDot] = useState(0);
  const [cds, setCds] = useState<Record<string, number>>({});
  const [menu, setMenu] = useState<"main" | "skills" | "bag">("main");
  const [log, setLog] = useState<string[]>([
    firstStrike ? `逃避失敗，${enemy.name}搶先撲來！` : `野生的${enemy.name}出現了！`,
  ]);
  const [busy, setBusy] = useState(firstStrike);
  const [hitFlash, setHitFlash] = useState(false);
  const [fleeAttempts, setFleeAttempts] = useState(0);
  const defeatBusyRef = useRef(false);
  const battleLifeRef = useRef(s.life);
  const stateRef = useRef({ eHp, shield, dot, cds });
  stateRef.current = { eHp, shield, dot, cds };

  const addLog = (line: string) => setLog((l) => [line, ...l].slice(0, 8));

  const enemyTurn = (curEHp: number, curShield: number, curDot: number) => {
    if (curEHp <= 0) return;
    setTimeout(() => {
      let hpAfterDot = curEHp;
      if (curDot > 0) {
        hpAfterDot -= curDot;
        addLog(`持續傷害發作，${enemy.name}受傷 ${fmt(curDot)}。`);
        setEHp(Math.max(0, hpAfterDot));
        if (hpAfterDot <= 0) {
          winBattle();
          return;
        }
      }
      // Hit roll centred on the displayed atk (0.85–1.15x), so the
      // 攻擊 number shown is the average actually dealt.
      const raw = Math.round(enemy.atk * (0.85 + Math.random() * 0.3));
      const absorbed = Math.min(curShield, raw);
      const dmg = raw - absorbed;
      setShield(Math.max(0, curShield - raw));
      setHitFlash(true);
      setTimeout(() => setHitFlash(false), 420);
      const hpBefore = s.hp;
      let lethal = false;
      ctx.update((st) => {
        if (st.life !== battleLifeRef.current || st.dead) return;
        st.hp -= dmg;
        if (st.hp <= 0) {
          lethal = true;
          st.hp = 1; // server decides 身死 or crawl-away
        }
      });
      playSfx("hit");
      addLog(`${enemy.name}撲擊而來，你受傷 ${fmt(dmg)}${absorbed ? `（護罩抵擋 ${fmt(absorbed)}）` : ""}。`);
      if (!lethal) {
        // 回合制恢復：戰鬥中等待不回血回靈（放置恢復戰鬥期間停用），
        // 每回合結束固定恢復氣血上限0.5%、靈力上限1.5%；普攻另回靈力、
        // 技能耗靈、丹藥恢復，卡在戰鬥畫面等不到回滿。戰後保留當下
        // 氣血靈力，不自動回滿，歷練仍有風險。
        let hpGain = 0;
        let mpGain = 0;
        ctx.update((st) => {
          if (st.life !== battleLifeRef.current || st.dead) return;
          const dd = derived(st);
          hpGain = Math.min(dd.maxHp - st.hp, dd.maxHp * 0.005);
          mpGain = Math.min(dd.maxMp - st.mp, dd.maxMp * 0.015);
          st.hp += hpGain;
          st.mp += mpGain;
        });
        if (hpGain > 0.05 || mpGain > 0.05) {
          addLog(`回合結束調息：氣血+${fmt(hpGain)}、靈力+${fmt(mpGain)}。`);
        }
      }
      if (lethal && !defeatBusyRef.current) {
        defeatBusyRef.current = true;
        addLog("致命一擊！生死一線……");
        void (async () => ctx.resolveDefeat({
          enemyName: enemy.name,
          enemyTier: enemy.tier,
          top: !!enemy.top,
          hpFracBefore: Math.max(0, Math.min(1, hpBefore / Math.max(1, d.maxHp))),
          fleeAttempts,
          sessionId: battleSession ? await battleSession() : "",
        }))().then((res) => {
          ctx.toast(res.message);
          if (!res.died) {
            defeatBusyRef.current = false;
            onFlee();
          }
        }).catch(() => {
          defeatBusyRef.current = false;
          ctx.die(`歷練不敵「${enemy.name}」，身死道消`, battleLifeRef.current);
        }).finally(() => setBusy(false));
        return;
      }
      setBusy(false);
    }, 650);
  };

  // Failed escape: the beast strikes first, then normal turns resume.
  const firstStrikeDoneRef = useRef(false);
  useEffect(() => {
    if (!firstStrike || firstStrikeDoneRef.current) return;
    firstStrikeDoneRef.current = true;
    const t = setTimeout(() => enemyTurn(enemy.hp, 0, 0), 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstStrike]);

  const winBattle = () => {
    const stones = Math.max(1, Math.round(
      regionStoneBase(loc.tier) * 2.2 * (0.85 + loc.danger * 0.06) *
      overLevelFactor(s.realmIdx, loc.tier) * (0.8 + Math.random() * 0.7),
    )) + (enemy.bonusStones ?? 0);
    const items: Record<string, number> = { ...(enemy.bonusItems ?? {}) };
    if (Math.random() < 0.75) items.mat_yaodan = (items.mat_yaodan ?? 0) + 1;
    if (Math.random() < 0.5) items.loot_pimao = (items.loot_pimao ?? 0) + 1;
    if (Math.random() < 0.35) items.mat_shougu = (items.mat_shougu ?? 0) + 1;
    const equip = enemy.dropDefId
      ? equipFromDefId(enemy.dropDefId, `頂尖敵人「${enemy.name}」掉落`)
      : Math.random() < 0.16 + enemy.danger * 0.02 ? randomDropEquip(enemy.danger, s.realmIdx, enemy.tier) : null;
    ctx.update((st) => {
      st.stats.kills += 1;
      st.mp = Math.min(derived(st).maxMp, st.mp + 10);
    }, true);
    playSfx("item");
    onWin({ stones, items, equip });
  };

  const playerAttack = (label: string, mul: number, effect: string, mpCost: number, techId?: string, cd = 0, element?: string) => {
    if (busy) return;
    if (s.mp < mpCost) {
      ctx.toast("靈力不足！");
      return;
    }
    setBusy(true);
    setMenu("main");
    let newShield = shield;
    let newDot = dot;
    let dmg = 0;
    if (effect === "heal") {
      const heal = Math.round(d.maxHp * mul);
      ctx.update((st) => {
        st.mp -= mpCost;
        st.hp = Math.min(derived(st).maxHp, st.hp + heal);
      });
      addLog(`你施展${label}，恢復氣血 ${fmt(heal)}。`);
    } else if (effect === "shield") {
      newShield = shield + Math.round(d.maxHp * mul);
      setShield(newShield);
      ctx.update((st) => { st.mp -= mpCost; });
      addLog(`你施展${label}，護罩 +${fmt(Math.round(d.maxHp * mul))}。`);
    } else {
      const crit = Math.random() < 0.12 + s.attrs.yun / 600;
      const isNormal = !techId;
      // 法寶類別：普攻類只加普攻、技能類只加技能，配裝要取捨。
      const artifactMul = isNormal ? d.normalMul : d.skillMul;
      const weakHit = !isNormal && element === enemy.weakness;
      dmg = Math.round(d.atk * mul * artifactMul * (weakHit ? 1.25 : 1) * (0.85 + Math.random() * 0.35) * (crit ? 1.8 : 1));
      if (effect === "dot") {
        newDot = Math.round(d.atk * mul * 0.35 * d.skillMul * (weakHit ? 1.25 : 1));
        setDot(newDot);
      }
      ctx.update((st) => {
        st.mp -= mpCost;
        // 普攻回靈力：普攻穩定續航，技能爆發耗靈力，兩者都要用。
        if (isNormal) st.mp = Math.min(derived(st).maxMp, st.mp + 6);
      });
      playSfx("hit");
      const source = artifactMul > 1 && d.artifactName
        ? `（法寶《${d.artifactName}》${isNormal ? "普攻" : "技能"}+${fmt((artifactMul - 1) * 100)}%）`
        : "";
      addLog(`你${isNormal ? "普通攻擊" : `施展${label}`}，${crit ? "暴擊！" : ""}${weakHit ? `命中弱點（${enemy.weakness}系）！` : ""}造成 ${fmt(dmg)} 傷害${source}${isNormal ? "，靈力+6" : ""}。`);
    }
    if (techId && cd > 0) setCds((c) => ({ ...c, [techId]: cd }));
    setCds((c) => {
      const next = { ...c };
      for (const k of Object.keys(next)) if (k !== techId) next[k] = Math.max(0, (next[k] ?? 0) - 1);
      return next;
    });
    const newEHp = Math.max(0, eHp - dmg);
    setEHp(newEHp);
    if (newEHp <= 0) {
      setTimeout(winBattle, 500);
      return;
    }
    enemyTurn(newEHp, newShield, newDot);
  };

  // Shown chance and server roll share one formula (cultivation.ts).
  const fleeChance = fleeChanceFor({
    realmIdx: s.realmIdx, gen: s.attrs.gen, yun: s.attrs.yun,
    enemyTier: enemy.tier, danger: enemy.danger, top: !!enemy.top,
    attempts: fleeAttempts,
  });
  const flee = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.attemptFlee({
        opId: uid(), enemyTier: enemy.tier, danger: enemy.danger,
        top: !!enemy.top, attempts: fleeAttempts,
      });
      if (!res.ok) {
        ctx.toast(res.error ?? "逃跑判定失敗，請再試一次。");
        setBusy(false);
        return;
      }
      if (res.escaped) {
        playSfx("flee");
        onFlee();
      } else {
        setFleeAttempts((n) => n + 1);
        addLog("逃跑失敗！下次逃跑機率提高。");
        enemyTurn(eHp, shield, dot);
      }
    } catch {
      ctx.toast("連線中斷，逃跑尚未判定，請再試一次。");
      setBusy(false);
    }
  };

  const usablePills = Object.keys(s.items).filter((id) => ITEMS[id]?.use && (s.items[id] ?? 0) > 0);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-4" role="dialog" aria-label={`與${enemy.name}戰鬥`}>
      <div className="rise-in flex h-[min(94dvh,720px)] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] pb-safe-offset-2 sm:rounded-3xl">
        <div className="relative min-h-44 shrink-0 overflow-hidden">
          <img src={battleImg} alt="修士與妖獸對峙" className={`absolute inset-0 h-full w-full object-cover ${hitFlash ? "flash-hit shake" : ""}`} />
          <div className="absolute inset-0 bg-gradient-to-t from-[var(--surface)] via-transparent to-black/30" />
          <div className="relative m-3 inline-block max-w-[calc(100%-1.5rem)] rounded-xl bg-black/55 px-3 py-2 backdrop-blur-sm">
            <div className="flex flex-wrap items-center gap-x-1.5">
              <span className="break-words font-display font-bold leading-6 text-white">{enemy.name}</span>
              {enemy.top && <span className="tag-nowrap rounded-full bg-amber-500 px-2 py-px text-[11px] font-black leading-4 text-black">頂尖敵人</span>}
              <span className="tag-nowrap rounded-full bg-red-900/80 px-2 py-px text-[11px] font-bold leading-4 text-red-100">約{REALMS[enemy.tier]?.name}期實力</span>
              <span className="tag-nowrap rounded-full bg-black/50 px-2 py-px text-[11px] leading-4 text-amber-100">弱點 {enemy.weakness}系</span>
            </div>
            <div className="mt-1 h-2 w-44 max-w-full overflow-hidden rounded-full bg-black/60">
              <div className="h-full rounded-full bg-red-500 transition-all duration-500" style={{ width: `${(eHp / enemy.maxHp) * 100}%` }} />
            </div>
            <div className="flex flex-wrap items-center gap-x-1 text-xs leading-5 text-white/90">
              <span className="tag-nowrap tabular-nums">氣血 {fmt(eHp)}／{fmt(enemy.maxHp)}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap tabular-nums">攻擊約 {fmt(enemy.atk)}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap tabular-nums">戰力 {fmt(enemy.power)}（你 {fmt(d.power)}）</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap">{enemy.tier - s.realmIdx >= 2 ? "威脅：碾壓，宜逃跑" : enemy.tier - s.realmIdx === 1 ? "威脅：高你一個大境界，危險" : enemy.tier - s.realmIdx <= -2 ? "威脅：弱小" : enemy.top ? "威脅：頂尖敵人" : "威脅：勢均力敵"}</span>
            </div>
            <div className="text-[11px] leading-4 text-white/75">
              <span className="tag-nowrap">戰勝約得靈石 {fmtInt(Math.round(regionStoneYield(loc, s.realmIdx) * 2.2))}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap">{enemy.top ? "戰勝必得其裝備" : "妖丹／皮毛／裝備機率掉落"}</span>
              <span aria-hidden="true">・</span>
              <span className="tag-nowrap">{enemy.weakness}系技能傷害 +25.0%</span>
            </div>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 pt-3">
          <div className="grid grid-cols-2 gap-3">
            <Bar label={`${s.name}・氣血${shield > 0 ? `（護罩${fmt(shield)}）` : ""}`} value={Math.max(0, s.hp)} max={d.maxHp} color="#e05545" />
            <Bar label="靈力" value={s.mp} max={d.maxMp} color="#38bdf8" />
          </div>
          <p className="mt-1.5 min-h-5 shrink-0 text-xs leading-5 text-[var(--dim)]">
            戰鬥中等待不恢復；每回合結束氣血+0.5%上限、靈力+1.5%上限，普攻另回靈力6，技能耗靈、丹藥恢復。戰後保留當下氣血靈力。
          </p>
          <div className="fixed-scroll scroll-fade mt-1.5 h-20 shrink-0 space-y-1 pr-1">
            {log.map((line, i) => (
              <p key={`${i}-${line}`} className={`flex min-h-6 items-center text-sm leading-6 ${i === 0 ? "text-[var(--text)]" : "text-[var(--dim)]"}`}>{line}</p>
            ))}
          </div>

          <div className="mt-2 min-h-0 flex-1">
          {menu === "main" && (
            <div className="grid h-full grid-cols-2 gap-2">
              <button type="button" aria-label={`進攻，普通攻擊威力乘${fmt(d.normalMul)}，回靈力6`} disabled={busy} onClick={() => playerAttack("普通攻擊", 1, "damage", 0)} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-red-700 px-2 py-2 font-display text-lg font-black leading-6 text-white disabled:opacity-40">
                <span>⚔️ 進攻</span>
                <span className="text-xs font-bold leading-5 opacity-90">普攻×{fmt(d.normalMul)}{d.artifactKind === "normal" && d.artifactName ? `・《${d.artifactName}》` : ""}・回靈力 6</span>
              </button>
              <button type="button" aria-label={`技能，技能傷害乘${fmt(d.skillMul)}`} disabled={busy} onClick={() => setMenu("skills")} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-teal-700 px-2 py-2 font-display text-lg font-black leading-6 text-white disabled:opacity-40">
                <span>✨ 技能</span>
                <span className="text-xs font-bold leading-5 opacity-90">技能傷害×{fmt(d.skillMul)}{d.artifactKind === "skill" && d.artifactName ? `・《${d.artifactName}》` : ""}・耗靈力</span>
              </button>
              <button type="button" aria-label="背包" disabled={busy} onClick={() => setMenu("bag")} className="h-full rounded-xl bg-amber-700 font-display text-lg font-black text-white disabled:opacity-40">🎒 背包</button>
              <button type="button" aria-label={`逃跑，成功率 ${Math.round(fleeChance * 100)}%`} disabled={busy} onClick={flee} className="flex h-full flex-col items-center justify-center gap-0.5 rounded-xl bg-[var(--surface2)] font-display text-lg font-black disabled:opacity-40">
                <span>🏃 逃跑</span>
                <span className="text-xs font-bold leading-5 text-[var(--dim)]">成功率 {Math.round(fleeChance * 100)}%・失敗遭追擊</span>
              </button>
            </div>
          )}
          {menu === "skills" && (
            <div className="flex h-full flex-col gap-2">
              {s.skills.map((id, i) => {
                const t = TECHNIQUES.find((x) => x.id === id);
                if (!t) return (
                  <div key={i} className="flex min-h-11 flex-1 items-center justify-between gap-2 rounded-xl bg-[var(--surface2)]/60 px-3 py-2 text-sm text-[var(--dim)]">
                    <span>第{["一", "二", "三", "四"][i]}式 — 空 —</span>
                    <span className="text-xs">至修煉頁配置功法</span>
                  </div>
                );
                const cd = cds[t.id] ?? 0;
                const reason = busy
                  ? "行動中…"
                  : cd > 0
                    ? `冷卻中・還需 ${cd} 回合`
                    : s.mp < t.mp
                      ? `靈力不足（需 ${t.mp}・現有 ${fmt(s.mp)}）`
                      : null;
                return (
                  <button
                    key={i}
                    type="button"
                    aria-label={reason ? `${t.name}，${reason}` : `施展${t.name}`}
                    disabled={!!reason}
                    onClick={() => playerAttack(t.name, effectivePower(t, s.realmIdx), t.effect, t.mp, t.id, t.cd, t.element)}
                    className="flex min-h-11 w-full flex-1 items-center justify-between gap-3 rounded-xl bg-[var(--surface2)] px-3 py-2 text-left disabled:opacity-50"
                  >
                    <TechniqueIcon id={t.id} size={40} />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-display text-base font-bold leading-6">{t.name}</span>
                      <span className="block text-xs leading-5 text-[var(--dim)]">
                        {reason ?? t.desc}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-xs leading-5 text-[var(--dim)]">
                      <span className="tag-nowrap">{t.element}系{t.element === enemy.weakness && (t.effect === "damage" || t.effect === "dot") ? "・克弱點" : ""}</span>
                      <span className="tag-nowrap block tabular-nums">威力×{fmt(effectivePower(t, s.realmIdx) * ((t.effect === "damage" || t.effect === "dot") ? d.skillMul * (t.element === enemy.weakness ? 1.25 : 1) : 1))}{(t.effect === "damage" || t.effect === "dot") ? `・約${fmtInt(d.atk * effectivePower(t, s.realmIdx) * d.skillMul * (t.element === enemy.weakness ? 1.25 : 1))}傷` : ""}</span>
                      <span className={`block ${s.mp < t.mp ? "font-bold text-red-300" : ""}`}>耗靈力 {t.mp}{cd > 0 ? `・冷卻 ${cd}` : ""}</span>
                    </span>
                  </button>
                );
              })}
              <button type="button" aria-label="返回戰鬥選單" onClick={() => setMenu("main")} className="min-h-11 w-full shrink-0 rounded-xl bg-black/30 py-2 text-sm leading-6 text-[var(--dim)]">← 返回</button>
            </div>
          )}
          {menu === "bag" && (
            <div className="fixed-scroll h-full space-y-1.5 pr-1">
              {usablePills.length === 0 && <p className="text-sm text-[var(--dim)]">背包中沒有可用丹藥。</p>}
              {usablePills.map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-label={`服用${ITEMS[id]?.name}`}
                  disabled={busy}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg bg-[var(--surface2)] px-3 py-2 text-left disabled:opacity-40"
                  onClick={() => {
                    setBusy(true);
                    setMenu("main");
                    let msg: string | null = null;
                    ctx.update((st) => { msg = useItemOnState(st, id); });
                    addLog(msg ?? `服用${ITEMS[id]?.name}。`);
                    enemyTurn(eHp, shield, dot);
                  }}
                >
                  <ItemIcon id={id} size={36} />
                  <span className="min-w-0 flex-1 break-words font-display font-bold leading-6">{ITEMS[id]?.name} ×{s.items[id]}</span>
                  <span className="max-w-[55%] break-words text-right text-xs leading-5 text-[var(--dim)]">{ITEMS[id]?.desc}</span>
                </button>
              ))}
              <button type="button" aria-label="返回戰鬥選單" onClick={() => setMenu("main")} className="min-h-11 w-full rounded-lg bg-black/30 py-2 text-sm leading-6 text-[var(--dim)]">← 返回</button>
            </div>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ================= 榜 (rankings & multiplayer interactions) =================

type RankPlayer = {
  id: string; name: string; realmLabel: string; isMe: boolean; familiarity: number;
  sectName: string | null; rootGrade: string | null; physiqueName: string | null;
  power: number | null; online: boolean;
};

const CHALLENGE_LABEL: Record<string, string> = { qiecuo: "切磋", boyi: "博弈", xiaqi: "下棋" };

export function RankTab({ ctx }: { ctx: GameCtx }) {
  const queryClient = useQueryClient();
  const rankings = useQuery({ queryKey: ["rankings"], queryFn: () => api.listRankings({}) });
  const inbox = useQuery({ queryKey: ["inbox"], queryFn: () => api.getInbox({}), refetchInterval: 30000 });
  const duelQuery = useDuelQuery();
  const duelRecord = duelQuery.data?.record;
  const duelIncoming = duelQuery.data?.incoming ?? [];
  const [target, setTarget] = useState<RankPlayer | null>(null);
  const [board, setBoard] = useState<"jianghu" | "heroes">("jianghu");
  const [chessMoves, setChessMoves] = useState<Record<string, string[]>>({});

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["duel"] });
    void queryClient.invalidateQueries({ queryKey: ["rankings"] });
    void queryClient.invalidateQueries({ queryKey: ["inbox"] });
  };

  const claim = useMutation({
    mutationFn: (messageId: string) => api.claimMessage({ opId: uid(), messageId }),
    onSuccess: async (res) => {
      if (res.ok) {
        playSfx("reward");
        ctx.toast(`領取獎勵：靈石+${fmtInt(res.stones)}，修為+${fmt(res.cultivation)}`);
        await ctx.refreshFromServer();
      } else ctx.toast(res.error ?? "領取失敗");
      invalidate();
    },
    onError: () => ctx.toast("領取失敗，請稍後再試"),
  });

  const respond = useMutation({
    mutationFn: (args: { challengeId: string; choice: string }) =>
      api.respondChallenge({ opId: uid(), challengeId: args.challengeId, choice: args.choice }),
    onSuccess: async (res) => {
      if (res.ok) {
        ctx.toast(res.resultText);
        ctx.setJade(res.jade);
        await ctx.refreshFromServer();
      } else ctx.toast(res.error ?? "應戰失敗");
      invalidate();
    },
    onError: () => ctx.toast("應戰失敗，請稍後再試"),
  });

  const decline = useMutation({
    mutationFn: (challengeId: string) => api.declineChallenge({ opId: uid(), challengeId }),
    onSuccess: (res) => {
      ctx.toast(res.ok ? "已婉拒戰帖，託管靈玉退回對方。" : res.error ?? "操作失敗");
      invalidate();
    },
    onError: () => ctx.toast("操作失敗，請稍後再試"),
  });

  const players = rankings.data?.players ?? [];
  const heroes = rankings.data?.heroes ?? [];
  const myRank = players.findIndex((p) => p.isMe);

  return (
    <div className="px-4 pb-4 pt-3">
      <div className="flex min-h-10 items-center justify-between gap-2">
        <h2 className="font-display flex items-center gap-2 text-xl font-black"><Trophy size={22} className="text-[var(--gold)]" /> 江湖排行榜</h2>
        <button type="button" aria-label="刷新排行榜" onClick={invalidate} className="h-9 shrink-0 rounded-full bg-[var(--surface2)] px-3 text-sm">刷新</button>
      </div>
      <div className="mb-3 grid grid-cols-2 gap-2" role="tablist" aria-label="排行榜種類">
        <button type="button" role="tab" aria-selected={board === "jianghu"} aria-label="江湖榜"
          onClick={() => setBoard("jianghu")}
          className={`h-11 rounded-xl font-display font-bold ${board === "jianghu" ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
          江湖榜
        </button>
        <button type="button" role="tab" aria-selected={board === "heroes"} aria-label="英靈榜"
          onClick={() => setBoard("heroes")}
          className={`h-11 rounded-xl font-display font-bold ${board === "heroes" ? "bg-amber-500 text-black" : "bg-[var(--surface2)]"}`}>
          英靈榜
        </button>
      </div>
      {board === "heroes" ? (
        <div>
          <p className="mb-2 text-sm leading-6 text-[var(--dim)]">
            魂魄薄弱至魂飛魄散時，該輪人生的最高一世納入英靈榜，只顯示名稱、玩家、境界。
          </p>
          {heroes.length === 0 ? (
            <p className="rounded-xl bg-[var(--surface)] p-3 text-sm leading-6 text-[var(--dim)]">英靈榜尚空，尚無道友魂飛魄散。</p>
          ) : (
            <div className="space-y-1.5">
              {heroes.map((h, i) => (
                <div key={`${h.name}-${h.playerName}-${i}`} className={`flex min-h-[68px] items-center gap-3 rounded-xl px-3 py-2 ${h.isMe ? "border border-[var(--gold)]/60 bg-amber-950/40" : "bg-amber-950/25"}`}>
                  <span className="font-display w-8 shrink-0 text-center text-lg font-black text-[var(--gold)]">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="name-ellipsis block font-display font-bold leading-6" title={h.name}>{h.name}</span>
                    <span className="name-ellipsis block text-xs leading-5 text-[var(--dim)]" title={h.playerName}>玩家：{h.playerName}{h.isMe ? "（你）" : ""}</span>
                  </span>
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-900/70 px-2.5 py-1 text-sm font-bold leading-5 text-amber-100">{h.realmLabel}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
      <>
      <div className="mb-2 text-sm leading-6 text-[var(--dim)]">
        <p>互動累積熟悉度，逐步揭曉道友資訊：</p>
        <p className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5 text-xs leading-5">宗門（熟悉度 3）</span>
          <span className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5 text-xs leading-5">靈根（熟悉度 6）</span>
          <span className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5 text-xs leading-5">體質與戰力（熟悉度 10）</span>
          <span className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5 text-xs leading-5">切磋勝出察看靈根體質</span>
          {duelRecord && (
            <span className="tag-nowrap text-xs font-bold leading-5 text-[var(--gold)]">
              切磋 {duelRecord.duelWins}勝{duelRecord.duelLosses}敗・五子棋 {duelRecord.gomokuWins}勝{duelRecord.gomokuLosses}敗
            </span>
          )}
          {myRank >= 0 && <span className="tag-nowrap text-xs font-bold leading-5 text-[var(--gold)]">你排第 {myRank + 1} 名</span>}
        </p>
      </div>

      {rankings.isPending && <p className="text-sm text-[var(--dim)]">載入江湖榜……</p>}
      {rankings.isError && <p className="text-sm text-red-300">排行榜載入失敗，點刷新再試。</p>}
      {!rankings.isPending && players.length === 0 && (
        <p className="rounded-xl bg-[var(--surface)] p-3 text-sm leading-6 text-[var(--dim)]">江湖尚無道友上榜。邀請朋友以協作者「可使用」加入即可同榜。</p>
      )}
      <div className="space-y-1.5">
        {players.map((p, i) => (
          <button
            key={p.id}
            type="button"
            aria-label={`道友${p.name}，${p.realmLabel}${p.isMe ? "（你）" : "，點選互動"}`}
            disabled={p.isMe}
            onClick={() => setTarget(p)}
            className={`flex min-h-[68px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left ${p.isMe ? "border border-[var(--gold)]/60 bg-amber-950/30" : "bg-[var(--surface)]"}`}
          >
            <span className={`font-display w-8 shrink-0 text-center text-lg font-black ${i < 3 ? "text-[var(--gold)]" : "text-[var(--dim)]"}`}>{i + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1 font-display font-bold leading-6">
                <span className="name-ellipsis" title={p.name}>{p.name}</span>
                {p.isMe && <span className="tag-nowrap text-xs text-[var(--gold)]">（你）</span>}
                <span className={`ml-1 inline-block h-2 w-2 shrink-0 rounded-full ${p.online ? "bg-emerald-400" : "bg-zinc-600"}`} aria-label={p.online ? "在線" : "離線"} />
              </span>
              <span className="flex flex-wrap items-center gap-x-1 text-xs leading-5 text-[var(--dim)]">
                {[p.sectName, p.rootGrade, p.physiqueName, p.power !== null ? `戰力 ${fmt(p.power)}` : null, !p.isMe ? `熟悉度 ${p.familiarity}` : null]
                  .filter((v): v is string => !!v)
                  .map((part, idx) => (
                    <span key={idx} className="flex items-center gap-x-1">
                      {idx > 0 && <span aria-hidden="true">・</span>}
                      <span className="tag-nowrap tabular-nums">{part}</span>
                    </span>
                  ))}
              </span>
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full bg-teal-900/70 px-2.5 py-1 text-sm font-bold leading-5 text-teal-100">{p.realmLabel}</span>
          </button>
        ))}
      </div>

      </>
      )}

      <SectionTitle><span className="flex items-center gap-1.5"><Mail size={17} /> 戰帖信箱</span></SectionTitle>
      {inbox.isPending && <p className="text-sm text-[var(--dim)]">查看信箱……</p>}
      {inbox.data && inbox.data.challenges.length === 0 && inbox.data.messages.length === 0 && inbox.data.sentResults.length === 0 && duelIncoming.length === 0 && (
        <p className="text-sm leading-6 text-[var(--dim)]">信箱空空如也。點上方道友互動：問道、討教、即時切磋、五子棋。</p>
      )}
      <div className="space-y-2">
        {duelIncoming.map((inv) => (
          <div key={inv.id} className="rounded-xl border border-[var(--gold)]/40 bg-[var(--surface)] p-3">
            <p className="text-sm leading-6">
              <b>{inv.fromName}</b>（{inv.fromRealm}）邀請你<b className="text-[var(--gold)]">{inv.kind === "gomoku" ? "下五子棋" : "即時切磋"}</b>，
              接受後進入對局房即時{inv.kind === "gomoku" ? "對弈" : "對戰"}（邀請逾時作廢）。
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                aria-label={`接受${inv.kind === "gomoku" ? "五子棋" : "切磋"}邀請`}
                onClick={() => {
                  void api.respondDuelInvite({ opId: uid(), duelId: inv.id, accept: true })
                    .then((res) => ctx.toast(res.ok ? "已接受邀請，進入對局房……" : res.error ?? "接受失敗"))
                    .catch(() => ctx.toast("接受失敗，請再試一次"))
                    .finally(invalidate);
                }}
                className="min-h-11 rounded-full bg-[var(--accent)] px-3.5 py-2 text-sm font-bold leading-6 text-[var(--on-accent)]"
              >
                接受・進入對局
              </button>
              <button
                type="button"
                aria-label={`婉拒${inv.kind === "gomoku" ? "五子棋" : "切磋"}邀請`}
                onClick={() => {
                  void api.respondDuelInvite({ opId: uid(), duelId: inv.id, accept: false })
                    .then((res) => ctx.toast(res.ok ? "已婉拒邀請。" : res.error ?? "婉拒失敗"))
                    .catch(() => ctx.toast("婉拒失敗，請再試一次"))
                    .finally(invalidate);
                }}
                className="min-h-11 rounded-full bg-[var(--surface2)] px-3.5 py-2 text-sm leading-6"
              >
                婉拒
              </button>
            </div>
          </div>
        ))}
        {inbox.data?.challenges.map((c) => (
          <div key={c.id} className="flex min-h-60 flex-col rounded-xl border border-[var(--gold)]/40 bg-[var(--surface)] p-3">
            <p className="fixed-scroll min-h-0 flex-1 text-sm leading-6">
              <b>{c.fromName}</b>（{c.fromRealm}）向你下了一封<b className="text-[var(--gold)]">舊{CHALLENGE_LABEL[c.type] ?? c.type}戰帖</b>（舊制結清）
              {c.type === "boyi" ? `，託管靈玉 ${c.wager}，應戰需跟注同額。兩骰合計大於7為「大」、小於7為「小」、恰好7和局退注，勝者全取。` : c.type === "xiaqi" ? "，依序下滿三手棋路。" : "，選一招應戰。"}
            </p>
            {c.type === "xiaqi" && (
              <p className="mt-2 text-sm text-[var(--dim)]">
                你的三手：{(chessMoves[c.id] ?? []).length > 0 ? (chessMoves[c.id] ?? []).join(" → ") : "尚未落子"}（{(chessMoves[c.id] ?? []).length}/3）
              </p>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {(c.type === "qiecuo" ? ["猛攻", "守勢", "變招"] : c.type === "xiaqi" ? ["佈局", "強攻", "穩守"] : ["應戰"]).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-label={`應戰選擇${choice}`}
                  disabled={respond.isPending || (c.type === "xiaqi" && (chessMoves[c.id] ?? []).length >= 3)}
                  onClick={() => {
                    if (c.type === "xiaqi") {
                      setChessMoves((m) => ({ ...m, [c.id]: [...(m[c.id] ?? []), choice].slice(0, 3) }));
                    } else {
                      respond.mutate({ challengeId: c.id, choice });
                    }
                  }}
                  className="min-h-11 rounded-full bg-[var(--accent)] px-3.5 py-2 text-sm font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40"
                >
                  {choice}
                </button>
              ))}
              {c.type === "xiaqi" && (
                <>
                  <button
                    type="button"
                    aria-label="送出三手棋局應戰"
                    disabled={respond.isPending || (chessMoves[c.id] ?? []).length !== 3}
                    onClick={() => respond.mutate({ challengeId: c.id, choice: (chessMoves[c.id] ?? []).join(",") })}
                    className="min-h-11 rounded-full bg-indigo-600 px-3.5 py-2 text-sm font-bold leading-6 text-white disabled:opacity-40"
                  >
                    送出三手應戰
                  </button>
                  <button
                    type="button"
                    aria-label="清除棋步重下"
                    disabled={(chessMoves[c.id] ?? []).length === 0}
                    onClick={() => setChessMoves((m) => ({ ...m, [c.id]: [] }))}
                    className="min-h-11 rounded-full bg-[var(--surface2)] px-3.5 py-2 text-sm leading-6 disabled:opacity-40"
                  >
                    重下
                  </button>
                </>
              )}
              <button
                type="button"
                aria-label="婉拒戰帖"
                disabled={decline.isPending}
                onClick={() => decline.mutate(c.id)}
                className="min-h-11 rounded-full bg-[var(--surface2)] px-3.5 py-2 text-sm leading-6 disabled:opacity-40"
              >
                婉拒
              </button>
            </div>
            {c.type === "qiecuo" && <p className="mt-1 text-xs leading-5 text-[var(--dim)]">猛攻克變招、變招克守勢、守勢克猛攻。</p>}
            {c.type === "xiaqi" && <p className="mt-1 text-xs leading-5 text-[var(--dim)]">三手棋路依序送出。佈局克強攻、強攻克穩守、穩守克佈局。</p>}
          </div>
        ))}
        {inbox.data?.messages.map((m) => (
          <div key={m.id} className="flex min-h-[76px] items-center gap-2 rounded-xl bg-[var(--surface)] p-3">
            <p className="min-w-0 flex-1 break-words text-sm leading-6 text-[var(--dim)]">
              {m.text}
              <span className="block text-xs">獎勵：靈石+{m.stones}、修為+{m.cultivation}</span>
            </p>
            {m.claimed ? (
              <span className="shrink-0 text-xs text-[var(--dim)]">已領取</span>
            ) : (
              <button
                type="button"
                aria-label="領取留言獎勵"
                disabled={claim.isPending}
                onClick={() => claim.mutate(m.id)}
                className="h-10 shrink-0 rounded-full bg-[var(--accent)] px-3 text-sm font-bold text-[var(--on-accent)] disabled:opacity-40"
              >
                領取
              </button>
            )}
          </div>
        ))}
        {inbox.data?.sentResults.map((r) => (
          <div key={r.id} className="flex min-h-16 items-center rounded-xl bg-[var(--surface)] p-3 text-sm leading-6 text-[var(--dim)]">
            你向 <b className="text-[var(--text)]">{r.toName}</b> 下的{CHALLENGE_LABEL[r.type] ?? r.type}戰帖：
            {r.status === "pending" ? "等待對方回覆……" : r.status === "declined" ? "對方婉拒了。" : r.resultText}
          </div>
        ))}
      </div>

      {target && <InteractModal ctx={ctx} target={target} onClose={() => { setTarget(null); invalidate(); }} />}
    </div>
  );
}

function InteractModal({ ctx, target, onClose }: { ctx: GameCtx; target: RankPlayer; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const doInteract = async (type: "wendao" | "taojiao") => {
    setBusy(true);
    try {
      const res = await api.interact({ opId: uid(), targetId: target.id, type });
      if (res.ok) {
        ctx.toast(`${type === "wendao" ? "問道" : "討教"}完成：修為+${res.cultivation}${res.stones ? `，靈石+${res.stones}` : ""}（熟悉度 ${res.familiarity}）`);
        await ctx.refreshFromServer();
        onClose();
      } else ctx.toast(res.error ?? "互動失敗");
    } catch {
      ctx.toast("互動失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  };

  const doInvite = async (kind: "duel" | "gomoku") => {
    setBusy(true);
    try {
      await ctx.saveNow();
      const res = await api.inviteDuel({ opId: uid(), targetId: target.id, kind });
      if (res.ok) {
        ctx.toast(kind === "gomoku"
          ? "五子棋邀請已送出，等對方接受後即時對弈（邀請保留 10 分鐘）。"
          : "切磋邀請已送出，等對方接受後即時對戰（邀請保留 10 分鐘）。");
        void queryClient.invalidateQueries({ queryKey: ["duel"] });
        onClose();
      } else ctx.toast(res.error ?? "邀請失敗");
    } catch {
      ctx.toast("邀請失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  };

  const modes: { id: string; label: string; desc: string }[] = [
    { id: "wendao", label: "問道", desc: "非同步論道，雙方皆得修為（冷卻10分鐘）" },
    { id: "taojiao", label: "討教", desc: "請教心得，得修為與靈石（冷卻10分鐘）" },
    { id: "qiecuo", label: "切磋", desc: "即時對戰：邀請對方接受後進入對戰房，回合制同時選招" },
    { id: "gomoku", label: "五子棋", desc: "即時對弈：15×15 棋盤輪流落子，先連成五子勝" },
  ];

  return (
    <Modal title={`與 ${target.name} 互動`} onClose={onClose}>
      <div className="flex h-[min(460px,72dvh)] flex-col">
      <div className="fixed-scroll scroll-fade mb-3 flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 pr-1 text-sm leading-6 text-[var(--dim)]">
        {[target.realmLabel, target.online ? "在線" : "離線", `熟悉度 ${target.familiarity}`,
          target.sectName ?? "宗門未知（熟悉度 3 揭曉）",
          target.rootGrade ?? "靈根未知（熟悉度 6 或切磋勝出揭曉）",
          target.physiqueName ?? "體質未知（熟悉度 10 或切磋勝出揭曉）",
          target.physiqueName ? `戰力 ${fmt(target.power ?? 0)}` : null,
        ].filter((v): v is string => !!v).map((part, idx) => (
          <span key={idx} className="tag-nowrap rounded-full bg-[var(--surface2)] px-2 py-0.5 text-xs leading-5 tabular-nums">{part}</span>
        ))}
      </div>
      <div className="grid shrink-0 grid-cols-4 gap-1.5">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-label={`互動方式${m.label}`}
            onClick={() => setMode(m.id)}
            className={`min-h-12 rounded-xl px-1 py-2 font-display text-base font-black leading-6 ${mode === m.id ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)] text-[var(--dim)]"}`}
          >
            {m.label}
          </button>
        ))}
      </div>
      <p className="mt-2 flex min-h-10 shrink-0 items-center text-sm leading-5 text-[var(--dim)]">{mode ? modes.find((m) => m.id === mode)?.desc : "選擇一種互動方式。"}</p>
      <div className="fixed-scroll min-h-0 flex-1 pr-1">

      {(mode === "wendao" || mode === "taojiao") && (
        <button
          type="button"
          aria-label={`確認${mode === "wendao" ? "問道" : "討教"}`}
          disabled={busy}
          onClick={() => void doInteract(mode)}
          className="mt-3 h-12 w-full rounded-xl bg-[var(--accent)] font-bold text-[var(--on-accent)] disabled:opacity-40"
        >
          {mode === "wendao" ? "與之問道" : "向之討教"}
        </button>
      )}
      {mode === "qiecuo" && (
        <div className="mt-3">
          <button
            type="button"
            aria-label={`邀請${target.name}即時切磋`}
            disabled={busy}
            onClick={() => void doInvite("duel")}
            className="h-12 w-full rounded-xl bg-red-700 font-display text-lg font-black text-white disabled:opacity-40"
          >
            ⚔️ 邀請即時切磋
          </button>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            對方接受後進入對戰房（端對端直連同步，失敗自動退伺服器同步，不卡房）。比照妖獸戰鬥：普攻（法寶普攻類加成、回靈力）、四格技能、背包丹藥、棄權（取代逃跑，二次確認判負）。
            雙方同時選招一起結算，每回合 30 秒，未選招自動普攻，連續兩回合逾時視同棄權；斷線重連可回對局。
            切磋點到為止不致死、不掉裝備，丹藥不實際消耗。勝者察看對方靈根與體質（只給勝者）；同對手 15 分鐘內獎勵冷卻。
            {target.online ? "" : "對方目前離線，邀請會保留在信箱 10 分鐘。"}
          </p>
        </div>
      )}
      {mode === "gomoku" && (
        <div className="mt-3">
          <button
            type="button"
            aria-label={`邀請${target.name}下五子棋`}
            disabled={busy}
            onClick={() => void doInvite("gomoku")}
            className="h-12 w-full rounded-xl bg-indigo-700 font-display text-lg font-black text-white disabled:opacity-40"
          >
            ♟ 邀請下五子棋
          </button>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            對方接受後即時對弈（端對端直連同步，失敗自動退伺服器同步）。你執黑先行，15×15 棋盤輪流落子，先連成五子勝，棋盤下滿和棋；落子無悔，點選後再確認防誤觸。
            每步 60 秒，逾時寬限 30 秒一次，再逾時判負；斷線重連可回棋局。認輸二次確認。
            勝者 40% 機率察看對方靈根與體質（伺服器判定，只給勝者）；同對手 15 分鐘內獎勵冷卻。
            {target.online ? "" : "對方目前離線，邀請會保留在信箱 10 分鐘。"}
          </p>
        </div>
      )}
      </div>
      </div>
    </Modal>
  );
}

export { Coins, Heart, Swords, Zap };
