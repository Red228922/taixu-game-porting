// Shared tribulation （渡劫護體） formula — the ONE source both sides use.
//
// The server settles a cross-realm tribulation from the press log, and
// the client shows HP dropping bolt by bolt while it plays. Those two
// must never disagree, so EVERY rule that touches the displayed HP
// lives only here, versioned as one set:
//   - shield windows + outcome scores （判定窗口）
//   - per-bolt HP burn and the partial-shield reduction （每道雷傷害/護體減傷）
//   - total rounding and the live HP floor （氣血下限）
//   - failure backlash and its HP floor
//   - death-risk base, post-bolt death chance and the death roll （身死門檻）
// server/src/breakthrough.ts imports this module for settlement; the
// client imports the same file directly (client/src/breakthrough.tsx,
// client/src/ui.tsx) for the live HP bar and the percentages printed
// in the prep/help text. Nothing here is secret — the prep screen
// already tells the player these numbers; the schedule, base chance
// and secret rolls stay server-side. This module must stay pure (no
// imports) so it bundles into the client unchanged.
//
// Versioning: a session locks TRIBULATION_FORMULA_VERSION when the
// tribulation starts (stored on the session row, issued to the
// client). Settlement and the live bar both resolve that locked
// version through the registry below, so shipping a new formula
// version mid-tribulation never changes the rules of a run already
// in flight. To change the formula: add a new registry entry and
// bump the current version — never edit a shipped version's numbers.
//
// On top of the shared formula, startBreakthrough issues the player's
// server-side HP / max HP and each bolt's missed/partial damage, and
// freezes that HP base in the session row, so idle regen during the
// tribulation cannot make settlement land on a different HP than the
// bar the player watched.

export interface Bolt {
  /** ms from minigame start when the warning begins. */
  warnAt: number;
  /** ms from minigame start when the bolt lands. */
  strikeAt: number;
  /** 紫霄心魔雷： fiercer, narrower shield window. */
  purple: boolean;
}

export type BoltOutcome = "perfect" | "good" | "partial" | "missed";

export interface TribulationFormula {
  version: number;
  /**
   * Shield windows in ms relative to impact (negative = before the
   * bolt lands). Raise 護體真氣 in the instant before impact; too
   * early and the shield dissipates. Purple bolts are narrower.
   */
  windows: {
    perfect: { early: number; late: number };
    good: {
      normal: { early: number; late: number };
      purple: { early: number; late: number };
    };
    partial: { early: number; late: number };
  };
  scores: { perfect: number; good: number; partial: number };
  /**
   * Performance-ratio -> success-modifier mapping: ratio at/above
   * ratioPivot earns a positive modifier, below it a negative one;
   * each press beyond one per bolt (mashing) costs 1 modifier point,
   * capped at mashTaxCap.
   */
  performance: { ratioPivot: number; mashTaxCap: number };
  /** Bolt weight in the performance ratio (purple weighs more). */
  weight: { normal: number; purple: number };
  /**
   * HP burn as a fraction of max HP per bolt that gets past the
   * shield. Perfect burns nothing; from v4 a merely good shield
   * still lets a sliver through （普通護體受微傷、完美護體才無傷）;
   * partial is about half of a miss. Versions before v4 have no
   * `good` entry and burn nothing on a good shield.
   */
  damageFraction: {
    missed: { normal: number; purple: number };
    partial: { normal: number; purple: number };
    good?: { normal: number; purple: number };
  };
  /** Live HP bar never displays below this while bolts are falling. */
  liveHpFloor: number;
  /** Failure backlash: fraction of max HP, scaled by missed ratio. */
  backlash: {
    crossRealm: { base: number; slope: number };
    small: { base: number; slope: number };
  };
  /** A failed (non-fatal) breakthrough never drops HP below this
   *  fraction of max HP (and never below liveHpFloor). */
  failureHpFloorFraction: number;
  /** 身死道消 risk: base shown before committing + post-bolt adders. */
  death: {
    base: number;
    perRealm: number;
    heartDemonHigh: { at: number; add: number };
    heartDemonMid: { at: number; add: number };
    karmaHigh: { at: number; add: number };
    karmaMid: { at: number; add: number };
    hpLow: { below: number; add: number };
    hpMid: { below: number; add: number };
    tribBuffSub: number;
    artifactSub: { treasure: number; spirit: number; plain: number };
    accessorySub: number;
    companionSub: number;
    weakRootAdd: number;
    min: number;
    maxBase: number;
    /** Settlement adders: bolts that got through, body burned low. */
    missedPerBolt: number;
    missedCap: number;
    burnedLowBelow: number;
    burnedLowAdd: number;
    maxFinal: number;
  };
}

const FORMULA_V1: TribulationFormula = {
  version: 1,
  windows: {
    perfect: { early: -190, late: 90 },
    good: {
      normal: { early: -540, late: 190 },
      purple: { early: -420, late: 140 },
    },
    partial: { early: -850, late: 320 },
  },
  scores: { perfect: 1, good: 0.75, partial: 0.4 },
  performance: { ratioPivot: 0.55, mashTaxCap: 6 },
  weight: { normal: 1, purple: 1.5 },
  damageFraction: {
    missed: { normal: 0.04, purple: 0.065 },
    partial: { normal: 0.018, purple: 0.03 },
  },
  liveHpFloor: 1,
  backlash: {
    crossRealm: { base: 0.18, slope: 0.35 },
    small: { base: 0.1, slope: 0.2 },
  },
  failureHpFloorFraction: 0.12,
  death: {
    base: 3,
    perRealm: 2.2,
    heartDemonHigh: { at: 60, add: 5 },
    heartDemonMid: { at: 45, add: 3 },
    karmaHigh: { at: 40, add: 4 },
    karmaMid: { at: 25, add: 2 },
    hpLow: { below: 0.35, add: 6 },
    hpMid: { below: 0.6, add: 3 },
    tribBuffSub: 4,
    artifactSub: { treasure: 4, spirit: 2.5, plain: 1 },
    accessorySub: 1,
    companionSub: 2,
    weakRootAdd: 2,
    min: 1,
    maxBase: 32,
    missedPerBolt: 1.5,
    missedCap: 9,
    burnedLowBelow: 0.2,
    burnedLowAdd: 6,
    maxFinal: 45,
  },
};

// v2 (2026-12-24, player request: 雷劫傷害大幅增加): bolt burn is
// 2.5x v1 — missed normal 4% -> 10% of max HP, purple 6.5% -> 16%,
// partial shield 1.8%/3% -> 4.5%/7.5% (shielding still cuts a bolt to
// under half, so 護體成敗差距有感）. Failure backlash rises with it.
// Death adders scale too: each missed bolt and a body burned below
// 35% push the 身死 roll harder, so high realms (more, purpler bolts)
// turn lethal while a low-realm player is never killed by one bolt —
// death is still only rolled on a FAILED tribulation, never per bolt.
// Shield windows/scores are unchanged from v1.
const FORMULA_V2: TribulationFormula = {
  ...FORMULA_V1,
  version: 2,
  damageFraction: {
    missed: { normal: 0.1, purple: 0.16 },
    partial: { normal: 0.045, purple: 0.075 },
  },
  backlash: {
    crossRealm: { base: 0.26, slope: 0.48 },
    small: { base: 0.1, slope: 0.2 },
  },
  death: {
    ...FORMULA_V1.death,
    missedPerBolt: 2.5,
    missedCap: 15,
    burnedLowBelow: 0.35,
    burnedLowAdd: 8,
    maxFinal: 55,
  },
};

// v3 (2026-12-24, player request: 再增加雷劫傷害、護體判定更嚴苛，
// 同日再要求在此基礎上再往上調傷害；
// 協作者補充：預警要足、手機延遲不可按到判未擋、低境勿一兩道必死、
// 法寶丹藥護法陣降風險要有感）: bolt burn up ~60% over v2 — missed
// normal 10% -> 16% of max HP, purple 16% -> 26%, partial 4.5%/7.5%
// -> 7.5%/12.5% (still under half a miss, so shielding matters more, not
// less). Failure backlash and the post-bolt death adders rise with it.
// Shield judgement tightens on every tier: perfect -190..+90ms ->
// -140..+60, good normal -540..+190 -> -420..+140, purple
// -420..+140 -> -320..+100, partial -850..+320 -> -650..+220; good
// scores 0.75 -> 0.7 and partial 0.4 -> 0.3, the positive-modifier
// pivot rises 0.55 -> 0.6 and the mashing tax cap 6 -> 9. The
// server-witnessed press latency allowance is NOT tightened (network
// delay is not a skill issue): a press tapped at impact on a phone
// still lands inside the partial window. Death is still only rolled
// on a FAILED tribulation and the failure HP floor stays, so a
// low-realm player cannot die to one or two bolts; higher realms
// face more, purpler bolts and the heavier adders. Preparation
// reducers strengthen slightly （護劫丹/寶器/道侶護法陣） so bringing
// them offsets the fiercer heaven.
const FORMULA_V3: TribulationFormula = {
  ...FORMULA_V2,
  version: 3,
  windows: {
    perfect: { early: -140, late: 60 },
    good: {
      normal: { early: -420, late: 140 },
      purple: { early: -320, late: 100 },
    },
    partial: { early: -650, late: 220 },
  },
  scores: { perfect: 1, good: 0.7, partial: 0.3 },
  performance: { ratioPivot: 0.6, mashTaxCap: 9 },
  damageFraction: {
    missed: { normal: 0.16, purple: 0.26 },
    partial: { normal: 0.075, purple: 0.125 },
  },
  backlash: {
    crossRealm: { base: 0.34, slope: 0.62 },
    small: { base: 0.1, slope: 0.2 },
  },
  death: {
    ...FORMULA_V2.death,
    tribBuffSub: 5,
    artifactSub: { treasure: 5, spirit: 3, plain: 1 },
    accessorySub: 1.5,
    companionSub: 3,
    missedPerBolt: 3.5,
    missedCap: 21,
    burnedLowBelow: 0.4,
    burnedLowAdd: 12,
    maxFinal: 65,
  },
};

// v4 (2026-12-24, player request: 普通的護體成功還是會受到些微的
// 傷害，完美護體才不會受傷）: a good (non-perfect) shield now lets
// a sliver through — normal bolt 2% of max HP, purple 3.5% (about
// an eighth of a miss, a quarter of partial) — so only a perfect
// shield is truly unscathed. Windows, scores, missed/partial burn
// and death adders are unchanged from v3; the extra chip damage
// makes perfect timing worth chasing without punishing a solid
// shield run into danger by itself.
const FORMULA_V4: TribulationFormula = {
  ...FORMULA_V3,
  version: 4,
  damageFraction: {
    ...FORMULA_V3.damageFraction,
    good: { normal: 0.02, purple: 0.035 },
  },
};

/** Every shipped formula version. Never edit a shipped entry. */
export const TRIBULATION_FORMULAS: Record<number, TribulationFormula> = {
  1: FORMULA_V1,
  2: FORMULA_V2,
  3: FORMULA_V3,
  4: FORMULA_V4,
};

/** Version locked into newly started tribulations. */
export const TRIBULATION_FORMULA_VERSION = 4;

/**
 * Resolve a locked version. An unknown version (a client bundle older
 * than the server that issued the session) falls back to the current
 * formula for display; settlement always runs the server's registry,
 * and per-bolt damage is server-issued, so HP still cannot drift.
 */
export function tribulationFormula(version?: number): TribulationFormula {
  return (version !== undefined ? TRIBULATION_FORMULAS[version] : undefined)
    ?? TRIBULATION_FORMULAS[TRIBULATION_FORMULA_VERSION]!;
}

/** A press this many ms after impact can still upgrade a bolt to partial. */
export function partialLateMs(version?: number): number {
  return tribulationFormula(version).windows.partial.late;
}

/** Printed percentage for a damage fraction, e.g. 0.065 -> "6.5". */
export function damagePercent(fraction: number): string {
  return `${Math.round(fraction * 1000) / 10}`;
}

export function boltDamageFraction(
  purple: boolean,
  outcome: BoltOutcome,
  version?: number,
): number {
  const f = tribulationFormula(version).damageFraction;
  if (outcome === "missed") return purple ? f.missed.purple : f.missed.normal;
  if (outcome === "partial") return purple ? f.partial.purple : f.partial.normal;
  if (outcome === "good" && f.good) return purple ? f.good.purple : f.good.normal;
  return 0;
}

/** Raw (unrounded) HP one bolt burns; totals are rounded once, summed. */
export function boltRawDamage(
  maxHp: number,
  purple: boolean,
  outcome: BoltOutcome,
  version?: number,
): number {
  return maxHp * boltDamageFraction(purple, outcome, version);
}

/** Score one press offset (ms relative to impact) against a bolt. */
export function boltPressScore(purple: boolean, deltaMs: number, version?: number): number {
  const formula = tribulationFormula(version);
  const w = formula.windows;
  if (deltaMs >= w.perfect.early && deltaMs <= w.perfect.late) return formula.scores.perfect;
  const good = purple ? w.good.purple : w.good.normal;
  if (deltaMs >= good.early && deltaMs <= good.late) return formula.scores.good;
  if (deltaMs >= w.partial.early && deltaMs <= w.partial.late) return formula.scores.partial;
  return 0;
}

export function outcomeForScore(score: number, version?: number): BoltOutcome {
  const s = tribulationFormula(version).scores;
  if (score >= s.perfect) return "perfect";
  if (score >= s.good) return "good";
  if (score > 0) return "partial";
  return "missed";
}

/**
 * Classify one bolt against the press log. A press counts for one bolt
 * only; `claimed` holds press indices already taken by earlier bolts
 * (greedy in bolt order — the same rule settlement applies to the
 * whole schedule). The client calls this live as each bolt lands;
 * scoreTribulation below calls it for every bolt at settlement.
 */
export function classifyBolt(
  bolt: Pick<Bolt, "strikeAt" | "purple">,
  presses: readonly number[],
  claimed: ReadonlySet<number>,
  version?: number,
): { outcome: BoltOutcome; score: number; pressIdx: number } {
  let best = 0;
  let pressIdx = -1;
  presses.forEach((press, idx) => {
    if (claimed.has(idx) || !Number.isFinite(press)) return;
    const score = boltPressScore(bolt.purple, press - bolt.strikeAt, version);
    if (score > best) {
      best = score;
      pressIdx = idx;
    }
  });
  return { outcome: outcomeForScore(best, version), score: best, pressIdx };
}

export interface Performance {
  ratio: number;
  modifier: number;
  perfect: number;
  good: number;
  partial: number;
  missed: number;
  extraPresses: number;
  perBolt: BoltOutcome[];
}

/**
 * Score the whole press log against the server schedule. Purple bolts
 * weigh more; mashing is taxed (every press beyond one per bolt costs
 * modifier). This is the settlement scoring — the live bar reaches the
 * same per-bolt outcomes through classifyBolt.
 */
export function scoreTribulation(
  schedule: readonly Bolt[],
  presses: readonly number[],
  maxModifier: number,
  version?: number,
): Performance {
  const formula = tribulationFormula(version);
  const sorted = [...presses].filter((p) => Number.isFinite(p)).sort((a, b) => a - b);
  const claimed = new Set<number>();
  let weighted = 0;
  let weightTotal = 0;
  let perfect = 0;
  let good = 0;
  let partial = 0;
  let missed = 0;
  const perBolt: BoltOutcome[] = [];
  for (const bolt of schedule) {
    const w = bolt.purple ? formula.weight.purple : formula.weight.normal;
    weightTotal += w;
    const { outcome, score, pressIdx } = classifyBolt(bolt, sorted, claimed, version);
    if (pressIdx >= 0) claimed.add(pressIdx);
    weighted += score * w;
    if (outcome === "perfect") perfect += 1;
    else if (outcome === "good") good += 1;
    else if (outcome === "partial") partial += 1;
    else missed += 1;
    perBolt.push(outcome);
  }
  const ratio = weightTotal > 0 ? weighted / weightTotal : 0;
  const extraPresses = Math.max(0, sorted.length - schedule.length);
  const pivot = formula.performance.ratioPivot;
  let modifier: number;
  if (ratio >= pivot) modifier = Math.round(((ratio - pivot) / (1 - pivot)) * maxModifier);
  else modifier = Math.round(((ratio - pivot) / pivot) * maxModifier);
  modifier -= Math.min(formula.performance.mashTaxCap, extraPresses);
  modifier = Math.max(-maxModifier, Math.min(maxModifier, modifier));
  return { ratio, modifier, perfect, good, partial, missed, extraPresses, perBolt };
}

/**
 * Total HP burned by unblocked bolts, rounded once from the summed
 * raw damage. The live bar mirrors this exact rounding as bolts land,
 * so the number watched during play is the number settled.
 */
export function totalBoltDamage(
  schedule: readonly Bolt[],
  perBolt: readonly BoltOutcome[],
  maxHp: number,
  version?: number,
): number {
  let raw = 0;
  schedule.forEach((bolt, i) => {
    raw += boltRawDamage(maxHp, bolt.purple, perBolt[i] ?? "missed", version);
  });
  return Math.round(raw);
}

/** Live HP after the bolts landed so far (floored, never shown dead
 *  mid-tribulation: death is only rolled at settlement). */
export function liveHpAfterBolts(
  startHp: number,
  rawDamages: readonly number[],
  version?: number,
): number {
  const raw = rawDamages.reduce((a, b) => a + (b ?? 0), 0);
  return Math.max(tribulationFormula(version).liveHpFloor, startHp - Math.round(raw));
}

/** Failure backlash HP: base + slope × missed ratio, of max HP. */
export function backlashDamage(
  maxHp: number,
  crossRealm: boolean,
  performanceRatio: number,
  version?: number,
): number {
  const b = tribulationFormula(version).backlash[crossRealm ? "crossRealm" : "small"];
  return maxHp * (b.base + b.slope * (1 - performanceRatio));
}

export interface DeathRiskInputs {
  realmIdx: number;
  heartDemon: number;
  karma: number;
  /** HP ratio frozen at tribulation start. */
  hpRatio: number;
  tribBuff: number;
  /** Equipped artifact grade （寶器/靈器/other), null when none. */
  artifactGrade: string | null;
  hasAccessory: boolean;
  daoCompanion: boolean;
  rootName: string;
}

/**
 * Chance (%) that a FAILED cross-realm tribulation ends in 身死道消，
 * before post-bolt adders. Shown before the player commits; higher
 * realms face fiercer heaven, heart demon / karma / low HP raise it,
 * 護劫丹 / 護身法寶 / 道侶護法 lower it.
 */
export function deathRiskPercent(inputs: DeathRiskInputs, version?: number): number {
  const d = tribulationFormula(version).death;
  let risk = d.base + inputs.realmIdx * d.perRealm;
  if (inputs.heartDemon >= d.heartDemonHigh.at) risk += d.heartDemonHigh.add;
  else if (inputs.heartDemon >= d.heartDemonMid.at) risk += d.heartDemonMid.add;
  if (inputs.karma >= d.karmaHigh.at) risk += d.karmaHigh.add;
  else if (inputs.karma >= d.karmaMid.at) risk += d.karmaMid.add;
  if (inputs.hpRatio < d.hpLow.below) risk += d.hpLow.add;
  else if (inputs.hpRatio < d.hpMid.below) risk += d.hpMid.add;
  if (inputs.tribBuff > 0) risk -= d.tribBuffSub;
  if (inputs.artifactGrade !== null) {
    risk -= inputs.artifactGrade === "寶器" ? d.artifactSub.treasure
      : inputs.artifactGrade === "靈器" ? d.artifactSub.spirit
      : d.artifactSub.plain;
  }
  if (inputs.hasAccessory) risk -= d.accessorySub;
  if (inputs.daoCompanion) risk -= d.companionSub;
  if (inputs.rootName === "雜靈根" || inputs.rootName === "四靈根") risk += d.weakRootAdd;
  return Math.round(Math.max(d.min, Math.min(d.maxBase, risk)) * 10) / 10;
}

/**
 * Final death chance (%) rolled at settlement of a failed tribulation:
 * the shown base risk plus bolts that got through and a body already
 * burned low. `hpAfterDamage` is start HP minus backlash minus bolt
 * burn — the same numbers the live bar was built from.
 */
export function deathChanceAfterBolts(
  baseRisk: number,
  missed: number,
  hpAfterDamage: number,
  maxHp: number,
  version?: number,
): number {
  const d = tribulationFormula(version).death;
  const chance = baseRisk
    + Math.min(d.missedCap, missed * d.missedPerBolt)
    + (hpAfterDamage < maxHp * d.burnedLowBelow ? d.burnedLowAdd : 0);
  return Math.round(Math.min(d.maxFinal, chance) * 10) / 10;
}

/** The death roll itself: server-rolled uniform [0,1) vs the chance. */
export function rollsDeath(deathRoll: number, deathChance: number): boolean {
  return deathRoll * 100 < deathChance;
}

/**
 * Settled HP after a breakthrough, with the shared floors:
 * - success: heaven's light restores to the (new) max, minus bolt burn;
 * - death: 0;
 * - failure: start HP minus backlash minus bolt burn, floored at
 *   failureHpFloorFraction of max HP so a survivor keeps a thread of life.
 */
export function settledHp(args: {
  success: boolean;
  died: boolean;
  startHp: number;
  maxHp: number;
  /** Max HP after advancing (success only). */
  newMaxHp: number;
  boltDamage: number;
  backlash: number;
  version?: number;
}): { hpAfter: number; hpLost: number } {
  const formula = tribulationFormula(args.version);
  if (args.success) {
    return {
      hpAfter: Math.max(formula.liveHpFloor, args.newMaxHp - args.boltDamage),
      hpLost: Math.min(args.boltDamage, Math.max(0, args.newMaxHp - formula.liveHpFloor)),
    };
  }
  if (args.died) {
    return { hpAfter: 0, hpLost: Math.round(args.startHp) };
  }
  const floor = Math.max(formula.liveHpFloor, args.maxHp * formula.failureHpFloorFraction);
  const hpAfter = Math.max(floor, args.startHp - args.backlash - args.boltDamage);
  return { hpAfter, hpLost: Math.max(0, Math.round(args.startHp - hpAfter)) };
}
