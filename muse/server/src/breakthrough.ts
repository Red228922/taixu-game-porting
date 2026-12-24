// Server-authoritative breakthrough logic.
//
// Small breakthroughs (layers 1-8 -> next layer) have NO minigame, like
// the original stickman game: the player presses one button and the
// server rolls success/failure at the preparation chance directly —
// no 靈氣衝擊， no shield timing, no modifier. Only a cross-realm
// tribulation keeps the 護體小遊戲. The chance comes from preparation —
// cultivation surplus, spiritual root, mindset （心性/心魔/業障） and pills;
// in a tribulation the shield timing only adjusts it within a bounded
// band, so a well-prepared player is not ruined by clumsy fingers and a
// poorly prepared player cannot skill their way to certainty. A small
// breakthrough failure costs cultivation, heart demon and rest, never
// the life. A
// cross-realm tribulation （渡劫， only layer 9 -> next realm; small
// layers never tribulate and never kill) is harsher: every bolt that gets past
// the shield burns HP, and a failed tribulation carries a real chance
// of 身死道消 — shown to the player before they commit. Presses are witnessed by the
// server as they happen (beginTribulation stamps the start on the
// server clock, reportShieldPress records arrival times), so a
// fabricated press log gains nothing, and the server — never the
// client — decides success.
// Shield windows, bolt HP burn / shield reduction, HP floors, backlash
// and death thresholds all come from ./tribulation, the versioned
// formula shared verbatim with the client's live HP bar; a session
// locks its formula version and HP base at start.

import { derivedServer, layerReq, num, str, type Doc } from "./validate";
import { sanitizedAffliction } from "./progression";
import {
  backlashDamage, deathChanceAfterBolts, deathRiskPercent, rollsDeath,
  scoreTribulation, settledHp, totalBoltDamage, TRIBULATION_FORMULA_VERSION,
  type Bolt, type Performance,
} from "./tribulation";

// Bolt / Performance and the shield-window + HP-burn formula live in
// ./tribulation, shared verbatim with the client's live HP bar.
export type { Bolt, Performance };

export interface ChanceFactor {
  label: string;
  value: number;
}

const ROOT_MOD: Record<string, number> = {
  "雜靈根": -6, "四靈根": -3, "三靈根": 0, "雙靈根": 4,
  "天靈根": 8, "變異靈根": 10, "混沌靈根": 12,
};
const BIRTH_MOD: Record<string, number> = {
  sect: 0, rogue: 2, royal: -3, family: -2, village: 3,
};
const DEMON_MUL: Record<string, number> = {
  sect: 1, rogue: 0.7, royal: 1.3, family: 1.15, village: 0.7,
};

export function progressOf(state: Doc): number {
  const realmIdx = Math.min(9, Math.max(0, Math.floor(num(state.realmIdx))));
  const layer = Math.min(9, Math.max(1, Math.floor(num(state.layer, 1))));
  return realmIdx >= 9 ? 81 : realmIdx * 9 + (layer - 1);
}

/**
 * Chance (%) that a FAILED cross-realm tribulation ends in 身死道消.
 * Shown before the player commits; settlement adds a little for bolts
 * that got through. Higher realms face fiercer heaven; heart demon,
 * karma and low HP raise the risk, a 護劫丹 lowers it. Small
 * breakthroughs never kill (0).
 */
export function deathRisk(
  state: Doc,
  crossRealm: boolean,
  now = Date.now(),
  /** HP ratio frozen at tribulation start; idle regen during the
   *  minigame must not quietly lower the risk the player was shown. */
  hpRatioOverride?: number,
  /** Formula version locked at tribulation start. */
  formulaVersion?: number,
  /** Heart demon at tribulation start, before the failure gain —
   *  the base risk shown in prep must be the base settled. */
  heartDemonOverride?: number,
): number {
  if (!crossRealm) return 0;
  const d = derivedServer(state, now);
  const equipment = Array.isArray(state.equipment) ? (state.equipment as Doc[]) : [];
  const equipped = (state.equipped ?? {}) as Doc;
  const artifact = equipment.find((e) => e.id === equipped.artifact && e.slot === "artifact");
  // Thresholds live in the shared formula (./tribulation); this only
  // extracts the inputs from the state document.
  return deathRiskPercent({
    realmIdx: Math.min(9, Math.max(0, Math.floor(num(state.realmIdx)))),
    heartDemon: heartDemonOverride ?? num(state.heartDemon),
    karma: num(state.karma),
    hpRatio: hpRatioOverride ?? (d.maxHp > 0 ? num(state.hp, d.maxHp) / d.maxHp : 1),
    tribBuff: num(state.tribBuff),
    // 護身法寶/飾品與道侶護法（陣法之效）替主人擋下死劫。
    artifactGrade: artifact ? str(artifact.grade) : null,
    hasAccessory: equipment.some((e) => e.id === equipped.accessory && e.slot === "accessory"),
    daoCompanion: state.daoCompanion === true,
    rootName: str((state.root as Doc | undefined)?.name),
  }, formulaVersion);
}

export function breakthroughBase(state: Doc): {
  baseChance: number;
  crossRealm: boolean;
  req: number;
  factors: ChanceFactor[];
  maxModifier: number;
  deathChance: number;
} {
  const realmIdx = Math.min(9, Math.max(0, Math.floor(num(state.realmIdx))));
  const layer = Math.min(9, Math.max(1, Math.floor(num(state.layer, 1))));
  const crossRealm = layer >= 9;
  const req = layerReq(realmIdx, layer);
  const attrs = (state.attrs ?? {}) as Doc;
  const rootName = str((state.root as Doc | undefined)?.name);
  const birthplace = str(state.birthplace);
  const heartDemon = num(state.heartDemon);
  const karma = num(state.karma);
  const surplusRatio = req > 0 ? Math.max(0, num(state.cultivation) / req - 1) : 0;
  const surplusBonus = Math.min(8, Math.round(Math.log1p(surplusRatio * 3) * 5));
  const demonMul = DEMON_MUL[birthplace] ?? 1;
  // Capped, diminishing: stacked failures cannot make the next realm a
  // dead end (max about -17%, royal about -22% at heart demon 100).
  const demonPenalty = -Math.round(
    20 * (1 - Math.exp(-Math.max(0, Math.min(100, heartDemon)) / 50)) * demonMul,
  );
  const pillBuff = crossRealm ? num(state.tribBuff) : num(state.breakBuff);
  const factors: ChanceFactor[] = [
    // 小境界基礎 75%（一至八層直接判定）；跨大境界渡劫基礎 58%
    // 不動，護體小遊戲修正與身死風險照舊。前端 breakthroughChance
    // 同公式，顯示即結算。
    { label: crossRealm ? "跨大境界天劫基礎" : "小境界突破基礎", value: crossRealm ? 58 : 75 },
    {
      label: surplusRatio > 0
        ? `修為盈餘（${(1 + surplusRatio).toFixed(2)} 倍需求，靈氣充沛）`
        : "修為剛圓滿（靈氣未盈）",
      value: surplusBonus,
    },
    { label: `靈根・${rootName || "三靈根"}`, value: ROOT_MOD[rootName] ?? 0 },
    { label: "心性與根骨", value: Math.round(num(attrs.xin) * 0.16 + num(attrs.gen) * 0.05) },
    {
      label: birthplace === "royal"
        ? `心魔 ${Math.round(heartDemon)}／100（皇族心魔關 +30%，影響有上限）`
        : `心魔 ${Math.round(heartDemon)}／100（影響有上限，靜修可消退）`,
      value: demonPenalty,
    },
    { label: `業障 ${Math.round(karma)}`, value: -Math.round(karma * 0.18) },
    { label: crossRealm ? "護劫丹加持" : "破境丹加持", value: Math.round(pillBuff) },
    { label: "出身心境", value: BIRTH_MOD[birthplace] ?? 0 },
  ];
  if (rootName === "天靈根" && realmIdx === 1 && crossRealm) {
    factors.push({ label: "天靈根結丹無瓶頸", value: 14 });
  }
  if (state.daoCompanion === true) factors.push({ label: "道侶護法", value: 2 });
  if (state.techniqueFragment === true) factors.push({ label: "功法殘頁根基不穩", value: -3 });
  const raw = factors.reduce((sum, f) => sum + f.value, 0);
  return {
    baseChance: Math.max(5, Math.min(97, Math.round(raw))),
    crossRealm,
    req,
    factors,
    maxModifier: crossRealm ? 20 : 0,
    deathChance: deathRisk(state, crossRealm),
  };
}

/** Deterministic-ish schedule rolled on the server at session creation. */
export function rollSchedule(state: Doc, crossRealm: boolean): Bolt[] {
  if (!crossRealm) return []; // small breakthroughs: no bolts, no minigame
  const realmIdx = Math.min(9, Math.max(0, Math.floor(num(state.realmIdx))));
  const layer = Math.min(9, Math.max(1, Math.floor(num(state.layer, 1))));
  const heartDemon = num(state.heartDemon);
  const karma = num(state.karma);
  const royal = str(state.birthplace) === "royal";
  const count = Math.min(12, 6 + realmIdx + (heartDemon >= 60 ? 1 : 0));
  const purpleChance = Math.min(
    0.55,
    0.12 + realmIdx * 0.015 + heartDemon * 0.002 +
      karma * 0.001 + (royal ? 0.08 : 0),
  );
  const bolts: Bolt[] = [];
  let cursor = 900; // first warning starts after a short breath
  for (let i = 0; i < count; i++) {
    // Low realms: slow and forgiving. High realms / heavy heart demon:
    // denser bolts, shorter warnings — but the warning floor stays
    // generous (760ms) even as the shield windows tighten (formula
    // v3): strict judgement must come from press timing, never from
    // a warning too short to react to on a phone.
    const warnDur = Math.max(
      760,
      1420 - realmIdx * 55 - (layer - 1) * 18 -
        heartDemon * 2 + Math.random() * 260,
    );
    const warnAt = Math.round(cursor);
    const strikeAt = Math.round(cursor + warnDur);
    bolts.push({ warnAt, strikeAt, purple: Math.random() < purpleChance });
    const gap = Math.max(480, 760 - realmIdx * 28 - heartDemon * 1.2);
    cursor = strikeAt + gap + Math.random() * 240;
  }
  return bolts;
}

export interface Settlement {
  success: boolean;
  finalChance: number;
  performance: Performance;
  reasons: string[];
  advice: string[];
  cultivationLost: number;
  /** Server-settled heart-demon / karma change (signed). */
  heartDemonDelta: number;
  karmaDelta: number;
  hpAfter: number;
  hpLost: number;
  /** HP burned by unblocked bolts alone (the live-bar total). */
  boltDamage: number;
  /** Formula version this settlement was computed with. */
  formulaVersion: number;
  recoveryUntil: number;
  /** 身死道消： only a failed cross-realm tribulation can kill. */
  died: boolean;
  /** The death chance (%) that was rolled, 0 when not applicable. */
  deathChance: number;
}

/** Apply the settled outcome to a (sanitized) state document in place. */
export function applySettlement(
  state: Doc,
  args: {
    baseChance: number;
    crossRealm: boolean;
    req: number;
    schedule: Bolt[];
    presses: number[];
    roll: number;
    /** Server-rolled once per settle for the 身死道消 check. */
    deathRoll: number;
    now: number;
    /** Formula version locked when the tribulation started. */
    formulaVersion?: number;
    /** HP / max HP frozen at tribulation start (the live-bar base);
     *  idle regen during the minigame cannot move settlement HP. */
    startHp?: number;
    maxHp?: number;
  },
): Settlement {
  const maxModifier = args.crossRealm ? 20 : 0;
  // Small breakthrough: instant server roll at the preparation chance.
  // Neutral performance (ratio 0.55 => modifier 0, fixed backlash on
  // failure); presses/schedule are ignored even for legacy sessions.
  const performance: Performance = args.crossRealm
    ? scoreTribulation(args.schedule, args.presses, maxModifier, args.formulaVersion)
    : { ratio: 0.55, modifier: 0, perfect: 0, good: 0, partial: 0, missed: 0, extraPresses: 0, perBolt: [] };
  const finalChance = Math.max(2, Math.min(99, args.baseChance + performance.modifier));
  const success = args.roll * 100 < finalChance;
  const reasons: string[] = [];
  const advice: string[] = [];
  const heartDemon = num(state.heartDemon);
  const karma = num(state.karma);
  const royal = str(state.birthplace) === "royal";
  const surplusRatio = args.req > 0 ? num(state.cultivation) / args.req - 1 : 0;
  const pillBuff = args.crossRealm ? num(state.tribBuff) : num(state.breakBuff);
  const rootName = str((state.root as Doc | undefined)?.name);

  if (!success) {
    if (heartDemon >= 45) {
      reasons.push(royal
        ? `心魔 ${Math.round(heartDemon)} 乘皇族心魔關 +30%，道心先亂了，瓶頸未破。`
        : args.crossRealm
          ? `心魔 ${Math.round(heartDemon)} 太重，天雷未至，心湖先起波瀾。`
          : `心魔 ${Math.round(heartDemon)} 太重，道心不穩，瓶頸未破。`);
      advice.push("服凝神丹、論道靜心，把心魔壓到 30 以下再衝關。");
    }
    if (karma >= 25) {
      reasons.push(args.crossRealm ? `業障 ${Math.round(karma)} 纏身，心魔劫借天雷而至。` : `業障 ${Math.round(karma)} 纏身，心魔滋生，瓶頸未破。`);
      advice.push("行善救人、斬邪修洗業障，或等渡劫成功洗去大半。");
    }
    if (surplusRatio < 0.15) {
      reasons.push("靈氣不足：修為剛剛圓滿便衝關，後勁不繼。");
      advice.push("多積修為盈餘（圓滿後再修一截）或服聚氣丹，基礎成功率更高。");
    }
    if (pillBuff <= 0) {
      reasons.push(args.crossRealm ? "未服護劫丹，硬扛天劫。" : "未服破境丹，少了一分助力。");
      advice.push(args.crossRealm ? "煉一枚護劫丹再渡劫（+20%）。" : "煉一枚破境丹再突破（+15%）。");
    }
    if (rootName === "雜靈根" || rootName === "四靈根") {
      reasons.push(`${rootName}根基駁雜，衝關本就比常人吃力。`);
      advice.push("靠修為盈餘、丹藥與心境補足靈根短板。");
    }
    if (args.crossRealm && performance.ratio < 0.45) {
      reasons.push(`護體時機失準：${performance.missed} 道天雷未擋下，護體真氣屢屢先散或遲到。`);
      advice.push("盯住預警條，在落雷前一瞬才按「運功護體」，太早按真氣會消散。");
    }
    if (reasons.length === 0) {
      reasons.push(args.crossRealm
        ? "準備與護體都無大錯，奈何天意難測，這一關就是差了臨門一腳。"
        : "準備無大錯，奈何天意難測，這一關就是差了臨門一腳。");
      advice.push("休養後再試；多積修為盈餘能把把握再推高。");
    }
  }

  const stats = { ...((state.stats ?? {}) as Doc) };
  const log = Array.isArray(state.log) ? [...(state.log as string[])] : [];
  let cultivationLost = 0;
  let recoveryUntil = 0;
  let hpLost = 0;
  let died = false;
  let deathChance = 0;

  // 渡劫護體失敗消耗氣血： every bolt that gets past the shield burns
  // HP whether the tribulation ultimately succeeds or not. Damage,
  // shield reduction, rounding and floors come from the shared
  // formula (./tribulation) at the version locked at start, applied
  // to the HP base frozen at start — exactly what the live bar showed.
  const derivedBefore = derivedServer(state, args.now);
  const baseMaxHp = args.maxHp && args.maxHp > 0 ? args.maxHp : derivedBefore.maxHp;
  const startHp = args.startHp && args.startHp > 0
    ? args.startHp
    : num(state.hp, derivedBefore.maxHp);
  const boltDamage = args.crossRealm
    ? totalBoltDamage(args.schedule, performance.perBolt, baseMaxHp, args.formulaVersion)
    : 0;

  if (success) {
    state.cultivation = Math.max(0, num(state.cultivation) - args.req);
    if (args.crossRealm) {
      state.realmIdx = Math.min(9, Math.floor(num(state.realmIdx)) + 1);
      state.layer = 1;
      state.tribBuff = 0;
      state.karma = Math.floor(karma * 0.4);
    } else {
      state.layer = Math.min(9, Math.floor(num(state.layer, 1)) + 1);
      state.breakBuff = 0;
    }
    stats.breakthroughs = num(stats.breakthroughs) + 1;
    state.heartDemon = Math.max(0, heartDemon - 5);
    // Heaven's light washes away lingering afflictions.
    state.affliction = null;
    const d = derivedServer(state, args.now);
    // Heaven's light restores the body, minus what unblocked bolts burned.
    const settled = settledHp({
      success: true, died: false, startHp, maxHp: baseMaxHp,
      newMaxHp: d.maxHp, boltDamage, backlash: 0, version: args.formulaVersion,
    });
    hpLost = settled.hpLost;
    state.hp = settled.hpAfter;
    state.mp = d.maxMp;
    state.power = d.power;
    const realmName = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"][Math.floor(num(state.realmIdx))] ?? "";
    const layerName = ["一", "二", "三", "四", "五", "六", "七", "八", "九"][Math.floor(num(state.layer, 1)) - 1] ?? "一";
    log.unshift(args.crossRealm
      ? `護體渡劫成功！晉入${realmName}期，壽元大增（完美護體 ${performance.perfect} 道）。`
      : `突破成功！晉入${realmName}${layerName}層。`);
  } else {
    // Failure: lose part of the cultivation, take injuries, rest.
    // A failed tribulation may also end the life （身死道消）.
    const loseFrac = args.crossRealm ? 0.42 : 0.28;
    cultivationLost = Math.min(num(state.cultivation), Math.round(args.req * loseFrac));
    state.cultivation = Math.max(0, num(state.cultivation) - cultivationLost);
    const demonGain = (args.crossRealm ? 12 : 6) * (royal ? 1.3 : 1);
    state.heartDemon = Math.min(100, heartDemon + demonGain);
    const d = derivedServer(state, args.now);
    const backlash = backlashDamage(
      baseMaxHp, args.crossRealm, performance.ratio, args.formulaVersion,
    );
    const hpBefore = startHp;
    const hpAfterDamage = hpBefore - backlash - boltDamage;
    if (args.crossRealm) {
      // Base risk was shown before committing; bolts that got through
      // and a body already burned low push it higher. Thresholds are
      // the shared formula's, at the locked version, on the frozen
      // HP base the live bar used.
      deathChance = deathChanceAfterBolts(
        deathRisk(
          state, true, args.now,
          baseMaxHp > 0 ? startHp / baseMaxHp : 1,
          args.formulaVersion,
          heartDemon,
        ),
        performance.missed, hpAfterDamage, baseMaxHp, args.formulaVersion,
      );
      died = rollsDeath(args.deathRoll, deathChance);
    }
    const settled = settledHp({
      success: false, died, startHp, maxHp: baseMaxHp,
      newMaxHp: d.maxHp, boltDamage, backlash, version: args.formulaVersion,
    });
    if (args.crossRealm) state.tribBuff = 0;
    else state.breakBuff = 0;
    if (died) {
      const realmName = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"][Math.floor(num(state.realmIdx))] ?? "";
      state.dead = true;
      state.deathCause = `渡劫失敗，身死道消於${realmName}天劫之下`;
      state.hp = settled.hpAfter;
      hpLost = settled.hpLost;
      state.power = d.power;
      log.unshift(`天劫之下身死道消——${reasons[0] ?? "天雷太烈，道基崩碎"}這一世就此落幕。`);
    } else {
      state.hp = settled.hpAfter;
      hpLost = settled.hpLost;
      state.power = d.power;
      recoveryUntil = args.now + (args.crossRealm ? 8 : 3) * 60 * 1000;
      // 負面後遺： failure leaves a meridian injury that slows
      // cultivation until it heals (time / pills / sect healing).
      const prevAff = sanitizedAffliction(state.affliction, args.now);
      state.affliction = {
        kind: "meridian",
        level: Math.min(3, Math.max(args.crossRealm ? 2 : 1, prevAff?.level ?? 0)),
        until: Math.max(prevAff?.until ?? 0, args.now + (args.crossRealm ? 60 : 30) * 60 * 1000),
      };
      const cooldowns = { ...((state.cooldowns ?? {}) as Doc) };
      cooldowns["breakthrough-recovery"] = recoveryUntil;
      state.cooldowns = cooldowns;
      log.unshift(args.crossRealm
        ? `渡劫未成，道基受震，修為折損、氣血大損、負傷休養（${reasons[0] ?? "天雷太烈"}）`
        : `突破未成，修為折損、負傷休養（${reasons[0] ?? "瓶頸未破"}）`);
    }
  }
  state.stats = stats;
  state.log = log.slice(0, 30);
  return {
    success,
    finalChance,
    performance,
    reasons,
    advice,
    cultivationLost,
    heartDemonDelta: Math.round((num(state.heartDemon) - heartDemon) * 10) / 10,
    karmaDelta: Math.round(num(state.karma) - karma),
    hpAfter: num(state.hp),
    hpLost,
    boltDamage,
    formulaVersion: args.formulaVersion ?? TRIBULATION_FORMULA_VERSION,
    recoveryUntil,
    died,
    deathChance,
  };
}
