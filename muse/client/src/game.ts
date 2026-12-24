// Game data & pure logic for 太虛問道錄.
// The server rolls fates and counts jade/per-life free rolls; everything here is
// presentation + moment-to-moment gameplay math.

// Purchase-price multipliers live in one shared pure module so client
// shops and the server market always agree (see server/src/pricing.ts).
export { buyPriceMul, learnPriceMul, INTEL_PRICE_MUL } from "../../server/src/pricing";
import {
  EQUIP_DEFS, EQUIP_DEF_BY_ID, FORGE_DEFS, artifactBonusMul as artifactBonusMulShared,
  artifactKindOf as artifactKindOfShared, backlashRisk, crossRealmFactor,
  dropRealmCap, effectiveEquipStats, equipRealmReq, forgeSuccessRate, pickDropDef,
  type ArtifactKind, type EquipDef,
} from "../../server/src/equipment";
import {
  EMPTY_LEGACY, TOP_ENEMIES, battleDefeatDeathChance,
  deathJadeReward as deathJadeFormula, isVoluntaryDeath, legacyFromPoints,
  soulStatus, topEnemiesFor, type LegacySnapshot, type TopEnemy,
} from "../../server/src/reincarnation";
import { clickGainFor } from "../../server/src/cultivation";
import {
  emptyCodex, mergeCodex, recordCodexEvent, sanitizedCodex,
  type CodexRecord,
} from "../../server/src/codex";
import {
  EMPTY_APTITUDE, XISUI_RECIPE, aptitudeOutlook, sanitizedAptitude,
  type AptitudeOutlook, type AptitudeRecord, type AptitudeSource,
  type AptitudeTarget,
} from "../../server/src/aptitude";
import { XINFAS } from "../../server/src/manuals";
import {
  afflictionCultMul, codexMilestone, discipleRosterMul, reputationStatus,
  type Affliction, type OwnDisciple,
} from "../../server/src/progression";
export {
  EQUIP_DEFS, EQUIP_DEF_BY_ID, FORGE_DEFS, TOP_ENEMIES, backlashRisk, dropRealmCap,
  battleDefeatDeathChance, crossRealmFactor, effectiveEquipStats,
  equipRealmReq, forgeSuccessRate, isVoluntaryDeath, legacyFromPoints,
  soulStatus, topEnemiesFor,
};
export { mergeCodex, sanitizedCodex };
export type { CodexRecord };
export {
  APTITUDE_EVENTS, EMPTY_APTITUDE, LIFE_PHYS_MAX, LIFE_ROOT_MAX,
  PILL_PHYS_MAX, PILL_ROOT_MAX, PILL_TOTAL_MAX, aptitudeEventBonus,
  aptitudeOutlook, sanitizedAptitude, xisuiCraftRate,
} from "../../server/src/aptitude";
export type { AptitudeOutlook, AptitudeRecord, AptitudeSource, AptitudeTarget };
export { clickGainFor, clickMultiplier, enemyPowerFor, enemyStatsFor, fleeChanceFor } from "../../server/src/cultivation";
export {
  AFFLICTION_INFO, CODEX_MILESTONES, REPUTATION_MILESTONES,
  applyAffliction, codexCollectedCount, codexMilestone, discipleAptitude,
  easeAffliction, generatedDisciple, loyaltyLabel, reputationStatus,
  sanitizedAffliction, syncOwnDisciples, OWN_DISCIPLE_CAP,
} from "../../server/src/progression";
export type { Affliction, AfflictionKind, OwnDisciple } from "../../server/src/progression";
export {
  TECHNIQUES, XINFAS, TECHNIQUE_BY_ID, XINFA_BY_ID, FATE_TECHNIQUES, FATE_XINFAS,
  RANK_THRESHOLDS, sectRankFor, rankLevel, manualGate, manualSourceLabel,
  techniqueFalloff, effectivePower,
} from "../../server/src/manuals";
export type { Technique, Xinfa, ManualSource } from "../../server/src/manuals";
export type { ArtifactKind, EquipDef, LegacySnapshot, TopEnemy };

export interface Fate {
  gender: string;
  startAge: number;
  /** Hidden (null) until the fate is locked and birth revealed. */
  birthplace: string | null;
  sectId: string | null;
  locked?: boolean;
  root: { name: string; elements: string[] };
  physique: { name: string };
  attrs: { gen: number; wu: number; yun: number; xin: number };
  rerolls: number;
}

export interface EquipInstance {
  id: string;
  /** Fixed catalog id (forge/drop/market pieces); absent on legacy pieces. */
  defId?: string;
  name: string;
  slot: "weapon" | "armor" | "accessory" | "artifact";
  grade: string;
  /** 境界需求：同境界或以下正常穿戴，跨境界強穿只發揮部分威力且有反噬風險。 */
  realmReq: number;
  rarity: string;
  atk: number;
  hp: number;
  cultMul: number;
  desc: string;
  /** 法寶類別：normal=普通攻擊類，skill=技能傷害類（舊存檔缺省時依名稱推定）。 */
  kind?: "normal" | "skill";
  iconVariant?: number;
  source?: string;
}

/** 法寶分兩類：普攻類強化普通攻擊（穩定、回靈力），技能類強化技能傷害（爆發、耗靈力）。 */
export function artifactKindOf(eq: EquipInstance): ArtifactKind | null {
  return artifactKindOfShared(eq);
}
export function artifactKindLabel(eq: EquipInstance): string {
  const k = artifactKindOf(eq);
  return k === "normal" ? "普通攻擊類" : k === "skill" ? "技能傷害類" : "";
}
/** 法寶類別加成：凡器 +18%、靈器 +32%、寶器 +50%、仙器 +65%（只加成對應那一類傷害）。 */
export function artifactBonusMul(eq: Pick<EquipInstance, "grade">): number {
  return artifactBonusMulShared(eq.grade);
}
export function equipRealmLabel(eq: EquipInstance): string {
  return `${REALMS[equipRealmReq(eq)]?.name ?? "練氣"}期`;
}
export function makeEquipFromDef(def: EquipDef, source?: string): EquipInstance {
  return {
    id: uid(),
    defId: def.id,
    name: def.name,
    slot: def.slot,
    grade: def.grade,
    realmReq: def.realmReq,
    rarity: def.rarity,
    atk: def.atk,
    hp: def.hp,
    cultMul: def.cultMul,
    desc: def.desc,
    ...(def.kind ? { kind: def.kind } : {}),
    iconVariant: def.iconVariant,
    source: source ?? def.source,
  };
}

export interface SaveState {
  version: number;
  name: string;
  gender: string;
  life: number;
  age: number;
  ageSec: number;
  realmIdx: number;
  layer: number;
  cultivation: number;
  hp: number;
  mp: number;
  root: { name: string; elements: string[] };
  physique: { name: string };
  attrs: { gen: number; wu: number; yun: number; xin: number };
  birthplace: string;
  sectId: string | null;
  sectName: string;
  sectRank: string;
  stones: number;
  contribution: number;
  heartDemon: number;
  karma: number;
  items: Record<string, number>;
  equipment: EquipInstance[];
  equipped: Record<string, string | null>;
  techniques: string[];
  xinfa: string | null;
  /** Every xinfa learned this life; switching among them is free. */
  learnedXinfas?: string[];
  skills: (string | null)[];
  explored: string[];
  intelStale: string[];
  reputation: number;
  sectDisciples: number;
  sectLevel: number;
  /** The sect's own facilities. Established sect: its original
   *  facilities (fixed per sect); access follows disciple rank, a
   *  disciple never pays stones to open one. Founded sect: what the
   *  master has built. null/undefined = legacy founder or sectless. */
  sectFacilities?: string[] | null;
  shopStock: Record<string, number>;
  /** Last life/exploration event ids, used to down-weight repeats. */
  recentEvents: string[];
  /** 0 = no spirit pet; 1..3 = bond level from event causality. */
  petBond: number;
  daoCompanion: boolean;
  techniqueFragment: boolean;
  triggeredEvents: string[];
  log: string[];
  cooldowns: Record<string, number>;
  secretUntil: number;
  breakBuff: number;
  tribBuff: number;
  dead: boolean;
  deathCause: string;
  power: number;
  stats: { kills: number; breakthroughs: number; explorations: number; events: number };
  settings: { animations: boolean; expandText: boolean };
  /** 前世積累（伺服器於出生時寫入）：修煉/機緣加成有上限。 */
  legacy: LegacySnapshot;
  /** 魂魄快照（伺服器於出生時寫入）。 */
  soul: { integrity: number; cycle: number; cycleLife: number };
  /** 本世洗髓丹／機緣改善資質紀錄（伺服器結算寫入，前端不可改）。 */
  aptitude: AptitudeRecord;
  playerName?: string;
  /** 圖鑑 collection (events met / arts learned / gear & items owned).
   *  Mirrored from the player-level server record; survives every
   *  life. Optional only for pre-codex saves. */
  codex?: CodexRecord;
  /** 負面後遺（經脈暗傷/丹毒/寒毒）: cultivation penalty until healed
   *  by time, pills, sect healing or rest events. */
  affliction?: Affliction | null;
  /** 自建宗門核心弟子名冊（前 12 名有名弟子：資質/性格/忠誠/成長）。 */
  ownDisciples?: OwnDisciple[];
  /** Server-preserved validation metadata; client carries it untouched. */
  _srv?: Record<string, unknown>;
}

export const REALMS = [
  { name: "練氣", lifespan: 120 },
  { name: "築基", lifespan: 220 },
  { name: "金丹", lifespan: 450 },
  { name: "元嬰", lifespan: 900 },
  { name: "化神", lifespan: 1800 },
  { name: "煉虛", lifespan: 3600 },
  { name: "合體", lifespan: 7200 },
  { name: "大乘", lifespan: 15000 },
  { name: "渡劫", lifespan: 30000 },
  { name: "真仙", lifespan: 999999 },
];
export const LAYER_NAMES = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];

export function realmLabel(s: Pick<SaveState, "realmIdx" | "layer">): string {
  const r = REALMS[s.realmIdx] ?? REALMS[0]!;
  return s.realmIdx >= 9 ? "真仙" : `${r.name}${LAYER_NAMES[s.layer - 1] ?? "一"}層`;
}

export const ROOTS: Record<string, { cult: number; desc: string; color: string }> = {
  "雜靈根": { cult: 0.7, desc: "五行俱全卻駁雜不純，修煉事倍功半，勝在什麼功法都能學。", color: "#9db4a8" },
  "四靈根": { cult: 0.85, desc: "四行相生，資質平平，勤能補拙。", color: "#a8c3a0" },
  "三靈根": { cult: 1.0, desc: "中人之姿，宗門招收弟子的門檻所在。", color: "#7fd4a8" },
  "雙靈根": { cult: 1.35, desc: "雙行相輔，修煉速度明顯勝過常人。", color: "#34d399" },
  "天靈根": { cult: 1.9, desc: "單一屬性純粹至極，百年難遇的天才，結丹無瓶頸。", color: "#d4af37" },
  "變異靈根": { cult: 2.2, desc: "雷、冰、風、暗等異屬靈根，威力驚人，功法難尋。", color: "#a78bfa" },
  "混沌靈根": { cult: 3.0, desc: "傳說中開天闢地之資，萬法皆通，千年一現。", color: "#f472b6" },
};

export const PHYSIQUES: Record<string, { cult: number; atk: number; hp: number; luck: number; desc: string }> = {
  "凡體": { cult: 1, atk: 1, hp: 1, luck: 1, desc: "肉體凡胎，與芸芸眾生無異。" },
  "靈秀之體": { cult: 1.18, atk: 1, hp: 1, luck: 1.1, desc: "鍾靈毓秀，吐納靈氣格外順暢。" },
  "劍骨之體": { cult: 1.05, atk: 1.35, hp: 1, luck: 1, desc: "骨骼天生劍意，攻伐凌厲。" },
  "玄龜之體": { cult: 0.95, atk: 1, hp: 1.6, luck: 1, desc: "氣血如淵，壽元與防禦遠超同儕。" },
  "通靈之體": { cult: 1.08, atk: 1, hp: 1, luck: 1.6, desc: "與天地靈物親和，機緣不斷。" },
  "純陽之體": { cult: 1.25, atk: 1.2, hp: 1.15, luck: 1, desc: "陽氣鼎盛，邪祟難侵，心魔難生。" },
  "先天道體": { cult: 1.55, atk: 1.1, hp: 1.1, luck: 1.25, desc: "生而近道，感悟天地如呼吸般自然。" },
  "荒古聖體": { cult: 1.3, atk: 1.6, hp: 1.8, luck: 1.1, desc: "荒古血脈，肉身成聖，同階無敵。" },
  "混沌體": { cult: 2.0, atk: 1.4, hp: 1.4, luck: 1.4, desc: "混沌初開之體，萬法不侵，逆天而行。" },
};

export interface Birthplace {
  id: string;
  name: string;
  cult: number;
  luck: number;
  /** Heart-demon drift per year of age (positive = demons grow). */
  demonPerYear: number;
  /** Flat breakthrough chance modifier from temperament. */
  breakMod: number;
  /** How much heart-demon hurts breakthrough odds (royal pride = harder demon trials). */
  demonBreakMul: number;
  /** Share of exploration stones tithed to the sect. */
  exploreTax: number;
  /** Exploration cooldown multiplier (sect rules = less freedom). */
  exploreCdMul: number;
  desc: string;
}
// Every birth has clear strengths AND costs that check each other:
// resources / speed / starting items / luck / heart-demon / restrictions.
export const BIRTHPLACES: Record<string, Birthplace> = {
  sect: {
    id: "sect", name: "宗門弟子", cult: 1.1, luck: 0.9, demonPerYear: 0.5, breakMod: 0, demonBreakMul: 1, exploreTax: 0.15, exploreCdMul: 1.5,
    desc: "優：修煉+10%（另有宗門加成），初始靈玉30、聚氣丹3、下品飛劍與基礎功法，宗門原有設施依宗門而異、內外門皆可直接使用。劣：要做宗門任務換貢獻、受門規約束，歷練收益上繳一成半、調息更久，離宗貢獻全數扣除，自由度最低。",
  },
  rogue: {
    id: "rogue", name: "江湖散修", cult: 0.9, luck: 1.4, demonPerYear: -0.5, breakMod: 2, demonBreakMul: 0.7, exploreTax: 0, exploreCdMul: 0.8,
    desc: "優：機遇+40%、心魔影響-30%，自由度最高，初始靈玉10、乾糧3與一張破舊地圖（已標出炎火荒原）。劣：修煉-10%、資源少起步慢，無設施靠山，功法丹藥都要自己想辦法，坊市價格也貴。",
  },
  royal: {
    id: "royal", name: "帝國皇族", cult: 1.15, luck: 0.7, demonPerYear: 1.5, breakMod: -3, demonBreakMul: 1.3, exploreTax: 0, exploreCdMul: 1,
    desc: "優：修煉+15%，初始靈玉100、聚氣丹5、中品法寶，坊市購物八折、皇室功法七折，俸祿不缺。劣：心高氣傲、宮廷傾軋，心魔累積+50%、心魔關+30%，隱世機遇-30%。",
  },
  family: {
    id: "family", name: "修仙世家", cult: 1.08, luck: 1.0, demonPerYear: 1, breakMod: -2, demonBreakMul: 1.15, exploreTax: 0.05, exploreCdMul: 1.1,
    desc: "優：修煉+8%，初始靈玉50、家傳寶劍與功法傍身，起點勝過常人。劣：家族期望如山，心魔累積較快、心魔關+15%，行事也要顧及家族顏面，歷練收益上繳半成。",
  },
  village: {
    id: "village", name: "山村獵戶", cult: 0.9, luck: 1.3, demonPerYear: -1, breakMod: 3, demonBreakMul: 0.7, exploreTax: 0, exploreCdMul: 0.9,
    desc: "優：機遇+30%、心性純樸堅韌（心性+15），心魔難生、突破更穩，初始靈玉10、乾糧與獵弓。劣：修煉-10%、起點最低、資源匱乏，一切從零開始。",
  },
};

export interface Sect {
  id: string;
  name: string;
  style: string;
  desc: string;
  cult: number;
  /** Original facilities this sect has (different per sect, never
   *  all of them for established sects; market/secret handled apart). */
  facilities: string[];
  secretName: string | null;
  secretDesc: string;
  /** Sect identity: a playstyle with a real cost, not a power tier. */
  trait: string;
  traitDesc: string;
  tradeoff: string;
  /** Facility open to outer disciples as the sect specialty ("" if none). */
  specialty: string;
  /** Share of exploration stones tithed to the sect. */
  tax: number;
  disciples: { name: string; realm: string; note: string }[];
}
export const SECTS: Record<string, Sect> = {
  qingyun: {
    id: "qingyun", name: "青雲宗", style: "劍修",
    desc: "以劍入道的名門正派，青雲山巔劍氣沖霄。", cult: 1.05,
    facilities: ["library", "smithy", "arena", "disciples", "tasks"],
    secretName: "青雲劍塚", secretDesc: "歷代劍修埋劍之地，劍意濃郁，入內修煉速度大增，偶有古劍認主。",
    trait: "試劍台・青雲劍意", traitDesc: "演武場苦練冷卻 3 分鐘、氣血損耗減半；內門／核心限定劍訣攻擊見長。", tradeoff: "重攻輕守：沒有丹房與藥園，丹藥全靠坊市買；限定心法不加氣血，歷練上繳一成半。", specialty: "arena", tax: 0.15,
    disciples: [
      { name: "沈青崖", realm: "金丹三層", note: "大師兄，劍道天才，性情冷峻。" },
      { name: "陸小漁", realm: "築基七層", note: "活潑好動，最愛下山歷練。" },
      { name: "顧長風", realm: "築基二層", note: "與你同期入門，勤奮刻苦。" },
    ],
  },
  danxia: {
    id: "danxia", name: "丹霞谷", style: "丹道",
    desc: "丹道聖地，藥香十里，谷中靈草遍地。", cult: 1.0,
    facilities: ["library", "alchemy", "garden", "disciples", "tasks"],
    secretName: "藥谷洞天", secretDesc: "上古藥園所化的洞天福地，靈草生長極快，入內可採珍稀藥材。",
    trait: "藥園丹房・丹霞藥香", traitDesc: "丹房煉丹成功率 +8%（含洗髓丹）；藥園 6 分鐘一茬且產珍稀靈草。", tradeoff: "沒有鐵匠鋪與演武場：鍛造、苦練無門，戰力成長靠丹藥。", specialty: "alchemy", tax: 0.15,
    disciples: [
      { name: "蘇晚晴", realm: "金丹一層", note: "丹道奇才，一手煉丹術出神入化。" },
      { name: "白小藥", realm: "築基五層", note: "藥園管事，認得天下靈草。" },
      { name: "程半夏", realm: "練氣九層", note: "與你同期，整日泡在丹房。" },
    ],
  },
  xuantian: {
    id: "xuantian", name: "玄天門", style: "道法",
    desc: "傳承萬年的道門魁首，功法包羅萬象。", cult: 1.08,
    facilities: ["library", "alchemy", "smithy", "disciples", "tasks"],
    secretName: "玄天秘境", secretDesc: "門中秘境，靈氣濃度是外界數倍，弟子輪流入內閉關。",
    trait: "護山大陣・道藏萬卷", traitDesc: "道藏最豐、修煉最快，藏經閣功法心法再九折，護山大陣護持山門。", tradeoff: "門規最嚴：歷練上繳二成；沒有演武場與藥園，丹藥與苦練靠坊市與歷練。", specialty: "library", tax: 0.2,
    disciples: [
      { name: "玄機子", realm: "元嬰二層", note: "掌門親傳，深不可測。" },
      { name: "葉知秋", realm: "金丹五層", note: "道法精深，待人和善。" },
      { name: "林小滿", realm: "築基三層", note: "與你同期入門，悟性極佳。" },
    ],
  },
  wanshou: {
    id: "wanshou", name: "萬獸山", style: "御獸鍛體",
    desc: "與妖獸為伴的豪邁宗門，鍛體煉器聞名。", cult: 0.98,
    facilities: ["library", "smithy", "arena", "disciples", "tasks"],
    secretName: "萬獸窟", secretDesc: "妖獸巢穴改建的試煉之地，入內與妖獸搏殺，收穫素材豐富。",
    trait: "靈獸園・鍛體煉器", traitDesc: "鐵匠鋪鍛造成功率 +8%；限定心法氣血厚重，歷練只上繳一成。", tradeoff: "沒有丹房與藥園：丹藥全靠坊市買，修煉也較慢。", specialty: "smithy", tax: 0.1,
    disciples: [
      { name: "熊大山", realm: "金丹二層", note: "力大無窮，坐騎是一頭裂地熊。" },
      { name: "花小蠻", realm: "築基八層", note: "御獸天才，百獸親近。" },
      { name: "石頭", realm: "練氣八層", note: "與你同期，皮糙肉厚。" },
    ],
  },
  tianji: {
    id: "tianji", name: "天機閣", style: "卜算情報",
    desc: "知天下事的天機閣，情報與功法收藏天下第一。", cult: 1.02,
    facilities: ["library", "alchemy", "disciples", "tasks"],
    secretName: "天機棋局", secretDesc: "以天地為棋盤的玄妙空間，入內參悟，悟性大漲。",
    trait: "天機棋局・情報通天", traitDesc: "地區情報七折、範圍最廣，藏經閣收藏天下第一。", tradeoff: "沒有鐵匠鋪、藥園、演武場：設施最少，靠情報避險而非硬拚。", specialty: "library", tax: 0.15,
    disciples: [
      { name: "諸葛明", realm: "金丹四層", note: "閣主之徒，算無遺策。" },
      { name: "柳如煙", realm: "築基六層", note: "情報網遍布天下。" },
      { name: "阿算", realm: "練氣七層", note: "與你同期，整日抱著算盤。" },
    ],
  },

  alliance: {
    id: "alliance", name: "散修聯盟", style: "江湖互助",
    desc: "散修自發結成的聯盟，門檻低、來去自由，設施不如大宗門齊全，勝在無人管束。", cult: 1.0,
    facilities: ["library", "market", "disciples", "tasks"],
    secretName: null, secretDesc: "",
    trait: "江湖互助・來去自由", traitDesc: "坊市不加價，歷練只上繳半成，入盟門檻最低。", tradeoff: "只有藏經閣、弟子堂、任務堂，沒有秘境與專長功法。", specialty: "tasks", tax: 0.05,
    disciples: [
      { name: "老江湖", realm: "築基九層", note: "聯盟執事，消息靈通。" },
      { name: "小辣椒", realm: "練氣八層", note: "熱心腸，愛打抱不平。" },
    ],
  },
  founded: {
    id: "founded", name: "自建宗門", style: "開宗立派",
    desc: "你親手創立的宗門，設施與弟子皆由你經營。", cult: 1.05,
    facilities: ["library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret"],
    secretName: "宗門秘境", secretDesc: "你開闢的修煉秘境，入內修煉速度大增。",
    trait: "開宗立派・自家山門", traitDesc: "設施與弟子皆由你經營：收供奉、升級山門、開收徒大典。", tradeoff: "沒有祖產：初期只有任務堂、弟子堂，其餘設施由宗主花靈石興建。", specialty: "", tax: 0,
    disciples: [],
  },
};


export const FACILITIES: Record<string, { name: string; desc: string }> = {
  library: { name: "藏經閣", desc: "收藏功法與心法，可學習、購買，亦販售各地情報。" },
  alchemy: { name: "丹房", desc: "以靈草與妖獸素材自行搭配煉丹。" },
  smithy: { name: "鐵匠鋪", desc: "以礦石與妖獸素材鍛造武器、防具與法寶。" },
  garden: { name: "藥園", desc: "種植靈草，定期收穫。" },
  arena: { name: "演武場", desc: "與同門切磋、苦練招式，精進修為。" },
  disciples: { name: "弟子堂", desc: "與同門論道交流，互通有無。" },
  tasks: { name: "任務堂", desc: "接取宗門任務，換取貢獻與靈石；亦可打探情報。" },
  secret: { name: "宗門秘境", desc: "宗門獨有的特殊修煉空間。" },
  market: { name: "坊市", desc: "散修聚集的交易之所，買賣丹藥素材、打探情報。" },
  palace: { name: "皇宮內廷", desc: "皇族專屬：領取俸祿、學習皇室功法、調用內庫。" },
};

/** Stone cost for a founding sect master to BUILD a facility
 *  (mirrors the server). Established sects own their original
 *  facilities; disciples never pay to open them. */
export const FACILITY_UNLOCK_COST: Record<string, number> = {
  library: 3000,
  alchemy: 2400,
  smithy: 2400,
  garden: 1200,
  arena: 1800,
  disciples: 1200,
  tasks: 1800,
  secret: 4500,
};

/** The lockable facilities a sect can have, in display order. */
export function sectFacilityPool(sect: Sect): string[] {
  const pool = sect.facilities.filter((f) => f !== "market");
  if (sect.secretName && !pool.includes("secret")) pool.push("secret");
  return pool;
}

/** Legacy rank tiers: facilities no longer gate on disciple rank —
 *  if the sect has it, every disciple uses it directly. */
export const FACILITY_RANK_TIER: Record<string, number> = {
  library: 0, garden: 0, arena: 0, disciples: 0, tasks: 0,
  alchemy: 1, smithy: 1, secret: 2,
};
export function facilityTierFor(_sect: Sect, _facility: string): number {
  return 0;
}
export function facilityRankLabel(tier: number): string {
  return tier >= 2 ? "核心弟子" : tier >= 1 ? "內門弟子" : "外門弟子";
}

/** Facilities are the sect's own: usable directly when this sect
 *  originally has it, outer and inner disciples alike (no rank
 *  gate, no stone payment). Founded sect: what the master built;
 *  legacy founders (null list) keep everything. */
export function isFacilityUnlocked(s: SaveState, facility: string): boolean {
  if (facility === "market" || facility === "palace") return true;
  const sect = s.sectId ? SECTS[s.sectId] : undefined;
  if (!sect) return false;
  if (!sectFacilityPool(sect).includes(facility)) return false;
  if (sect.id === "founded") {
    if (!Array.isArray(s.sectFacilities)) return true;
    return s.sectFacilities.includes(facility);
  }
  return true;
}

export interface ItemDef {
  id: string;
  name: string;
  kind: "herb" | "pill" | "material" | "loot";
  price: number; // sell price in stones
  desc: string;
  use?: { hp?: number; mp?: number; cultivation?: number; heartDemon?: number; breakBuff?: number; tribBuff?: number };
  /** 洗髓丹：服用走伺服器結算（二次確認攤開成功率/上限/風險），不可在戰鬥中服用。 */
  aptitudePill?: boolean;
}
export const ITEMS: Record<string, ItemDef> = {
  herb_lingcao: { id: "herb_lingcao", name: "靈草", kind: "herb", price: 6, desc: "蘊含微薄靈氣的常見靈草，煉丹基礎材料。" },
  herb_zhuguo: { id: "herb_zhuguo", name: "朱果", kind: "herb", price: 25, desc: "赤紅如火的靈果，直接服用亦可增進修為。", use: { cultivation: 60 } },
  herb_xuelian: { id: "herb_xuelian", name: "雪蓮", kind: "herb", price: 160, desc: "生於雪峰之巔，煉製高階丹藥的主藥。" },
  herb_huolingzhi: { id: "herb_huolingzhi", name: "火靈芝", kind: "herb", price: 140, desc: "火屬性靈芝，藥性猛烈。" },
  herb_longxian: { id: "herb_longxian", name: "龍涎草", kind: "herb", price: 400, desc: "傳說沾染龍涎而生的奇草，價值連城。" },
  pill_juqi: { id: "pill_juqi", name: "聚氣丹", kind: "pill", price: 30, desc: "服用後修為大漲。", use: { cultivation: 150 } },
  pill_huichun: { id: "pill_huichun", name: "回春丹", kind: "pill", price: 35, desc: "氣血全復；負傷休養中服用可提前再衝關。", use: { hp: 999999 } },
  pill_ningshen: { id: "pill_ningshen", name: "凝神丹", kind: "pill", price: 60, desc: "凝神靜氣，心魔-15。", use: { heartDemon: -15 } },
  pill_pojing: { id: "pill_pojing", name: "破境丹", kind: "pill", price: 320, desc: "下一次突破成功率 +15%。", use: { breakBuff: 15 } },
  pill_hujie: { id: "pill_hujie", name: "護劫丹", kind: "pill", price: 550, desc: "下一次渡天劫成功率 +20%。", use: { tribBuff: 20 } },
  pill_jiuzhuan: { id: "pill_jiuzhuan", name: "九轉金丹", kind: "pill", price: 4000, desc: "傳說中的仙丹，修為暴漲。", use: { cultivation: 20000 } },
  pill_xisui: { id: "pill_xisui", name: "洗髓丹", kind: "pill", price: 800, desc: "珍稀丹藥，價格昂貴。服用前攤開成功率與風險：成功靈根升一階（最高雙靈根）或體質改善／凡體覺醒（最高純陽之體），一生成功次數有限，洗不到天靈根、先天道體以上；失敗重傷、心魔大增、修為折損，極低機率身死。", aptitudePill: true },
  mat_yaodan: { id: "mat_yaodan", name: "妖丹", kind: "material", price: 40, desc: "妖獸內丹，煉丹鍛造皆可用。" },
  mat_shougu: { id: "mat_shougu", name: "獸骨", kind: "material", price: 12, desc: "堅硬的妖獸骨骼，鍛造材料。" },
  mat_xuantie: { id: "mat_xuantie", name: "玄鐵", kind: "material", price: 45, desc: "沉重堅硬的礦石，鍛造兵器的上佳材料。" },
  mat_hanyu: { id: "mat_hanyu", name: "寒玉", kind: "material", price: 220, desc: "觸手冰涼的靈玉，煉器材料。" },
  mat_longlin: { id: "mat_longlin", name: "龍鱗", kind: "material", price: 900, desc: "蛟龍之鱗，刀槍不入。" },
  loot_pimao: { id: "loot_pimao", name: "妖獸皮毛", kind: "loot", price: 18, desc: "完整的妖獸皮毛，可賣給坊市。" },
  loot_lingkuang: { id: "loot_lingkuang", name: "靈礦碎片", kind: "loot", price: 35, desc: "蘊含靈氣的礦石碎片。" },
  loot_gudong: { id: "loot_gudong", name: "古修遺物", kind: "loot", price: 450, desc: "古修士遺留的器物，收藏家願出高價。" },
  food_ganliang: { id: "food_ganliang", name: "乾糧", kind: "pill", price: 3, desc: "行走江湖的乾糧，服用恢復少許氣血。", use: { hp: 40 } },
  item_pingan_jie: { id: "item_pingan_jie", name: "平安結", kind: "loot", price: 20, desc: "歲末平安夜限定紀念：紅繩編成的平安結，活動結束後仍保留，留作回憶。" },
  item_pingan_guo: { id: "item_pingan_guo", name: "平安靈果", kind: "pill", price: 30, desc: "歲末平安夜限定：平安果樹結的靈果，服用心魔-10，活動結束後仍保留。", use: { heartDemon: -10 } },
};

export interface Recipe {
  id: string;
  name: string;
  facility: "alchemy" | "smithy";
  inputs: Record<string, number>;
  outputItem?: string;
  /** Fixed forge product: a catalog definition, never random. */
  outputEquip?: EquipDef;
  desc: string;
}
export const RECIPES: Recipe[] = [
  { id: "r_juqi", name: "煉製聚氣丹", facility: "alchemy", inputs: { herb_lingcao: 3 }, outputItem: "pill_juqi", desc: "靈草×3 → 聚氣丹" },
  { id: "r_huichun", name: "煉製回春丹", facility: "alchemy", inputs: { herb_lingcao: 2, herb_zhuguo: 1 }, outputItem: "pill_huichun", desc: "靈草×2＋朱果×1 → 回春丹" },
  { id: "r_ningshen", name: "煉製凝神丹", facility: "alchemy", inputs: { herb_xuelian: 1, herb_lingcao: 2 }, outputItem: "pill_ningshen", desc: "雪蓮×1＋靈草×2 → 凝神丹" },
  { id: "r_pojing", name: "煉製破境丹", facility: "alchemy", inputs: { herb_huolingzhi: 1, mat_yaodan: 1 }, outputItem: "pill_pojing", desc: "火靈芝×1＋妖丹×1 → 破境丹" },
  { id: "r_hujie", name: "煉製護劫丹", facility: "alchemy", inputs: { herb_longxian: 1, herb_xuelian: 1 }, outputItem: "pill_hujie", desc: "龍涎草×1＋雪蓮×1 → 護劫丹" },
  { id: "r_jiuzhuan", name: "煉製九轉金丹", facility: "alchemy", inputs: { herb_longxian: 2, mat_yaodan: 3, herb_huolingzhi: 1 }, outputItem: "pill_jiuzhuan", desc: "龍涎草×2＋妖丹×3＋火靈芝×1 → 九轉金丹" },
  { id: "r_xisui", name: "煉製洗髓丹", facility: "alchemy", inputs: { ...XISUI_RECIPE }, outputItem: "pill_xisui", desc: "龍涎草×1＋雪蓮×1＋火靈芝×1＋妖丹×2 → 洗髓丹（珍稀，成功率較低，伺服器結算）" },
  // 鐵匠鋪固定基礎裝備：成品名稱、境界、數值、類別全固定，不隨機。
  ...FORGE_DEFS.map((d) => ({
    id: `forge_${d.id}`,
    name: `鍛造${d.name}`,
    facility: "smithy" as const,
    inputs: d.forge!.inputs,
    outputEquip: d,
    desc: `${Object.entries(d.forge!.inputs).map(([id, n]) => `${ITEMS[id]?.name ?? id}×${n}`).join("＋")} → ${d.name}（${REALMS[d.realmReq]?.name}期・${d.grade}）`,
  })),
];

export interface MapLocation {
  id: string;
  name: string;
  x: number; // % on map image
  y: number;
  danger: number; // 1..8
  /** 適合境界（realmIdx）：收益與敵人強度看區域，不隨玩家境界放大。 */
  tier: number;
  known: boolean;
  intelPrice: number;
  desc: string;
  enemies: string[];
  loot: string[];
}
export const LOCATIONS: MapLocation[] = [
  { id: "qingming", name: "青冥山脈", x: 30, y: 42, danger: 1, tier: 0, known: true, intelPrice: 0, desc: "靈氣充沛的連綿山脈，低階妖獸出沒，適合新手歷練。", enemies: ["青冥狼", "鐵背熊", "毒尾蠍", "山魈"], loot: ["herb_lingcao", "mat_shougu", "loot_pimao"] },
  { id: "bibo", name: "碧波澤國", x: 71, y: 39, danger: 2, tier: 1, known: true, intelPrice: 0, desc: "湖泊沼澤交錯，水系靈草豐富，亦有水妖潛伏。", enemies: ["碧水蟒", "沼澤巨鱷", "水魅", "鐵甲龜"], loot: ["herb_lingcao", "herb_zhuguo", "mat_yaodan"] },
  { id: "tianjing", name: "帝都天京", x: 59, y: 63, danger: 1, tier: 0, known: true, intelPrice: 0, desc: "帝國都城，繁華熱鬧，坊市雲集，偶有機緣與紛爭。", enemies: ["地痞修士", "江湖惡霸", "黑衣刺客"], loot: ["loot_lingkuang", "herb_zhuguo"] },
  { id: "wanshoulin", name: "萬獸林", x: 78, y: 26, danger: 3, tier: 1, known: true, intelPrice: 0, desc: "古木參天的原始森林，妖獸成群，素材豐富。", enemies: ["裂地熊", "疾風豹", "人面蜘蛛", "獨角犀"], loot: ["mat_shougu", "mat_yaodan", "loot_pimao", "herb_huolingzhi"] },
  { id: "yanhuo", name: "炎火荒原", x: 16, y: 68, danger: 4, tier: 2, known: false, intelPrice: 150, desc: "黃沙漫天的荒原，火靈芝與玄鐵礦脈藏於其中，酷熱難當。", enemies: ["沙漠巨蠍", "炎火蜥", "沙暴獸", "火鴉群"], loot: ["herb_huolingzhi", "mat_xuantie", "loot_lingkuang"] },
  { id: "heifeng", name: "黑風嶺", x: 44, y: 30, danger: 4, tier: 2, known: false, intelPrice: 200, desc: "黑風常年不散的險嶺，邪修與強大妖獸盤踞。", enemies: ["黑風寨主", "噬魂鴉", "血煞教徒", "黑熊精"], loot: ["mat_yaodan", "loot_gudong", "mat_hanyu"] },
  { id: "xueyu", name: "雪域天山", x: 20, y: 14, danger: 5, tier: 3, known: false, intelPrice: 350, desc: "終年積雪的天山，雪蓮與寒玉的產地，寒風如刀。", enemies: ["雪域冰狼", "寒冰巨猿", "雪魅", "冰晶鳳"], loot: ["herb_xuelian", "mat_hanyu", "mat_yaodan"] },
  { id: "yunmeng", name: "雲夢大澤", x: 52, y: 66, danger: 5, tier: 3, known: false, intelPrice: 400, desc: "雲霧繚繞的大澤深處，傳說有龍涎草與蛟龍出沒。", enemies: ["雲夢蛟", "霧隱蛇", "澤國水君", "千年龜"], loot: ["herb_longxian", "mat_longlin", "herb_zhuguo"] },
  { id: "youming", name: "幽冥古戰場", x: 84, y: 78, danger: 6, tier: 4, known: false, intelPrice: 600, desc: "上古大戰遺址，煞氣沖天，古修遺物與亡魂遍地。", enemies: ["亡魂將軍", "血煞魔", "古戰傀儡", "幽冥鬼王"], loot: ["loot_gudong", "mat_hanyu", "mat_yaodan"] },
  { id: "longyuan", name: "龍淵海眼", x: 36, y: 90, danger: 8, tier: 6, known: false, intelPrice: 1200, desc: "深海之眼，龍族禁地，非大能者入之必死，亦藏無上機緣。", enemies: ["深海蛟龍", "龍淵守衛", "海眼巨獸", "真龍殘魂"], loot: ["mat_longlin", "herb_longxian", "loot_gudong"] },
];

// ---- 區域收益：靈石看地圖區域，不隨玩家境界增加 ----
// 每區有適合境界（tier）。低階區靈石少、高階區多；境界遠高於區域時
// 低階資源對你已不值錢，收益衰減，逼玩家依境界換區域。境界低於區域
// 收益照給，但敵人強度也是區域的絕對值，越級有真風險。
const REGION_STONE_BASE = [22, 55, 135, 330, 800, 2000, 5000, 12000];
export function regionStoneBase(tier: number): number {
  return REGION_STONE_BASE[Math.max(0, Math.min(REGION_STONE_BASE.length - 1, tier))] ?? 22;
}
export function overLevelFactor(realmIdx: number, tier: number): number {
  const diff = realmIdx - tier;
  if (diff <= 1) return 1;
  return Math.max(0.1, Math.pow(0.5, diff - 1));
}
/** 一次尋得靈石的期望量級（顯示用）。 */
export function regionStoneYield(loc: MapLocation, realmIdx: number): number {
  return Math.round(regionStoneBase(loc.tier) * (0.85 + loc.danger * 0.06) * overLevelFactor(realmIdx, loc.tier));
}
export function regionSuitability(loc: MapLocation, realmIdx: number): { label: string; tone: "good" | "warn" | "danger" | "dim" } {
  const diff = realmIdx - loc.tier;
  if (diff <= -2) return { label: `遠超目前境界，妖獸約${REALMS[loc.tier]?.name}期實力，九死一生`, tone: "danger" };
  if (diff === -1) return { label: `高你一個大境界，妖獸氣血傷害明顯更高，宜繞道或備足丹藥`, tone: "warn" };
  if (diff <= 1) return { label: `適合目前境界，收益與危險相稱`, tone: "good" };
  return { label: `境界已遠高於此區，靈石收益衰減至約 ${Math.round(overLevelFactor(realmIdx, loc.tier) * 100)}%，宜換高階區域`, tone: "dim" };
}

// ---- 更新公告（主畫面，精簡條列，只留最近幾次） ----
export const UPDATE_NOTES: { date: string; title: string; items: string[] }[] = [
  {
    date: "12/24", title: "資訊合併・方格精簡",
    items: [
      "修煉頁「目前數值」與「自身資訊」合併成一個「自身資訊」：攻擊力、戰力、氣血靈力、普攻/技能傷害、暴擊、修煉速度、機緣、突破成功率、年齡壽元、靈根體質、出生宗門心法、心魔業障聲望、魂魄前世每項只寫一次，不再兩處重疊",
      "功法、心法、裝備/法寶、丹藥/物品、煉丹、鍛造、坊市、圖鑑與技能配置的方格預覽統一只顯示圖片、名稱與價格或持有/已學狀態（數量、庫存用角標），固定高度不拆詞不重疊；來源、需求、威力、效果等詳細點開才看、只寫一次，購買/學習/配置都在詳細內二次確認，伺服器判定不變",
      "宗門原有設施改為內外門弟子皆可直接使用，不分身分、不用等晉升（丹房、鐵匠鋪、秘境都一樣）；每宗原有設施仍不同、沒有一宗全有，沒有的不能出資增建，自建宗門仍由宗主花靈石興建。晉升內門/核心改為學本宗限定功法心法與鎮派絕學的資格",
      "藏經閣只列本宗可學：通用、宗門傳授、本宗限定；他宗限定與機緣秘籍直接不顯示、不占？？？格（圖鑑仍有紀錄，未遇？？？）。已學的機緣/他宗心法改在背包免費切換運轉",
      "因果事件鏈：救下散修日後來投拜師或報恩、人情欠與還、趁火打劫/忘恩負義日後仇家尋仇（迎戰/賠付/調停/逃避，同選項依境界屬性聲望心魔與機率分好壞，提示寫成功率）。選錯、重傷、突破失敗會留負面後遺（經脈暗傷/丹毒/寒毒，修煉-5%~15%），到期自癒，服回春丹/凝神丹、宗門療傷、靜養事件可提前恢復",
      "自建宗門核心弟子名冊：前 12 名弟子有名有姓，有資質（靈根）、性格、忠誠、境界與修煉進度；宗主可花 50 靈石輔導（10 分鐘一次）養成長與忠誠，性格資質影響效果。忠誠太低會心生去意、資質太好會被他宗挖角，都有挽留機會；忠心又資質好的名冊提升全宗修煉（上限 +3%）。弟子堂同門也顯示資質，師弟妹可輔導",
      "宗門頁上方說明收成一行預覽（宗名・身分・貢獻・聲望），按「展開」在框內捲動看完整說明（身分晉升、宗門特色代價、原有設施、聲望里程碑），重登預設收合，設施格直接露出來；各宗代價文字同步修正，與設施不分內外門直接使用的規則一致",
      "宗門聲望里程碑：聲望 20/50/100/200/400/800 得稱號（初露鋒芒到一代宗師），機緣、收徒大典來投、弟子供奉有被動加成，宗門頁看目前稱號與下一階還差多少。圖鑑里程碑：收集 30/75/140/220/320 件得稱號（初窺門徑到太虛博覽），修煉最高 +4%、機緣最高 +5%，圖鑑頂部看進度",
    ],
  },
  {
    date: "12/24", title: "宗門設施・各宗原有",
    items: [
      "宗門設施是宗門自己的，不再由弟子花靈石開啟、也不再隨機解鎖：每宗原有設施不同、沒有一宗全有（青雲無丹房／藥園、丹霞無鐵匠鋪／演武場、玄天無演武場／藥園、萬獸無丹房／藥園、天機無鐵匠鋪／藥園／演武場、聯盟無秘境），沒有的設施不會出現、也不能出資增建",
      "宗門有的設施內外門弟子皆可直接使用，不分身分、不用等晉升（丹房、鐵匠鋪、秘境都一樣）；晉升內門（貢獻 500）／核心（貢獻 1500）是學本宗限定功法心法與鎮派絕學的資格，不是設施門檻",
      "各宗獨特性是玩法取捨、不是強弱：青雲試劍台（演武場冷卻 3 分鐘、損血減半）、丹霞藥園丹房（煉丹 +8%、藥園 6 分鐘）、玄天道藏（藏經閣九折、修煉最快，但上繳二成）、萬獸靈獸園鍛器（鍛造 +8%、上繳一成）、天機情報（情報七折、範圍最廣）、散修聯盟（坊市不加價、上繳半成）；邀請信先寫明該宗特色、代價、原有設施，再決定拜不拜",
      "自建宗門不同：你是宗主，初期有任務堂與弟子堂，其餘設施由你花靈石興建。圖鑑「宗門」改為遇過（拜入／出生／開宗）才顯示特色與設施、未遇顯示？？？不劇透，離宗與轉世都保留",
    ],
  },
  {
    date: "12/24", title: "圖鑑大擴充・事件功法裝備收藏",
    items: [
      "圖鑑新增「事件」：日常、歷練、歲末限定、改資質機緣、機緣秘籍與頂尖敵人全部條列，遇到過的顯示類別與內容、沒遇到的只顯示？？？不劇透；點開可看每個選項的可能結果與影響試算（已選過的會標記，未選的一併揭露，隨機分支不保證相同）",
      "功法、心法、裝備（含法寶）與物品改方格圖鑑：取得／學過／持有過才顯示圖案、名稱與稀有框，沒取得的顯示？？？；點格看詳細（來源、需求、威力、消耗、冷卻，法寶看類別與實際加成）",
      "圖鑑紀錄由伺服器保存、跨世保留：轉世、魂飛魄散、直接新人生與重置存檔都不會清除已收集的事件、功法、心法、裝備與物品；各分類顯示收集進度（目前／總數）",
      "圖鑑篩選列固定在頂部：事件、功法、心法、裝備（含法寶）與物品都可篩已遇／未遇（未遇只顯示？？？），再疊加來源、稀有度、境界、部位與分類，附目前／總數；點格看詳細、返回回到原來位置。移除功法、裝備下方殘留的舊版重複條列與沒意義的說明文字，不再劇透未取得內容",
      "新增負面事件：日常 12 個（劫修攔路、假丹、夜半妖獸、假高人、走火入魔、樑上君子、構陷、靈氣亂流、舊債、邪物低語、仇家尋仇、瘴疫）與歷練 10 個（劫修埋伏、獸群圍獵、毒瘴、遺跡陷阱、奪寶惡修、流沙、怨靈、山崩、垂死妖獸、藏寶圖騙局）；同一選項依境界、屬性、聲望、心魔、出生與機率分出成敗，線索攤開風險與退路，逃避／賠付可保命，代價有上限（負傷、心魔、折修為失靈石），不無預警必死，低境界遇高敵先警告。歷練負面事件只在歷練出現、敵人走正式戰鬥（看境界戰力與逃避成功率），日常負面事件進日常佇列，全部自動進圖鑑（未遇？？？）",
    ],
  },
  {
    date: "12/24", title: "開宗四擇三・設施解鎖",
    items: [
      "開宗立派改四擇三：境界（提高為金丹期）／聲望 40／靈石儲備 2,000／弟子意願 3 人（聲望÷10＋擊殺÷8）任三項達成即可，沒有暗藏的第四必備；開宗耗費至多 1,500 靈石，儲備不足的部分由追隨者出資補足，不會被耗費卡住。條件面板顯示每項目前值、門檻、還差多少與已達成幾項，滿三項開宗按鈕亮起",
      "宗門設施改制（見最新公告）：設施是宗門原有的、依宗門不同，內外門弟子皆可直接使用、不花靈石開啟；只有自建宗門由宗主花靈石興建。坊市與皇宮不受影響",
      "歲數同步調整：遊戲內 30 秒一歲、遊戲外（離線／背景／主畫面）1 分鐘一歲，伺服器時間結算不看手機時鐘，切換不重複不遺漏，顯示整歲；離線老化停在壽元前 5 年、不會離線老死，途中年齡事件回來排隊呈現，壽元將盡有預警",
    ],
  },
  {
    date: "12/24", title: "功法心法大擴充・任務堂與弟子堂輪換",
    items: [
      "新增功法 20 式、心法 10 部：宗門傳授（入宗＋貢獻門檻、價格穩定）、五大宗門限定（內門傳授心法與招式、核心弟子鎮派絕學，離宗後已學保留）、機緣秘籍（深入歷練稀有奇遇，參悟有風險，血河刀法、太虛歸墟、血海魔功等）",
      "心法學會後記入已學清單，隨時免費切換運轉，不必重買；功法學會可配置四格技能，詳情攤開來源、需求、威力、消耗、冷卻與目前實際傷害",
      "低境界功法用到後期威力衰減：每高一個大境界威力約降 13%（下限 35%），前期招式後期能用但不如同境功法；持續傷害改吃功法威力，敵方傷害維持同境打得過但有威脅",
      "宗門分頁顯示晉升進度：貢獻 500 內門、1500 核心，任何貢獻增加後自動檢查，晉升跳提示並寫入日誌",
      "任務堂改每 15 分鐘輪換隨機任務：上繳素材／丹藥、懸賞討伐、輔導弟子、巡山護陣，伺服器刷新不重骰、倒數與獎勵需求攤開，上繳二次確認、討伐先接取鎖定、過期清除，獎勵伺服器結算防重領",
      "弟子堂每 30 分鐘輪換不同師兄師姐師弟師妹，各有境界性格；論道／切磋指點／談心三種互動取捨，好感熟識伺服器保存，熟人常駐不被輪換洗掉，轉世後重新結識",
      "新增一批日常與歷練事件：綁出生、境界、聲望、心魔與前世積累，同一事件不同出身選項不同，抉擇有真取捨與因果延續，獎勵物品確實入包",
      "渡劫護體分級：普通護體成功仍受些微傷害（普通雷 2%、紫雷 3.5% 氣血上限），只有完美護體才無傷；準備頁攤開每道微傷與全普通護體總傷害",
      "開宗立派門檻調整（後續再改為四擇三，見最新公告）：聲望下調、靈石儲備與弟子意願門檻放寬；條件面板即時顯示目前值與還差多少",
      "開宗後收弟子更多路：收徒大典（400 靈石、12 小時一次，聲望與山門等級愈高收愈多）、慕名來投、災民收留、散修帶藝投師、世家送子弟、弟子引薦、歷練救人拜師，事件結果弟子數實際增加並列明細",
    ],
  },
  {
    date: "12/24", title: "裝備掉落分層",
    items: [
      "裝備掉落依地圖適合境界與你的境界分層：初始地圖主要出練氣／築基裝備，跨一個大境界稀有，再高不是禁止、但每多跨一境機率大幅降低（元嬰裝備在初始地圖極罕見）",
      "高境界裝備去對應高階地圖才常見；寶箱、機緣、敵人掉落與坊市貨源同一分層，地圖說明標示掉落境界範圍",
      "頂尖敵人與機緣仍可跨境掉落：拿到先看需求（詳情標還差幾個大境界），強穿只發揮部分威力且有反噬警告；跨境界裝備出售壓價，境界到了回升，低境刷高裝賣不暴富",
    ],
  },
  {
    date: "12/24", title: "敵方實力校準",
    items: [
      "妖獸氣血與傷害對齊標示境界：同境打得過但有消耗（回合恢復抵不掉傷害），低境妖獸不再軟弱、高境妖獸不再被低境輕刷",
      "跨一個大境界明顯危險：例如約金丹期的噬魂鴉打築基一層，一擊約三成氣血，遭遇視窗會警告宜繞道；但不會一擊秒殺滿血的你",
      "頂尖敵人明顯高於同境妖獸，先看警告再決定；遭遇與戰鬥畫面新增敵方戰力（與你的戰力同一公式），顯示攻擊就是實際平均傷害，不騙人",
      "普攻回靈力續航、技能耗靈力速戰，法寶分普攻類／技能類，配裝與打法要取捨",
    ],
  },
  {
    date: "12/24", title: "年齡速率調整",
    items: [
      "年齡改為遊戲中 30 秒一歲、不在遊戲頁面 1 分鐘一歲；離線回來由伺服器時間一次結算，線上／離線切換不重複不遺漏，不看手機時鐘；離線老化停在壽元前 5 年，不會離線老死，回來有壽元將盡預警",
      "畫面顯示整歲，內部小數進度保留；既有存檔的部分年進度等比例換算，不會突然多一歲或少一歲",
      "壽元與年齡事件照新速率推進，離線跨過的年齡事件排隊依序呈現；配合變快的歲月，放置修煉基礎速率同步提高，突破節奏跟得上壽元，不會還沒突破就老死",
    ],
  },
  {
    date: "12/24", title: "切磋／五子棋邀請通知",
    items: [
      "收到切磋或五子棋邀請時，畫面下方（底部分頁上方）彈出通知條：誰邀請、境界、倒數、接受／婉拒，不遮擋底欄與操作，可繼續玩",
      "歷練期間只出現歷練機緣、妖獸與抉擇：日常人生、歲末、年齡事件、宗門邀請與切磋／五子棋邀請都先排隊不彈，終止歷練後依序呈現未過期的，不遺失、不重複領",
      "邀請逾時自動消失，離線回來未過期仍可接",
      "婉拒後同一人 10 分鐘內不能再邀請你，防洗版；邀請只通知被邀請的人",
    ],
  },
  {
    date: "12/24", title: "小境界突破更容易",
    items: [
      "小境界（一至八層）突破基礎機率 69%→75%，按鈕顯示與伺服器結算同一公式；例如原本顯示 78% 的練氣一層，現在約 84%",
      "跨大境界渡劫基礎 58% 不變，護體小遊戲與身死風險照舊；心魔、業障、靈根、修為盈餘與破境丹加成照舊，疊滿仍有上限、不必成功",
      "失敗後果照舊：修為折損約 28%、心魔約 +6、負傷休養約 3 分鐘",
    ],
  },
  {
    date: "12/24", title: "文字排版與新人生世數",
    items: [
      "全站文字排版整理：按鈕一行不拆詞、標籤與數值綁組、長名省略點開看全名、說明框內捲動、角標不遮文字，頂欄與底欄不再遮住內容",
      "魂飛魄散後開啟新的人生是新一輪的第1世（不再接續舊世數）：魂魄重新凝實、前世積累清零、最高一世入英靈榜保留、靈玉保留、免費重骰重置 3 次（初始不扣次數）",
      "直接開啟新人生同樣從新一輪第1世開始，差別只在不入英靈榜、不結算此世靈玉",
    ],
  },
  {
    date: "12/24", title: "初始命格免費＋免費重骰 3 次",
    items: [
      "每一世開局先給初始隨機命格（免費、不扣次數），之後免費重骰 3 次，第一世、轉世、魂飛魄散後新人生與直接新人生都重置，畫面顯示剩餘免費重骰次數",
      "第四次重骰起才扣靈玉（逐次漲價，扣費與重骰同一筆結算）；靈玉不足時免費重骰照樣能用，尚無命格初始保底免費，已有命格可直接確認出生，永遠不會無法重生；出生揭曉前隱藏，確認鎖定後揭曉不變",
      "先前已擲骰中的存檔，重新進入自動補回初始命格占用的那一次免費重骰",
    ],
  },
  {
    date: "12/24", title: "物品圖案與開宗條件",
    items: [
      "歷練發現／收穫／戰利品／事件獎勵改用物品對應 AI 圖案（妖丹圓珠、藥草分種類、皮毛、礦石、丹藥、裝備各有其圖，與背包同一套），不再全用葉子表情符號；靈石與平安結新增專屬圖案",
      "未入宗時坊市分頁隨時可看「開宗立派・條件」面板：境界、聲望、靈石儲備、弟子意願四條件目前值、門檻、還差多少與進度，達成打勾；條件齊了取名開宗，開宗前二次確認消耗靈石（現為 1,500，門檻已放寬見最新公告）",
    ],
  },
  {
    date: "12/24", title: "即時切磋與五子棋",
    items: [
      "切磋改即時對戰：排行榜邀請對方，接受後進入對戰房（直連同步，失敗退伺服器同步），比照妖獸戰鬥選普攻／技能／背包，逃跑改棄權",
      "雙方同時選招一起結算，30 秒未選招自動普攻，連續兩回合逾時視同棄權；斷線重連可回對局，對局中分頁鎖定",
      "下棋改即時五子棋：15×15 輪流落子先連五勝，每步 60 秒寬限一次，落子確認防誤觸、無悔棋",
      "切磋勝者察看對方靈根體質，五子棋勝者 40% 機率察看（只給勝者）；同對手 15 分鐘獎勵冷卻",
      "博弈移除（舊戰帖僅供結清，靈玉託管照舊退回／結算）",
      "婉拒宗門邀請冷卻由 6 小時改 30 分鐘共用，倒數可見，散修聯盟保底不卡死",
      "歷練調息大幅縮短：約 25 秒起、深入每層 +10 秒，上限 5 分鐘",
    ],
  },
  {
    date: "12/24", title: "歷練中分頁鎖定",
    items: [
      "歷練進行中（含機緣抉擇、妖獸詢問、戰鬥）底部分頁鎖定，其他分頁變灰加鎖",
      "點鎖定分頁會提示先終止歷練或完成抉擇／戰鬥，不會沒反應",
      "終止歷練返回後解鎖；離開視窗或重登，歷練與鎖定自動恢復",
    ],
  },
  {
    date: "12/24", title: "修為實際值與盈餘顯示",
    items: [
      "修煉頁顯示當前修為實際值（一位小數，不再只顯示 2.1k）",
      "還差多少圓滿、進度百分比與進度條即時對上，自動與放置跳修為同步更新",
      "圓滿後顯示已累積盈餘、是需求的幾倍與突破機率加成（最高 +8%）",
      "突破成功只扣圓滿需求，盈餘全數保留至下一層／境界，不會被吃掉",
    ],
  },
  {
    date: "12/24", title: "遊戲更名《太虛問道錄》",
    items: [
      "太虛問道，一世修行錄：主畫面、公告與說明同步新名",
      "存檔、靈玉與玩法不變，繼續修仙即可",
    ],
  },
  {
    date: "12/24", title: "洗髓丹與改資質機緣",
    items: [
      "洗髓丹：丹房稀有材料煉製、坊市珍稀高價、機緣可得；服用二次確認攤開成功率、上限與風險",
      "洗髓丹最多洗到雙靈根／純陽之體，一生次數有限，洗不到最好資質",
      "歷練深入險地有洗髓靈泉、天雷淬體、龍血洗禮、古修洗髓傳承，可改靈根或覺醒體質，失敗重傷甚至身死",
      "背包角標不再被圖案遮住，名稱完整顯示",
      "戰鬥改回合恢復：等待不回血回靈，每回合結束少量恢復",
    ],
  },
  {
    date: "12/24", title: "點擊、歷練彈窗與新人生",
    items: [
      "前期點擊修為降低，隨境界成長；放置速率不變",
      "歷練機緣、抉擇改額外視窗，選項與代價完整顯示",
      "遇到妖獸先問應戰或逃避，逃避可能失敗遭先手",
      "主畫面可直接開啟新人生（不入英靈榜，二次確認）",
      "境界提升後自動修煉自動繼續，不再被停止",
    ],
  },
  {
    date: "12/24", title: "裝備、輪迴與頂尖敵人",
    items: [
      "裝備大擴充：固定鍛造配方，機遇掉落更多法寶裝備",
      "裝備分境界，跨境界強穿有反噬風險，穿前攤開警告",
      "殞落只結算一次，回主畫面彈窗確實關閉",
      "靈玉金丹起結算，兵解七成，低境界刷不到",
      "前世積累增強修煉機緣，可遇前世法寶、回憶功法",
      "魂魄薄弱可能魂飛魄散，最高一世入英靈榜",
      "新增頂尖敵人與危險機緣，不敵可能身死道消",
    ],
  },
  {
    date: "12/24", title: "歷練與法寶調整",
    items: [
      "終止歷練按鈕上移，不再被底欄遮住",
      "機緣與敵人詳細：代價線索、境界、弱點",
      "地圖標適合境界與收益，靈石依區域",
      "藏經閣功法心法再漲價",
      "法寶分普通攻擊類與技能傷害類，普攻回靈力",
      "主畫面新增更新公告",
    ],
  },
  {
    date: "12/24", title: "突破與打坐",
    items: ["小境界突破基礎機率 74%→69%", "打坐長按自動修煉，切分頁或離開視窗停止", "年齡只顯示整歲"],
  },
  {
    date: "12/24", title: "文字分段與方格預覽",
    items: ["排行榜、功法、丹房文字整詞分段", "功法心法方格預覽，點開看詳細", "丹房鍛造預覽只顯示材料齊全或不足"],
  },
  {
    date: "12/24", title: "渡劫與坊市",
    items: ["渡劫氣血即時扣減，與結算一致", "坊市每 15 分鐘輪換，商品方格預覽", "歲末平安夜限定事件"],
  },
];

// ---- Derived stats & progression math ----

/**
 * Display numbers to one decimal place (rounded for display only; the
 * underlying values keep full precision). Large values abbreviate with
 * k/m/b/t, still one decimal: 486.0, 1.6k, 10.0k.
 */
export function fmt(n: number): string {
  if (!Number.isFinite(n)) return "∞";
  const abs = Math.abs(n);
  if (abs < 1000) return (Math.round(n * 10) / 10).toFixed(1);
  const units = ["k", "m", "b", "t", "aa", "ab", "ac", "ad"];
  let v = n;
  let i = -1;
  while (Math.abs(v) >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${(Math.round(v * 10) / 10).toFixed(1)}${units[i]}`;
}

/**
 * Counts and currency （靈石/靈玉/貢獻/價格） stay whole numbers below
 * 1000 — no forced ".0" — and abbreviate to one decimal above that.
 */
export function fmtInt(n: number): string {
  if (!Number.isFinite(n)) return "∞";
  if (Math.abs(n) < 1000) return `${Math.round(n)}`;
  return fmt(n);
}

/**
 * Actual item/stone change of one event choice, computed from the
 * before/after documents — never from the outcome prose. Event
 * results and log lines append this so the text, the displayed
 * gains and the backpack always agree on name and quantity
 * （取得：聚氣丹×1、靈石+50；失去：乾糧×1）. Empty when nothing moved.
 * `bagStones` counts exploration stones still in the travel bag
 * (taxed and credited on return), labelled as such.
 */
export function eventChangeSummary(
  before: Pick<SaveState, "items" | "equipment" | "stones"> & { sectDisciples?: number },
  after: Pick<SaveState, "items" | "equipment" | "stones"> & { sectDisciples?: number },
  bagStones = 0,
): string {
  const gains: string[] = [];
  const losses: string[] = [];
  const ids = new Set([...Object.keys(before.items), ...Object.keys(after.items)]);
  for (const id of ids) {
    const d = (after.items[id] ?? 0) - (before.items[id] ?? 0);
    if (d > 0) gains.push(`${ITEMS[id]?.name ?? id}×${d}`);
    else if (d < 0) losses.push(`${ITEMS[id]?.name ?? id}×${-d}`);
  }
  const beforeEquip = new Set(before.equipment.map((e) => e.id));
  for (const e of after.equipment) {
    if (!beforeEquip.has(e.id)) gains.push(e.name);
  }
  const stoneDelta = Math.round(after.stones - before.stones);
  if (stoneDelta > 0) gains.push(`靈石+${fmtInt(stoneDelta)}`);
  else if (stoneDelta < 0) losses.push(`靈石${fmtInt(stoneDelta)}`);
  if (bagStones > 0) gains.push(`行囊靈石+${fmtInt(bagStones)}（返回結算）`);
  const discipleDelta = (after.sectDisciples ?? 0) - (before.sectDisciples ?? 0);
  if (discipleDelta > 0) gains.push(`門下弟子+${discipleDelta}人`);
  else if (discipleDelta < 0) losses.push(`門下弟子${discipleDelta}人`);
  const parts: string[] = [];
  if (gains.length) parts.push(`取得：${gains.join("、")}`);
  if (losses.length) parts.push(`失去：${losses.join("、")}`);
  return parts.join("；");
}

/** Record an encountered event (and the choice picked) in the 圖鑑.
 *  Called in the same document commit as the choice itself, so the
 *  server save that follows persists it into the player record. */
export function markEventSeen(s: SaveState, eventId: string, pickLabel?: string): void {
  if (!s.codex) s.codex = emptyCodex();
  recordCodexEvent(s.codex, eventId, pickLabel);
}

/**
 * Exact value to one decimal place, never abbreviated: 2,134.5 stays
 * 2,134.5 instead of collapsing to 2.1k. Used where the player must
 * see the real number (current cultivation, threshold, surplus,
 * remaining) rather than an order of magnitude. Thousands separators
 * keep large late-realm values readable without hiding digits.
 */
export function fmtExact(n: number): string {
  if (!Number.isFinite(n)) return "∞";
  const rounded = Math.round(n * 10) / 10;
  return rounded.toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/**
 * Breakthrough-chance bonus from cultivation accumulated past the
 * threshold （修為盈餘）: diminishing, capped at +8%. Mirrors the
 * server formula in breakthrough.ts breakthroughBase — the number
 * shown on the cultivation tab is the number the server rolls with.
 */
export function surplusBonusFor(cultivation: number, req: number): number {
  const surplusRatio = req > 0 ? Math.max(0, cultivation / req - 1) : 0;
  return Math.min(8, Math.round(Math.log1p(surplusRatio * 3) * 5));
}

/**
 * Age display as whole years only — no decimal point. The partial year
 * still accumulates in ageSec (online-equivalent seconds, 30 per year)
 * and a stored fractional age from older saves is folded in, so 29.361…
 * renders as 29歲 until the next birthday ticks over.
 */
export function fmtAge(age: number, ageSec = 0): string {
  const total = (Number.isFinite(age) ? age : 0) + (Number.isFinite(ageSec) ? ageSec : 0) / 30;
  return `${Math.floor(Math.max(0, total))}`;
}

export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function layerReq(realmIdx: number, layer: number): number {
  return Math.round(80 * Math.pow(1.5, layer - 1) * Math.pow(4.5, realmIdx));
}

export function equipBonus(s: SaveState): {
  atk: number; hp: number; cultMul: number;
  normalMul: number; skillMul: number;
  artifactName: string | null; artifactKind: ArtifactKind | null;
} {
  let atk = 0;
  let hp = 0;
  let cultMul = 1;
  let normalMul = 1;
  let skillMul = 1;
  let artifactName: string | null = null;
  let artifactKind: ArtifactKind | null = null;
  for (const slot of Object.keys(s.equipped)) {
    const id = s.equipped[slot];
    const eq = s.equipment.find((e) => e.id === id);
    if (eq) {
      // Cross-realm wear only drives part of the power.
      const eff = effectiveEquipStats(eq, s.realmIdx);
      atk += eff.atk;
      hp += eff.hp;
      cultMul *= eff.cultMul;
      const kind = artifactKindOf(eq);
      if (kind === "normal") { normalMul = eff.kindMul; artifactName = eq.name; artifactKind = kind; }
      if (kind === "skill") { skillMul = eff.kindMul; artifactName = eq.name; artifactKind = kind; }
    }
  }
  return { atk, hp, cultMul, normalMul, skillMul, artifactName, artifactKind };
}

export interface Derived {
  cultRate: number; // per second
  clickGain: number;
  maxHp: number;
  maxMp: number;
  atk: number;
  power: number;
  luckMul: number;
  lifespan: number;
  /** 法寶加成後的普攻／技能傷害倍率（無對應法寶為 1）。 */
  normalMul: number;
  skillMul: number;
  artifactName: string | null;
  artifactKind: ArtifactKind | null;
}

export function derived(s: SaveState, now = Date.now()): Derived {
  const root = ROOTS[s.root.name] ?? ROOTS["三靈根"]!;
  const phys = PHYSIQUES[s.physique.name] ?? PHYSIQUES["凡體"]!;
  const birth = BIRTHPLACES[s.birthplace] ?? BIRTHPLACES.rogue!;
  const sect = s.sectId ? SECTS[s.sectId] : undefined;
  const xinfa = XINFAS.find((x) => x.id === s.xinfa);
  const eq = equipBonus(s);
  const secretMul = now < s.secretUntil ? 3 : 1;
  const foundedMul = s.sectId === "founded"
    ? 1 + Math.min(0.25, Math.max(0, s.sectLevel - 1) * 0.03 + s.sectDisciples * 0.002)
    : 1;
  const companionMul = s.daoCompanion ? 1.05 : 1;
  const fragmentMul = s.techniqueFragment ? 1.08 : 1;
  // 圖鑑里程碑稱號小加成 + 核心弟子名冊品質 + 負面後遺折損，
  // 與伺服器 derivedServer 同公式（progression.ts 單一來源）。
  const codexMul = codexMilestone(s.codex).cultMul;
  const rosterMul = discipleRosterMul(s.ownDisciples, s.sectId);
  const afflictionMul = afflictionCultMul(s.affliction, now);
  // Base cultivation rate (per second, before all multipliers).
  // Mirrored in server/src/validate.ts derivedServer — keep in sync.
  const cultRate =
    3.0 *
    root.cult *
    phys.cult *
    birth.cult *
    (sect?.cult ?? 1) *
    foundedMul *
    companionMul *
    fragmentMul *
    codexMul *
    rosterMul *
    afflictionMul *
    (xinfa?.cult ?? 1) *
    (s.legacy?.cultMul ?? 1) *
    eq.cultMul *
    secretMul *
    Math.pow(2.1, s.realmIdx) *
    (1 + (s.layer - 1) * 0.12) *
    (1 + s.attrs.wu / 200);
  const maxHp = Math.round(
    120 * Math.pow(2.15, s.realmIdx) * (1 + (s.layer - 1) * 0.1) * phys.hp * (xinfa?.hp ?? 1) *
      (1 + s.attrs.gen / 120) + eq.hp,
  );
  const maxMp = Math.round(60 * Math.pow(1.9, s.realmIdx) * (1 + s.attrs.wu / 100));
  const atk = Math.round(
    (14 * Math.pow(2.05, s.realmIdx) * (1 + (s.layer - 1) * 0.1) * phys.atk * (xinfa?.atk ?? 1) *
      (1 + s.attrs.gen / 150)) + eq.atk,
  );
  const power = Math.round(atk * 6 + maxHp * 1.2 + s.realmIdx * 500 + s.layer * 40);
  return {
    cultRate,
    // Early-realm clicks are intentionally modest and grow with realm
    // (shared formula, server/src/cultivation.ts): 築基 ≈2.2x the idle
    // rate per click instead of the old flat 9x.
    clickGain: clickGainFor(cultRate, s.realmIdx),
    maxHp,
    maxMp,
    atk,
    power,
    luckMul: phys.luck * birth.luck * (1 + s.attrs.yun / 100) * (1 + Math.min(3, s.petBond || 0) * 0.05) * (s.legacy?.luckMul ?? 1) * codexMilestone(s.codex).luckMul * reputationStatus(s.reputation).luckMul,
    lifespan: (REALMS[s.realmIdx] ?? REALMS[0]!).lifespan,
    normalMul: eq.normalMul,
    skillMul: eq.skillMul,
    artifactName: eq.artifactName,
    artifactKind: eq.artifactKind,
  };
}

/**
 * Display mirror of the server's breakthrough chance. Preparation
 * （修為盈餘/靈根/心境/丹藥） sets it. Small breakthroughs roll at exactly
 * this chance on the server (one button, no minigame); only a
 * cross-realm tribulation's 護體小遊戲 adjusts it within a bounded band.
 */
/**
 * Heart-demon penalty on the next breakthrough (negative %): capped and
 * diminishing, so stacked failures can never make the next realm a dead
 * end. Mirrors the server formula in breakthrough.ts.
 */
export function heartDemonPenalty(s: Pick<SaveState, "heartDemon" | "birthplace">): number {
  const mul = BIRTHPLACES[s.birthplace]?.demonBreakMul ?? 1;
  const hd = Math.max(0, Math.min(100, s.heartDemon));
  return -Math.round(20 * (1 - Math.exp(-hd / 50)) * mul);
}

export function breakthroughChance(s: SaveState): number {
  const crossRealm = s.layer >= 9;
  const req = layerReq(s.realmIdx, s.layer);
  const surplusBonus = surplusBonusFor(s.cultivation, req);
  const rootMod: Record<string, number> = {
    "雜靈根": -6, "四靈根": -3, "三靈根": 0, "雙靈根": 4,
    "天靈根": 8, "變異靈根": 10, "混沌靈根": 12,
  };
  const birth = BIRTHPLACES[s.birthplace];
  const chance =
    // 小境界基礎 75%、跨大境界渡劫基礎 58%（與伺服器
    // breakthroughBase 同公式；心魔/業障/靈根/盈餘/丹藥因素照舊，
    // 夾限 5%～97%，疊滿也不必成功）。
    (crossRealm ? 58 : 75) +
    surplusBonus +
    (rootMod[s.root.name] ?? 0) +
    Math.round(s.attrs.xin * 0.16 + s.attrs.gen * 0.05) -
    -heartDemonPenalty(s) -
    Math.round(s.karma * 0.18) +
    Math.round(crossRealm ? s.tribBuff : s.breakBuff) +
    (birth?.breakMod ?? 0) +
    (s.daoCompanion ? 2 : 0) -
    (s.techniqueFragment ? 3 : 0) +
    (s.root.name === "天靈根" && s.realmIdx === 1 && crossRealm ? 14 : 0);
  return Math.max(5, Math.min(97, Math.round(chance)));
}

export function breakthroughMaxModifier(s: SaveState): number {
  return s.layer >= 9 ? 20 : 0;
}

/** Preview of a 洗髓丹 / 改資質機緣 attempt — same shared formula the
 *  server settles with, so the numbers shown before confirming are
 *  the numbers rolled. */
export function aptitudePreview(
  s: SaveState,
  target: AptitudeTarget,
  source: AptitudeSource,
  eventBonus = 0,
): AptitudeOutlook {
  const d = derived(s);
  return aptitudeOutlook(
    {
      rootName: s.root.name,
      physiqueName: s.physique.name,
      attrs: s.attrs,
      realmIdx: s.realmIdx,
      heartDemon: s.heartDemon,
      karma: s.karma,
      hpFrac: d.maxHp > 0 ? s.hp / d.maxHp : 1,
      record: sanitizedAptitude(s.aptitude),
    },
    target,
    source,
    eventBonus,
  );
}

/** 開宗立派門檻（與伺服器 foundSect 同一判定）：境界／聲望／
 *  靈石儲備／弟子意願四項任三即可，沒有暗藏的第四必備。
 *  境界門檻提高為金丹期，其餘：聲望 40、靈石儲備 2,000、
 *  弟子意願 3 人。開宗耗費至多 1,500 靈石：儲備不足的部分
 *  由追隨者出資補足，所以靈石那項沒達成也不會被耗費卡住。 */
export const FOUNDING = {
  realmIdx: 2, // 金丹期
  reputation: 40,
  stonesReserve: 2000,
  followers: 3,
  needOfFour: 3,
  cost: 1500,
} as const;

export interface FoundingStatus {
  followers: number;
  /** The four pick-any-three items, in panel order. */
  items: { realm: boolean; reputation: boolean; stones: boolean; followers: boolean };
  metCount: number;
  /** Actual stones deducted at founding: min(cost, reserve). */
  costActual: number;
  ready: boolean;
}

export function foundingStatus(s: SaveState): FoundingStatus {
  const followers = Math.floor((s.reputation ?? 0) / 10 + s.stats.kills / 8);
  const items = {
    realm: s.realmIdx >= FOUNDING.realmIdx,
    reputation: (s.reputation ?? 0) >= FOUNDING.reputation,
    stones: s.stones >= FOUNDING.stonesReserve,
    followers: followers >= FOUNDING.followers,
  };
  const metCount = Object.values(items).filter(Boolean).length;
  return {
    followers, items, metCount,
    costActual: Math.min(FOUNDING.cost, Math.max(0, Math.floor(s.stones))),
    ready: !s.sectId && metCount >= FOUNDING.needOfFour,
  };
}

/** 開宗立派 conditions met (name aside). The conditions panel
 *  itself is always visible while sectless; this only drives the
 *  tab-slot label and the founding button. */
export function foundingReady(s: SaveState): boolean {
  return foundingStatus(s).ready;
}

/** Legacy random-piece maker kept for old call sites: now resolves to
 *  a fixed catalog piece near the realm instead of inventing stats. */
export function makeEquip(slot: EquipInstance["slot"], grade: string, atkMul: number, hpMul: number, names: string[], realmIdx: number): EquipInstance {
  void atkMul; void hpMul;
  const named = names
    .map((n) => EQUIP_DEFS.find((d) => d.name === n && d.slot === slot))
    .filter((d): d is EquipDef => !!d);
  const pool = named.length > 0 ? named : EQUIP_DEFS.filter((d) => d.slot === slot && Math.abs(d.realmReq - realmIdx) <= 1);
  const def = pool[Math.floor(Math.random() * pool.length)] ?? EQUIP_DEFS[0]!;
  void grade;
  return makeEquipFromDef(def);
}

export function randomDropEquip(
  danger: number,
  realmIdx: number,
  regionTier?: number,
): EquipInstance {
  // 掉落分層綁地圖適合境界與玩家境界（dropRealmCap 軟上限）：
  // 主要出地圖境界前後、跨一個大境界稀有；再高不是禁止，而是
  // 每多跨一境機率大幅遞減（約 1/30）。初始地圖（練氣）主要出
  // 練氣／築基裝備，元嬰裝備機率極低；高境界裝備去對應高階
  // 地圖才常見。寶箱／機緣／敵人掉落共用此分層。
  const tier = regionTier ??
    Math.max(0, Math.min(8, Math.round((danger - 1) * 0.85)));
  const cap = dropRealmCap(realmIdx, tier);
  const poolTier = Math.min(tier, realmIdx + 1);
  return makeEquipFromDef(
    pickDropDef(poolTier, Math.random, { maxRealmReq: cap, playerRealm: realmIdx }),
    "歷練敵人掉落／寶箱機緣",
  );
}

/** 出售價：跨境界裝備依實際能發揮的威力比例壓價，低境拿到高裝
 *  賣不出高境價（防低刷高暴富）；境界到了自然回升。 */
export function equipSellPrice(eq: EquipInstance, realmIdx: number): number {
  const base = Math.round((eq.atk + eq.hp / 4) * 1.5) + 10;
  return Math.max(1, Math.round(base * crossRealmFactor(equipRealmReq(eq), realmIdx)));
}

export function equipFromDefId(defId: string, source?: string): EquipInstance | null {
  const def = EQUIP_DEF_BY_ID[defId];
  return def ? makeEquipFromDef(def, source) : null;
}

export function newCharacter(fate: Fate, name: string, life: number, prevSettings?: SaveState["settings"]): SaveState {
  const birth = BIRTHPLACES[fate.birthplace ?? "rogue"] ?? BIRTHPLACES.rogue!;
  const sect = fate.sectId ? SECTS[fate.sectId] : undefined;
  const items: Record<string, number> = {};
  const techniques = ["t_jianqi"];
  let stones = 45;
  let contribution = 0;
  const equipment: EquipInstance[] = [];
  const explored = LOCATIONS.filter((l) => l.known).map((l) => l.id);
  const add = (id: string, n: number) => {
    items[id] = (items[id] ?? 0) + n;
  };
  // Starting packages mirror the server's authoritative birth package;
  // the server rebuilds this document on confirmBirth regardless.
  if (fate.birthplace === "sect") {
    stones = 80;
    contribution = 50;
    add("pill_juqi", 3);
    add("herb_lingcao", 5);
    techniques.push("t_huichun");
    equipment.push({ id: `birth-${life}-sect`, name: "下品飛劍", slot: "weapon", grade: "凡器", realmReq: 0, rarity: "常見", atk: 10, hp: 2, cultMul: 1, desc: "宗門配發的下品飛劍。", source: "出生配發" });
  } else if (fate.birthplace === "royal") {
    stones = 600;
    add("pill_juqi", 5);
    add("pill_huichun", 2);
    techniques.push("t_jingang");
    equipment.push({ id: `birth-${life}-royal`, name: "龍紋玉佩", slot: "artifact", grade: "寶器", realmReq: 0, rarity: "稀有", atk: 14, hp: 20, cultMul: 1.1, kind: "skill", desc: "皇室中品法寶，技能傷害類，修煉速度+10%。", source: "出生配發" });
  } else if (fate.birthplace === "family") {
    stones = 220;
    add("pill_juqi", 2);
    add("herb_zhuguo", 2);
    equipment.push({ id: `birth-${life}-family`, name: "家傳寶劍", slot: "weapon", grade: "靈器", realmReq: 0, rarity: "少見", atk: 12, hp: 3, cultMul: 1, desc: "世家傳承的寶劍。", source: "出生配發" });
  } else if (fate.birthplace === "rogue") {
    stones = 45;
    add("herb_lingcao", 8);
    add("pill_huichun", 1);
    add("food_ganliang", 3);
    techniques.push("t_huoqiu");
    explored.push("yanhuo"); // 破舊地圖標出的去處
  } else {
    stones = 30;
    add("herb_lingcao", 6);
    add("herb_zhuguo", 1);
    add("food_ganliang", 2);
    add("mat_shougu", 2);
    add("loot_pimao", 1);
    equipment.push({ id: `birth-${life}-village`, name: "獵戶短弓", slot: "weapon", grade: "凡器", realmReq: 0, rarity: "常見", atk: 8, hp: 2, cultMul: 1, desc: "獵戶家傳的短弓。", source: "出生配發" });
  }
  const attrs = { ...fate.attrs };
  if (fate.birthplace === "village") attrs.xin = Math.min(100, attrs.xin + 15);
  if (fate.birthplace === "royal") attrs.yun = Math.min(100, attrs.yun + 10);
  const state: SaveState = {
    version: 2,
    name: name.trim() || "無名道友",
    gender: fate.gender,
    life,
    age: fate.startAge,
    ageSec: 0,
    realmIdx: 0,
    layer: 1,
    cultivation: 0,
    hp: 0,
    mp: 0,
    root: fate.root,
    physique: fate.physique,
    attrs,
    birthplace: fate.birthplace ?? "rogue",
    sectId: fate.sectId,
    sectName: sect?.name ?? (fate.birthplace === "royal" ? "帝國皇族" : "散修"),
    sectRank: fate.birthplace === "sect" ? "外門弟子" : fate.birthplace === "royal" ? "皇族子弟" : "散修",
    stones,
    contribution,
    heartDemon: 0,
    karma: 0,
    items,
    equipment,
    equipped: { weapon: null, armor: null, accessory: null, artifact: null },
    techniques,
    xinfa: "x_tuna",
    learnedXinfas: ["x_tuna"],
    skills: [techniques[0] ?? null, techniques[1] ?? null, null, null],
    explored,
    intelStale: [],
    reputation: 0,
    sectDisciples: 0,
    sectLevel: 0,
    sectFacilities: sect ? sectFacilityPool(sect) : null,
    shopStock: {},
    recentEvents: [],
    petBond: 0,
    daoCompanion: false,
    techniqueFragment: false,
    triggeredEvents: [],
    log: [`${birth.name}出身，踏上仙途。${birth.desc}`],
    cooldowns: {},
    secretUntil: 0,
    breakBuff: 0,
    tribBuff: 0,
    dead: false,
    deathCause: "",
    power: 0,
    stats: { kills: 0, breakthroughs: 0, explorations: 0, events: 0 },
    settings: prevSettings ?? { animations: true, expandText: false },
    legacy: { ...EMPTY_LEGACY },
    soul: { integrity: 100, cycle: 1, cycleLife: 1 },
    aptitude: { ...EMPTY_APTITUDE },
    // Placeholder only: confirmBirth rebuilds the document on the
    // server and carries the real 圖鑑 record into the new life.
    codex: emptyCodex(),
    affliction: null,
    ownDisciples: [],
  };
  for (const eq of equipment) state.equipped[eq.slot] = eq.id;
  const d = derived(state);
  state.hp = d.maxHp;
  state.mp = d.maxMp;
  state.power = d.power;
  return state;
}

/** 靈玉金丹起結算；主動兵解七成。與伺服器同一公式。 */
export function deathJadeReward(s: SaveState): number {
  return deathJadeFormula({
    realmIdx: s.realmIdx, layer: s.layer, kills: s.stats.kills,
    explorations: s.stats.explorations, age: s.age,
    voluntary: isVoluntaryDeath(s.deathCause),
  });
}

// ---- Random / age / birthplace events ----

export interface GameEvent {
  id: string;
  title: string;
  text: string;
  choices: {
    label: string; outcome: string; apply: (s: SaveState) => void;
    /** Why this choice cannot be taken right now (e.g. 靈石不足）:
     *  a choice whose outcome promises an item must never silently
     *  no-op because the player cannot pay for it. */
    disabledReason?: (s: SaveState) => string | undefined;
  }[];
  when?: (s: SaveState) => boolean;
  ageAt?: number;
}

function give(s: SaveState, item: string, n: number) {
  s.items[item] = (s.items[item] ?? 0) + n;
}

export const EVENTS: GameEvent[] = [
  {
    id: "ev_oldman", title: "神秘老者",
    text: "山道旁一位邋遢老者攔住你，笑瞇瞇地說：「小友骨骼清奇，老夫這裡有一樁機緣……」",
    choices: [
      { label: "恭敬請教", outcome: "老者傳你一段吐納口訣，修為大漲，飄然而去。", apply: (s) => { s.cultivation += 120 * Math.pow(2, s.realmIdx); } },
      { label: "給他靈石結善緣", outcome: "老者收下靈石，留下一枚丹藥。", apply: (s) => { s.stones = Math.max(0, s.stones - 30); give(s, "pill_juqi", 1); s.karma = Math.max(0, s.karma - 3); } },
      { label: "警惕離開", outcome: "你快步離開，總覺得錯過了什麼。", apply: () => {} },
    ],
  },
  {
    id: "ev_herb", title: "靈草現世",
    text: "崖壁上生長著一株罕見的靈草，異香撲鼻，但旁邊似乎有妖獸守護的痕跡。",
    choices: [
      { label: "冒險採摘", outcome: "你眼疾手快採下靈草，險些被妖獸咬中！", apply: (s) => { give(s, Math.random() < 0.4 ? "herb_huolingzhi" : "herb_zhuguo", 1); s.hp = Math.max(1, s.hp - derived(s).maxHp * 0.15); } },
      { label: "放棄離開", outcome: "機緣未到，你轉身離開。", apply: () => {} },
    ],
  },
  {
    id: "ev_evil", title: "邪修攔路",
    text: "一名血煞教邪修攔住去路，獰笑道：「交出靈石，饒你不死！」",
    choices: [
      { label: "奮起反抗", outcome: "一番惡戰，你將邪修擊退，繳獲他的儲物袋，業障消減。", apply: (s) => { s.stones += 60 + s.realmIdx * 40; s.hp = Math.max(1, s.hp - derived(s).maxHp * 0.25); s.karma = Math.max(0, s.karma - 6); give(s, "mat_yaodan", 1); } },
      { label: "交出靈石", outcome: "破財消災，邪修揚長而去，你心中憋悶，心魔滋生。", apply: (s) => { s.stones = Math.floor(s.stones * 0.7); s.heartDemon += 5; } },
    ],
  },
  {
    id: "ev_cave", title: "古修洞府",
    text: "你發現一處隱蔽的古修洞府，石門半掩，禁制已殘破不堪。",
    choices: [
      { label: "入內探索", outcome: "洞府中尋得古修遺物與丹藥，收穫頗豐！", apply: (s) => { give(s, "loot_gudong", 1); give(s, "pill_juqi", 2); s.cultivation += 80 * Math.pow(2, s.realmIdx); } },
      { label: "謹慎離開", outcome: "你擔心有陷阱，記下位置後離開。", apply: () => {} },
    ],
  },
  {
    id: "ev_demon", title: "心魔低語",
    text: "夜深人靜，心底忽然響起低語，誘惑你走捷徑吞噬他人修為……",
    choices: [
      { label: "堅守本心", outcome: "你默念清心訣，心魔退散，心性更堅。", apply: (s) => { s.heartDemon = Math.max(0, s.heartDemon - 8); s.attrs.xin = Math.min(100, s.attrs.xin + 1); } },
      { label: "聽從低語", outcome: "修為暴漲，但業障纏身，心魔大增。", apply: (s) => { s.cultivation += 300 * Math.pow(2, s.realmIdx); s.heartDemon += 15; s.karma += 12; } },
    ],
  },
  {
    id: "ev_merchant", title: "行商過路",
    text: "一位行腳商人推著貨車經過，車上丹藥素材琳瑯滿目。",
    choices: [
      { label: "買下聚氣丹（150靈石）", outcome: "你買下一枚聚氣丹。", apply: (s) => { if (s.stones >= 150) { s.stones -= 150; give(s, "pill_juqi", 1); } }, disabledReason: (s) => (s.stones >= 150 ? undefined : "靈石不足（需 150）") },
      { label: "出售素材", outcome: "商人收購了你的獸骨與皮毛。", apply: (s) => { const n = (s.items.mat_shougu ?? 0) + (s.items.loot_pimao ?? 0); s.stones += n * 15; delete s.items.mat_shougu; delete s.items.loot_pimao; }, disabledReason: (s) => ((s.items.mat_shougu ?? 0) + (s.items.loot_pimao ?? 0) > 0 ? undefined : "沒有獸骨或皮毛可賣") },
      { label: "不感興趣", outcome: "商人搖搖頭，推車離去。", apply: () => {} },
    ],
  },
  {
    id: "ev_age18", title: "成年之禮", ageAt: 18,
    text: "你已年滿十八，正式成年。長輩問你：此生修行，所求為何？",
    choices: [
      { label: "求長生", outcome: "道心堅定，修煉更勤。", apply: (s) => { s.attrs.xin = Math.min(100, s.attrs.xin + 3); s.cultivation += 100; } },
      { label: "求逍遙", outcome: "心境豁達，氣運加身。", apply: (s) => { s.attrs.yun = Math.min(100, s.attrs.yun + 3); } },
      { label: "求力量", outcome: "戰意昂揚，根骨精進。", apply: (s) => { s.attrs.gen = Math.min(100, s.attrs.gen + 3); } },
    ],
  },
  {
    id: "ev_age50", title: "知天命", ageAt: 50,
    text: "年過半百，回首修行路，你對天地大道有了新的感悟。",
    choices: [
      { label: "閉關參悟", outcome: "一朝頓悟，修為精進，悟性提升。", apply: (s) => { s.attrs.wu = Math.min(100, s.attrs.wu + 2); s.cultivation += 500 * Math.pow(2, s.realmIdx); } },
      { label: "遊歷紅塵", outcome: "紅塵煉心，心魔消散。", apply: (s) => { s.heartDemon = Math.max(0, s.heartDemon - 20); s.karma = Math.max(0, s.karma - 10); } },
    ],
  },
  {
    id: "ev_age100", title: "百歲壽辰", ageAt: 100,
    text: "百歲之年，對凡人已是耄耋，對修士卻只是開始。各方道友前來祝壽。",
    choices: [
      { label: "大宴賓客", outcome: "賓主盡歡，收到不少賀禮。", apply: (s) => { s.stones += 300; give(s, "pill_juqi", 2); } },
      { label: "低調閉關", outcome: "你謝絕賓客，閉關苦修。", apply: (s) => { s.cultivation += 1500 * Math.pow(2, s.realmIdx); } },
    ],
  },
  {
    id: "ev_royal_plot", title: "宮廷傾軋", when: (s) => s.birthplace === "royal",
    text: "皇兄暗中拉攏你參與奪嫡之爭，許諾事成之後共享天下資源。",
    choices: [
      { label: "參與奪嫡", outcome: "你獲得大批資源，但業障與心魔隨之而來。", apply: (s) => { s.stones += 500; s.karma += 10; s.heartDemon += 8; } },
      { label: "明哲保身", outcome: "你婉拒皇兄，專心修行，父皇對你另眼相看。", apply: (s) => { s.stones += 150; s.attrs.xin = Math.min(100, s.attrs.xin + 2); } },
    ],
  },
  {
    id: "ev_sect_comp", title: "宗門大比", when: (s) => !!s.sectId,
    text: "宗門大比開啟，弟子們摩拳擦掌，優勝者可得豐厚獎勵。",
    choices: [
      { label: "全力參賽", outcome: "你一路過關斬將，名次不俗，獲得宗門獎勵！", apply: (s) => { s.contribution += 80; s.stones += 120; s.hp = Math.max(1, s.hp - derived(s).maxHp * 0.2); } },
      { label: "觀摩學習", outcome: "觀摩高手過招，你對招式有了新的理解。", apply: (s) => { s.cultivation += 150 * Math.pow(2, s.realmIdx); } },
    ],
  },
  {
    id: "ev_rogue_master", title: "散修前輩", when: (s) => s.birthplace === "rogue" || !s.sectId,
    text: "一位雲遊的散修前輩見你資質不俗，願指點你一二，代價是陪他喝一壺酒。",
    choices: [
      { label: "陪前輩喝酒", outcome: "酒酣耳熱之際，前輩傳你獨門心得，修為與氣運俱漲。", apply: (s) => { s.cultivation += 200 * Math.pow(2, s.realmIdx); s.attrs.yun = Math.min(100, s.attrs.yun + 2); } },
      { label: "婉拒趕路", outcome: "前輩哈哈一笑，化作清風而去。", apply: () => {} },
    ],
  },
  {
    id: "ev_village", title: "故鄉來信", when: (s) => s.birthplace === "village",
    text: "山村故鄉捎來書信：村中鬧了妖獸，鄉親們盼你回去看看。",
    choices: [
      { label: "回鄉除妖", outcome: "你斬殺妖獸，鄉親感激涕零，送上積攢的靈草，業障消減。", apply: (s) => { give(s, "herb_lingcao", 6); s.karma = Math.max(0, s.karma - 8); s.hp = Math.max(1, s.hp - derived(s).maxHp * 0.15); } },
      { label: "寄靈石回去", outcome: "你寄回靈石請人除妖，心中稍安。", apply: (s) => { s.stones = Math.max(0, s.stones - 100); } },
    ],
  },
];
