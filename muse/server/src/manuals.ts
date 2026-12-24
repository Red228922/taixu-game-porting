// Shared technique / xinfa catalog (pure module, no imports): the
// client library, battle and duel UI and the server validator,
// market and fate-manual settlement must all agree on names, stats,
// prices and acquisition gates, so they import this one file.
//
// Three acquisition paths, deliberately traded off so none crushes
// the others:
// - common: anyone can buy in a library / palace / market scroll.
//   Stable but the priciest route for its power.
// - sect: taught inside any sect's 藏經閣. Cheaper for its power,
//   but needs sect membership and a contribution threshold.
// - exclusive: one named sect's own arts. Distinctive and strong
//   for their tier, gated by that sect plus disciple rank
//   （內門 500 貢獻 / 核心 1500 貢獻）. Learned arts are kept after
//   leaving the sect; they simply cannot be learned elsewhere.
// - fate: never sold. Rare exploration 機緣秘籍 settled on the
//   server (rollFateManual / attemptFateManual) with a real
//   comprehension risk; a few are the strongest of their tier but
//   carry heart-demon or narrow-use costs.

export type ManualSource = "common" | "sect" | "exclusive" | "fate";

export interface Technique {
  id: string;
  name: string;
  element: string;
  power: number; // damage multiplier (heal/shield: fraction of max HP)
  mp: number;
  cd: number; // turns
  effect: "damage" | "heal" | "shield" | "dot";
  /** Base price; fate arts carry a value for rarity display only. */
  price: number;
  realmReq: number;
  desc: string;
  source: ManualSource;
  /** exclusive only: the one sect that teaches it. */
  sectId?: string;
  /** sect/exclusive: contribution needed before learning. */
  contribReq?: number;
  /** exclusive: 1 = 內門弟子， 2 = 核心弟子. */
  rankReq?: 1 | 2;
}

export interface Xinfa {
  id: string;
  name: string;
  cult: number;
  atk: number;
  hp: number;
  price: number;
  realmReq: number;
  desc: string;
  source: ManualSource;
  sectId?: string;
  contribReq?: number;
  rankReq?: 1 | 2;
}

export const SECT_NAMES: Record<string, string> = {
  qingyun: "青雲宗",
  danxia: "丹霞谷",
  xuantian: "玄天門",
  wanshou: "萬獸山",
  tianji: "天機閣",
  alliance: "散修聯盟",
  founded: "自建宗門",
};

/** Disciple rank ladder by contribution. Rank is derived from
 *  contribution everywhere (client display and server gates), so a
 *  forged sectRank string in a save grants nothing. */
export const RANK_THRESHOLDS = [
  { rank: "外門弟子", contrib: 0 },
  { rank: "內門弟子", contrib: 500 },
  { rank: "核心弟子", contrib: 1500 },
] as const;

export function sectRankFor(contribution: number): string {
  if (contribution >= 1500) return "核心弟子";
  if (contribution >= 500) return "內門弟子";
  return "外門弟子";
}

export function rankLevel(rank: string): number {
  if (rank === "核心弟子") return 2;
  if (rank === "內門弟子") return 1;
  return 0;
}

export const TECHNIQUES: Technique[] = [
  // ---- common: library / palace / market scrolls ----
  { id: "t_jianqi", name: "青雲劍氣", element: "金", power: 1.5, mp: 8, cd: 0, effect: "damage", price: 0, realmReq: 0, desc: "凝氣成劍，鋒銳無匹。", source: "common" },
  { id: "t_huoqiu", name: "火球術", element: "火", power: 1.6, mp: 10, cd: 0, effect: "damage", price: 60, realmReq: 0, desc: "最基礎的火系法術，勝在穩定。", source: "common" },
  { id: "t_shuiren", name: "水刃術", element: "水", power: 1.55, mp: 9, cd: 0, effect: "damage", price: 60, realmReq: 0, desc: "凝水成刃，無孔不入。", source: "common" },
  { id: "t_tengman", name: "藤蔓纏繞", element: "木", power: 1.1, mp: 12, cd: 2, effect: "dot", price: 120, realmReq: 0, desc: "藤蔓束縛敵人，持續造成傷害。", source: "common" },
  { id: "t_huichun", name: "回春訣", element: "木", power: 0.35, mp: 16, cd: 3, effect: "heal", price: 150, realmReq: 0, desc: "運轉木系靈氣，恢復自身氣血。", source: "common" },
  { id: "t_jingang", name: "金剛護體", element: "土", power: 0.4, mp: 14, cd: 3, effect: "shield", price: 150, realmReq: 0, desc: "靈氣化罩，抵擋接下來的傷害。", source: "common" },
  { id: "t_leiyin", name: "雷引術", element: "雷", power: 2.1, mp: 22, cd: 2, effect: "damage", price: 400, realmReq: 1, desc: "引天雷轟擊，威力驚人。", source: "common" },
  { id: "t_bingfeng", name: "冰封千里", element: "冰", power: 2.0, mp: 24, cd: 2, effect: "damage", price: 420, realmReq: 1, desc: "寒氣所至，萬物冰封。", source: "common" },
  { id: "t_fengren", name: "風刃連斬", element: "風", power: 1.9, mp: 18, cd: 1, effect: "damage", price: 380, realmReq: 1, desc: "風刃如雨，連綿不絕。", source: "common" },
  { id: "t_wanjian", name: "萬劍歸宗", element: "金", power: 2.8, mp: 40, cd: 3, effect: "damage", price: 1200, realmReq: 2, desc: "萬劍齊發，劍修絕學。", source: "common" },
  { id: "t_lieyan", name: "烈焰焚天", element: "火", power: 2.9, mp: 42, cd: 3, effect: "damage", price: 1250, realmReq: 2, desc: "烈焰滔天，焚盡八荒。", source: "common" },
  { id: "t_shenguang", name: "太乙神光", element: "光", power: 0.6, mp: 36, cd: 4, effect: "heal", price: 1100, realmReq: 2, desc: "神光普照，生死人肉白骨。", source: "common" },
  { id: "t_hundun", name: "混沌開天", element: "混沌", power: 4.2, mp: 80, cd: 4, effect: "damage", price: 6000, realmReq: 4, desc: "混沌之力重演開天，毀天滅地。", source: "common" },
  { id: "t_jiuxiao", name: "九霄神雷", element: "雷", power: 4.0, mp: 75, cd: 4, effect: "damage", price: 5500, realmReq: 4, desc: "九霄之上的神雷滅世。", source: "common" },
  // ---- sect: taught in any sect library, contribution-gated ----
  { id: "t_yujian", name: "御劍術", element: "金", power: 1.8, mp: 14, cd: 1, effect: "damage", price: 260, realmReq: 1, desc: "宗門傳授的御劍法門，飛劍破空，來去如電。", source: "sect", contribReq: 50 },
  { id: "t_hushan", name: "護山劍陣", element: "金", power: 0.55, mp: 20, cd: 3, effect: "shield", price: 300, realmReq: 1, desc: "引護山大陣之勢凝成劍幕，護身禦敵。", source: "sect", contribReq: 80 },
  { id: "t_ganlin", name: "甘霖普降", element: "水", power: 0.5, mp: 30, cd: 3, effect: "heal", price: 700, realmReq: 2, desc: "宗門療傷法門，甘霖所至，傷勢漸平。", source: "sect", contribReq: 150 },
  { id: "t_jifeng", name: "疾風連刺", element: "風", power: 2.3, mp: 26, cd: 2, effect: "damage", price: 750, realmReq: 2, desc: "身法與劍招合一，連刺如疾風驟雨。", source: "sect", contribReq: 150 },
  { id: "t_zhenyue", name: "鎮嶽印", element: "土", power: 2.7, mp: 36, cd: 3, effect: "damage", price: 1500, realmReq: 3, desc: "凝山嶽之重為印，一印鎮壓妖邪。", source: "sect", contribReq: 300 },
  // ---- exclusive: one sect's own arts, rank-gated ----
  { id: "t_qingming", name: "青冥劍訣", element: "金", power: 2.4, mp: 28, cd: 2, effect: "damage", price: 900, realmReq: 2, desc: "青雲宗內門劍訣，劍光如青冥初開，寒意逼人。", source: "exclusive", sectId: "qingyun", rankReq: 1, contribReq: 500 },
  { id: "t_taixujian", name: "太虛劍意", element: "金", power: 3.6, mp: 58, cd: 4, effect: "damage", price: 2200, realmReq: 3, desc: "青雲宗鎮派劍意，劍未出鞘，意已至敵前。", source: "exclusive", sectId: "qingyun", rankReq: 2, contribReq: 1500 },
  { id: "t_yaowangzhi", name: "藥王指", element: "木", power: 0.55, mp: 32, cd: 3, effect: "heal", price: 850, realmReq: 2, desc: "丹霞谷內門療傷指法，一指點穴，藥氣通脈。", source: "exclusive", sectId: "danxia", rankReq: 1, contribReq: 500 },
  { id: "t_danhuo", name: "九轉丹火", element: "火", power: 1.7, mp: 44, cd: 3, effect: "dot", price: 2000, realmReq: 3, desc: "丹霞谷鎮谷丹火，附骨燃燒，久久不熄。", source: "exclusive", sectId: "danxia", rankReq: 2, contribReq: 1500 },
  { id: "t_xuangang", name: "玄天罡氣", element: "土", power: 0.75, mp: 40, cd: 4, effect: "shield", price: 950, realmReq: 2, desc: "玄天門內門護體罡氣，萬法難侵。", source: "exclusive", sectId: "xuantian", rankReq: 1, contribReq: 500 },
  { id: "t_zixiao", name: "紫霄神雷", element: "雷", power: 4.1, mp: 78, cd: 4, effect: "damage", price: 3200, realmReq: 4, desc: "玄天門鎮派雷法，紫霄之上，神雷滅世。", source: "exclusive", sectId: "xuantian", rankReq: 2, contribReq: 1500 },
  { id: "t_huxiao", name: "虎嘯拳", element: "土", power: 2.3, mp: 24, cd: 1, effect: "damage", price: 800, realmReq: 2, desc: "萬獸山內門拳法，一拳既出，虎嘯山林。", source: "exclusive", sectId: "wanshou", rankReq: 1, contribReq: 500 },
  { id: "t_wanshou", name: "萬獸奔騰", element: "土", power: 3.5, mp: 56, cd: 4, effect: "damage", price: 2100, realmReq: 3, desc: "萬獸山鎮山絕學，喚群獸虛影奔騰碾壓。", source: "exclusive", sectId: "wanshou", rankReq: 2, contribReq: 1500 },
  { id: "t_xingluo", name: "星落棋局", element: "星", power: 1.5, mp: 36, cd: 3, effect: "dot", price: 900, realmReq: 2, desc: "天機閣內門秘術，以星辰為子，困殺敵於棋局。", source: "exclusive", sectId: "tianji", rankReq: 1, contribReq: 500 },
  { id: "t_duanming", name: "天機斷命", element: "暗", power: 3.9, mp: 70, cd: 5, effect: "damage", price: 3000, realmReq: 4, desc: "天機閣鎮閣殺招，窺命數一線，斷人生死。冷卻極長。", source: "exclusive", sectId: "tianji", rankReq: 2, contribReq: 1500 },
  // ---- fate: exploration 機緣秘籍 only, server-settled ----
  { id: "t_xuehe", name: "血河刀法", element: "血", power: 3.0, mp: 30, cd: 2, effect: "damage", price: 2400, realmReq: 2, desc: "魔道秘籍，刀出如血河倒卷。威力驚人，修習者心魔易生。", source: "fate" },
  { id: "t_bingpo", name: "冰魄寒光", element: "冰", power: 2.7, mp: 34, cd: 2, effect: "damage", price: 2200, realmReq: 2, desc: "雪峰古修遺留的冰系秘法，寒光所至，血脈凝凍。", source: "fate" },
  { id: "t_leihuo", name: "雷火雙絕", element: "雷", power: 3.3, mp: 48, cd: 3, effect: "damage", price: 3600, realmReq: 3, desc: "雷火同修的雙絕秘法，爆發凌厲，運功兇險。", source: "fate" },
  { id: "t_qingnang", name: "青囊回天", element: "木", power: 0.8, mp: 55, cd: 4, effect: "heal", price: 3400, realmReq: 3, desc: "醫仙青囊傳承，回天乏術亦可一試。耗靈力極巨。", source: "fate" },
  { id: "t_guixu", name: "太虛歸墟", element: "混沌", power: 4.6, mp: 95, cd: 5, effect: "damage", price: 9000, realmReq: 5, desc: "歸墟之底的太虛秘法，萬法歸墟。冷卻與消耗皆極高。", source: "fate" },
];

export const XINFAS: Xinfa[] = [
  { id: "x_tuna", name: "基礎吐納訣", cult: 1.1, atk: 1, hp: 1, price: 0, realmReq: 0, desc: "入門心法，吐納天地靈氣。", source: "common" },
  { id: "x_qingxin", name: "清心訣", cult: 1.2, atk: 1, hp: 1.05, price: 200, realmReq: 0, desc: "心如止水，心魔難侵。", source: "common" },
  { id: "x_liehuo", name: "烈火真經", cult: 1.3, atk: 1.15, hp: 1, price: 600, realmReq: 1, desc: "火系心法，攻伐凌厲。", source: "common" },
  { id: "x_bishui", name: "碧水長生功", cult: 1.3, atk: 1, hp: 1.25, price: 600, realmReq: 1, desc: "水系心法，綿長養生。", source: "common" },
  { id: "x_jianxin", name: "劍心通明", cult: 1.35, atk: 1.3, hp: 1, price: 1500, realmReq: 2, desc: "劍心通明，萬法皆劍。", source: "common" },
  { id: "x_taiji", name: "太極玄功", cult: 1.5, atk: 1.15, hp: 1.2, price: 3000, realmReq: 3, desc: "陰陽相濟，生生不息。", source: "common" },
  { id: "x_hundun", name: "混沌造化訣", cult: 1.9, atk: 1.3, hp: 1.3, price: 12000, realmReq: 5, desc: "奪天地造化，逆轉陰陽。", source: "common" },
  // ---- sect ----
  { id: "x_ningyuan", name: "凝元功", cult: 1.25, atk: 1.05, hp: 1.05, price: 320, realmReq: 1, desc: "宗門傳授的凝元心法，根基紮實，攻守兼備。", source: "sect", contribReq: 80 },
  { id: "x_yangshen", name: "養神訣", cult: 1.4, atk: 1, hp: 1.15, price: 900, realmReq: 2, desc: "宗門養神法門，神完氣足，心魔難侵。", source: "sect", contribReq: 200 },
  { id: "x_wuxiang", name: "無相心經", cult: 1.55, atk: 1.1, hp: 1.1, price: 1900, realmReq: 3, desc: "宗門上乘心經，無相無我，進境神速。", source: "sect", contribReq: 400 },
  // ---- exclusive （內門傳授） ----
  { id: "x_qingyun", name: "青雲劍心訣", cult: 1.3, atk: 1.35, hp: 1, price: 1000, realmReq: 2, desc: "青雲宗內門心法，人劍合一，攻伐第一。", source: "exclusive", sectId: "qingyun", rankReq: 1, contribReq: 500 },
  { id: "x_danxia", name: "丹霞藥王經", cult: 1.35, atk: 1, hp: 1.3, price: 1000, realmReq: 2, desc: "丹霞谷內門心法，藥氣養身，氣血綿長。", source: "exclusive", sectId: "danxia", rankReq: 1, contribReq: 500 },
  { id: "x_xuantian", name: "玄天道藏", cult: 1.6, atk: 1.05, hp: 1.05, price: 2100, realmReq: 3, desc: "玄天門內門道藏，包羅萬象，修煉神速。", source: "exclusive", sectId: "xuantian", rankReq: 1, contribReq: 500 },
  { id: "x_wanshou", name: "萬獸鍛體訣", cult: 1.15, atk: 1.15, hp: 1.45, price: 1000, realmReq: 2, desc: "萬獸山內門鍛體心法，肉身強橫，氣血如海。", source: "exclusive", sectId: "wanshou", rankReq: 1, contribReq: 500 },
  { id: "x_tianji", name: "天機演算訣", cult: 1.45, atk: 1.2, hp: 1, price: 2000, realmReq: 3, desc: "天機閣內門心法，演算天機，料敵先機。", source: "exclusive", sectId: "tianji", rankReq: 1, contribReq: 500 },
  // ---- fate ----
  { id: "x_xuehai", name: "血海魔功", cult: 1.7, atk: 1.4, hp: 0.95, price: 6000, realmReq: 3, desc: "魔道至高心法，進境與攻伐皆驚人，然氣血虧損、心魔纏身。", source: "fate" },
  { id: "x_hongmeng", name: "鴻蒙紫氣訣", cult: 2.0, atk: 1.25, hp: 1.25, price: 20000, realmReq: 6, desc: "鴻蒙初開的一縷紫氣所化心法，可遇不可求。", source: "fate" },
];

export const TECHNIQUE_BY_ID: Record<string, Technique> = Object.fromEntries(
  TECHNIQUES.map((t) => [t.id, t]),
);
export const XINFA_BY_ID: Record<string, Xinfa> = Object.fromEntries(
  XINFAS.map((x) => [x.id, x]),
);

export const FATE_TECHNIQUES = TECHNIQUES.filter((t) => t.source === "fate");
export const FATE_XINFAS = XINFAS.filter((x) => x.source === "fate");

export function manualSourceLabel(m: { source: ManualSource; sectId?: string }): string {
  switch (m.source) {
    case "sect": return "宗門傳授";
    case "exclusive": return `${SECT_NAMES[m.sectId ?? ""] ?? "宗門"}限定`;
    case "fate": return "機緣秘籍";
    default: return "通用";
  }
}

/** Why this manual cannot be learned here/now, or null when it can.
 *  `facility` is "library" (own sect) or "palace" (royal, common
 *  only). Realm and price are checked by the caller. The server
 *  validator re-checks the same gates from the previous save, so a
 *  client that skips this still cannot learn across the line. */
export function manualGate(
  m: { source: ManualSource; sectId?: string; contribReq?: number; rankReq?: 1 | 2 },
  s: { sectId: string | null; contribution: number },
  facility: string,
): string | null {
  if (m.source === "fate") return "機緣秘籍不可購買，深入歷練或有奇遇";
  if (m.source === "common") return null;
  if (facility !== "library" || !s.sectId) {
    return m.source === "exclusive"
      ? `需拜入${SECT_NAMES[m.sectId ?? ""] ?? "宗門"}後於藏經閣學習`
      : "需拜入宗門後於藏經閣學習";
  }
  if (m.source === "exclusive" && s.sectId !== m.sectId) {
    return `${SECT_NAMES[m.sectId ?? ""] ?? "他宗"}限定功法，本宗藏經閣不傳`;
  }
  if (m.rankReq && rankLevel(sectRankFor(s.contribution)) < m.rankReq) {
    return `需晉升${m.rankReq === 2 ? "核心弟子" : "內門弟子"}（貢獻 ${m.contribReq ?? 0}）`;
  }
  if ((m.contribReq ?? 0) > s.contribution) {
    return `需貢獻 ${m.contribReq}（現有 ${Math.floor(s.contribution)}）`;
  }
  return null;
}

/** Low-realm arts fall behind as you advance: a 練氣 art's 法門
 *  cannot carry 元嬰靈力， so its effective power decays by realm
 *  gap (floored, never useless — cheap filler stays filler, but it
 *  stops competing with arts of your own realm). Applies to every
 *  effect kind in exploration battle and duels alike; the UI shows
 *  the decayed number wherever the raw one was shown. */
export function techniqueFalloff(realmIdx: number, realmReq: number): number {
  const gap = Math.max(0, realmIdx - realmReq);
  return Math.max(0.35, 1 - 0.13 * gap);
}

export function effectivePower(t: Technique, realmIdx: number): number {
  return t.power * techniqueFalloff(realmIdx, t.realmReq);
}
