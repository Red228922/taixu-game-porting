// Shared equipment catalog + cross-realm backlash formulas.
//
// One pure module (no imports) used by the client (display, drops,
// forge preview) and the server (authoritative stats, equip/forge
// settlement, save validation), so a piece of equipment means the same
// thing everywhere. Forge products are FIXED catalog entries: the
// player always knows the name, realm requirement, stats and kind
// before spending materials. Other pieces come from exploration
// drops, events, chests, top enemies and the rotating market.

export type EquipSlot = "weapon" | "armor" | "accessory" | "artifact";
export type ArtifactKind = "normal" | "skill";

export const REALM_NAMES = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"];
export const EQUIP_GRADES = ["凡器", "靈器", "寶器", "仙器"] as const;

export interface EquipDef {
  id: string;
  name: string;
  slot: EquipSlot;
  grade: string;
  /** 境界需求 (realmIdx): at or below the wearer's realm = safe. */
  realmReq: number;
  rarity: string;
  atk: number;
  hp: number;
  cultMul: number;
  kind?: ArtifactKind;
  /** Icon variant within the slot's two atlas columns (0/1). */
  iconVariant: number;
  /** Where it comes from, shown in detail/codex. */
  source: string;
  desc: string;
  /** Fixed forge recipe (smithy only); absent = not forgeable. */
  forge?: { inputs: Record<string, number> };
}

const GRADE_MUL: Record<string, number> = { "凡器": 0.75, "靈器": 1, "寶器": 1.35, "仙器": 1.8 };

function rarityOf(grade: string, realmReq: number): string {
  if (grade === "仙器") return realmReq >= 6 ? "傳說" : "珍稀";
  if (grade === "寶器") return realmReq >= 4 ? "珍稀" : "稀有";
  if (grade === "靈器") return realmReq >= 2 ? "稀有" : "少見";
  return "常見";
}

/** Deterministic catalog stats for a slot/grade/realm (forge = 0.9x basic). */
export function catalogStats(
  slot: EquipSlot, grade: string, realmReq: number, factor = 1,
): { atk: number; hp: number; cultMul: number } {
  const g = (GRADE_MUL[grade] ?? 1) * factor;
  const atkUnit = 9 * Math.pow(2.02, realmReq);
  const hpUnit = 42 * Math.pow(2.08, realmReq);
  const cult = slot === "accessory" || slot === "artifact"
    ? Math.round(Math.min(1.18, 1 + 0.035 + realmReq * 0.013 + (grade === "仙器" ? 0.03 : grade === "寶器" ? 0.015 : 0)) * 100) / 100
    : 1;
  switch (slot) {
    case "weapon":
      return { atk: Math.round(atkUnit * g), hp: Math.round(hpUnit * 0.08 * g), cultMul: 1 };
    case "armor":
      return { atk: Math.round(atkUnit * 0.22 * g), hp: Math.round(hpUnit * g), cultMul: 1 };
    case "accessory":
      return { atk: Math.round(atkUnit * 0.45 * g), hp: Math.round(hpUnit * 0.42 * g), cultMul: cult };
    case "artifact":
      return { atk: Math.round(atkUnit * 0.65 * g), hp: Math.round(hpUnit * 0.55 * g), cultMul: cult };
  }
}

function def(
  id: string, name: string, slot: EquipSlot, grade: string, realmReq: number,
  opts: {
    kind?: ArtifactKind; iconVariant?: number; source: string; desc: string;
    forge?: Record<string, number>; factor?: number;
  },
): EquipDef {
  const stats = catalogStats(slot, grade, realmReq, opts.factor ?? 1);
  return {
    id, name, slot, grade, realmReq,
    rarity: rarityOf(grade, realmReq),
    ...stats,
    ...(opts.kind ? { kind: opts.kind } : {}),
    iconVariant: opts.iconVariant ?? 0,
    source: opts.source,
    desc: opts.desc,
    ...(opts.forge ? { forge: { inputs: opts.forge } } : {}),
  };
}

const FORGE_SOURCE = "鐵匠鋪固定配方鍛造";
const DROP_SOURCE = "歷練敵人掉落／寶箱機緣";
const EVENT_SOURCE = "機緣事件／古修遺藏";
const TOP_SOURCE = "頂尖敵人掉落";
const MARKET_SOURCE = "坊市輪換／歷練掉落";

export const EQUIP_DEFS: EquipDef[] = [
  // ---- 鐵匠鋪固定基礎裝備 (16): 練氣→元嬰, one per slot per realm ----
  def("forge_iron_sword", "粗鐵劍", "weapon", "凡器", 0, { source: FORGE_SOURCE, desc: "鐵匠以獸骨與靈礦打成的入門劍，趁手耐用。", forge: { mat_shougu: 2, loot_lingkuang: 1 }, factor: 0.9 }),
  def("forge_hide_armor", "獸皮軟甲", "armor", "凡器", 0, { iconVariant: 1, source: FORGE_SOURCE, desc: "妖獸皮毛縫製的軟甲，輕便護身。", forge: { loot_pimao: 2, mat_shougu: 1 }, factor: 0.9 }),
  def("forge_wood_pendant", "木靈佩", "accessory", "凡器", 0, { source: FORGE_SOURCE, desc: "靈草汁浸養的木佩，吐納略順。", forge: { herb_lingcao: 5, herb_zhuguo: 1 }, factor: 0.9 }),
  def("forge_spirit_orb", "聚靈珠", "artifact", "凡器", 0, { kind: "skill", iconVariant: 1, source: FORGE_SOURCE, desc: "技能傷害類法寶，凝聚靈氣增幅法術。", forge: { mat_yaodan: 1, herb_lingcao: 3 }, factor: 0.9 }),
  def("forge_qingfeng", "青鋒劍", "weapon", "靈器", 1, { source: FORGE_SOURCE, desc: "玄鐵鑄就的青鋒，築基修士的標配。", forge: { mat_xuantie: 2, mat_shougu: 1 }, factor: 0.9 }),
  def("forge_xuantie_armor", "玄鐵甲", "armor", "靈器", 1, { iconVariant: 1, source: FORGE_SOURCE, desc: "玄鐵片甲，刀槍難入。", forge: { mat_xuantie: 2, loot_pimao: 2 }, factor: 0.9 }),
  def("forge_ningshen_pendant", "凝神玉佩", "accessory", "靈器", 1, { source: FORGE_SOURCE, desc: "凝神靜氣的玉佩，修煉事半功倍。", forge: { mat_yaodan: 1, herb_zhuguo: 2 }, factor: 0.9 }),
  def("forge_pojun_seal", "破軍印", "artifact", "靈器", 1, { kind: "normal", source: FORGE_SOURCE, desc: "普通攻擊類法寶，印出如山，普攻沉重。", forge: { mat_xuantie: 2, mat_yaodan: 1 }, factor: 0.9 }),
  def("forge_hantie_blade", "寒鐵刀", "weapon", "寶器", 2, { iconVariant: 1, source: FORGE_SOURCE, desc: "寒玉淬火的寶刀，刀光帶寒。", forge: { mat_xuantie: 3, mat_hanyu: 1 }, factor: 0.9 }),
  def("forge_yunwen_robe", "雲紋袍", "armor", "寶器", 2, { source: FORGE_SOURCE, desc: "雲紋靈袍，護體兼聚靈。", forge: { loot_pimao: 3, mat_hanyu: 1 }, factor: 0.9 }),
  def("forge_hanyu_pendant", "寒玉佩", "accessory", "寶器", 2, { source: FORGE_SOURCE, desc: "寒玉雕成的寶佩，心魔難侵、修煉加速。", forge: { mat_hanyu: 1, mat_yaodan: 1 }, factor: 0.9 }),
  def("forge_qiankun_ring", "乾坤圈", "artifact", "寶器", 2, { kind: "skill", iconVariant: 1, source: FORGE_SOURCE, desc: "技能傷害類法寶，圈轉乾坤，法術威力大增。", forge: { mat_hanyu: 2, mat_yaodan: 2 }, factor: 0.9 }),
  def("forge_longlin_blade", "龍鱗刃", "weapon", "寶器", 3, { iconVariant: 1, source: FORGE_SOURCE, desc: "蛟龍逆鱗鍛成的利刃，元嬰修士亦珍視。", forge: { mat_longlin: 1, mat_xuantie: 3 }, factor: 0.9 }),
  def("forge_longlin_armor", "龍鱗甲", "armor", "寶器", 3, { iconVariant: 1, source: FORGE_SOURCE, desc: "龍鱗綴成的寶甲，水火不侵。", forge: { mat_longlin: 1, loot_pimao: 3 }, factor: 0.9 }),
  def("forge_bichen_bead", "避塵珠", "accessory", "寶器", 3, { iconVariant: 1, source: FORGE_SOURCE, desc: "避塵清心的寶珠，靈氣自聚。", forge: { mat_hanyu: 2, herb_xuelian: 1 }, factor: 0.9 }),
  def("forge_linglong_tower", "玲瓏塔", "artifact", "寶器", 3, { kind: "normal", source: FORGE_SOURCE, desc: "普通攻擊類法寶，塔鎮山河，普攻如重錘。", forge: { mat_hanyu: 2, mat_longlin: 1 }, factor: 0.9 }),

  // ---- 機遇／掉落裝備 (每境界每部位，含普攻/技能法寶) ----
  def("drop_qiushui", "秋水劍", "weapon", "凡器", 0, { source: DROP_SOURCE, desc: "劍光如秋水，江湖俠客的佩劍。" }),
  def("drop_qingsi", "青絲軟甲", "armor", "凡器", 0, { source: DROP_SOURCE, desc: "青絲編織的軟甲，柔韌護身。" }),
  def("drop_lingxi", "靈犀墜", "accessory", "凡器", 0, { iconVariant: 1, source: EVENT_SOURCE, desc: "心有靈犀的玉墜，略增悟性與修煉。" }),
  def("drop_hulu", "斬仙葫蘆", "artifact", "靈器", 1, { kind: "normal", iconVariant: 1, source: EVENT_SOURCE, desc: "普通攻擊類法寶，葫蘆中藏一道劍氣，普攻凌厲。" }),
  def("drop_liuyun_spear", "流雲槍", "weapon", "靈器", 1, { iconVariant: 1, source: DROP_SOURCE, desc: "槍出如流雲，築基槍修的最愛。" }),
  def("drop_bichen_robe", "避塵衣", "armor", "靈器", 1, { source: MARKET_SOURCE, desc: "纖塵不染的靈衣，輕盈護體。" }),
  def("drop_qingxin_bell", "清心鈴", "accessory", "靈器", 1, { iconVariant: 1, source: EVENT_SOURCE, desc: "鈴聲清心，心魔退散。" }),
  def("drop_hunyuan_umbrella", "混元傘", "artifact", "寶器", 2, { kind: "skill", iconVariant: 1, source: EVENT_SOURCE, desc: "技能傷害類法寶，傘開混元，法術如雨。" }),
  def("drop_pojun_halberd", "破軍戟", "weapon", "寶器", 2, { iconVariant: 1, source: DROP_SOURCE, desc: "軍中大戟，煞氣逼人。" }),
  def("drop_xuanwu_armor", "玄武重鎧", "armor", "寶器", 2, { iconVariant: 1, source: DROP_SOURCE, desc: "仿玄武甲殼的重鎧，堅不可摧。" }),
  def("drop_longwen_pendant", "龍紋玉佩", "accessory", "寶器", 2, { source: EVENT_SOURCE, desc: "龍紋寶佩，皇族與世家珍藏。" }),
  def("drop_liekong_shuttle", "裂空梭", "artifact", "寶器", 3, { kind: "normal", iconVariant: 1, source: DROP_SOURCE, desc: "普通攻擊類法寶，梭裂長空，普攻破防。" }),
  def("drop_jiaolong_sword", "蛟龍劍", "weapon", "寶器", 3, { source: DROP_SOURCE, desc: "蛟龍骨鑄劍，劍吟如龍。" }),
  def("drop_xueyu_robe", "雪域天衣", "armor", "寶器", 3, { source: EVENT_SOURCE, desc: "雪域冰蠶絲織就的天衣，寒暑不侵。" }),
  def("drop_dinghai_bead", "定海珠", "accessory", "寶器", 3, { iconVariant: 1, source: EVENT_SOURCE, desc: "定海安神的寶珠，修煉加速。" }),
  def("drop_zhaohun_banner", "招魂幡", "artifact", "寶器", 4, { kind: "skill", iconVariant: 1, source: EVENT_SOURCE, desc: "技能傷害類法寶，幡動魂搖，法術詭譎。" }),
  def("drop_zhenyue_seal", "鎮岳印", "artifact", "寶器", 4, { kind: "normal", source: DROP_SOURCE, desc: "普通攻擊類法寶，一印鎮岳，普攻山崩。" }),
  def("drop_tianlei_sword", "天雷劍", "weapon", "仙器", 4, { source: TOP_SOURCE, desc: "引天雷淬鍊的仙劍，劍身雷紋流轉。" }),
  def("drop_zixiao_robe", "紫霄仙衣", "armor", "仙器", 4, { source: EVENT_SOURCE, desc: "紫霄雲氣織就的仙衣。" }),
  def("drop_taiyi_pendant", "太乙神佩", "accessory", "仙器", 4, { source: EVENT_SOURCE, desc: "太乙神光凝成的仙佩。" }),
  def("drop_hundun_orb", "混沌珠", "artifact", "仙器", 5, { kind: "skill", iconVariant: 1, source: TOP_SOURCE, desc: "技能傷害類仙器，混沌之力增幅萬法。" }),
  def("drop_kaitian_axe", "開天斧", "weapon", "仙器", 5, { iconVariant: 1, source: TOP_SOURCE, desc: "仿開天神斧的仙器，一斧裂空。" }),
  def("drop_xuanming_armor", "玄冥仙鎧", "armor", "仙器", 5, { iconVariant: 1, source: DROP_SOURCE, desc: "玄冥寒鐵鑄成的仙鎧。" }),
  def("drop_zaohua_ring", "造化戒", "accessory", "仙器", 5, { iconVariant: 1, source: EVENT_SOURCE, desc: "奪造化的仙戒，修煉一日千里。" }),
  def("drop_jiuxiao_tower", "九霄玲瓏塔", "artifact", "仙器", 6, { kind: "normal", source: TOP_SOURCE, desc: "普通攻擊類仙器，九霄塔鎮，普攻滅世。" }),
  def("drop_zhuxian_sword", "誅仙劍", "weapon", "仙器", 6, { source: TOP_SOURCE, desc: "誅仙劍陣的仿品，殺氣沖霄。" }),
  def("drop_hongmeng_robe", "鴻蒙道袍", "armor", "仙器", 6, { source: EVENT_SOURCE, desc: "鴻蒙紫氣繚繞的道袍。" }),
  def("drop_wuji_pendant", "無極玉珮", "accessory", "仙器", 6, { source: EVENT_SOURCE, desc: "無極生太極的仙珮。" }),
  def("drop_taiji_diagram", "太極圖", "artifact", "仙器", 7, { kind: "skill", iconVariant: 1, source: TOP_SOURCE, desc: "技能傷害類仙器，太極運轉，萬法歸一。" }),
  def("drop_pangu_banner", "盤古幡", "artifact", "仙器", 7, { kind: "normal", iconVariant: 1, source: TOP_SOURCE, desc: "普通攻擊類仙器，幡搖天地動。" }),
  def("drop_xuanyuan_sword", "軒轅劍", "weapon", "仙器", 7, { source: TOP_SOURCE, desc: "人皇之劍的仿鑄，帝威浩蕩。" }),
  def("drop_buzhou_armor", "不周仙鎧", "armor", "仙器", 7, { iconVariant: 1, source: DROP_SOURCE, desc: "不周山石鑄成的仙鎧。" }),
  def("drop_hetu_pendant", "河圖洛書佩", "accessory", "仙器", 7, { source: EVENT_SOURCE, desc: "河圖洛書紋路的仙佩，悟道加速。" }),
  def("drop_donghuang_bell", "東皇鐘", "artifact", "仙器", 8, { kind: "skill", iconVariant: 1, source: TOP_SOURCE, desc: "技能傷害類仙器，鐘聲鎮壓時空。" }),
  def("drop_zhong_hammer", "混沌鐘錘", "weapon", "仙器", 8, { iconVariant: 1, source: TOP_SOURCE, desc: "混沌鐘的錘柄所鑄，普攻如鐘鳴。" }),
  def("drop_xingchen_robe", "星辰仙衣", "armor", "仙器", 8, { source: EVENT_SOURCE, desc: "星辰之力織就的仙衣。" }),
  def("drop_riyue_pendant", "日月同輝佩", "accessory", "仙器", 8, { source: EVENT_SOURCE, desc: "日月同輝的仙佩，陰陽相濟。" }),
];

export const EQUIP_DEF_BY_ID: Record<string, EquipDef> = Object.fromEntries(
  EQUIP_DEFS.map((d) => [d.id, d]),
);
export const EQUIP_DEF_BY_NAME: Record<string, EquipDef> = Object.fromEntries(
  EQUIP_DEFS.map((d) => [d.name, d]),
);
export const FORGE_DEFS = EQUIP_DEFS.filter((d) => d.forge);

export interface EquipLike {
  slot: EquipSlot;
  grade: string;
  atk: number;
  hp: number;
  cultMul: number;
  kind?: ArtifactKind;
  realmReq?: number;
  defId?: string;
  name?: string;
}

/** Realm requirement of an instance (catalog > explicit > grade inference). */
export function equipRealmReq(eq: EquipLike): number {
  const catalog = (eq.defId ? EQUIP_DEF_BY_ID[eq.defId] : undefined) ??
    (eq.name ? EQUIP_DEF_BY_NAME[eq.name] : undefined);
  if (catalog) return catalog.realmReq;
  if (typeof eq.realmReq === "number" && Number.isFinite(eq.realmReq)) {
    return Math.max(0, Math.min(9, Math.floor(eq.realmReq)));
  }
  return eq.grade === "仙器" ? 4 : eq.grade === "寶器" ? 2 : eq.grade === "靈器" ? 1 : 0;
}

export function artifactKindOf(eq: EquipLike & { id?: string }): ArtifactKind | null {
  if (eq.slot !== "artifact") return null;
  if (eq.kind === "normal" || eq.kind === "skill") return eq.kind;
  const catalog = (eq.defId ? EQUIP_DEF_BY_ID[eq.defId] : undefined) ??
    (eq.name ? EQUIP_DEF_BY_NAME[eq.name] : undefined);
  if (catalog?.kind) return catalog.kind;
  let h = 0;
  for (const ch of `${eq.id ?? ""}${eq.name ?? ""}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 2 === 0 ? "normal" : "skill";
}

/** 法寶類別加成：凡器 +18%、靈器 +32%、寶器 +50%、仙器 +65%。 */
export function artifactBonusMul(grade: string): number {
  return grade === "仙器" ? 1.65 : grade === "寶器" ? 1.5 : grade === "靈器" ? 1.32 : 1.18;
}

/**
 * Cross-realm wear: only part of the power can be driven.
 * diff 1 → 55%, diff 2 → 35%, diff 3+ → 20% of atk/hp/cult excess
 * and of the artifact kind bonus.
 */
export function crossRealmFactor(realmReq: number, realmIdx: number): number {
  const diff = realmReq - realmIdx;
  if (diff <= 0) return 1;
  if (diff === 1) return 0.55;
  if (diff === 2) return 0.35;
  return 0.2;
}

export function effectiveEquipStats(eq: EquipLike, realmIdx: number): {
  atk: number; hp: number; cultMul: number; kindMul: number; factor: number; diff: number;
} {
  const realmReq = equipRealmReq(eq);
  const diff = Math.max(0, realmReq - realmIdx);
  const factor = crossRealmFactor(realmReq, realmIdx);
  return {
    atk: Math.round(eq.atk * factor),
    hp: Math.round(eq.hp * factor),
    cultMul: Math.round((1 + (Math.max(1, eq.cultMul) - 1) * factor) * 100) / 100,
    kindMul: Math.round((1 + (artifactBonusMul(eq.grade) - 1) * factor) * 100) / 100,
    factor,
    diff,
  };
}

export interface BacklashRisk {
  diff: number;
  factor: number;
  /** Any backlash (including severe/death), percent. */
  backlashChance: number;
  /** Death by backlash, percent (subset of backlashChance). */
  deathChance: number;
  /** HP loss on a non-lethal backlash, percent of max HP. */
  hpLossPct: number;
  heartDemonGain: number;
}

/**
 * Backlash risk when force-wearing above your realm. Shown in full
 * before the second confirmation; rolled on the server only.
 * Heart demon / karma / low HP raise it; preparation lowers it a
 * little. Same realm or below is always safe.
 */
export function backlashRisk(args: {
  realmReq: number; realmIdx: number;
  heartDemon?: number; karma?: number; hpFrac?: number;
}): BacklashRisk {
  const diff = Math.max(0, args.realmReq - args.realmIdx);
  const factor = crossRealmFactor(args.realmReq, args.realmIdx);
  if (diff === 0) {
    return { diff, factor, backlashChance: 0, deathChance: 0, hpLossPct: 0, heartDemonGain: 0 };
  }
  const base = diff === 1 ? { backlash: 18, death: 1, hp: 18, demon: 4 }
    : diff === 2 ? { backlash: 45, death: 6, hp: 32, demon: 8 }
    : diff === 3 ? { backlash: 70, death: 18, hp: 48, demon: 14 }
    : { backlash: 88, death: 35, hp: 65, demon: 20 };
  const demonMod = Math.min(10, Math.max(0, args.heartDemon ?? 0) / 10);
  const karmaMod = Math.min(6, Math.max(0, args.karma ?? 0) / 25);
  const hpFrac = args.hpFrac ?? 1;
  const hpMod = hpFrac < 0.35 ? 10 : hpFrac < 0.6 ? 5 : 0;
  const backlashChance = Math.min(95, Math.round(base.backlash + demonMod + karmaMod + hpMod));
  const deathChance = Math.min(backlashChance - 1, Math.round(base.death + demonMod * 0.5 + hpMod * 0.8));
  return {
    diff, factor, backlashChance,
    deathChance: Math.max(diff >= 2 ? 2 : 1, deathChance),
    hpLossPct: base.hp,
    heartDemonGain: base.demon,
  };
}

/** Forge success rate: fixed product, only success/failure is rolled. */
export function forgeSuccessRate(wu: number, realmReq: number): number {
  return Math.max(0.55, Math.min(0.97, 0.86 + wu / 600 - realmReq * 0.03));
}

/**
 * Soft cap for equipment drops/market pools: one major realm above
 * both the player and the region's suitable realm is the normal
 * ceiling. Pieces above it are NOT banned — their weight decays
 * sharply per extra realm (see pickDropDef), so a 元嬰 piece in an
 * initial 練氣 region is a ~0.03%-of-drops miracle, not a routine
 * drop, and each further realm is ~30x rarer again. Top-enemy
 * fixed drops are the deliberate exception (warned, hard fight).
 */
export function dropRealmCap(playerRealm: number, regionTier: number): number {
  return Math.max(0, Math.min(playerRealm + 1, regionTier + 1));
}

/** Pick a drop definition near a region tier (rarity-weighted).
 *  Cross one major realm above the player is rare; above the soft
 *  cap (dropRealmCap) weight decays 0.03x per extra realm. */
export function pickDropDef(
  tier: number,
  rand: () => number = Math.random,
  opts: { maxRealmReq?: number; playerRealm?: number } = {},
): EquipDef {
  const softCap = opts.maxRealmReq ?? tier + 1;
  // No hard ban above the soft cap: every higher realm stays in the
  // pool, but its weight decays 0.03x per extra realm below, so a
  // far-cross-realm piece is a miracle, never a routine drop.
  const pool = EQUIP_DEFS.filter((d) => !d.forge && d.realmReq >= tier - 1);
  const usable = pool.length > 0 ? pool : EQUIP_DEFS.filter((d) => !d.forge);
  const weighted = usable.map((d) => {
    const rarityW = d.rarity === "傳說" ? 0.25 : d.rarity === "珍稀" ? 0.5
      : d.rarity === "稀有" ? 0.8 : d.rarity === "少見" ? 1.1 : 1.4;
    let tierW = d.realmReq === tier ? 1.6 : d.realmReq === tier + 1 ? 0.55 : 1;
    if (opts.playerRealm !== undefined && d.realmReq > opts.playerRealm) {
      tierW *= 0.15; // cross one major realm: rare
    }
    const excess = d.realmReq - softCap;
    if (excess > 0) tierW *= Math.pow(0.03, excess);
    return { d, w: rarityW * tierW };
  });
  const total = weighted.reduce((s, x) => s + x.w, 0);
  let roll = rand() * total;
  for (const x of weighted) {
    roll -= x.w;
    if (roll <= 0) return x.d;
  }
  return weighted[weighted.length - 1]!.d;
}
