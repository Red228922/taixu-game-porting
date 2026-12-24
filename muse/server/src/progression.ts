// Progression systems shared by client display and server validation:
// 圖鑑里程碑稱號小加成、宗門聲望里程碑、負面後遺（affliction）與
// 自建宗門核心弟子名冊（資質/性格/忠誠/成長）。Pure module: the
// numbers shown to the player are the numbers the server validates
// with, so a forged save cannot claim a bigger bonus than the UI
// promised.

import { sanitizedCodex, type CodexRecord } from "./codex";

// ---------------------------------------------------------------------------
// 圖鑑里程碑：收藏總數（事件+功法+心法+裝備+物品+宗門）跨門檻得稱號
// 與小加成（修煉/機緣，封頂 +4%/+5%）。圖鑑由伺服器保存、跨世保留，
// 所以稱號也跨世；新收藏入帳有伺服器慢速額度（validate codexBurst），
// 不能一筆存檔把整本圖鑑填滿領加成。
// ---------------------------------------------------------------------------

export interface CodexMilestone {
  count: number;
  title: string;
  cultMul: number;
  luckMul: number;
}

export const CODEX_MILESTONES: CodexMilestone[] = [
  { count: 30, title: "初窺門徑", cultMul: 1.005, luckMul: 1.01 },
  { count: 75, title: "博聞強記", cultMul: 1.01, luckMul: 1.02 },
  { count: 140, title: "江湖通曉", cultMul: 1.02, luckMul: 1.03 },
  { count: 220, title: "萬法在胸", cultMul: 1.03, luckMul: 1.04 },
  { count: 320, title: "太虛博覽", cultMul: 1.04, luckMul: 1.05 },
];

export function codexCollectedCount(raw: unknown): number {
  const c: CodexRecord = sanitizedCodex(raw);
  return (
    Object.keys(c.events).length +
    c.techniques.length +
    c.xinfas.length +
    c.equip.length +
    c.items.length +
    c.sects.length
  );
}

export interface CodexMilestoneStatus {
  count: number;
  /** Highest milestone reached, or null before the first. */
  current: CodexMilestone | null;
  /** Next milestone to chase, or null at the top. */
  next: CodexMilestone | null;
  cultMul: number;
  luckMul: number;
}

export function codexMilestone(raw: unknown): CodexMilestoneStatus {
  const count = codexCollectedCount(raw);
  let current: CodexMilestone | null = null;
  let next: CodexMilestone | null = null;
  for (const m of CODEX_MILESTONES) {
    if (count >= m.count) current = m;
    else if (!next) next = m;
  }
  return {
    count,
    current,
    next,
    cultMul: current?.cultMul ?? 1,
    luckMul: current?.luckMul ?? 1,
  };
}

// ---------------------------------------------------------------------------
// 宗門聲望里程碑：聲望跨門檻得稱號與被動好處（不需領取、不會因存檔
// 限速丟獎勵）。自建宗門：收徒大典來投更多、弟子供奉更豐；所有人
// 機緣略升。聲望本身有伺服器 repBurst 限速，稱號不能速刷。
// ---------------------------------------------------------------------------

export interface ReputationMilestone {
  rep: number;
  title: string;
  perk: string;
}

export const REPUTATION_MILESTONES: ReputationMilestone[] = [
  { rep: 20, title: "初露鋒芒", perk: "機緣+1%" },
  { rep: 50, title: "小有名氣", perk: "機緣+2%、收徒大典+1人" },
  { rep: 100, title: "名動一方", perk: "機緣+3%、弟子供奉+10%" },
  { rep: 200, title: "威震江湖", perk: "機緣+4%、收徒大典+2人、供奉+20%" },
  { rep: 400, title: "宗門柱石", perk: "機緣+5%、供奉+30%" },
  { rep: 800, title: "一代宗師", perk: "機緣+6%、收徒大典+3人、供奉+40%" },
];

export interface ReputationStatus {
  rep: number;
  tier: number; // 0 = 未達第一階
  current: ReputationMilestone | null;
  next: ReputationMilestone | null;
  luckMul: number;
  /** Extra disciples at a founded sect's 收徒大典. */
  fairBonus: number;
  /** Founded-sect tribute multiplier. */
  tributeMul: number;
}

export function reputationStatus(repRaw: unknown): ReputationStatus {
  const rep = typeof repRaw === "number" && Number.isFinite(repRaw)
    ? Math.max(0, repRaw)
    : 0;
  let tier = 0;
  for (const m of REPUTATION_MILESTONES) {
    if (rep >= m.rep) tier += 1;
  }
  return {
    rep,
    tier,
    current: tier > 0 ? REPUTATION_MILESTONES[tier - 1]! : null,
    next: tier < REPUTATION_MILESTONES.length
      ? REPUTATION_MILESTONES[tier]!
      : null,
    luckMul: 1 + tier * 0.01,
    fairBonus: tier >= 6 ? 3 : tier >= 4 ? 2 : tier >= 2 ? 1 : 0,
    tributeMul: 1 + (tier >= 6 ? 0.4 : tier >= 5 ? 0.3 : tier >= 4 ? 0.2 : tier >= 3 ? 0.1 : 0),
  };
}

// ---------------------------------------------------------------------------
// 負面後遺：選錯、重傷、突破失敗留下的暗傷。修煉速度依程度打折，
// 到期自癒；回春丹/凝神丹、宗門療傷、靜養事件可提前恢復。伺服器
// 驗證移除需證據（到期/服丹/療傷），不能存檔一改就消失。
// ---------------------------------------------------------------------------

export type AfflictionKind = "meridian" | "poison" | "cold";

export interface Affliction {
  kind: AfflictionKind;
  /** 1..3 severity. */
  level: number;
  /** Epoch ms when it heals on its own. */
  until: number;
}

export const AFFLICTION_INFO: Record<AfflictionKind, { name: string; desc: string }> = {
  meridian: { name: "經脈暗傷", desc: "經脈受損，靈力運轉不暢" },
  poison: { name: "丹毒纏身", desc: "丹毒沉積，吐納時隱隱作痛" },
  cold: { name: "寒毒入體", desc: "寒氣盤踞丹田，手腳冰冷" },
};

export function sanitizedAffliction(raw: unknown, now = Date.now()): Affliction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== "meridian" && kind !== "poison" && kind !== "cold") return null;
  const level = typeof r.level === "number" && Number.isFinite(r.level)
    ? Math.max(1, Math.min(3, Math.floor(r.level)))
    : 1;
  const until = typeof r.until === "number" && Number.isFinite(r.until)
    ? Math.max(0, Math.min(now + 2 * 3600 * 1000, r.until))
    : 0;
  if (until <= 0) return null;
  return { kind, level, until };
}

/** Cultivation multiplier while afflicted: -5% per level, max -15%. */
export function afflictionCultMul(raw: unknown, now = Date.now()): number {
  const a = sanitizedAffliction(raw, now);
  if (!a || a.until <= now) return 1;
  return 1 - 0.05 * a.level;
}

/** Apply/worsen an affliction on a save document (client events). */
export function applyAffliction(
  s: { affliction?: Affliction | null },
  kind: AfflictionKind,
  level: number,
  minutes: number,
): void {
  const now = Date.now();
  const cur = sanitizedAffliction(s.affliction, now);
  const nextLevel = Math.max(1, Math.min(3, Math.max(level, cur?.level ?? 0)));
  s.affliction = {
    kind: cur && cur.level > level ? cur.kind : kind,
    level: nextLevel,
    until: Math.max(cur?.until ?? 0, now + minutes * 60 * 1000),
  };
}

/** Ease an affliction by `steps` levels; clears it at zero. */
export function easeAffliction(
  s: { affliction?: Affliction | null },
  steps: number,
): boolean {
  const cur = sanitizedAffliction(s.affliction);
  if (!cur) return false;
  if (cur.level - steps <= 0) {
    s.affliction = null;
  } else {
    s.affliction = { ...cur, level: cur.level - steps };
  }
  return true;
}

// ---------------------------------------------------------------------------
// 自建宗門核心弟子名冊：門下弟子總數（sectDisciples）之外，前 12 名
// 有名有姓——資質（靈根）、性格、忠誠、境界與修煉進度。姓名/資質/
// 性格/初始忠誠由 (世數, 宗門名, 名冊序號) 確定性生成，伺服器可重算
// 釘住，存檔不能把弟子改成天靈根；忠誠與成長靠輔導慢慢累積，
// 伺服器限速。忠誠太低會生去意、資質太好會被他宗挖角（因果事件）。
// ---------------------------------------------------------------------------

export const OWN_DISCIPLE_CAP = 12;
export const DISCIPLE_TRAITS = ["勤勉", "機敏", "豪爽", "溫厚", "沉穩", "悟道"] as const;
export const DISCIPLE_ROOTS = [
  "雜靈根", "四靈根", "三靈根", "雙靈根", "天靈根",
] as const;

export interface OwnDisciple {
  slot: number;
  name: string;
  root: string;
  trait: string;
  loyalty: number; // 0..100
  realmIdx: number;
  layer: number;
  progress: number; // 0..100 toward next layer
  mentored: number;
}

const DISCIPLE_SURNAMES = [
  "沈", "陸", "顧", "白", "江", "蘇", "韓", "雲", "石", "林", "謝", "花",
  "杜", "辛", "甘", "陳", "葉", "張", "柳", "王", "趙", "阿", "錢", "夜",
];
const DISCIPLE_GIVEN = [
  "青崖", "小漁", "長風", "蘅蕪", "停雲", "青鸞", "鐵衣", "想容", "敢當",
  "晚照", "無咎", "箏兒", "晚晴", "小藥", "半夏", "仲景", "夷光", "草堂",
  "丹心", "茴香", "續斷", "芷若", "皮蛋", "知秋", "小滿", "守一", "扶風",
  "重陽", "小小", "歸真", "中子", "蠻兒", "青蓮", "大山", "小蠻", "頭陀",
  "妞兒", "通臂", "姬兒", "大力", "眼兒", "鹿兒", "豹頭", "丞相", "豹兒",
];

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRand(seedText: string): () => number {
  let h = hashSeed(seedText);
  return () => {
    h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
}

/** Deterministic identity of roster slot `slot` for this life/sect. */
export function generatedDisciple(
  life: number,
  sectName: string,
  slot: number,
): OwnDisciple {
  const rand = seededRand(`disciple:${life}:${sectName}:${slot}`);
  const name =
    (DISCIPLE_SURNAMES[Math.floor(rand() * DISCIPLE_SURNAMES.length)] ?? "沈") +
    (DISCIPLE_GIVEN[Math.floor(rand() * DISCIPLE_GIVEN.length)] ?? "青崖");
  const roll = rand();
  const root = roll < 0.22 ? "雜靈根"
    : roll < 0.52 ? "四靈根"
    : roll < 0.82 ? "三靈根"
    : roll < 0.96 ? "雙靈根"
    : "天靈根";
  const trait = DISCIPLE_TRAITS[Math.floor(rand() * DISCIPLE_TRAITS.length)] ?? "勤勉";
  return {
    slot,
    name,
    root,
    trait,
    loyalty: 55 + Math.floor(rand() * 31), // 55..85
    realmIdx: 0,
    layer: 1 + Math.floor(rand() * 4),
    progress: Math.floor(rand() * 60),
    mentored: 0,
  };
}

/** Aptitude score for growth/bonus: 雜1 四2 三3 雙4.5 天6. */
export function discipleAptitude(root: string): number {
  return root === "天靈根" ? 6
    : root === "雙靈根" ? 4.5
    : root === "三靈根" ? 3
    : root === "四靈根" ? 2
    : 1;
}

export function sanitizedOwnDisciples(
  raw: unknown,
  sectId: string | null,
): OwnDisciple[] {
  if (sectId !== "founded" || !Array.isArray(raw)) return [];
  const out: OwnDisciple[] = [];
  const seenSlots = new Set<number>();
  for (const entry of raw.slice(0, OWN_DISCIPLE_CAP)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const slot = typeof e.slot === "number" && Number.isFinite(e.slot)
      ? Math.floor(e.slot)
      : -1;
    if (slot < 0 || slot >= 500 || seenSlots.has(slot)) continue;
    seenSlots.add(slot);
    const num = (v: unknown, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    out.push({
      slot,
      name: typeof e.name === "string" ? e.name.slice(0, 12) : "無名弟子",
      root: (DISCIPLE_ROOTS as readonly string[]).includes(String(e.root))
        ? String(e.root)
        : "三靈根",
      trait: (DISCIPLE_TRAITS as readonly string[]).includes(String(e.trait))
        ? String(e.trait)
        : "勤勉",
      loyalty: Math.max(0, Math.min(100, Math.round(num(e.loyalty, 60)))),
      realmIdx: Math.max(0, Math.min(9, Math.floor(num(e.realmIdx, 0)))),
      layer: Math.max(1, Math.min(9, Math.floor(num(e.layer, 1)))),
      progress: Math.max(0, Math.min(100, Math.round(num(e.progress, 0)))),
      mentored: Math.max(0, Math.min(9999, Math.floor(num(e.mentored, 0)))),
    });
  }
  return out.sort((a, b) => a.slot - b.slot);
}

/**
 * Reconcile the named roster with the disciple headcount: new heads
 * get the next free slot's generated identity; a shrinking headcount
 * trims the roster from the back (specific departures remove their
 * own entry first, in the event that caused them).
 */
export function syncOwnDisciples(s: {
  sectId: string | null;
  sectName: string;
  life: number;
  sectDisciples: number;
  ownDisciples?: OwnDisciple[];
}): OwnDisciple[] {
  if (s.sectId !== "founded") {
    s.ownDisciples = [];
    return s.ownDisciples;
  }
  const target = Math.max(
    0,
    Math.min(OWN_DISCIPLE_CAP, Math.floor(s.sectDisciples || 0)),
  );
  const roster = sanitizedOwnDisciples(s.ownDisciples, s.sectId);
  while (roster.length > target) roster.pop();
  const used = new Set(roster.map((d) => d.slot));
  let slot = 0;
  while (roster.length < target) {
    while (used.has(slot)) slot += 1;
    roster.push(generatedDisciple(s.life, s.sectName, slot));
    used.add(slot);
    slot += 1;
  }
  roster.sort((a, b) => a.slot - b.slot);
  s.ownDisciples = roster;
  return roster;
}

/**
 * Roster quality bonus for a founded sect: loyal, apt core disciples
 * lift the whole sect's cultivation a little (cap +3%). Derived from
 * the roster alone so client and server agree.
 */
export function discipleRosterMul(raw: unknown, sectId: string | null): number {
  const roster = sanitizedOwnDisciples(raw, sectId);
  if (roster.length === 0) return 1;
  const quality = roster.reduce(
    (sum, d) => sum + discipleAptitude(d.root) * (d.loyalty / 100),
    0,
  ) / roster.length;
  // quality ~0.6 (雜靈根離心) .. ~5.4 (天靈根忠心); bonus starts
  // past an ordinary roster (~1.8) and caps at +3%.
  return 1 + Math.max(0, Math.min(0.03, (quality - 1.8) * 0.01));
}

export function loyaltyLabel(loyalty: number): string {
  return loyalty >= 85 ? "死心塌地"
    : loyalty >= 70 ? "忠心耿耿"
    : loyalty >= 55 ? "安分守己"
    : loyalty >= 40 ? "心思浮動"
    : "去意已生";
}
