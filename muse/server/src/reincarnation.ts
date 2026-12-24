// Shared reincarnation formulas: death jade, soul wear, legacy
// accumulation and battle-defeat death risk. Pure module (no imports)
// used by client display and server settlement alike.
//
// Wording rules (player-facing):
// - General death = 肉身殞落, soul remains, reincarnation possible.
// - 魂飛魄散 is ONLY the soul-too-thin ending: no reincarnation, a
//   new cycle （新的人生） must begin, best life enters the 英靈榜.
// - 身死道消 describes a violent death (tribulation / top enemy /
//   wrong choice); the soul can still reincarnate unless it is also
//   魂飛魄散.

export interface LegacySnapshot {
  points: number;
  level: number;
  cultMul: number;
  luckMul: number;
  bestRealmIdx: number;
  pastEquipDefIds: string[];
  pastEquipNames: string[];
  pastTechniques: string[];
  pastXinfa: string[];
}

export const EMPTY_LEGACY: LegacySnapshot = {
  points: 0, level: 0, cultMul: 1, luckMul: 1, bestRealmIdx: 0,
  pastEquipDefIds: [], pastEquipNames: [], pastTechniques: [], pastXinfa: [],
};

/** Legacy level from accumulated points; bonuses are capped so
 *  reincarnation can never snowball without bound. */
export function legacyFromPoints(points: number): { level: number; cultMul: number; luckMul: number } {
  const level = Math.max(0, Math.min(10, Math.floor(Math.sqrt(Math.max(0, points) / 12))));
  return {
    level,
    cultMul: Math.round((1 + level * 0.02) * 100) / 100, // cap +20%
    luckMul: Math.round((1 + level * 0.03) * 100) / 100, // cap +30%
  };
}

/** Points one settled life contributes to the next lives of the cycle. */
export function legacyPointsForLife(args: {
  realmIdx: number; layer: number; kills: number; explorations: number; breakthroughs: number;
}): number {
  const realmPts = [2, 6, 16, 30, 48, 70, 96, 128, 168, 220][Math.max(0, Math.min(9, args.realmIdx))] ?? 2;
  return Math.round(
    realmPts + args.layer +
    Math.min(20, Math.floor(args.kills / 3)) +
    Math.min(15, Math.floor(args.explorations / 2)) +
    Math.min(20, args.breakthroughs),
  );
}

/**
 * Death-settlement jade. Only from 金丹 (realmIdx >= 2): below that a
 * death pays exactly 0, so repeated voluntary death cannot farm
 * reroll currency. Voluntary 兵解 pays 70%; natural / battle /
 * tribulation death pays in full.
 */
export function deathJadeReward(args: {
  realmIdx: number; layer: number; kills: number; explorations: number; age: number;
  voluntary: boolean;
}): number {
  if (args.realmIdx < 2) return 0;
  const base = [0, 0, 30, 55, 90, 140, 210, 320, 480, 800][Math.min(9, args.realmIdx)] ?? 30;
  const full = base +
    Math.max(1, Math.min(9, args.layer)) * 3 +
    Math.min(30, Math.floor(Math.max(0, args.kills) / 2)) +
    Math.min(20, Math.floor(Math.max(0, args.explorations))) +
    Math.min(20, Math.floor(Math.max(0, args.age) / 50));
  return args.voluntary ? Math.floor(full * 0.7) : full;
}

export function isVoluntaryDeath(cause: string): boolean {
  return cause.includes("主動兵解");
}

/**
 * Soul wear from one death. Higher-realm souls are sturdier; dying
 * young and low (especially voluntary) wears the soul fastest.
 */
export function soulWearForDeath(args: { realmIdx: number; voluntary: boolean }): number {
  const base = args.realmIdx >= 4 ? 4 : args.realmIdx >= 2 ? 7 : args.realmIdx === 1 ? 11 : 14;
  return base + (args.voluntary && args.realmIdx < 2 ? 4 : 0);
}

export interface SoulStatus {
  label: string;
  tone: "good" | "warn" | "danger";
  /** Estimated further reincarnations at a typical wear of 9/death. */
  estLivesLeft: number;
  /** 魂飛魄散 chance (%) if the player dies at this integrity. */
  scatterChance: number;
  desc: string;
}

/** Scatter chance once integrity after wear is at/below the thin band. */
export function scatterChanceAt(integrityAfterWear: number): number {
  if (integrityAfterWear <= 0) return 100;
  if (integrityAfterWear <= 12) return 50;
  if (integrityAfterWear <= 24) return 25;
  return 0;
}

export function soulStatus(integrity: number): SoulStatus {
  const v = Math.max(0, Math.min(100, Math.round(integrity)));
  const estLivesLeft = Math.max(0, Math.ceil((v - 24) / 9));
  if (v > 60) {
    return {
      label: "魂魄凝實", tone: "good", estLivesLeft, scatterChance: 0,
      desc: "肉身殞落後靈魂尚存，可安心轉世。",
    };
  }
  if (v > 36) {
    return {
      label: "魂魄微損", tone: "warn", estLivesLeft, scatterChance: 0,
      desc: "轉世次數漸多，魂魄開始變薄；修至金丹以上再殞落，損耗較小。",
    };
  }
  if (v > 24) {
    return {
      label: "魂魄薄弱", tone: "danger", estLivesLeft, scatterChance: 25,
      desc: "魂魄已薄弱：下一次死亡損耗後若跌入瀕散帶，有機會魂飛魄散、無法轉世，須開啟新的人生。",
    };
  }
  return {
    label: "魂魄瀕散", tone: "danger", estLivesLeft: 0,
    scatterChance: scatterChanceAt(v - 9),
    desc: "魂魄瀕臨消散：下一次死亡很可能魂飛魄散、無法轉世，該輪最高一世將納入英靈榜，須開啟新的人生。",
  };
}

/**
 * Battle-defeat death （身死道消） risk when a lethal blow lands.
 * Never certain: realm gap, top-enemy status, HP before the blow,
 * preparation (healing pills / protective artifact) and flee attempts
 * all move it. Shown as a warning before engaging top enemies.
 */
export function battleDefeatDeathChance(args: {
  realmIdx: number; enemyTier: number; top: boolean;
  hpFracBefore: number; hasPill: boolean; hasArtifact: boolean; fleeAttempts: number;
}): number {
  const gap = args.enemyTier - args.realmIdx;
  let chance = 6 + gap * 9 + (args.top ? 10 : 0);
  if (args.hpFracBefore < 0.25) chance += 10;
  else if (args.hpFracBefore < 0.5) chance += 5;
  if (args.hasPill) chance -= 5;
  if (args.hasArtifact) chance -= 5;
  chance -= Math.min(8, Math.max(0, args.fleeAttempts) * 4);
  return Math.max(2, Math.min(65, Math.round(chance)));
}

export interface TopEnemy {
  id: string;
  name: string;
  tier: number;
  scale: number;
  weakness: string;
  locIds: string[];
  dropDefId: string;
  dropClue: string;
  warning: string;
}

/** 頂尖敵人： named apex foes of the dangerous regions. */
export const TOP_ENEMIES: TopEnemy[] = [
  { id: "top_wolf_king", name: "青冥狼王", tier: 1, scale: 1.7, weakness: "火", locIds: ["qingming"], dropDefId: "drop_hulu", dropClue: "傳聞狼王巢中藏有斬仙葫蘆", warning: "狼嚎震山，群狼俯首——狼王親至。" },
  { id: "top_water_lord", name: "碧波水君", tier: 2, scale: 1.8, weakness: "雷", locIds: ["bibo"], dropDefId: "drop_hunyuan_umbrella", dropClue: "水君傘下混元氣流轉，似是混元傘", warning: "湖面無風起浪，水君踏浪而來。" },
  { id: "top_black_commander", name: "黑衣統領", tier: 2, scale: 1.8, weakness: "金", locIds: ["tianjing"], dropDefId: "drop_pojun_halberd", dropClue: "統領手中破軍戟煞氣逼人", warning: "屋簷上黑影一閃，殺氣鎖定了你。" },
  { id: "top_bear_king", name: "裂地熊王", tier: 3, scale: 1.9, weakness: "木", locIds: ["wanshoulin"], dropDefId: "drop_liekong_shuttle", dropClue: "熊王洞中曾有裂空梭的光芒", warning: "大地微震，裂地熊王人立而起。" },
  { id: "top_fire_lizard", name: "炎火蜥王", tier: 3, scale: 1.9, weakness: "水", locIds: ["yanhuo"], dropDefId: "drop_jiaolong_sword", dropClue: "蜥王吞過蛟龍劍，劍身未熔", warning: "熱浪撲面，炎火蜥王自熔岩中抬頭。" },
  { id: "top_bandit_lord", name: "黑風寨主", tier: 4, scale: 2.0, weakness: "風", locIds: ["heifeng"], dropDefId: "drop_tianlei_sword", dropClue: "寨主奪來的天雷劍雷紋流轉", warning: "黑風驟起，寨主提刀立於嶺上。" },
  { id: "top_ice_phoenix", name: "冰晶鳳王", tier: 4, scale: 2.0, weakness: "火", locIds: ["xueyu"], dropDefId: "drop_zixiao_robe", dropClue: "鳳王羽下壓著紫霄仙衣", warning: "寒風如刀，冰晶鳳王展開雙翼。" },
  { id: "top_jiao_king", name: "雲夢蛟王", tier: 5, scale: 2.1, weakness: "雷", locIds: ["yunmeng"], dropDefId: "drop_hundun_orb", dropClue: "蛟王口銜混沌珠，混沌氣瀰漫", warning: "大澤翻湧，雲夢蛟王破水而出。" },
  { id: "top_ghost_king", name: "幽冥鬼王", tier: 6, scale: 2.2, weakness: "光", locIds: ["youming"], dropDefId: "drop_jiuxiao_tower", dropClue: "鬼王殿中九霄玲瓏塔鎮壓亡魂", warning: "陰風怒號，幽冥鬼王自殿中走出。" },
  { id: "top_dragon_soul", name: "真龍殘魂", tier: 7, scale: 2.3, weakness: "冰", locIds: ["longyuan"], dropDefId: "drop_taiji_diagram", dropClue: "殘魂守著太極圖，陰陽二氣流轉", warning: "龍威如山，真龍殘魂睜開雙眼。" },
  { id: "top_blood_guardian", name: "血煞教護法", tier: 4, scale: 2.0, weakness: "木", locIds: ["heifeng", "youming"], dropDefId: "drop_zhaohun_banner", dropClue: "護法手中招魂幡陰氣森森", warning: "血霧瀰漫，血煞教護法攔住去路。" },
  { id: "top_puppet_king", name: "古戰傀儡王", tier: 5, scale: 2.1, weakness: "土", locIds: ["youming", "longyuan"], dropDefId: "drop_kaitian_axe", dropClue: "傀儡王核心旁插著開天斧", warning: "地面震動，古戰傀儡王緩緩站起。" },
];

export function topEnemiesFor(locId: string): TopEnemy[] {
  return TOP_ENEMIES.filter((t) => t.locIds.includes(locId));
}
