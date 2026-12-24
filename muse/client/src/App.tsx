import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, ChevronDown, ChevronLeft, ChevronUp, Dices, Gem, Home, Lock, Music, Play, ScrollText, Settings, Sparkles, Trophy, VolumeX } from "lucide-react";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import {
  BIRTHPLACES, EMPTY_APTITUDE, ITEMS, PHYSIQUES, ROOTS, SECTS, UPDATE_NOTES, derived, fmt, fmtAge, fmtInt, soulStatus,
  AFFLICTION_INFO, eventChangeSummary, foundingReady, markEventSeen,
  mergeCodex, newCharacter, rankLevel, realmLabel, reputationStatus,
  sanitizedAffliction, sanitizedCodex, sectRankFor, syncOwnDisciples, uid,
  type Fate, type SaveState,
} from "./game";
import { advanceAge, offlineAgeCap, OFFLINE_LIFESPAN_RESERVE_YEARS, OFFLINE_PROGRESS_PER_SEC } from "../../server/src/aging";
import { Codex, HelpText, JadeBadge, Modal, StoneBadge, type ExploreLockPhase, type GameCtx } from "./ui";
import { ageEventsFor, pickLifeEvent, resolveLimitedEvent, xmasEligibleEvents, type ResolvedLifeEvent } from "./events";
import { taipeiDay } from "../../server/src/limited-events";
import { BagTab, CultivateTab, ExploreTab, RankTab, SectTab, clearExploreSession, hasExploreSession } from "./tabs";
import { DuelOverlay } from "./duel";
import { MentionIcons } from "./icons";
import heroImg from "./assets/hero.webp";
import {
  ensureStarted, getAudioSettings, playSfx, setAudioSettings, setBgmScene,
  subscribeAudioSettings, type AudioSettings,
} from "./audio";

const TABS = [
  { id: "修", label: "修煉" },
  { id: "宗", label: "宗門" },
  { id: "緣", label: "歷練" },
  { id: "榜", label: "排行" },
  { id: "包", label: "背包" },
];

export function App() {
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.getMe({}) });
  const [ready, setReady] = useState(false);
  const [state, setState] = useState<SaveState | null>(null);
  const [jade, setJade] = useState(0);
  const [freeRolls, setFreeRolls] = useState(3);
  const [lives, setLives] = useState(0);
  const [canWrite, setCanWrite] = useState(true);
  const [pendingFate, setPendingFate] = useState<Fate | null>(null);
  const [screen, setScreen] = useState<"menu" | "birth" | "game">("menu");
  // A restored exploration run (reload / leaving the window mid-run)
  // re-enters on 緣 with the tab bar already locked — no gap where
  // another tab could be tapped before ExploreTab reports in.
  const [tab, setTab] = useState(() => (hasExploreSession() ? "緣" : "修"));
  const [exploreLock, setExploreLock] = useState<ExploreLockPhase>(() =>
    hasExploreSession() ? "explore" : "none",
  );
  const [lockShake, setLockShake] = useState(0);
  // 切磋/五子棋對局鎖定：對局房/戰鬥中分頁不可切走，比照歷練鎖定。
  const [duelLocked, setDuelLocked] = useState(false);
  const duelLockedRef = useRef(false);
  duelLockedRef.current = duelLocked;
  const [toastMsg, setToastMsg] = useState("");
  const [modal, setModal] = useState<string | null>(null);
  const [event, setEvent] = useState<ResolvedLifeEvent | null>(null);
  const [eventResult, setEventResult] = useState<string | null>(null);
  // Age events crossed while away (or several birthdays at once) queue
  // up and present one by one in the game; lifespan death waits until
  // the queue is done instead of skipping straight to 殞落.
  const [eventQueue, setEventQueue] = useState<ResolvedLifeEvent[]>([]);
  const lastTickRef = useRef(Date.now());
  const stateRef = useRef<SaveState | null>(null);
  stateRef.current = state;
  const dirtyRef = useRef(false);
  const battleActiveRef = useRef(false);
  const deathPaidRef = useRef(false);
  // Death settlement state machine (client view of the server record):
  // settling -> settled (soul remains) / scattered （魂飛魄散）.
  // The modal is shown only while not dismissed for this life, and
  // only on the game screen — returning to the menu closes it for
  // good; the menu then shows the residual-soul status instead.
  const [deathSettlement, setDeathSettlement] = useState<{
    life: number;
    status: "settling" | "settled" | "scattered";
    reward: number | null;
    soulIntegrity: number | null;
    soulLabel: string;
    estLivesLeft: number;
    legacyGained: number;
    legacyLevel: number;
    bestName: string;
    bestRealmLabel: string;
  } | null>(null);
  const [deathDismissedLife, setDeathDismissedLife] = useState<number | null>(() => {
    try {
      const v = localStorage.getItem("xiu-death-dismissed-life");
      return v ? Number(v) : null;
    } catch { return null; }
  });
  const [reinc, setReinc] = useState<{
    playerName: string; cycle: number; cycleLives: number;
    soulIntegrity: number; soulLabel: string; soulDesc: string;
    estLivesLeft: number; scatterChance: number;
    legacyPoints: number; legacyLevel: number;
    legacyCultMul: number; legacyLuckMul: number;
    bestName: string; bestRealmLabel: string;
    deathStatus: string; deathOutcome: string; deathReward: number;
  } | null>(null);
  const [confirmNewCycle, setConfirmNewCycle] = useState(false);
  const nextEventRef = useRef(Date.now() + 45000);
  const limitedBusyRef = useRef(false);
  const lifespanWarnedRef = useRef("");
  const pendingLimitedCheckedRef = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(""), 4200);
  }, []);

  // Exploration tab lock: while a run is live (including choice /
  // encounter / battle) the bottom bar stays on 緣. Tapping another
  // tab always answers with why, never silence.
  const exploreLocked = exploreLock !== "none";
  const exploreLockedRef = useRef(false);
  exploreLockedRef.current = exploreLocked;
  const lockPrompt = useCallback((): string => {
    switch (exploreLock) {
      case "battle":
        return "戰鬥中分頁鎖定：先完成戰鬥或逃跑，終止歷練返回後才可切換分頁。";
      case "encounter":
        return "妖獸在前分頁鎖定：先應戰或逃避，終止歷練返回後才可切換分頁。";
      case "choice":
        return "機緣抉擇中分頁鎖定：先完成抉擇，終止歷練返回後才可切換分頁。";
      default:
        return "歷練進行中分頁鎖定：先終止歷練返回，才可切換分頁。";
    }
  }, [exploreLock]);
  const trySetTab = useCallback((t: string) => {
    if (duelLockedRef.current) {
      setLockShake((n) => n + 1);
      toast("對局中分頁鎖定：先完成切磋／五子棋或棄權，才能切換分頁。");
      return;
    }
    if (exploreLocked && t !== "緣") {
      setLockShake((n) => n + 1);
      toast(lockPrompt());
      return;
    }
    setTab(t);
  }, [exploreLocked, lockPrompt, toast]);

  // Music starts on the first user gesture (autoplay policy); button
  // clicks get a short, rate-limited click sound.
  useEffect(() => {
    const onPointer = () => ensureStarted();
    const onClick = (e: MouseEvent) => {
      ensureStarted();
      const btn = (e.target as HTMLElement | null)?.closest?.("button");
      const label = btn?.getAttribute("aria-label") ?? "";
      if (btn && !label.includes("打坐")) playSfx("click");
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("click", onClick);
    };
  }, []);

  useEffect(() => {
    if (screen !== "game") setBgmScene("menu");
    else if (tab === "宗") setBgmScene("sect");
    else if (tab === "緣") setBgmScene("explore");
    else setBgmScene("cultivate");
  }, [screen, tab]);

  // Initial load: server save + capped offline gains.
  useEffect(() => {
    if (!me.data || ready) return;
    const data = me.data;
    setJade(data.jade);
    setFreeRolls(data.freeRolls);
    setLives(data.lives);
    setCanWrite(data.canWrite);
    setPendingFate(data.pendingFate as Fate | null);
    setReinc(data.reincarnation);
    if (data.stateJson) {
      try {
        const parsed = JSON.parse(data.stateJson) as SaveState;
        // Offline aging (1 year / 1 min away) is already settled by
        // the server from its own clock; queue the age events crossed
        // while away so none are skipped on return.
        if (!parsed.dead && data.offlineYears > 0) {
          setEventQueue(ageEventsFor(parsed, data.offlineAgeFrom));
        }
        if (!parsed.dead && data.offlineSeconds > 90) {
          const d = derived(parsed);
          const gain = Math.round(d.cultRate * data.offlineSeconds * 0.7);
          parsed.cultivation += gain;
          parsed.hp = Math.min(d.maxHp, parsed.hp + d.maxHp * 0.5);
          // Offline seclusion also calms the heart demon (capped).
          parsed.heartDemon = Math.max(
            0,
            parsed.heartDemon - Math.min(15, parsed.heartDemon * 0.3, (data.offlineSeconds / 60) * 0.05),
          );
          parsed.mp = d.maxMp;
          parsed.log = [`閉關歸來（離線 ${Math.floor(data.offlineSeconds / 60)} 分鐘），修為+${fmt(gain)}${data.offlineYears > 0 ? `，年齡+${data.offlineYears}歲` : ""}。`, ...parsed.log].slice(0, 30);
          setTimeout(() => toast(`閉關歸來，離線修為 +${fmt(gain)}${data.offlineYears > 0 ? `，年齡 +${data.offlineYears} 歲` : ""}`), 600);
          // 壽元預警：離線老化停在壽元前 5 年，回來若壽元將盡要
          // 明確提醒，給突破／延壽的反應時間（離線不會老死）。
          const yearsLeft = d.lifespan - parsed.age;
          if (yearsLeft <= OFFLINE_LIFESPAN_RESERVE_YEARS + 5) {
            parsed.log = [`壽元將盡：僅剩約 ${Math.max(0, yearsLeft)} 年，速突破境界或尋延壽之法。`, ...parsed.log].slice(0, 30);
            setTimeout(() => toast(`壽元將盡：僅剩約 ${Math.max(0, yearsLeft)} 年，速突破或延壽！`), 1800);
          }
          dirtyRef.current = true;
        }
        setState(parsed);
        if (data.lootCompensation) {
          const names = Object.entries(data.lootCompensation)
            .map(([id, n]) => `${ITEMS[id]?.name ?? id}×${n}`)
            .join("、");
          setTimeout(() => toast(`歷練戰利品補發已入背包：${names}`), 1200);
        }
      } catch {
        setState(null);
      }
    }
    setReady(true);
  }, [me.data, ready, toast]);

  const saveNow = useCallback(async () => {
    const s = stateRef.current;
    if (!s || !canWrite) return;
    const sent = JSON.stringify(s);
    dirtyRef.current = false;
    try {
      const res = await api.saveState({ stateJson: sent });
      if (res.clamped && res.stateJson) {
        const serverCopy = JSON.parse(res.stateJson) as SaveState;
        if (JSON.stringify(stateRef.current) === sent) {
          // Adopt the authoritative copy, but never let adoption
          // delete legitimately gained loot the server bucket has not
          // credited yet: keep the higher item/stone counts and any
          // equipment the server copy lacks, mark dirty, and the next
          // saves credit them as the bucket refills (counts merge by
          // max/union, so nothing can duplicate).
          const sentState = JSON.parse(sent) as SaveState;
          const items = { ...serverCopy.items };
          for (const [id, n] of Object.entries(sentState.items)) {
            items[id] = Math.max(items[id] ?? 0, n);
          }
          const equipIds = new Set(serverCopy.equipment.map((e) => e.id));
          const merged: SaveState = {
            ...serverCopy,
            items,
            equipment: [
              ...serverCopy.equipment,
              ...sentState.equipment.filter((e) => !equipIds.has(e.id)),
            ],
            stones: Math.max(serverCopy.stones, sentState.stones),
            // 圖鑑新收藏入帳限速：未入帳的條目留在聯集裡，之後
            // 存檔再入，延遲不遺失（同戰利品聯集邏輯）。
            codex: mergeCodex(
              sanitizedCodex(serverCopy.codex),
              sanitizedCodex(sentState.codex),
            ),
          };
          setState(merged);
          stateRef.current = merged;
          dirtyRef.current = true;
        } else if (stateRef.current && serverCopy.age < stateRef.current.age) {
          // Age is server-bounded: if the local clock claimed more
          // years than real elapsed time allows, take the server age.
          const corrected = {
            ...stateRef.current,
            age: serverCopy.age,
            ageSec: serverCopy.ageSec,
          };
          setState(corrected);
          stateRef.current = corrected;
        }
      }
    } catch {
      dirtyRef.current = true;
    }
  }, [canWrite]);

  useEffect(() => {
    const t = setInterval(() => {
      if (dirtyRef.current) void saveNow();
    }, 5000);
    return () => clearInterval(t);
  }, [saveNow]);

  const update = useCallback(
    (fn: (s: SaveState) => void, save = false) => {
      setState((prev) => {
        if (!prev) return prev;
        const next = structuredClone(prev);
        fn(next);
        // Disciple-rank promotion is checked after EVERY update, so
        // any contribution gain （任務/論道/上繳/事件） promotes at
        // once with its own toast and log line — not only task turn-ins.
        if (next.sectId && next.sectId !== "founded" && !next.dead) {
          const earned = sectRankFor(next.contribution);
          if (rankLevel(earned) > rankLevel(next.sectRank)) {
            next.sectRank = earned;
            const line = `貢獻達標，晉升${earned}！${earned === "內門弟子" ? "本宗限定功法心法即時可學（設施本就內外門皆可用）。" : "鎮派絕學即時可學。"}`;
            next.log = [line, ...next.log].slice(0, 30);
            setTimeout(() => toast(`🎉 晉升${earned}！`), 80);
          }
        }
        // 核心弟子名冊與門下人數同步（招募/大典/來投/叛離都經此）。
        syncOwnDisciples(next);
        // 聲望里程碑稱號：跨階當下提示一次。
        const repBefore = reputationStatus(prev.reputation).tier;
        const repAfter = reputationStatus(next.reputation);
        if (repAfter.tier > repBefore && repAfter.current) {
          const line = `聲望達 ${repAfter.current.rep}，獲得稱號「${repAfter.current.title}」：${repAfter.current.perk}。`;
          next.log = [line, ...next.log].slice(0, 30);
          setTimeout(() => toast(`🏆 聲望稱號「${repAfter.current!.title}」`), 120);
        }
        next.power = derived(next).power;
        stateRef.current = next;
        return next;
      });
      dirtyRef.current = true;
      if (save) setTimeout(() => void saveNow(), 60);
    },
    [saveNow, toast],
  );

  const settleDeathOnce = useCallback(async (life: number) => {
    // Deterministic op id per life: retries/reloads replay the same
    // recorded settlement instead of settling twice.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 900));
      await saveNow();
      try {
        const res = await api.settleDeath({ opId: `settle-life-${life}` });
        if (res.ok) {
          setJade(res.jade);
          setFreeRolls(res.freeRolls);
          if (res.outcome !== "alive") {
            setDeathSettlement({
              life,
              status: res.outcome,
              reward: res.reward,
              soulIntegrity: res.soulIntegrity,
              soulLabel: res.soulLabel,
              estLivesLeft: res.estLivesLeft,
              legacyGained: res.legacyGained,
              legacyLevel: res.legacyLevel,
              bestName: res.bestName,
              bestRealmLabel: res.bestRealmLabel,
            });
            setReinc((prev) => prev ? {
              ...prev,
              soulIntegrity: res.soulIntegrity,
              soulLabel: res.soulLabel,
              estLivesLeft: res.estLivesLeft,
              scatterChance: res.scatterChance,
              legacyPoints: res.legacyPoints,
              legacyLevel: res.legacyLevel,
              bestName: res.bestName,
              bestRealmLabel: res.bestRealmLabel,
              deathOutcome: res.outcome === "scattered" ? "scattered" : "settled",
              deathReward: res.reward,
            } : prev);
          }
          return res;
        }
      } catch {
        /* retry with the same op id */
      }
    }
    return null;
  }, [saveNow]);

  const beginDeathSettlement = useCallback((life: number) => {
    setEvent(null);
    setEventResult(null);
    setEventQueue([]);
    setDeathSettlement((prev) => prev && prev.life === life && prev.status !== "settling"
      ? prev
      : {
          life, status: "settling", reward: null, soulIntegrity: null,
          soulLabel: "", estLivesLeft: 0, legacyGained: 0, legacyLevel: 0,
          bestName: "", bestRealmLabel: "",
        });
    if (!deathPaidRef.current) {
      deathPaidRef.current = true;
      void settleDeathOnce(life);
    }
  }, [settleDeathOnce]);

  const die = useCallback(
    (cause: string, expectedLife?: number) => {
      const s = stateRef.current;
      if (!s || s.dead) return;
      // Stale timers (battle timeouts, age queue) from a previous
      // life can never kill the new character.
      if (expectedLife !== undefined && expectedLife !== s.life) return;
      if (cause.includes("主動兵解")) {
        // Voluntary death is marked on the server so the jade rate
        // (70% from 金丹, 0 below) cannot be faked by a client cause.
        void (async () => {
          await saveNow();
          try {
            const res = await api.voluntaryDeath({ opId: `voluntary-life-${s.life}` });
            if (res.ok && res.stateJson) {
              adoptServerState(res.stateJson);
              return;
            }
          } catch { /* fall through to local death + settle */ }
          const cur = stateRef.current;
          if (cur && !cur.dead && cur.life === s.life) {
            update((st) => {
              st.dead = true;
              st.deathCause = cause;
              st.hp = 0;
            }, true);
            beginDeathSettlement(s.life);
            setScreen("game");
          }
        })();
        return;
      }
      update((st) => {
        st.dead = true;
        st.deathCause = cause;
        st.hp = 0;
        st.log = [`${cause}，享年 ${fmtAge(st.age, st.ageSec)} 歲，${realmLabel(st)}。`, ...st.log].slice(0, 30);
      }, true);
      beginDeathSettlement(s.life);
      setScreen("game");
    },
    [update, beginDeathSettlement, saveNow],
  );

  /** Adopt a server-settled document that may already be dead
   *  (backlash / battle defeat / voluntary 兵解） and settle once. */
  const adoptServerState = useCallback((stateJson: string | null) => {
    if (!stateJson) return null;
    try {
      const parsed = JSON.parse(stateJson) as SaveState;
      // Saves from before 洗髓丹/改資質機緣 have no aptitude record.
      parsed.aptitude = parsed.aptitude ?? { ...EMPTY_APTITUDE };
      setState(parsed);
      stateRef.current = parsed;
      dirtyRef.current = false;
      if (parsed.dead) {
        beginDeathSettlement(parsed.life);
        setScreen("game");
      }
      return parsed;
    } catch {
      return null;
    }
  }, [beginDeathSettlement]);

  // Idle tick: cultivation, regen, aging, heart-demon drift, events.
  // Aging: in the game (visible) 1 year/30s; on the menu or with the
  // page hidden, 1 year/1 min. Progress rides in ageSec so switching
  // rates never double-counts or drops the partial year, and the
  // server bounds claimed years by its own clock on save. Time away
  // with the page closed is settled by the server on return (getMe).
  useEffect(() => {
    if (!ready) return;
    lastTickRef.current = Date.now();
    const t = setInterval(() => {
      const nowMs = Date.now();
      const dtSec = Math.min(600, Math.max(0, (nowMs - lastTickRef.current) / 1000));
      lastTickRef.current = nowMs;
      const s = stateRef.current;
      if (!s || s.dead) return;
      const d = derived(s);
      const inGame = screen === "game" && document.visibilityState === "visible";
      const progress = inGame ? dtSec : dtSec * OFFLINE_PROGRESS_PER_SEC;
      let died = false;
      let crossed: ResolvedLifeEvent[] = [];
      update((st) => {
        st.cultivation += d.cultRate;
        // Heart demon slowly dissipates with quiet cultivation (about
        // 0.5%/min of the current value), so failures never stack into
        // a dead end; 凝神丹 / 論道 press it down faster.
        st.heartDemon = Math.max(0, st.heartDemon * (1 - 0.00008) - 0.001);
        // 負面後遺到期自癒（丹藥/宗門療傷/靜養事件可提前恢復）。
        const aff = sanitizedAffliction(st.affliction);
        if (aff && aff.until <= nowMs) {
          st.affliction = null;
          st.log = [`${AFFLICTION_INFO[aff.kind].name}痊癒，修煉恢復如常。`, ...st.log].slice(0, 30);
        }
        // Battle/encounter: no time-based HP/MP regen — recovery is
        // per-round in battle, so stalling on the battle screen gains
        // nothing. Outside battle regen is unchanged.
        if (!battleActiveRef.current) {
          st.hp = Math.min(d.maxHp, st.hp + d.maxHp * 0.004);
          st.mp = Math.min(d.maxMp, st.mp + d.maxMp * 0.01);
        }
        const prevAge = st.age;
        // Away from the game view (menu/hidden) aging stops 5 years
        // short of the lifespan, same guard as server offline
        // settlement: no dying of old age while not looking.
        const ageCap = inGame
          ? d.lifespan
          : Math.max(st.age, offlineAgeCap(d.lifespan));
        const advanced = advanceAge(st.age, st.ageSec, progress, ageCap);
        st.age = advanced.age;
        st.ageSec = advanced.ageSec;
        if (advanced.yearsGained > 0) {
          const birth = BIRTHPLACES[st.birthplace];
          st.heartDemon = Math.max(
            0,
            Math.min(100, st.heartDemon + (birth?.demonPerYear ?? 0) * advanced.yearsGained),
          );
          crossed = ageEventsFor(st, prevAge);
          if (inGame && st.age >= d.lifespan) died = true;
        }
      });
      if (crossed.length > 0) {
        setEventQueue((q) => [...q, ...crossed]);
      }
      // 壽元預警（遊戲中）：剩 5 年內提醒一次（每世每境界一次），
      // 趕在坐化前突破或延壽；離線回來的預警在初始載入處。
      if (inGame) {
        const left = d.lifespan - s.age;
        const warnKey = `${s.life}:${s.realmIdx}`;
        if (left > 0 && left <= OFFLINE_LIFESPAN_RESERVE_YEARS && lifespanWarnedRef.current !== warnKey) {
          lifespanWarnedRef.current = warnKey;
          toast(`壽元將盡：僅剩約 ${left} 年，速突破或延壽！`);
        }
      }
      // Lifespan death waits for queued age events to present first,
      // and for an exploration run to end (outside events queue
      // during exploration; they present in order afterwards).
      if (died && crossed.length === 0 && eventQueue.length === 0 && !event && !duelLockedRef.current && !exploreLockedRef.current) {
        die("壽元耗盡，坐化歸天");
        return;
      }
      // Outside events （日常人生／歲末限定） pause during exploration:
      // only exploration choices/encounters/battles appear there.
      // The timer is not consumed while locked, so the event is
      // delayed — never lost — and fires after the run ends, behind
      // any queued age events (condition below requires empty queue).
      if (screen === "game" && !event && eventQueue.length === 0 && crossed.length === 0 && !duelLockedRef.current && !exploreLockedRef.current && Date.now() > nextEventRef.current) {
        // During the 歲末 window, eligible limited events are guaranteed
        // to surface (shorter interval, always presented) so players
        // meet most of them before the daily cap.
        const xmasReady = xmasEligibleEvents(s).length > 0;
        nextEventRef.current = Date.now() + (xmasReady ? 45000 : 70000 + Math.random() * 80000);
        const luck = derived(s).luckMul;
        if (xmasReady || Math.random() < Math.min(0.92, 0.62 * luck)) {
          const picked = pickLifeEvent(s);
          if (picked?.limited && !limitedBusyRef.current) {
            limitedBusyRef.current = true;
            void api.presentLimitedEvent({ eventId: picked.id })
              .then((res) => {
                // If exploration started while the present call was
                // in flight, queue instead of popping over the run;
                // the server presentation record + local pending
                // marker keep it claimable exactly once afterwards.
                const present = (ev: ResolvedLifeEvent) => {
                  if (exploreLockedRef.current) {
                    setEventQueue((q) => (q.some((e) => e.id === ev.id) ? q : [...q, ev]));
                  } else {
                    setEvent(ev);
                    setEventResult(null);
                  }
                };
                if (res.ok) {
                  try {
                    localStorage.setItem("xiu-xmas-pending", JSON.stringify({ eventId: picked.id, life: s.life }));
                  } catch { /* storage unavailable */ }
                  present(picked);
                } else {
                  const fallback = pickLifeEvent(stateRef.current ?? s);
                  if (fallback && !fallback.limited) present(fallback);
                }
              })
              .catch(() => { /* offline: try again next interval */ })
              .finally(() => { limitedBusyRef.current = false; });
          } else if (picked && !picked.limited) {
            setEvent(picked);
            setEventResult(null);
          }
        }
      }
    }, 1000);
    return () => clearInterval(t);
  }, [ready, screen, event, eventQueue, update, die, toast]);

  // Present queued outside events （年齡／歲末） one by one once in
  // the game and not exploring; when the queue drains at/past the
  // lifespan, the deferred death lands. During exploration the
  // queue simply waits — order preserved, nothing presented twice
  // (each event leaves the queue exactly when it is shown, and
  // limited-event claims are server-recorded per life/day).
  useEffect(() => {
    if (screen !== "game" || event || !state || state.dead || exploreLocked) return;
    if (eventQueue.length > 0) {
      setEvent(eventQueue[0] ?? null);
      setEventResult(null);
      setEventQueue((q) => q.slice(1));
    } else if (state.age >= derived(state).lifespan) {
      die("壽元耗盡，坐化歸天");
    }
  }, [screen, event, eventQueue, state, die, exploreLocked]);

  useEffect(() => {
    // A presented-but-unclaimed limited event waits out exploration
    // too; the check is not consumed while locked.
    if (screen !== "game" || event || !state || state.dead || exploreLocked || pendingLimitedCheckedRef.current) return;
    pendingLimitedCheckedRef.current = true;
    try {
      const raw = localStorage.getItem("xiu-xmas-pending");
      if (!raw) return;
      const pending = JSON.parse(raw) as { eventId: string; life: number };
      if (pending.life !== state.life || state.triggeredEvents.includes(pending.eventId)) {
        localStorage.removeItem("xiu-xmas-pending");
        return;
      }
      const resolved = resolveLimitedEvent(pending.eventId, state);
      if (resolved) {
        setEvent(resolved);
        setEventResult(null);
      }
    } catch { /* storage unavailable */ }
  }, [screen, event, state, exploreLocked]);

  // On load, a dead character settles exactly once (deterministic
  // op id); an already-settled death just replays its recorded
  // result for the modal. No cooldown, no second judgement.
  const settleCheckedRef = useRef(false);
  useEffect(() => {
    if (!ready || !canWrite || settleCheckedRef.current) return;
    settleCheckedRef.current = true;
    const s = stateRef.current;
    if (s?.dead) {
      deathPaidRef.current = true;
      void settleDeathOnce(s.life);
    }
  }, [ready, canWrite, settleDeathOnce]);

  const refreshFromServer = useCallback(async (skipSave = false) => {
    if (!skipSave) await saveNow();
    try {
      const data = await api.getMe({});
      setJade(data.jade);
      setFreeRolls(data.freeRolls);
      setLives(data.lives);
      setPendingFate(data.pendingFate as Fate | null);
      setReinc(data.reincarnation);
      if (data.stateJson) {
        const parsed = JSON.parse(data.stateJson) as SaveState;
        // Keep local-only progress made during the round trip minimal:
        // server copy includes credited rewards and our just-saved state.
        setState(parsed);
        stateRef.current = parsed;
        if (!parsed.dead && data.offlineYears > 0) {
          setEventQueue((q) => [...q, ...ageEventsFor(parsed, data.offlineAgeFrom)]);
        }
        if (data.lootCompensation) {
          const names = Object.entries(data.lootCompensation)
            .map(([id, n]) => `${ITEMS[id]?.name ?? id}×${n}`)
            .join("、");
          toast(`歷練戰利品補發已入背包：${names}`);
        }
      }
    } catch {
      /* keep local state */
    }
  }, [saveNow, toast]);

  /** 直接開啟新人生（主畫面）：伺服器只執行一次，放棄目前整輪人生——
   *  不入英靈榜、不結算此世靈玉、前世積累清零；靈玉／世數保留，
   *  免費重骰照每世規則重置 3 次（初始命格不扣次數）。 */
  const startNewLife = useCallback(async (): Promise<boolean> => {
    await saveNow();
    try {
      const res = await api.startNewLife({ opId: uid() });
      if (!res.ok) {
        toast(res.error ?? "開啟新人生失敗，請重新整理後再試。");
        return false;
      }
      // Old life is gone on the server; make sure no local timer,
      // dirty save, exploration session or death modal can resurrect it.
      dirtyRef.current = false;
      deathPaidRef.current = false;
      clearExploreSession();
      setExploreLock("none");
      setState(null);
      stateRef.current = null;
      setJade(res.jade);
      setFreeRolls(res.freeRolls);
      setLives(res.lives);
      setPendingFate(null);
      setDeathSettlement(null);
      setDeathDismissedLife(null);
      setEvent(null);
      setEventResult(null);
      setEventQueue([]);
      try { localStorage.removeItem("xiu-death-dismissed-life"); } catch { /* ignore */ }
      try {
        const data = await api.getMe({});
        setJade(data.jade);
        setFreeRolls(data.freeRolls);
        setLives(data.lives);
        setPendingFate(data.pendingFate as Fate | null);
        setReinc(data.reincarnation);
      } catch { /* keep startNewLife response values */ }
      setTab("修");
      setScreen("birth");
      toast("已放棄前世，開啟新的人生：第1世重新開始，此世不入英靈榜，前世積累清零，靈玉保留，初始命格免費，免費重骰 3 次。");
      return true;
    } catch {
      toast("連線中斷，新人生尚未開啟，請再試一次。");
      return false;
    }
  }, [saveNow, toast]);

  const ctx: GameCtx | null = state
    ? {
        state,
        update,
        jade,
        setJade,
        toast,
        goTab: (t) => {
          if (duelLockedRef.current) {
            setLockShake((n) => n + 1);
            toast("對局中分頁鎖定：先完成切磋／五子棋或棄權，才能切換分頁。");
            setScreen("game");
            return;
          }
          if (exploreLocked && t !== "緣") {
            setLockShake((n) => n + 1);
            toast(lockPrompt());
            setTab("緣");
            setScreen("game");
            return;
          }
          setTab(t);
          setScreen("game");
        },
        die,
        equipItem: async (equipId, slot, force) => {
          await saveNow();
          const res = await api.equipItem({ opId: uid(), equipId, slot, force });
          if (res.stateJson) adoptServerState(res.stateJson);
          return res;
        },
        forgeEquip: async (defId) => {
          await saveNow();
          const res = await api.forgeEquip({ opId: uid(), defId });
          if (res.stateJson) adoptServerState(res.stateJson);
          return res;
        },
        resolveDefeat: async (args) => {
          await saveNow();
          const res = await api.resolveBattleDefeat({ opId: uid(), ...args });
          if (res.stateJson) adoptServerState(res.stateJson);
          return res;
        },
        refreshFromServer,
        saveNow,
        replaceState: (stateJson: string) => {
          adoptServerState(stateJson);
        },
        setBattleActive: (active: boolean) => {
          battleActiveRef.current = active;
        },
        setExploreLock: (phase: ExploreLockPhase) => {
          setExploreLock(phase);
        },
      }
    : null;

  // Sect opportunity: the reserved second tab slot reads 市/坊市 until
  // an invitation letter arrives, founding conditions are met, or the
  // player belongs to a sect — then it reads 宗/宗門 in the same slot,
  // so the other four tabs never move.
  const sectOfferQuery = useQuery({
    queryKey: ["sect-offer"],
    queryFn: () => api.getSectOffer({}),
    enabled: ready && screen === "game" && !!state && !state.sectId && !state.dead,
    refetchInterval: 30000,
    staleTime: 15000,
  });
  const sectOffer = state && !state.sectId ? sectOfferQuery.data?.offer ?? null : null;
  const sectSlotActive = !!state && (!!state.sectId || !!sectOffer || foundingReady(state));
  const [offerSeenKey, setOfferSeenKey] = useState("");
  const offerKey = sectOffer ? `${sectOffer.sectId}-${sectOffer.expiresAt}` : "";
  // Never interrupt a locked exploration run with the sect offer;
  // it presents after the run ends and the tabs unlock.
  const showOfferModal = !!sectOffer && screen === "game" && !exploreLocked && !duelLocked && tab !== "宗" && offerSeenKey !== offerKey &&
    (() => {
      try { return !localStorage.getItem(`sect-offer-seen-${offerKey}`); }
      catch { return true; }
    })();
  const markOfferSeen = () => {
    setOfferSeenKey(offerKey);
    try { localStorage.setItem(`sect-offer-seen-${offerKey}`, "1"); } catch { /* ignore */ }
  };

  if (!ready) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)]">
        <p className="font-display text-lg text-[var(--dim)]">雲霧散開，仙山顯現……</p>
      </div>
    );
  }

  const dead = state?.dead ?? false;

  return (
    <div className={`mx-auto min-h-dvh w-full max-w-md bg-[var(--bg)] text-[var(--text)] shadow-2xl ${state && !state.settings.animations ? "no-anim" : ""}`}>
      {screen === "menu" && (
        <MenuScreen
          state={state}
          reinc={reinc}
          jade={jade}
          canWrite={canWrite}
          onPlay={() => {
            if (state && !dead) {
              if (duelLocked) { setScreen("game"); return; }
              if (exploreLocked) setTab("緣");
              setScreen("game");
            } else setScreen("birth");
          }}
          onRankings={() => {
            if (state && !dead && duelLocked) {
              setScreen("game");
              toast("對局中分頁鎖定：先完成切磋／五子棋或棄權。");
            } else if (state && !dead && exploreLocked) {
              // Mid-run detour to the menu must not bypass the lock.
              setTab("緣");
              setScreen("game");
              toast(lockPrompt());
            } else if (state && !dead) {
              setTab("榜");
              setScreen("game");
            } else setModal("rankings");
          }}
          onModal={setModal}
          onNewLife={startNewLife}
        />
      )}

      {screen === "birth" && (
        <BirthScreen
          fate={pendingFate}
          setFate={setPendingFate}
          freeRolls={freeRolls}
          setFreeRolls={setFreeRolls}
          jade={jade}
          setJade={setJade}
          lives={lives}
          prevSettings={state?.settings}
          reinc={reinc}
          toast={toast}
          onBack={() => setScreen("menu")}
          onBorn={(newState, newLives) => {
            deathPaidRef.current = false;
            clearExploreSession();
            setExploreLock("none");
            setDeathSettlement(null);
            setDeathDismissedLife(null);
            setEvent(null);
            setEventResult(null);
            setEventQueue([]);
            try { localStorage.removeItem("xiu-death-dismissed-life"); } catch { /* ignore */ }
            setState(newState);
            stateRef.current = newState;
            setLives(newLives);
            setPendingFate(null);
            setTab("修");
            setScreen("game");
            toast(`踏上仙途！${BIRTHPLACES[newState.birthplace]?.name}出身，${newState.root.name}，${newState.physique.name}。`);
          }}
        />
      )}

      {screen === "game" && ctx && state && (
        <div className="flex h-dvh flex-col overflow-hidden">
          {/* Header and tab bar sit in flow; only <main> scrolls, so
              content can never slide underneath either bar. */}
          <header className="z-40 flex min-h-14 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-3 py-2 pt-safe-offset-2">
            <button type="button" aria-label="返回主畫面" onClick={() => {
              if (duelLocked) { toast("對局中不可離開：先完成切磋／五子棋或棄權。"); return; }
              void saveNow(); setScreen("menu");
            }} className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface2)]">
              <Home size={18} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="name-ellipsis font-display font-bold leading-6" title={state.name}>{state.name}</div>
              <div className="flex flex-wrap items-baseline gap-x-1 text-xs leading-5 tabular-nums text-[var(--dim)]">
                <span className="tag-nowrap">{realmLabel(state)}</span>
                <span aria-hidden="true">・</span>
                <span className="tag-nowrap">{fmtAge(state.age, state.ageSec)}歲</span>
              </div>
            </div>
            <StoneBadge stones={state.stones} />
            <JadeBadge jade={jade} />
          </header>

          {!canWrite && (
            <p className="bg-amber-950/60 px-4 py-2 text-center text-xs text-amber-200">你目前是觀看權限，可以查看但無法存檔或互動。</p>
          )}

          <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {tab === "修" && <CultivateTab ctx={ctx} />}
            {tab === "宗" && <SectTab ctx={ctx} />}
            {tab === "緣" && <ExploreTab ctx={ctx} />}
            {tab === "榜" && <RankTab ctx={ctx} />}
            {tab === "包" && <BagTab ctx={ctx} />}
          </main>

          <nav
            key={lockShake}
            className={`z-40 grid shrink-0 grid-cols-5 border-t bg-[var(--surface)] pb-safe-offset-1 ${exploreLocked ? "border-amber-400/40" : "border-[var(--border)]"} ${lockShake > 0 ? "shake" : ""}`}
            aria-label={duelLocked ? "遊戲分頁（對局中鎖定，完成或棄權後解鎖）" : exploreLocked ? "遊戲分頁（歷練中鎖定，終止歷練返回後解鎖）" : "遊戲分頁"}
          >
            {TABS.map((t) => {
              const isSectSlot = t.id === "宗";
              const glyph = isSectSlot && !sectSlotActive ? "市" : t.id;
              const label = isSectSlot && !sectSlotActive ? "坊市" : t.label;
              const lockedTab = duelLocked || (exploreLocked && t.id !== "緣");
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-label={lockedTab
                    ? duelLocked
                      ? `${label}分頁（對局中鎖定，完成或棄權後解鎖）`
                      : `${label}分頁（歷練中鎖定，終止歷練返回後解鎖）`
                    : `${label}分頁${isSectSlot && sectOffer ? "，有宗門邀請信" : ""}${exploreLocked && t.id === "緣" ? "（歷練中，分頁鎖定）" : ""}`}
                  aria-current={tab === t.id ? "page" : undefined}
                  aria-disabled={lockedTab || undefined}
                  onClick={() => trySetTab(t.id)}
                  className={`relative flex min-h-16 min-w-0 flex-col items-center justify-center gap-0.5 overflow-visible px-1 py-2 ${tab === t.id ? "text-[var(--accent)]" : "text-[var(--dim)]"} ${lockedTab ? "opacity-40 saturate-0" : ""}`}
                >
                  <span className={`font-display text-[22px] font-black leading-7 ${tab === t.id ? "scale-110" : ""}`}>{glyph}</span>
                  {/* The explore lock sits inline beside the label, never
                      as a badge floating over the glyph. */}
                  <span className={`flex items-center gap-0.5 whitespace-nowrap text-[11px] font-medium leading-[18px] ${exploreLocked && t.id === "緣" ? "font-bold text-amber-300" : ""}`}>
                    {label}
                    {exploreLocked && t.id === "緣" && <Lock size={11} aria-hidden="true" />}
                  </span>
                  {lockedTab && (
                    <Lock size={11} className="absolute right-1 top-1 text-amber-300" aria-hidden="true" />
                  )}
                  {isSectSlot && sectOffer && !exploreLocked && (
                    <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-rose-400 ring-2 ring-[var(--surface)]" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      )}

      {dead && state && screen === "game" && deathDismissedLife !== state.life && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-label="殞落結算">
          <div className="rise-in max-h-[92dvh] w-full max-w-sm overflow-y-auto rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 text-center">
            {deathSettlement?.status === "scattered" ? (
              <>
                <div className="font-display text-3xl font-black text-rose-300">魂飛魄散</div>
                <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                  {state.name}修至{realmLabel(state)}，享年 {fmtAge(state.age, state.ageSec)} 歲。
                  <br />死因：{state.deathCause}
                </p>
                <div className="mt-3 rounded-2xl bg-rose-950/50 p-3 text-left text-sm leading-6">
                  <p>這一輪人生轉世太多次，魂魄薄弱至消散，<b>無法再轉世</b>，須開啟新的人生。</p>
                  <p className="mt-1">該輪最高一世「{deathSettlement.bestName || state.name}」（{deathSettlement.bestRealmLabel || realmLabel(state)}）已納入排行榜英靈榜。</p>
                  <p className="mt-1 flex items-center gap-1.5 font-bold text-emerald-300">
                    <Gem size={17} /> 結算靈玉 +{deathSettlement.reward ?? 0}（現有 {jade}，靈玉保留）
                  </p>
                  <p className="mt-1 text-xs leading-5 text-[var(--dim)]">開啟新的人生後是新一輪的第1世：魂魄重新凝實（約還可轉世世數重新計算）、前世積累清零；靈玉與英靈榜紀錄保留，免費重骰重置 3 次（初始不扣次數，目前剩 {freeRolls} 次），靈玉不足也不會無法重生。</p>
                </div>
                {confirmNewCycle ? (
                  <>
                    <p className="mt-3 text-sm font-bold text-amber-200">確定開啟新的人生？將從新一輪第1世開始，這一輪的前世積累清零，最高一世留在英靈榜。</p>
                    <button
                      type="button"
                      aria-label="確定開啟新的人生"
                      onClick={() => { setConfirmNewCycle(false); setScreen("birth"); }}
                      className="font-display mt-3 w-full rounded-2xl bg-gradient-to-br from-rose-500 to-red-800 py-3.5 text-lg font-black tracking-[0.06em] text-white"
                    >
                      確定開啟新的人生
                    </button>
                    <button
                      type="button"
                      aria-label="取消開啟新的人生"
                      onClick={() => setConfirmNewCycle(false)}
                      className="mt-2 w-full rounded-2xl bg-[var(--surface2)] py-3 font-bold"
                    >
                      再想想
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label="開啟新的人生"
                    onClick={() => setConfirmNewCycle(true)}
                    className="font-display mt-4 w-full rounded-2xl bg-gradient-to-br from-rose-500 to-red-800 py-3.5 text-lg font-black tracking-[0.06em] text-white"
                  >
                    開啟新的人生
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="font-display text-3xl font-black text-[var(--gold)]">殞落</div>
                <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                  {state.name}，{BIRTHPLACES[state.birthplace]?.name}出身，{state.root.name}・{state.physique.name}，
                  修至{realmLabel(state)}，享年 {fmtAge(state.age, state.ageSec)} 歲。
                  <br />死因：{state.deathCause}
                </p>
                <div className="mt-3 rounded-2xl bg-[var(--surface2)] p-3 text-sm leading-6">
                  <div>斬妖 {state.stats.kills}・突破 {state.stats.breakthroughs} 次・歷練 {state.stats.explorations} 回</div>
                  {deathSettlement?.status === "settled" ? (
                    <>
                      <div className="mt-1 flex items-center justify-center gap-1.5 font-bold text-emerald-300">
                        <Gem size={17} /> 結算靈玉 +{deathSettlement.reward ?? 0}（現有 {jade}）
                      </div>
                      {state.realmIdx < 2 && (
                        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">靈玉自金丹起結算，此世未達金丹，不給靈玉。</p>
                      )}
                      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                        肉身殞落，靈魂尚存，尚可轉世。
                        {deathSettlement.soulIntegrity !== null && (
                          <>{deathSettlement.soulLabel}（完整度 {deathSettlement.soulIntegrity}），約還可轉世 {deathSettlement.estLivesLeft} 世。</>
                        )}
                      </p>
                      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                        前世積累 +{deathSettlement.legacyGained}（積累等級 {deathSettlement.legacyLevel}），增強後續修煉與機緣。
                      </p>
                      <p className="mt-1 text-xs leading-5 text-emerald-200">
                        轉世初始命格免費、免費重骰剩 {freeRolls} 次（每世 3 次），第四次重骰起才花靈玉；靈玉不足也可確認命格出生，不會無法重生。
                      </p>
                    </>
                  ) : (
                    <p className="mt-1 text-xs leading-5 text-[var(--dim)]">結算中……靈玉自金丹起結算，主動兵解七成。</p>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="轉世重生"
                  onClick={() => setScreen("birth")}
                  className="font-display mt-4 w-full rounded-2xl bg-gradient-to-br from-teal-500 to-emerald-700 py-3.5 text-lg font-black tracking-[0.06em] text-white"
                >
                  轉世重生
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="先回主畫面"
              onClick={() => {
                setDeathDismissedLife(state.life);
                try { localStorage.setItem("xiu-death-dismissed-life", String(state.life)); } catch { /* ignore */ }
                setConfirmNewCycle(false);
                setScreen("menu");
              }}
              className="mt-2 w-full rounded-2xl bg-[var(--surface2)] py-3 font-bold"
            >
              先回主畫面，稍後再轉世
            </button>
          </div>
        </div>
      )}

      {/* Outside-event modal never overlays exploration or a duel;
          the event state is retained and presents afterwards. */}
      {event && state && !dead && !duelLocked && !exploreLocked && (
        <Modal title={`${event.category}・${event.title}`} onClose={() => { if (eventResult) { setEvent(null); setEventResult(null); } }}>
          <div className="fixed-scroll scroll-fade h-28 rounded-xl bg-[var(--surface2)]/60 p-3">
            <p className="text-sm leading-6">{event.text}</p>
          </div>
          {eventResult ? (
            <>
              <div className="fixed-scroll scroll-fade mt-3 h-44 rounded-xl bg-[var(--surface2)] p-3">
                <div className="flex items-start gap-2">
                  <MentionIcons text={eventResult} />
                  <p className="min-w-0 flex-1 text-sm leading-6">{eventResult}</p>
                </div>
              </div>
              <button type="button" aria-label="繼續修行" onClick={() => { setEvent(null); setEventResult(null); }} className="mt-3 h-12 w-full shrink-0 rounded-xl bg-[var(--accent)] font-bold text-[var(--on-accent)]">
                繼續修行
              </button>
            </>
          ) : (
            <div className="mt-3 h-56 space-y-2 overflow-y-auto pr-1">
              {event.choices.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  aria-label={c.label}
                  disabled={!!c.disabledReason}
                  className="flex min-h-14 w-full flex-col justify-center gap-0.5 rounded-xl bg-[var(--surface2)] px-3 py-2.5 text-left font-medium leading-snug disabled:opacity-45"
                  onClick={() => {
                    // Apply once on a clone so the displayed 取得/失去
                    //明細 is the exact diff that enters the backpack
                    // (random branches roll a single time), then
                    // commit that same document and save it.
                    const applyChoice = (): string => {
                      const before = structuredClone(state);
                      const st = structuredClone(state);
                      c.apply(st);
                      st.stats.events += 1;
                      if (event.once && !st.triggeredEvents.includes(event.id)) st.triggeredEvents.push(event.id);
                      if (event.limited) {
                        const dayFlag = `xmasday:${taipeiDay(Date.now())}:${event.id}`;
                        if (!st.triggeredEvents.includes(dayFlag)) st.triggeredEvents.push(dayFlag);
                      }
                      st.recentEvents = [...(st.recentEvents ?? []), event.id].slice(-12);
                      markEventSeen(st, event.id, c.label);
                      const d = derived(st);
                      st.hp = Math.min(d.maxHp, Math.max(1, st.hp));
                      st.mp = Math.min(d.maxMp, Math.max(0, st.mp));
                      st.stones = Math.max(0, st.stones);
                      const summary = eventChangeSummary(before, st);
                      const resultText = summary ? `${c.outcome}（${summary}）` : c.outcome;
                      st.log = [`【${event.title}】${resultText}`, ...st.log].slice(0, 30);
                      update((draft) => { Object.assign(draft, st); }, true);
                      return resultText;
                    };
                    if (event.limited) {
                      if (limitedBusyRef.current) return;
                      limitedBusyRef.current = true;
                      void api.claimLimitedEvent({ eventId: event.id })
                        .then((res) => {
                          try { localStorage.removeItem("xiu-xmas-pending"); } catch { /* ignore */ }
                          if (res.ok) {
                            const resultText = applyChoice();
                            playSfx("reward");
                            setEventResult(resultText);
                          } else {
                            setEventResult(res.error ?? "此事已結算過。");
                          }
                        })
                        .catch(() => setEventResult("連線中斷，此事尚未結算，重新連線後再選擇一次。"))
                        .finally(() => { limitedBusyRef.current = false; });
                    } else {
                      const resultText = applyChoice();
                      playSfx("reward");
                      setEventResult(resultText);
                    }
                  }}
                >
                  <span className="flex w-full items-center gap-2">
                    <span className="min-w-0 flex-1">{c.label}</span>
                    <MentionIcons text={`${c.label} ${c.hint ?? ""}`} size={22} />
                  </span>
                  {(c.hint || c.disabledReason) && (
                    <span className="text-xs font-normal leading-5 text-[var(--dim)]">{c.disabledReason ?? c.hint}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </Modal>
      )}

      {modal === "codex" && (
        <Modal title="圖鑑" onClose={() => setModal(null)} wide>
          <Codex state={state} codexJson={me.data?.codexJson} />
        </Modal>
      )}
      {modal === "help" && (
        <Modal title="玩法說明・公告" onClose={() => setModal(null)}>
          <HelpText />
        </Modal>
      )}
      {modal === "rankings" && (
        <Modal title="江湖排行榜" onClose={() => setModal(null)}>
          <MenuRankings />
        </Modal>
      )}
      {modal === "settings" && (
        <SettingsModal
          state={state}
          update={update}
          toast={toast}
          onClose={() => setModal(null)}
          onReset={async () => {
            const res = await api.resetSave({ opId: uid() });
            setState(null);
            stateRef.current = null;
            setJade(res.jade);
            setFreeRolls(res.freeRolls);
            setLives(res.lives);
            try {
              const data = await api.getMe({});
              setPendingFate(data.pendingFate as Fate | null);
              setJade(data.jade);
              setFreeRolls(data.freeRolls);
              setLives(data.lives);
            } catch { /* keep reset response values */ }
            deathPaidRef.current = false;
            setModal(null);
            setScreen("menu");
            toast("角色已重置；靈玉、免費重骰次數與世數保留，重置不補次數（轉世／新人生每世重置 3 次，初始不扣次數）。");
          }}
        />
      )}

      {showOfferModal && sectOffer && (
        <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-label="宗門邀請信">
          <div className="rise-in w-full max-w-sm rounded-3xl border border-amber-700/60 bg-[var(--surface)] p-5 text-center">
            <div className="font-display text-2xl font-black tracking-[0.06em] text-[var(--gold)]">✉ 長老傳音</div>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
              {sectOffer.kind === "收徒大典"
                ? `收徒大典之上，${sectOffer.sectName}長老看中你的資質，邀請信已送到。`
                : sectOffer.kind === "散修聯盟引薦"
                  ? "散修聯盟執事願引薦你入盟互助，邀請信已送到。"
                  : `${sectOffer.sectName}長老聽聞你的事蹟，傳音相邀拜入山門。`}
              邀請信逾時作廢。
            </p>
            <button
              type="button"
              aria-label="前往查看邀請信"
              onClick={() => { markOfferSeen(); setTab("宗"); playSfx("ceremony"); }}
              className="font-display mt-4 h-12 w-full rounded-2xl bg-gradient-to-br from-amber-500 to-yellow-700 font-black tracking-[0.06em] text-white"
            >
              前往查看邀請信
            </button>
            <button
              type="button"
              aria-label="稍後再看邀請信"
              onClick={markOfferSeen}
              className="mt-2 h-11 w-full rounded-2xl bg-[var(--surface2)] font-bold"
            >
              稍後再看
            </button>
          </div>
        </div>
      )}

      {screen !== "birth" && ctx && state && !dead && (
        <DuelOverlay ctx={ctx} exploreLocked={exploreLocked} onLockChange={setDuelLocked} />
      )}

      {toastMsg && (
        <div className="pointer-events-none fixed inset-x-0 bottom-24 z-[60] flex justify-center px-4" role="status">
          <p className="rise-in flex min-h-11 w-[min(92vw,28rem)] items-center justify-center rounded-2xl bg-black/85 px-4 py-2.5 text-center text-sm font-medium leading-6 text-emerald-100 shadow-xl"><span>{toastMsg}</span></p>
        </div>
      )}
    </div>
  );
}

function MenuScreen({
  state, reinc, jade, canWrite, onPlay, onRankings, onModal, onNewLife,
}: {
  state: SaveState | null;
  reinc: {
    soulIntegrity: number; soulLabel: string; estLivesLeft: number;
    legacyLevel: number; deathOutcome: string;
    bestName: string; bestRealmLabel: string; cycle: number; cycleLives: number;
  } | null;
  jade: number;
  canWrite: boolean;
  onPlay: () => void;
  onRankings: () => void;
  onModal: (m: string) => void;
  onNewLife: () => Promise<boolean>;
}) {
  const dead = state?.dead ?? false;
  // 直接新人生二次確認：0=關閉 1=代價說明 2=最終確認，防誤觸。
  const [newLifeStep, setNewLifeStep] = useState(0);
  const [newLifeBusy, setNewLifeBusy] = useState(false);
  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden">
      <img src={heroImg} alt="修士於雲海仙山打坐" className="absolute inset-0 h-full w-full object-cover object-[50%_28%]" />
      <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/75" />
      <div className="relative flex items-start justify-between gap-2 px-4 pt-safe-offset-3">
        <span className="mt-2 flex items-center gap-2">
          <span className="rounded-full bg-black/40 px-3 py-1 text-xs text-white/85 backdrop-blur-sm">放置修煉・聯機江湖</span>
          <MusicToggle />
        </span>
        <div className="mt-2">
          <JadeBadge jade={jade} big />
        </div>
      </div>
      <div className="relative mt-10 px-4 text-center">
        <h1 className="font-display whitespace-nowrap text-[clamp(38px,11vw,48px)] font-black leading-tight tracking-[0.1em] text-white drop-shadow-[0_2px_18px_rgba(0,0,0,0.8)]">
          太虛問道錄
        </h1>
        <p className="mt-2 flex flex-wrap justify-center gap-x-2 text-sm leading-6 tracking-[0.18em] text-emerald-100/90"><span className="phrase">一世修行</span><span aria-hidden="true">・</span><span className="phrase">萬古長生</span></p>
      </div>
      <div className="relative mt-auto px-5 pb-safe-offset-4">
        <UpdateNotesPanel />
        {state && (
          <div className="mb-3 flex min-h-20 items-center justify-center rounded-2xl bg-black/50 p-3 text-center backdrop-blur-sm">
            {dead ? (
              reinc?.deathOutcome === "scattered" ? (
                <p className="text-sm leading-6 text-rose-200">
                  魂飛魄散：{state.name}這一輪人生已散，無法轉世；開啟新的人生後從新一輪第1世開始。
                  {reinc.bestName && <>最高一世「{reinc.bestName}」（{reinc.bestRealmLabel}）已入英靈榜。</>}
                </p>
              ) : (
                <p className="text-sm leading-6 text-amber-100">
                  殘魂待轉世：{state.name}，{realmLabel(state)}，享年 {fmtAge(state.age, state.ageSec)} 歲。肉身殞落，靈魂尚存。
                  {reinc && <>{reinc.soulLabel}（{reinc.soulIntegrity}），約還可轉世 {reinc.estLivesLeft} 世。</>}
                </p>
              )
            ) : (
              <div className="text-sm leading-6 text-white/95"><span className="flex flex-wrap items-center justify-center gap-x-1">{[state.name, realmLabel(state), `${fmtAge(state.age, state.ageSec)}歲`, state.root.name, state.physique.name].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span><span className="block text-xs leading-5 text-white/75"><span className="flex flex-wrap items-center justify-center gap-x-1">{[`${BIRTHPLACES[state.birthplace]?.name}出身`, state.sectName, `戰力 ${fmt(derived(state).power)}`, reinc ? reinc.soulLabel : "", reinc && reinc.legacyLevel > 0 ? `前世積累 Lv.${reinc.legacyLevel}` : "", "放置修煉中"].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></span></div>
            )}
          </div>
        )}
        <button
          type="button"
          aria-label={state && !dead ? "繼續修仙" : dead ? (reinc?.deathOutcome === "scattered" ? "開啟新的人生" : "轉世重生") : "踏上仙途"}
          onClick={onPlay}
          className="font-display flex h-16 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-teal-400 to-emerald-700 text-2xl font-black tracking-[0.12em] text-white shadow-xl shadow-emerald-950/60 active:scale-[0.98]"
        >
          <Play size={24} />
          {state && !dead ? "繼續修仙" : dead ? (reinc?.deathOutcome === "scattered" ? "開啟新的人生" : "轉世重生") : "踏上仙途"}
        </button>
        {state && canWrite && reinc?.deathOutcome !== "scattered" && (
          <button
            type="button"
            aria-label="直接開啟新人生"
            onClick={() => setNewLifeStep(1)}
            className="mt-2 flex h-12 w-full items-center justify-center gap-2 rounded-2xl border border-rose-300/40 bg-black/50 font-display text-base font-black tracking-[0.08em] text-rose-100 backdrop-blur-sm active:scale-[0.98]"
          >
            直接開啟新人生
          </button>
        )}
        <div className="mt-3 grid grid-cols-4 gap-2">
          {[
            { label: "排行榜", icon: Trophy, action: onRankings },
            { label: "圖鑑", icon: BookOpen, action: () => onModal("codex") },
            { label: "玩法公告", icon: ScrollText, action: () => onModal("help") },
            { label: "個人設置", icon: Settings, action: () => onModal("settings") },
          ].map((b) => (
            <button
              key={b.label}
              type="button"
              aria-label={b.label}
              onClick={b.action}
              className="flex min-h-[76px] flex-col items-center justify-center gap-1 rounded-2xl bg-black/50 px-1 py-2 text-white backdrop-blur-sm active:scale-[0.97]"
            >
              <b.icon size={22} />
              <span className="text-xs font-medium leading-5">{b.label}</span>
            </button>
          ))}
        </div>
        <p className="mt-3 text-center text-[11px] leading-5 text-white/70">
          {canWrite ? "離線閉關亦累積修為。" : "觀看權限：可查看，無法存檔。"}
        </p>
      </div>

      {newLifeStep > 0 && state && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-label="直接開啟新人生確認">
          <div className="rise-in max-h-[92dvh] w-full max-w-sm overflow-y-auto rounded-3xl border border-rose-900/70 bg-[var(--surface)] p-5">
            <div className="text-center font-display text-2xl font-black tracking-[0.06em] text-rose-200">
              直接開啟新人生
            </div>
            {newLifeStep === 1 ? (
              <>
                <p className="mt-3 text-sm leading-6 text-[var(--dim)]">
                  不用等這一世結束、也不用轉世，現在就能放棄
                  「{state.name}」（{realmLabel(state)}）這一整輪人生，重新投胎。
                  代價如下，確定後無法反悔：
                </p>
                <ul className="mt-3 space-y-2 rounded-2xl bg-[var(--surface2)] p-3.5 text-sm leading-6">
                  <li>・<b>不會記入英靈榜</b>：這一輪的最高一世不留紀錄（只有魂飛魄散才入榜）。</li>
                  <li>・目前進度全部放棄：境界、裝備、背包、靈石、宗門與聲望歸零重來。</li>
                  <li>・開啟後是新一輪的<b>第1世</b>：前世積累清零{reinc && reinc.legacyLevel > 0 ? `（目前 Lv.${reinc.legacyLevel}）` : ""}，魂魄重新凝實。</li>
                  <li>・此世不結算靈玉{dead ? "，未領的殞落結算一併放棄" : ""}；已有的靈玉 {fmtInt(jade)} 保留。</li>
                  <li>・新人生每世初始命格免費（不扣次數），之後 3 次免費重骰，第四次重骰起才花靈玉；靈玉不足也不會無法重生。</li>
                </ul>
                <button
                  type="button"
                  aria-label="我明白代價，繼續開啟新人生"
                  onClick={() => setNewLifeStep(2)}
                  className="mt-4 h-12 w-full rounded-2xl bg-rose-800 font-display font-black tracking-[0.06em] text-white"
                >
                  我明白代價，繼續
                </button>
                <button
                  type="button"
                  aria-label="取消開啟新人生"
                  onClick={() => setNewLifeStep(0)}
                  className="mt-2 h-12 w-full rounded-2xl bg-[var(--surface2)] font-bold"
                >
                  再想想，保留此世
                </button>
              </>
            ) : (
              <>
                <p className="mt-3 text-center text-sm leading-6 text-amber-200">
                  最後確認：放棄「{state.name}」這一輪人生，
                  <b>不入英靈榜</b>、前世積累清零、此世不結算靈玉。
                </p>
                <button
                  type="button"
                  aria-label="確定放棄此世，開啟新人生"
                  disabled={newLifeBusy}
                  onClick={() => {
                    if (newLifeBusy) return;
                    setNewLifeBusy(true);
                    void onNewLife().then((ok) => {
                      setNewLifeBusy(false);
                      if (ok) setNewLifeStep(0);
                      else setNewLifeStep(1);
                    });
                  }}
                  className="mt-4 h-13 w-full rounded-2xl bg-gradient-to-br from-rose-500 to-red-800 py-3.5 font-display text-lg font-black tracking-[0.06em] text-white disabled:opacity-50"
                >
                  {newLifeBusy ? "開啟中……" : "確定放棄此世，開啟新人生"}
                </button>
                <button
                  type="button"
                  aria-label="取消開啟新人生"
                  disabled={newLifeBusy}
                  onClick={() => setNewLifeStep(0)}
                  className="mt-2 h-12 w-full rounded-2xl bg-[var(--surface2)] font-bold disabled:opacity-50"
                >
                  取消
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 主畫面更新公告：精簡條列、日期標示、可收合，只留最近幾次。 */
function UpdateNotesPanel() {
  const [open, setOpen] = useState(true);
  const latest = UPDATE_NOTES[0];
  if (!latest) return null;
  return (
    <section aria-label="更新公告" className="mb-3 overflow-hidden rounded-2xl bg-black/50 backdrop-blur-sm">
      <button
        type="button"
        aria-label={open ? "收合更新公告" : "展開更新公告"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-white"
      >
        <ScrollText size={17} className="shrink-0 text-amber-200" />
        <span className="tag-nowrap font-display font-bold leading-6">更新公告</span>
        <span className="tag-nowrap rounded-full bg-amber-500/25 px-2 py-px text-[11px] font-bold leading-4 text-amber-100">{latest.date}</span>
        <span className="name-ellipsis flex-1 text-sm leading-6 text-white/85" title={latest.title}>{latest.title}</span>
        {open ? <ChevronUp size={18} className="shrink-0" /> : <ChevronDown size={18} className="shrink-0" />}
      </button>
      {open && (
        <div className="fixed-scroll h-[154px] px-3 pb-3 pr-2">
          {UPDATE_NOTES.map((note, i) => (
            <div key={`${note.date}-${note.title}`} className={i > 0 ? "mt-2 border-t border-white/10 pt-2" : ""}>
              {i > 0 && (
                <p className="flex flex-wrap items-center gap-x-1.5 text-xs font-bold leading-5 text-amber-100/90">
                  <span className="tag-nowrap">{note.date}</span>
                  <span className="break-words">{note.title}</span>
                </p>
              )}
              <ul>
                {note.items.map((item) => (
                  <li key={item} className="flex gap-1.5 text-[13px] leading-[22px] text-white/90">
                    <span aria-hidden="true" className="shrink-0 text-amber-200">・</span>
                    <span className="min-w-0 break-words">{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function MusicToggle() {
  const [audio, setAudio] = useState<AudioSettings>(() => getAudioSettings());
  useEffect(() => subscribeAudioSettings(setAudio), []);
  return (
    <button
      type="button"
      aria-label={audio.musicOn ? "關閉背景音樂" : "開啟背景音樂"}
      onClick={() => {
        ensureStarted();
        setAudioSettings({ musicOn: !audio.musicOn });
        setAudio(getAudioSettings());
      }}
      className="flex h-8 w-8 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm"
    >
      {audio.musicOn ? <Music size={16} /> : <VolumeX size={16} />}
    </button>
  );
}

function MenuRankings() {
  const rankings = useQuery({ queryKey: ["rankings"], queryFn: () => api.listRankings({}) });
  const [board, setBoard] = useState<"jianghu" | "heroes">("jianghu");
  if (rankings.isPending) return <p className="text-sm text-[var(--dim)]">載入中……</p>;
  const players = rankings.data?.players ?? [];
  const heroes = rankings.data?.heroes ?? [];
  return (
    <div>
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
      {board === "jianghu" ? (
        players.length === 0
          ? <p className="text-sm text-[var(--dim)]">江湖尚無道友上榜，先踏上仙途吧。</p>
          : (
            <div className="space-y-1.5">
              {players.map((p, i) => (
                <div key={p.id} className="flex items-center gap-3 rounded-xl bg-[var(--surface2)] px-3 py-2.5">
                  <span className={`font-display w-8 text-center text-lg font-black ${i < 3 ? "text-[var(--gold)]" : "text-[var(--dim)]"}`}>{i + 1}</span>
                  <span className="name-ellipsis flex-1 font-display font-bold leading-6" title={p.name}>{p.name}{p.isMe ? "（你）" : ""}</span>
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-teal-900/70 px-2.5 py-1 text-sm font-bold leading-5 text-teal-100">{p.realmLabel}</span>
                </div>
              ))}
            </div>
          )
      ) : (
        heroes.length === 0
          ? <p className="text-sm leading-6 text-[var(--dim)]">英靈榜尚空。魂魄薄弱至魂飛魄散時，該輪人生的最高一世將納入此榜（名稱・玩家・境界）。</p>
          : (
            <div className="space-y-1.5">
              {heroes.map((h, i) => (
                <div key={`${h.name}-${h.playerName}-${i}`} className="flex items-center gap-3 rounded-xl bg-amber-950/40 px-3 py-2.5">
                  <span className="font-display w-8 text-center text-lg font-black text-[var(--gold)]">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="name-ellipsis block font-display font-bold leading-6" title={h.name}>{h.name}</span>
                    <span className="name-ellipsis block text-xs leading-5 text-[var(--dim)]" title={h.playerName}>玩家：{h.playerName}{h.isMe ? "（你）" : ""}</span>
                  </span>
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-900/70 px-2.5 py-1 text-sm font-bold leading-5 text-amber-100">{h.realmLabel}</span>
                </div>
              ))}
            </div>
          )
      )}
    </div>
  );
}

function AudioSettingsControls() {
  const [audio, setAudio] = useState<AudioSettings>(() => getAudioSettings());
  useEffect(() => subscribeAudioSettings(setAudio), []);
  const patch = (next: Partial<AudioSettings>) => {
    ensureStarted();
    setAudioSettings(next);
    setAudio(getAudioSettings());
  };
  return (
    <div className="space-y-3 rounded-xl bg-[var(--surface2)] p-3">
      <div className="font-display font-bold">音樂與音效</div>
      <label className="flex items-center justify-between gap-3 text-sm leading-6">
        仙俠背景音樂（古琴簫笛二胡・分場景）
        <input
          type="checkbox"
          aria-label="背景音樂開關"
          checked={audio.musicOn}
          onChange={(e) => patch({ musicOn: e.target.checked })}
          className="h-5 w-5 shrink-0 accent-teal-500"
        />
      </label>
      <label className="block text-sm">
        <span className="flex justify-between text-[var(--dim)]">
          <span>音樂音量</span>
          <span className="tabular-nums">{Math.round(audio.musicVolume * 100)}%</span>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(audio.musicVolume * 100)}
          aria-label="音樂音量"
          onChange={(e) => patch({ musicVolume: Number(e.target.value) / 100 })}
          className="w-full accent-teal-500"
        />
      </label>
      <label className="flex items-center justify-between gap-3 text-sm leading-6">
        音效（點擊／突破／戰鬥等）
        <input
          type="checkbox"
          aria-label="音效開關"
          checked={audio.sfxOn}
          onChange={(e) => patch({ sfxOn: e.target.checked })}
          className="h-5 w-5 shrink-0 accent-teal-500"
        />
      </label>
      <label className="block text-sm">
        <span className="flex justify-between text-[var(--dim)]">
          <span>音效音量</span>
          <span className="tabular-nums">{Math.round(audio.sfxVolume * 100)}%</span>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(audio.sfxVolume * 100)}
          aria-label="音效音量"
          onChange={(e) => patch({ sfxVolume: Number(e.target.value) / 100 })}
          className="w-full accent-teal-500"
        />
      </label>
          </div>
  );
}

function SettingsModal({
  state, update, toast, onClose, onReset,
}: {
  state: SaveState | null;
  update: (fn: (s: SaveState) => void, save?: boolean) => void;
  toast: (m: string) => void;
  onClose: () => void;
  onReset: () => Promise<void>;
}) {
  const [name, setName] = useState(state?.name ?? "");
  const [playerName, setPlayerName] = useState(state?.playerName ?? "");
  const [confirmReset, setConfirmReset] = useState(false);
  return (
    <Modal title="個人設置" onClose={onClose}>
      {state ? (
        <div className="space-y-4">
          <div>
            <label htmlFor="dao-name" className="text-sm text-[var(--dim)]">道號</label>
            <div className="mt-1 flex gap-2">
              <input
                id="dao-name"
                value={name}
                maxLength={12}
                onChange={(e) => setName(e.target.value)}
                className="h-11 min-w-0 flex-1 rounded-lg bg-[var(--surface2)] px-3 py-2 text-base"
                aria-label="道號"
              />
              <button
                type="button"
                aria-label="儲存道號"
                className="shrink-0 rounded-lg bg-[var(--accent)] px-4 font-bold text-[var(--on-accent)]"
                onClick={() => {
                  if (!name.trim()) {
                    toast("道號不能空白。");
                    return;
                  }
                  update((st) => { st.name = name.trim(); }, true);
                  toast("道號已更新。");
                }}
              >
                儲存
              </button>
            </div>
          </div>
          <div>
            <label htmlFor="player-name" className="text-sm text-[var(--dim)]">玩家名稱（英靈榜顯示）</label>
            <div className="mt-1 flex gap-2">
              <input
                id="player-name"
                {...FIELDS.setPlayerName.playerName}
                value={playerName}
                onChange={(e) => setPlayerName(e.target.value)}
                placeholder="例如：玩家範例"
                className="h-11 min-w-0 flex-1 rounded-lg bg-[var(--surface2)] px-3 py-2 text-base"
                aria-label="玩家名稱"
              />
              <button
                type="button"
                aria-label="儲存玩家名稱"
                className="shrink-0 rounded-lg bg-[var(--accent)] px-4 font-bold text-[var(--on-accent)]"
                onClick={() => {
                  void api.setPlayerName({ opId: uid(), playerName: playerName.trim() })
                    .then((res) => {
                      if (res.ok) {
                        update((st) => { st.playerName = res.playerName; }, true);
                        toast("玩家名稱已更新，英靈榜將顯示此名稱。");
                      } else toast(res.error ?? "儲存失敗。");
                    })
                    .catch(() => toast("儲存失敗，請稍後再試。"));
                }}
              >
                儲存
              </button>
            </div>
            {state.soul && (
              <p className="mt-2 rounded-xl bg-[var(--surface2)] p-3 text-xs leading-5 text-[var(--dim)]">
                第 {state.soul.cycle} 輪人生・第 {state.soul.cycleLife} 世；{soulStatus(state.soul.integrity).label}
                （完整度 {state.soul.integrity}），約還可轉世 {soulStatus(state.soul.integrity).estLivesLeft} 世。
                前世積累 Lv.{state.legacy?.level ?? 0}：修煉×{fmt(state.legacy?.cultMul ?? 1)}、機緣×{fmt(state.legacy?.luckMul ?? 1)}（有上限）。
              </p>
            )}
          </div>
          <label className="flex items-center justify-between gap-3 text-sm leading-6">
            動畫特效
            <input
              type="checkbox"
              aria-label="動畫特效開關"
              checked={state.settings.animations}
              onChange={(e) => update((st) => { st.settings.animations = e.target.checked; }, true)}
              className="h-5 w-5 shrink-0 accent-teal-500"
            />
          </label>
          <label className="flex items-center justify-between gap-3 text-sm leading-6">
            說明文字預設展開全文
            <input
              type="checkbox"
              aria-label="說明文字預設展開開關"
              checked={state.settings.expandText}
              onChange={(e) => update((st) => { st.settings.expandText = e.target.checked; }, true)}
              className="h-5 w-5 shrink-0 accent-teal-500"
            />
          </label>
        </div>
      ) : (
        <p className="text-sm text-[var(--dim)]">尚未踏上仙途，建立角色後可在此修改道號與偏好。</p>
      )}
      <div className="mt-4">
        <AudioSettingsControls />
      </div>
      <div className="mt-5 border-t border-[var(--border)] pt-4">
        {!confirmReset ? (
          <button type="button" aria-label="重置存檔" onClick={() => setConfirmReset(true)} className="w-full rounded-xl bg-red-950/60 py-3 font-bold text-red-300">
            重置我的存檔
          </button>
        ) : (
          <div className="rounded-xl border border-red-900/60 bg-red-950/30 p-3 text-center">
            <p className="text-sm text-red-200">確定重置？只清除你自己的角色；靈玉、免費重骰次數、世數、魂魄與前世積累都會保留，重置不補次數（轉世／新人生每世重置 3 次，初始不扣次數），也不會影響其他道友。靈玉不足時初始命格保底免費，不會無法重生。</p>
            <div className="mt-2 flex justify-center gap-2">
              <button type="button" aria-label="確認重置存檔" onClick={() => void onReset()} className="rounded-full bg-red-700 px-4 py-2 text-sm font-bold text-white">確認重置</button>
              <button type="button" aria-label="取消重置" onClick={() => setConfirmReset(false)} className="rounded-full bg-[var(--surface2)] px-4 py-2 text-sm">取消</button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function BirthScreen({
  fate, setFate, freeRolls, setFreeRolls, jade, setJade, lives, prevSettings, reinc, toast, onBack, onBorn,
}: {
  reinc: {
    soulIntegrity: number; soulLabel: string; estLivesLeft: number;
    legacyLevel: number; legacyCultMul: number; legacyLuckMul: number;
    deathOutcome: string; cycle: number; cycleLives: number;
  } | null;
  fate: Fate | null;
  setFate: (f: Fate | null) => void;
  freeRolls: number;
  setFreeRolls: (n: number) => void;
  jade: number;
  setJade: (n: number) => void;
  lives: number;
  prevSettings?: SaveState["settings"];
  toast: (m: string) => void;
  onBack: () => void;
  onBorn: (s: SaveState, lives: number) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const isFirstLife = lives === 0;
  // 世數 is the life within the current 輪人生： after 魂飛魄散 the
  // next birth is 第1世 of the next cycle, and a direct new life
  // (cycle already incremented, cycleLives 0) is likewise 第1世.
  // `lives` stays the all-time total used only as a unique key.
  const scattered = reinc?.deathOutcome === "scattered";
  const upcomingCycle = reinc ? (scattered ? reinc.cycle + 1 : reinc.cycle) : 1;
  const upcomingLife = scattered ? 1 : reinc ? reinc.cycleLives + 1 : lives + 1;
  const nextCost = freeRolls > 0 ? 0 : 10 + Math.max(0, (fate?.rerolls ?? 0) - 3) * 5;

  useEffect(() => {
    if (fate?.locked) setRevealed(true);
  }, [fate?.locked]);

  const roll = async () => {
    setBusy(true);
    try {
      const res = await api.rollFate({ opId: uid() });
      if (res.ok && res.fate) {
        setFate(res.fate as Fate);
        setFreeRolls(res.freeRolls);
        setJade(res.jade);
        setRevealed(false);
      } else toast(res.error ?? "擲骰失敗");
    } catch {
      toast("擲骰失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    setBusy(true);
    try {
      const res = await api.revealBirth({ opId: uid() });
      if (res.ok && res.fate) {
        setFate(res.fate as Fate);
        setRevealed(true);
        playSfx("ceremony");
      } else toast(res.error ?? "揭曉失敗");
    } catch {
      toast("揭曉失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!fate?.locked || !fate.birthplace) return;
    if (!name.trim()) {
      toast("請先取一個道號。");
      return;
    }
    setBusy(true);
    try {
      const newState = newCharacter(fate, name.trim(), lives + 1, prevSettings);
      const res = await api.confirmBirth({ opId: uid(), stateJson: JSON.stringify(newState) });
      if (res.ok) {
        setJade(res.jade);
        if (res.birthGrant > 0) toast(`出生授予靈玉 +${res.birthGrant}（第一世限定）`);
        playSfx("ceremony");
        const authoritative = res.stateJson
          ? (JSON.parse(res.stateJson) as SaveState)
          : newState;
        onBorn(authoritative, res.lives);
      }
      else toast(res.error ?? "出生失敗");
    } catch {
      toast("出生失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  };

  const birth = fate?.birthplace ? BIRTHPLACES[fate.birthplace] : null;
  const sect = fate?.sectId ? SECTS[fate.sectId] : undefined;

  return (
    <div className="relative min-h-dvh overflow-hidden">
      <img src={heroImg} alt="" className="absolute inset-0 h-full w-full object-cover object-[50%_28%] opacity-45" />
      <div className="absolute inset-0 bg-gradient-to-b from-black/60 via-[var(--bg)]/70 to-[var(--bg)]" />
      <div className="relative mx-auto w-full max-w-md px-4 pb-safe-offset-8 pt-safe-offset-3">
        <div className="flex items-center justify-between">
          <button type="button" aria-label="返回主畫面" onClick={onBack} className="flex h-9 w-9 items-center justify-center rounded-full bg-black/45 text-white">
            <ChevronLeft size={20} />
          </button>
          <JadeBadge jade={jade} big />
        </div>
        <h1 className="font-display mt-4 whitespace-nowrap text-center text-[clamp(28px,8vw,36px)] font-black leading-tight tracking-[0.08em] text-white">
          {isFirstLife ? "投胎轉世" : `第${upcomingLife}世`}
        </h1>
        <p className="mt-1.5 flex flex-wrap items-baseline justify-center gap-x-2 text-center text-sm leading-6 text-emerald-100/85">
          <span className="phrase">先骰靈根、體質與四屬性</span>
          <span className="phrase">確認命格後揭曉出生</span>
        </p>
        {reinc && lives > 0 && (
          <div className="mx-auto mt-3 max-w-sm rounded-2xl bg-black/45 px-4 py-2.5 text-[13px] leading-6 text-amber-100">
            {reinc.deathOutcome === "scattered" ? (
              <p className="flex flex-wrap justify-center gap-x-2 text-center">
                <span className="phrase">第{upcomingCycle}輪人生・第1世</span>
                <span className="phrase">魂魄重新凝實</span>
                <span className="phrase">前世積累清零・靈玉保留</span>
                <span className="phrase">最高一世已入英靈榜</span>
              </p>
            ) : (
              <dl className="grid grid-cols-2 gap-x-3 tabular-nums">
                <div className="phrase text-left">第{upcomingCycle}輪・第{upcomingLife}世</div>
                <div className="phrase text-right">{reinc.soulLabel} {reinc.soulIntegrity}</div>
                <div className="phrase text-left">約還可轉世{reinc.estLivesLeft}世</div>
                <div className="phrase text-right">前世積累 Lv.{reinc.legacyLevel}</div>
                <div className="col-span-2 flex flex-wrap justify-center gap-x-2 text-amber-100/80">
                  <span className="phrase">修煉×{fmt(reinc.legacyCultMul)}</span>
                  <span aria-hidden="true">・</span>
                  <span className="phrase">機緣×{fmt(reinc.legacyLuckMul)}</span>
                </div>
              </dl>
            )}
          </div>
        )}

        {!fate ? (
          <div className="mx-auto mt-8 max-w-sm text-center">
            <button
              type="button"
              aria-label={freeRolls > 0 ? `擲骰初始命格，不扣次數，免費重骰剩${freeRolls}次` : jade < 10 ? "擲骰命格，保底免費" : "擲骰命格，10靈玉"}
              disabled={busy}
              onClick={() => void roll()}
              className="breathe font-display flex h-[76px] w-full items-center justify-center gap-3 rounded-3xl bg-gradient-to-br from-teal-400 to-emerald-700 px-4 text-white shadow-xl disabled:opacity-50"
            >
              <Dices size={28} className="shrink-0" />
              <span className="flex min-w-0 flex-col items-center leading-tight">
                <span className="phrase text-[clamp(20px,6vw,24px)] font-black tracking-[0.06em]">
                  {freeRolls > 0 ? "擲骰初始命格" : "擲骰命格"}
                </span>
                <span className="phrase mt-0.5 font-sans text-xs font-medium text-emerald-50/90">
                  {freeRolls > 0 ? `初始不扣次數・免費重骰剩${freeRolls}次` : jade < 10 ? "保底免費" : "花10靈玉"}
                </span>
              </span>
            </button>
            <p className="mt-3 flex min-h-6 flex-wrap items-baseline justify-center gap-x-2 text-center text-sm leading-6 text-white/85">
              {freeRolls > 0 ? (
                <span className="phrase">之後免費重骰3次，第四次重骰起才花靈玉</span>
              ) : jade < 10 ? (
                <>
                  <span className="phrase">靈玉不足也不會無法重生</span>
                  <span className="phrase">擲出命格即可確認出生</span>
                </>
              ) : (
                <span className="phrase">靈玉不足時首骰保底免費</span>
              )}
            </p>
          </div>
        ) : (
          <div className="rise-in mx-auto mt-5 max-w-sm rounded-3xl border border-[var(--border)] bg-[var(--surface)]/95 p-4 shadow-2xl">
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="min-h-24 rounded-xl bg-[var(--surface2)] p-3">
                <div className="text-xs text-[var(--dim)]">靈根</div>
                <div className="name-ellipsis font-display text-lg font-black leading-7" title={fate.root.name} style={{ color: ROOTS[fate.root.name]?.color }}>
                  {fate.root.name}
                </div>
                <div className="text-xs text-[var(--dim)]"><span className="flex flex-wrap items-center gap-x-1">{[...fate.root.elements, `修煉×${fmt(ROOTS[fate.root.name]?.cult ?? 1)}`].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></div>
              </div>
              <div className="min-h-24 rounded-xl bg-[var(--surface2)] p-3">
                <div className="text-xs text-[var(--dim)]">體質</div>
                <div className="name-ellipsis font-display text-lg font-black leading-7" title={fate.physique.name}>{fate.physique.name}</div>
                <div className="text-xs text-[var(--dim)]"><span className="flex flex-wrap items-center gap-x-1">{[`修煉×${fmt(PHYSIQUES[fate.physique.name]?.cult ?? 1)}`, `攻×${fmt(PHYSIQUES[fate.physique.name]?.atk ?? 1)}`].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></div>
              </div>
            </div>
            <div className="mt-3 grid min-h-16 grid-cols-2 content-center gap-x-4 gap-y-2">
              {([["根骨", fate.attrs.gen], ["悟性", fate.attrs.wu], ["氣運", fate.attrs.yun], ["心性", fate.attrs.xin]] as [string, number][]).map(([k, v]) => (
                <div key={k} className="flex items-center gap-2 text-sm">
                  <span className="w-9 shrink-0 text-[var(--dim)]">{k}</span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-black/50">
                    <div className="h-full rounded-full bg-[var(--gold)]" style={{ width: `${v}%` }} />
                  </div>
                  <span className="w-10 text-right tabular-nums">{fmt(v)}</span>
                </div>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap justify-between gap-x-3 text-sm leading-6 text-[var(--dim)]">
              <span className="phrase">性別：{fate.gender}</span>
              <span className="phrase tabular-nums">起始年齡：{fate.startAge}歲</span>
            </div>

            {!revealed || !birth ? (
              <>
                <div className="mt-4 flex h-52 flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--gold)]/50 bg-black/30 p-4 text-center">
                  <Sparkles className="text-[var(--gold)]" size={26} />
                  <div className="phrase font-display mt-1.5 text-lg font-black leading-7 tracking-[0.08em]">出生：？？？</div>
                  <p className="mt-1.5 flex max-w-[17rem] flex-wrap justify-center gap-x-2 text-[13px] leading-6 text-[var(--dim)]">
                    <span className="phrase">宗門、散修、皇族、世家或山村</span>
                    <span className="phrase">每種出生都有優點與代價</span>
                    <span className="phrase">確認命格時揭曉，之後不能重骰</span>
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="重骰命格"
                  disabled={busy || (freeRolls <= 0 && jade < nextCost)}
                  onClick={() => void roll()}
                  className="mt-3 flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-[var(--surface2)] px-3 disabled:opacity-40"
                >
                  <Dices size={20} className="shrink-0" />
                  <span className="phrase font-display text-lg font-black leading-7">{freeRolls > 0 ? "免費重骰" : "重骰命格"}</span>
                  <span className="phrase text-xs font-medium tabular-nums text-[var(--dim)]">
                    {freeRolls > 0 ? `免費重骰剩${freeRolls}次` : `${nextCost}靈玉`}
                  </span>
                </button>
                <p className="mt-2 flex min-h-5 flex-wrap items-baseline justify-center gap-x-2 text-center text-xs leading-5 text-[var(--dim)]">
                  {freeRolls > 0 ? (
                    <span className="phrase">免費重骰用完後，第四次重骰起才花靈玉</span>
                  ) : jade < nextCost ? (
                    <>
                      <span className="phrase">靈玉不足{nextCost}，不能重骰</span>
                      <span className="phrase">可直接確認命格出生</span>
                    </>
                  ) : (
                    <>
                      <span className="phrase">重骰逐次漲價</span>
                      <span className="phrase">也可直接確認命格</span>
                    </>
                  )}
                </p>
                <button
                  type="button"
                  aria-label="確認命格揭曉出生"
                  disabled={busy}
                  onClick={() => void reveal()}
                  className="font-display mt-2 h-14 w-full rounded-2xl bg-gradient-to-br from-amber-500 to-yellow-700 px-3 text-lg font-black tracking-[0.06em] text-white disabled:opacity-50"
                >
                  <span className="phrase">確認命格・揭曉出生</span>
                </button>
              </>
            ) : (
              <>
                <div className="fixed-scroll rise-in mt-4 h-52 rounded-2xl border border-[var(--gold)]/60 bg-gradient-to-br from-amber-950/70 to-[var(--surface2)] p-4 text-center">
                  <div className="phrase text-xs font-bold leading-5 tracking-[0.22em] text-amber-200/80">命格已定・出生揭曉</div>
                  <div className="font-display mt-1 text-[clamp(26px,7.5vw,32px)] font-black leading-tight text-[var(--gold)]">
                    <span className="phrase" title={birth.name}>{birth.name}</span>
                    {sect ? <span className="name-ellipsis block text-lg leading-7 text-amber-100" title={`${sect.name}・外門弟子`}>{sect.name}・外門弟子</span> : null}
                  </div>
                  <p className="mt-2 text-left text-sm leading-relaxed text-[var(--dim)]">{birth.desc}</p>
                  <p className="mt-1 text-left text-xs text-[var(--dim)]"><span className="flex flex-wrap items-center gap-x-1">{[`修煉速度×${fmt(birth.cult)}`, `機緣×${fmt(birth.luck)}`, `心魔${birth.demonPerYear > 0 ? `每年+${fmt(birth.demonPerYear)}` : birth.demonPerYear < 0 ? `每年${fmt(birth.demonPerYear)}` : "平穩"}`].filter((v): v is string => !!v).map((part, idx) => (<span key={idx} className="flex items-center gap-x-1">{idx > 0 && <span aria-hidden="true">・</span>}<span className="tag-nowrap tabular-nums">{part}</span></span>))}</span></p>
                </div>
                <label htmlFor="birth-name" className="mt-4 block text-sm text-[var(--dim)]">取一個道號</label>
                <input
                  id="birth-name"
                  value={name}
                  maxLength={12}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：青雲子"
                  aria-label="道號"
                  className="mt-1 h-12 w-full rounded-xl bg-[var(--surface2)] px-3 text-lg"
                />
                <button
                  type="button"
                  aria-label="踏入仙途"
                  disabled={busy}
                  onClick={() => void confirm()}
                  className="font-display mt-3 h-14 w-full rounded-2xl bg-gradient-to-br from-teal-400 to-emerald-700 px-3 text-xl font-black tracking-[0.18em] text-white disabled:opacity-50"
                >
                  <span className="phrase">踏入仙途</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
