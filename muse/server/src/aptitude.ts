// Aptitude improvement （洗髓丹 + 改資質機緣）: one pure shared module so
// the client preview (current tier, reachable tier, caps, success and
// death chances, remaining successes) and the server settlement always
// agree. The server rolls and writes; the client only displays.
//
// Balance intent:
// - 洗髓丹 is expensive and capped: root at most 雙靈根， physique at
//   most 純陽之體. 天/變異/混沌靈根 and 先天道體/荒古聖體/混沌體 can
//   never be bought with a pill.
// - Rare exploration opportunities （洗髓靈泉/天雷淬體/龍血洗禮/
//   古修洗髓傳承） can reach one step further （天靈根/先天道體） at real
//   risk, but 變異/混沌靈根 and 荒古聖體/混沌體 stay birth-only, so a
//   lucky birth still matters and a poor birth still has a comeback.
// - Success chance falls as current aptitude rises and as this life's
//   improvements accumulate; per-life totals are capped across pill +
//   events, and aptitude never carries into the next life (legacy
//   bonuses are separately capped), so there is no snowball.

export type AptitudeTarget = "root" | "physique";
export type AptitudeSource = "pill" | "event";

export interface AptitudeRecord {
  pillRootUps: number;
  pillPhysUps: number;
  eventRootUps: number;
  eventPhysUps: number;
  pillAttempts: number;
  eventAttempts: number;
}

export const EMPTY_APTITUDE: AptitudeRecord = {
  pillRootUps: 0,
  pillPhysUps: 0,
  eventRootUps: 0,
  eventPhysUps: 0,
  pillAttempts: 0,
  eventAttempts: 0,
};

export function sanitizedAptitude(raw: unknown): AptitudeRecord {
  const m = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const n = (v: unknown, hi: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(0, Math.min(hi, Math.floor(v)))
      : 0;
  return {
    pillRootUps: n(m.pillRootUps, 2),
    pillPhysUps: n(m.pillPhysUps, 1),
    eventRootUps: n(m.eventRootUps, 2),
    eventPhysUps: n(m.eventPhysUps, 2),
    pillAttempts: n(m.pillAttempts, 100000),
    eventAttempts: n(m.eventAttempts, 100000),
  };
}

/** Root ladder, weakest to strongest. */
export const ROOT_LADDER = [
  "雜靈根", "四靈根", "三靈根", "雙靈根", "天靈根", "變異靈根", "混沌靈根",
] as const;
const ROOT_ELEMENT_COUNT: Record<string, number> = {
  "雜靈根": 5, "四靈根": 4, "三靈根": 3, "雙靈根": 2,
  "天靈根": 1, "變異靈根": 1, "混沌靈根": 1,
};
const ALL_ELEMENTS = ["金", "木", "水", "火", "土"];

/** Physique tiers. The four mid physiques share a tier; improving from
 *  凡體 awakens one of them (chosen by the character's strengths), and
 *  improving a mid physique reaches 純陽之體. */
export const PHYSIQUE_TIER: Record<string, number> = {
  "凡體": 0,
  "靈秀之體": 1, "劍骨之體": 1, "玄龜之體": 1, "通靈之體": 1,
  "純陽之體": 2,
  "先天道體": 3,
  "荒古聖體": 4,
  "混沌體": 5,
};
export const MID_PHYSIQUES = ["靈秀之體", "劍骨之體", "玄龜之體", "通靈之體"] as const;

/** Highest tier each source may reach. */
export const ROOT_CAP: Record<AptitudeSource, number> = { pill: 3, event: 4 };
export const PHYSIQUE_CAP: Record<AptitudeSource, number> = { pill: 2, event: 3 };
/** Per-life success caps: per source and across both sources. */
export const PILL_ROOT_MAX = 2;
export const PILL_PHYS_MAX = 1;
export const PILL_TOTAL_MAX = 2;
export const EVENT_ROOT_MAX = 2;
export const EVENT_PHYS_MAX = 2;
export const EVENT_TOTAL_MAX = 3;
export const LIFE_ROOT_MAX = 3;
export const LIFE_PHYS_MAX = 2;

export function rootTier(name: string): number {
  const i = (ROOT_LADDER as readonly string[]).indexOf(name);
  return i >= 0 ? i : 2;
}
export function physiqueTier(name: string): number {
  return PHYSIQUE_TIER[name] ?? 0;
}

/** Elements after a root improves: the杂质 fall away, keeping the
 *  strongest original elements (order preserved). */
export function elementsForRoot(name: string, current: string[]): string[] {
  const count = ROOT_ELEMENT_COUNT[name] ?? 3;
  if (name === "混沌靈根") return ["混沌"];
  const kept = [...new Set(current.filter((e) => ALL_ELEMENTS.includes(e)))];
  for (const e of ALL_ELEMENTS) {
    if (kept.length >= count) break;
    if (!kept.includes(e)) kept.push(e);
  }
  return kept.slice(0, count);
}

/** Which mid physique a 凡體 awakens into, from the character's own
 *  strengths (deterministic, so preview and settlement agree). */
export function awakenedPhysique(attrs: { gen: number; wu: number; yun: number; xin: number }): string {
  const scored: [string, number][] = [
    ["劍骨之體", attrs.gen],
    ["靈秀之體", attrs.wu],
    ["通靈之體", attrs.yun],
    ["玄龜之體", attrs.xin],
  ];
  scored.sort((a, b) => b[1] - a[1]);
  return scored[0]?.[0] ?? "靈秀之體";
}

export interface AptitudeStateLike {
  rootName: string;
  physiqueName: string;
  attrs: { gen: number; wu: number; yun: number; xin: number };
  realmIdx: number;
  heartDemon: number;
  karma: number;
  hpFrac: number;
  record: AptitudeRecord;
}

export interface AptitudeOutlook {
  target: AptitudeTarget;
  source: AptitudeSource;
  currentName: string;
  /** Name reached on success; null when this source cannot improve it. */
  nextName: string | null;
  /** Highest name this source can ever reach for this target. */
  capName: string;
  /** Successes still allowed for this target+source this life. */
  remaining: number;
  eligible: boolean;
  /** Why not, when ineligible (shown verbatim in the UI). */
  reason: string;
  successChance: number; // percent, one decimal
  deathChance: number; // percent, one decimal
  /** Failure consequences (percent of max HP / current cultivation). */
  failHpLossPct: number;
  failCultLossPct: number;
  failHeartDemon: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

function remainingFor(s: AptitudeStateLike, target: AptitudeTarget, source: AptitudeSource): number {
  const r = s.record;
  if (source === "pill") {
    const totalLeft = PILL_TOTAL_MAX - (r.pillRootUps + r.pillPhysUps);
    const targetLeft = target === "root"
      ? PILL_ROOT_MAX - r.pillRootUps
      : PILL_PHYS_MAX - r.pillPhysUps;
    const lifeLeft = target === "root"
      ? LIFE_ROOT_MAX - (r.pillRootUps + r.eventRootUps)
      : LIFE_PHYS_MAX - (r.pillPhysUps + r.eventPhysUps);
    return Math.max(0, Math.min(totalLeft, targetLeft, lifeLeft));
  }
  const totalLeft = EVENT_TOTAL_MAX - (r.eventRootUps + r.eventPhysUps);
  const targetLeft = target === "root"
    ? EVENT_ROOT_MAX - r.eventRootUps
    : EVENT_PHYS_MAX - r.eventPhysUps;
  const lifeLeft = target === "root"
    ? LIFE_ROOT_MAX - (r.pillRootUps + r.eventRootUps)
    : LIFE_PHYS_MAX - (r.pillPhysUps + r.eventPhysUps);
  return Math.max(0, Math.min(totalLeft, targetLeft, lifeLeft));
}

/**
 * Full preview of one improvement attempt. `eventBonus` is the
 * opportunity's own modifier (kind/depth/danger), already bounded by
 * the caller; the pill passes 0.
 */
export function aptitudeOutlook(
  s: AptitudeStateLike,
  target: AptitudeTarget,
  source: AptitudeSource,
  eventBonus = 0,
): AptitudeOutlook {
  const r = s.record;
  const priorUps = r.pillRootUps + r.pillPhysUps + r.eventRootUps + r.eventPhysUps;
  const attrBonus = clamp(
    (s.attrs.gen + s.attrs.xin) / 25 + s.attrs.yun / 40 - 6,
    -4, 6,
  );
  const mindPenalty = clamp(s.heartDemon / 8 + s.karma / 12, 0, 14);
  const realmBonus = Math.min(5, Math.max(0, s.realmIdx));

  if (target === "root") {
    const tier = rootTier(s.rootName);
    const cap = ROOT_CAP[source];
    const capName = ROOT_LADDER[cap] ?? "雙靈根";
    const remaining = remainingFor(s, target, source);
    const nextName = tier < cap ? (ROOT_LADDER[tier + 1] ?? null) : null;
    const base = [62, 52, 40, 30][tier] ?? 22;
    const success = round1(clamp(
      base - priorUps * 7 + attrBonus + realmBonus - mindPenalty + eventBonus,
      12, 78,
    ));
    const death = round1(clamp(
      (source === "pill" ? 0.8 : 2.2) +
        s.heartDemon / 90 +
        (s.hpFrac < 0.35 ? 1.6 : s.hpFrac < 0.6 ? 0.7 : 0) +
        Math.max(0, -eventBonus) / 6,
      0.5, source === "pill" ? 3 : 9,
    ));
    const reason = !nextName
      ? source === "pill"
        ? `洗髓丹最多洗到${capName}，${s.rootName}已達丹藥上限；天靈根以上只能靠出生或稀有機緣，變異／混沌靈根只能出生。`
        : `機緣最多改到${capName}，${s.rootName}已達上限；變異／混沌靈根只能出生。`
      : remaining <= 0
        ? source === "pill"
          ? `本世洗髓丹改善次數已用完（靈根最多 ${PILL_ROOT_MAX} 次、丹藥總共最多 ${PILL_TOTAL_MAX} 次、本世靈根總共最多 ${LIFE_ROOT_MAX} 次），轉世後重新計算。`
          : `本世機緣改善次數已用完（靈根最多 ${EVENT_ROOT_MAX} 次、機緣總共最多 ${EVENT_TOTAL_MAX} 次、本世靈根總共最多 ${LIFE_ROOT_MAX} 次），轉世後重新計算。`
        : "";
    return {
      target, source,
      currentName: s.rootName,
      nextName,
      capName,
      remaining,
      eligible: !!nextName && remaining > 0,
      reason,
      successChance: success,
      deathChance: death,
      failHpLossPct: source === "pill" ? 35 : 42,
      failCultLossPct: 18,
      failHeartDemon: source === "pill" ? 10 : 12,
    };
  }

  const tier = physiqueTier(s.physiqueName);
  const cap = PHYSIQUE_CAP[source];
  const capName = cap === 2 ? "純陽之體" : "先天道體";
  const remaining = remainingFor(s, target, source);
  const nextName = tier >= cap
    ? null
    : tier === 0
      ? awakenedPhysique(s.attrs)
      : tier === 1
        ? "純陽之體"
        : "先天道體";
  const base = [58, 42, 30][tier] ?? 22;
  const success = round1(clamp(
    base - priorUps * 7 + attrBonus + realmBonus - mindPenalty + eventBonus,
    12, 78,
  ));
  const death = round1(clamp(
    (source === "pill" ? 0.8 : 2.6) +
      s.heartDemon / 90 +
      (s.hpFrac < 0.35 ? 1.8 : s.hpFrac < 0.6 ? 0.8 : 0) +
      Math.max(0, -eventBonus) / 6,
    0.5, source === "pill" ? 3 : 10,
  ));
  const reason = !nextName
    ? source === "pill"
      ? `洗髓丹最多改善到${capName}，${s.physiqueName}已達丹藥上限；先天道體只能靠出生或稀有機緣，荒古聖體／混沌體只能出生。`
      : `機緣最多改善到${capName}，${s.physiqueName}已達上限；荒古聖體／混沌體只能出生。`
    : remaining <= 0
      ? source === "pill"
        ? `本世洗髓丹改善體質次數已用完（體質最多 ${PILL_PHYS_MAX} 次、丹藥總共最多 ${PILL_TOTAL_MAX} 次、本世體質總共最多 ${LIFE_PHYS_MAX} 次），轉世後重新計算。`
        : `本世機緣改善體質次數已用完（體質最多 ${EVENT_PHYS_MAX} 次、機緣總共最多 ${EVENT_TOTAL_MAX} 次、本世體質總共最多 ${LIFE_PHYS_MAX} 次），轉世後重新計算。`
      : "";
  return {
    target, source,
    currentName: s.physiqueName,
    nextName,
    capName,
    remaining,
    eligible: !!nextName && remaining > 0,
    reason,
    successChance: success,
    deathChance: death,
    failHpLossPct: source === "pill" ? 35 : 45,
    failCultLossPct: 18,
    failHeartDemon: source === "pill" ? 10 : 12,
  };
}

/** Rare exploration opportunities that can change aptitude. The server
 *  validates location/depth/cooldown against this table; the client
 *  event pool presents exactly these. */
export interface AptitudeEventDef {
  id: string;
  title: string;
  locations: string[];
  minDepth: number;
  /** Success modifier before depth/danger scaling. */
  bonus: number;
  /** Server cooldown after an attempt, hours. */
  cooldownHours: number;
}
export const APTITUDE_EVENTS: Record<string, AptitudeEventDef> = {
  spirit_spring: {
    id: "spirit_spring", title: "洗髓靈泉",
    locations: ["bibo", "yunmeng", "xueyu", "qingming"],
    minDepth: 5, bonus: 2, cooldownHours: 6,
  },
  thunder_temper: {
    id: "thunder_temper", title: "天雷淬體",
    locations: ["heifeng", "xueyu", "youming", "longyuan", "yanhuo"],
    minDepth: 7, bonus: -3, cooldownHours: 8,
  },
  dragon_blood: {
    id: "dragon_blood", title: "龍血洗禮",
    locations: ["yunmeng", "longyuan"],
    minDepth: 8, bonus: 1, cooldownHours: 12,
  },
  ancient_legacy: {
    id: "ancient_legacy", title: "古修洗髓傳承",
    locations: ["heifeng", "youming", "longyuan", "xueyu"],
    minDepth: 6, bonus: 0, cooldownHours: 8,
  },
};

/** Depth/danger scaling shared by preview and settlement: deeper and
 *  more dangerous ground holds stronger opportunities, bounded. */
export function aptitudeEventBonus(kind: string, depth: number, danger: number): number {
  const def = APTITUDE_EVENTS[kind];
  if (!def) return 0;
  return def.bonus +
    clamp((depth - def.minDepth) * 0.8, 0, 4) +
    clamp((danger - 3) * 0.8, -2, 4);
}

/** 洗髓丹 recipe + crafting odds (server-settled at the alchemy room). */
export const XISUI_PILL_ID = "pill_xisui";
export const XISUI_RECIPE: Record<string, number> = {
  herb_longxian: 1, herb_xuelian: 1, herb_huolingzhi: 1, mat_yaodan: 2,
};
export function xisuiCraftRate(wu: number): number {
  return clamp(0.42 + wu / 400, 0.42, 0.67);
}
