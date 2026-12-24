// Rotating market （坊市輪換） logic.
//
// One deterministic batch per 15-minute server-time bucket and region:
// refreshing cannot reroll, every player sees the same batch and the
// same global stock, and prices drift a little each rotation. Only
// listed goods are ever shown — unlisted goods reveal neither name nor
// price. Basic consumables （回春丹/乾糧） stay in a permanent staple
// corner so an injured player is never stuck without medicine. Rare
// pills, techniques, artifacts and intel rotate in region pools: a
// player only sees goods from regions they have explored (their local
// neighbourhood), and market intel is old, nearby intel only, matching
// the intel-locality rules.

import { num, str, type Doc } from "./validate";
import {
  ARTIFACT_PRICE_MUL, buyPriceMul, INTEL_PRICE_MUL,
  learnPriceMul, STAPLE_PRICE_MUL,
} from "./pricing";
import { REALM_NAMES, pickDropDef } from "./equipment";
import { TECHNIQUES } from "./manuals";

export const MARKET_BUCKET_MS = 15 * 60 * 1000;

export interface MarketSeed {
  id: string;
  bucket: number;
  region: string;
  kind: "item" | "technique" | "artifact" | "intel";
  refId: string;
  name: string;
  desc: string;
  price: number;
  stock: number;
  payload: Record<string, unknown>;
}

export const REGION_NAMES: Record<string, string> = {
  qingming: "青冥山脈", bibo: "碧波澤國", tianjing: "帝都天京",
  wanshoulin: "萬獸林", yanhuo: "炎火荒原", heifeng: "黑風嶺",
  xueyu: "雪域天山", yunmeng: "雲夢大澤", youming: "幽冥古戰場",
  longyuan: "龍淵海眼",
};
const REGION_COORDS: Record<string, { x: number; y: number; danger: number }> = {
  qingming: { x: 30, y: 42, danger: 1 }, bibo: { x: 66, y: 44, danger: 2 },
  tianjing: { x: 64, y: 60, danger: 1 }, wanshoulin: { x: 78, y: 26, danger: 3 },
  yanhuo: { x: 16, y: 68, danger: 4 }, heifeng: { x: 44, y: 30, danger: 4 },
  xueyu: { x: 20, y: 14, danger: 5 }, yunmeng: { x: 52, y: 66, danger: 5 },
  youming: { x: 84, y: 78, danger: 6 }, longyuan: { x: 36, y: 90, danger: 8 },
};
/** Region suitable realm (mirrors client LOCATIONS tier): market
 *  equipment pools layer by region like exploration drops. */
const REGION_TIER: Record<string, number> = {
  qingming: 0, tianjing: 0, bibo: 1, wanshoulin: 1, yanhuo: 2,
  heifeng: 2, xueyu: 3, yunmeng: 3, youming: 4, longyuan: 6,
};
const INTEL_PRICE: Record<string, number> = {
  yanhuo: 150, heifeng: 200, xueyu: 350, yunmeng: 400, youming: 600, longyuan: 1200,
};

export const ITEM_INFO: Record<string, { name: string; price: number; desc: string }> = {
  herb_lingcao: { name: "靈草", price: 6, desc: "蘊含微薄靈氣的常見靈草，煉丹基礎材料。" },
  herb_zhuguo: { name: "朱果", price: 25, desc: "赤紅如火的靈果，直接服用亦可增進修為。" },
  herb_xuelian: { name: "雪蓮", price: 160, desc: "生於雪峰之巔，煉製高階丹藥的主藥。" },
  herb_huolingzhi: { name: "火靈芝", price: 140, desc: "火屬性靈芝，藥性猛烈。" },
  herb_longxian: { name: "龍涎草", price: 400, desc: "傳說沾染龍涎而生的奇草，價值連城。" },
  pill_juqi: { name: "聚氣丹", price: 30, desc: "服用後修為大漲。" },
  pill_huichun: { name: "回春丹", price: 35, desc: "恢復大量氣血。" },
  pill_ningshen: { name: "凝神丹", price: 60, desc: "凝神靜氣，化解心魔。" },
  pill_pojing: { name: "破境丹", price: 320, desc: "下一次突破成功率 +15%。" },
  pill_hujie: { name: "護劫丹", price: 550, desc: "下一次渡天劫成功率 +20%。" },
  pill_jiuzhuan: { name: "九轉金丹", price: 4000, desc: "傳說中的仙丹，修為暴漲。" },
  pill_xisui: { name: "洗髓丹", price: 800, desc: "珍稀丹藥：服用前攤開成功率與風險，成功靈根升一階（最高雙靈根）或體質改善／凡體覺醒（最高純陽之體），一生成功次數有限，洗不到天靈根與先天道體以上；失敗重傷、心魔大增，極低機率身死。價格昂貴，坊市極少上架。" },
  mat_yaodan: { name: "妖丹", price: 40, desc: "妖獸內丹，煉丹鍛造皆可用。" },
  mat_shougu: { name: "獸骨", price: 12, desc: "堅硬的妖獸骨骼，鍛造材料。" },
  mat_xuantie: { name: "玄鐵", price: 45, desc: "沉重堅硬的礦石，鍛造兵器的上佳材料。" },
  mat_hanyu: { name: "寒玉", price: 220, desc: "觸手冰涼的靈玉，煉器材料。" },
  mat_longlin: { name: "龍鱗", price: 900, desc: "蛟龍之鱗，刀槍不入。" },
  loot_pimao: { name: "妖獸皮毛", price: 18, desc: "完整的妖獸皮毛，可賣給坊市。" },
  loot_lingkuang: { name: "靈礦碎片", price: 35, desc: "蘊含靈氣的礦石碎片。" },
  loot_gudong: { name: "古修遺物", price: 450, desc: "古修士遺留的器物，收藏家願出高價。" },
  food_ganliang: { name: "乾糧", price: 3, desc: "行走江湖的乾糧，服用恢復少許氣血。" },
};

// Only common arts circulate as market scrolls: sect-taught,
// sect-exclusive and fate manuals are never sold here.
export const TECHNIQUE_INFO: Record<string, { name: string; price: number; realmReq: number; desc: string }> =
  Object.fromEntries(
    TECHNIQUES
      .filter((t) => t.source === "common" && t.price > 0)
      .map((t) => [t.id, { name: t.name, price: t.price, realmReq: t.realmReq, desc: t.desc }]),
  );

// Region pools: local specialties first, then general rare goods whose
// appearance is weighted by regional danger.
const REGION_ITEMS: Record<string, string[]> = {
  qingming: ["herb_lingcao", "mat_shougu", "loot_pimao", "herb_zhuguo"],
  bibo: ["herb_zhuguo", "mat_yaodan", "herb_lingcao"],
  tianjing: ["loot_lingkuang", "herb_zhuguo", "pill_juqi", "pill_ningshen"],
  wanshoulin: ["mat_yaodan", "herb_huolingzhi", "mat_shougu", "loot_pimao"],
  yanhuo: ["herb_huolingzhi", "mat_xuantie", "loot_lingkuang"],
  heifeng: ["mat_yaodan", "loot_gudong", "mat_hanyu"],
  xueyu: ["herb_xuelian", "mat_hanyu", "mat_yaodan"],
  yunmeng: ["herb_longxian", "mat_longlin", "herb_zhuguo"],
  youming: ["loot_gudong", "mat_hanyu", "mat_yaodan"],
  longyuan: ["mat_longlin", "herb_longxian", "loot_gudong"],
};
const REGION_TECHNIQUES: Record<string, string[]> = {
  qingming: ["t_tengman", "t_jingang", "t_wanjian"],
  bibo: ["t_shuiren", "t_huichun"],
  tianjing: ["t_jingang", "t_shenguang", "t_huoqiu"],
  wanshoulin: ["t_tengman", "t_fengren"],
  yanhuo: ["t_huoqiu", "t_lieyan"],
  heifeng: ["t_leiyin", "t_fengren"],
  xueyu: ["t_bingfeng", "t_shuiren"],
  yunmeng: ["t_shuiren", "t_shenguang"],
  youming: ["t_leiyin", "t_hundun"],
  longyuan: ["t_jiuxiao", "t_hundun"],
};
const RARE_GATES: Record<string, { rep: number; contrib: number }> = {
  herb_huolingzhi: { rep: 20, contrib: 80 },
  herb_xuelian: { rep: 50, contrib: 200 },
  mat_hanyu: { rep: 80, contrib: 300 },
  herb_longxian: { rep: 100, contrib: 400 },
  mat_longlin: { rep: 120, contrib: 500 },
  loot_gudong: { rep: 60, contrib: 250 },
  pill_pojing: { rep: 30, contrib: 100 },
  pill_hujie: { rep: 60, contrib: 250 },
  pill_jiuzhuan: { rep: 150, contrib: 800 },
  pill_xisui: { rep: 120, contrib: 600 },
};

export function marketBucket(now: number): number {
  return Math.floor(now / MARKET_BUCKET_MS);
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Per-good appearance chance each rotation: every candidate rolls on
// its own, so common materials show up often, rare pills and treasures
// only now and then. A region lists at most MAX_PER_REGION goods, so a
// batch stays sparse — exploring more regions widens the shelf.
const MAX_PER_REGION = 2;
const ITEM_CHANCE: Record<string, number> = {
  herb_lingcao: 0.34, mat_shougu: 0.31, loot_pimao: 0.28,
  herb_zhuguo: 0.22, mat_yaodan: 0.22, loot_lingkuang: 0.2,
  mat_xuantie: 0.18, pill_juqi: 0.2,
  pill_ningshen: 0.15, herb_huolingzhi: 0.13, loot_gudong: 0.11,
  mat_hanyu: 0.1, herb_xuelian: 0.1,
  pill_pojing: 0.08, pill_hujie: 0.055,
  herb_longxian: 0.045, mat_longlin: 0.045,
  pill_jiuzhuan: 0.02,
  pill_xisui: 0.012,
};
// Pills that can drift into any region's pool (not just local produce).
const DRIFTING_PILLS = ["pill_juqi", "pill_ningshen", "pill_pojing", "pill_hujie"];

function techniqueChance(price: number): number {
  if (price <= 150) return 0.12;
  if (price <= 450) return 0.07;
  if (price <= 1300) return 0.035;
  return 0.015;
}

/** Rarity label derived from a good's appearance chance. */
export function rarityLabel(chance: number): string {
  if (chance >= 0.3) return "常見";
  if (chance >= 0.15) return "少見";
  if (chance >= 0.06) return "稀有";
  return "珍稀";
}

/**
 * Deterministic batch for one bucket: same for every player, refresh
 * cannot reroll. Pity: a region that has gone several batches without
 * a rare （稀有/珍稀） good gets its rare chances boosted, more each dry
 * batch, so good stock eventually turns up. The streak is derived
 * from earlier buckets' base batches — still a pure function of the
 * bucket number, decided entirely on the server.
 */
export function generateBucketListings(bucket: number): MarketSeed[] {
  const boost: Record<string, number> = {};
  const prevBatches = [1, 2, 3, 4, 5, 6].map((back) => generateBatch(bucket - back, {}));
  for (const region of Object.keys(REGION_NAMES)) {
    let dry = 0;
    for (const prev of prevBatches) {
      const hadRare = prev.some(
        (s) => s.region === region &&
          (s.payload.rarity === "稀有" || s.payload.rarity === "珍稀"),
      );
      if (hadRare) break;
      dry++;
    }
    boost[region] = Math.min(2.2, 1 + dry * 0.3);
  }
  return generateBatch(bucket, boost);
}

function generateBatch(bucket: number, pityBoost: Record<string, number>): MarketSeed[] {
  const out: MarketSeed[] = [];
  for (const region of Object.keys(REGION_NAMES)) {
    const rand = prng(hashSeed(`market:${bucket}:${region}`));
    const danger = REGION_COORDS[region]?.danger ?? 1;
    const fluctuate = (base: number, spread = 0.15) =>
      Math.max(1, Math.round(base * (1 + (rand() * 2 - 1) * spread)));
    // Candidates that passed their own appearance roll, each with a
    // random priority so the per-region cap doesn't favour one kind.
    const passed: { seed: MarketSeed; priority: number }[] = [];
    const offer = (chance: number, make: () => MarketSeed) => {
      if (rand() < chance) passed.push({ seed: make(), priority: rand() });
    };

    // Local produce + drifting pills (九轉金丹 only in dangerous markets;
    // 洗髓丹珍稀，只在金丹以上險地坊市以極低機率出現，價格昂貴).
    const itemPool = [...new Set([...(REGION_ITEMS[region] ?? []), ...DRIFTING_PILLS])];
    if (danger >= 5) itemPool.push("pill_jiuzhuan");
    if (danger >= 4) itemPool.push("pill_xisui");
    const boost = pityBoost[region] ?? 1;
    for (const refId of itemPool) {
      const base = ITEM_CHANCE[refId] ?? 0.15;
      // Dangerous regions attract rarer goods a little more often;
      // pity lifts rare chances after dry batches. Rarity label and
      // stock stay tied to the good's inherent chance.
      const chance = base < 0.2 ? base * (0.7 + danger * 0.12) : base;
      const rollChance = chance < 0.15 ? Math.min(0.6, chance * boost) : chance;
      offer(rollChance, () => {
        const info = ITEM_INFO[refId]!;
        const rare = !!RARE_GATES[refId];
        // The rarer the good, the steeper the asking price.
        const premium = chance < 0.15 ? 1 + (0.15 - chance) * 1.2 : 1;
        return {
          id: `${bucket}:v2:${region}:item:${refId}`,
          bucket, region, kind: "item", refId,
          name: info.name,
          desc: `${info.desc}（${REGION_NAMES[region]}貨源）`,
          price: fluctuate(info.price * 2.2 * premium * buyPriceMul(info.price), rare ? 0.2 : 0.15),
          stock: chance >= 0.3 ? 2 + Math.floor(rand() * 2)
            : chance >= 0.12 ? 1 + Math.floor(rand() * 2) : 1,
          payload: { rarity: rarityLabel(chance) },
        };
      });
    }

    // At most one technique scroll per region per batch.
    const techPool = [...(REGION_TECHNIQUES[region] ?? [])];
    for (let i = techPool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [techPool[i], techPool[j]] = [techPool[j]!, techPool[i]!];
    }
    for (const refId of techPool) {
      const info = TECHNIQUE_INFO[refId]!;
      const chance = techniqueChance(info.price);
      const rollChance = chance < 0.15 ? Math.min(0.6, chance * boost) : chance;
      if (rand() >= rollChance) continue;
      passed.push({
        priority: rand(),
        seed: {
          id: `${bucket}:v3:${region}:technique:${refId}`,
          bucket, region, kind: "technique", refId,
          name: `功法《${info.name}》`,
          desc: `${info.desc}（${REGION_NAMES[region]}流出）`,
          price: fluctuate(info.price * 1.15 * learnPriceMul(info.price)),
          stock: 1,
          payload: { realmReq: info.realmReq, basePrice: info.price, rarity: rarityLabel(chance) },
        },
      });
      break;
    }

    // A catalog equipment piece now and then; richer in dangerous
    // regions. Fixed definition: name, realm requirement, stats and
    // artifact kind are exactly what the buyer receives.
    const artifactChance = 0.12 + danger * 0.015;
    offer(artifactChance, () => {
      const tier = REGION_TIER[region] ?? 0;
      // Soft cap at region tier + 1: higher pieces are not banned
      // from the stall, just sharply rarer per extra realm.
      const def = pickDropDef(tier, rand, { maxRealmReq: tier + 1 });
      const kindText = def.kind === "normal"
        ? `普通攻擊類，普攻傷害+${def.grade === "仙器" ? 65 : def.grade === "寶器" ? 50 : def.grade === "靈器" ? 32 : 18}%。`
        : def.kind === "skill"
          ? `技能傷害類，技能傷害+${def.grade === "仙器" ? 65 : def.grade === "寶器" ? 50 : def.grade === "靈器" ? 32 : 18}%。`
          : "";
      return {
        id: `${bucket}:v4:${region}:artifact:${def.id}`,
        bucket, region, kind: "artifact", refId: def.id,
        name: def.name,
        desc: `${REALM_NAMES[def.realmReq]}期・${def.grade}${def.slot === "weapon" ? "武器" : def.slot === "armor" ? "防具" : def.slot === "accessory" ? "飾品" : "法寶"}${kindText}攻擊+${def.atk}，氣血+${def.hp}${def.cultMul > 1 ? `，修煉速度+${Math.round((def.cultMul - 1) * 100)}%` : ""}。跨境界強穿有反噬風險。（${REGION_NAMES[region]}貨源）`,
        price: fluctuate((def.atk * 16 + def.hp * 3.5 + 60) * ARTIFACT_PRICE_MUL, 0.18),
        stock: 1,
        payload: {
          defId: def.id, slot: def.slot, grade: def.grade, realmReq: def.realmReq,
          equipRarity: def.rarity, atk: def.atk, hp: def.hp, cultMul: def.cultMul,
          iconVariant: def.iconVariant,
          ...(def.kind ? { kind: def.kind } : {}),
          rarity: rarityLabel(artifactChance),
        },
      };
    });

    // Old intel about this very region, sold only to players for whom
    // it is nearby and not yet verified. Name stays hidden pre-buy.
    if (INTEL_PRICE[region]) {
      const intelChance = 0.18;
      offer(intelChance, () => ({
        id: `${bucket}:v2:${region}:intel:${region}`,
        bucket, region, kind: "intel", refId: region,
        name: "鄰近舊情報",
        desc: "坊市舊記載：鄰近一處險地的兇險與產出，買下後揭曉名稱；記載可能已過時，親自歷練才能核實。",
        price: fluctuate((INTEL_PRICE[region] ?? 200) * 0.65 * INTEL_PRICE_MUL),
        stock: 1 + Math.floor(rand() * 2),
        payload: { danger, rarity: rarityLabel(intelChance) },
      }));
    }

    passed.sort((a, b) => a.priority - b.priority);
    // 少而精： a region usually shows a single good, sometimes two.
    const keep = passed.length > 1 && rand() < 0.35 ? MAX_PER_REGION : 1;
    out.push(...passed.slice(0, keep).map((p) => p.seed));
  }
  return out;
}

export const STAPLES: { refId: string; price: number }[] = [
  { refId: "pill_huichun", price: Math.round(ITEM_INFO.pill_huichun!.price * 2.2 * STAPLE_PRICE_MUL) },
  { refId: "food_ganliang", price: Math.round(ITEM_INFO.food_ganliang!.price * 2.2 * STAPLE_PRICE_MUL) },
];

/** Regions whose goods this player may see: explored (local) regions. */
export function localRegions(state: Doc): string[] {
  const explored = Array.isArray(state.explored)
    ? (state.explored as string[]).filter((r) => REGION_NAMES[r])
    : [];
  return explored.length > 0 ? explored : ["qingming", "bibo", "tianjing", "wanshoulin"];
}

/**
 * Whether a listing is visible to this player. Goods: region explored.
 * Intel: target not yet verified, within local range of an explored
 * anchor, and not beyond what a roadside market would know (danger ≤5).
 */
export function listingVisible(state: Doc, listing: { region: string; kind: string; refId: string }): boolean {
  const explored = new Set(localRegions(state));
  if (listing.kind !== "intel") return explored.has(listing.region);
  const stale = new Set(Array.isArray(state.intelStale) ? (state.intelStale as string[]) : []);
  if (explored.has(listing.refId) && !stale.has(listing.refId)) return false;
  const target = REGION_COORDS[listing.refId];
  if (!target || target.danger > 5) return false;
  return [...explored].some((anchor) => {
    const a = REGION_COORDS[anchor];
    return a ? Math.hypot(a.x - target.x, a.y - target.y) <= 42 : false;
  });
}

export function playerMarkup(state: Doc): number {
  if (str(state.birthplace) === "royal") return 0.8;
  // 散修聯盟江湖互助： members trade at list price, no sect markup —
  // the alliance's edge, traded against having almost no facilities.
  if (str(state.sectId) === "alliance") return 1.0;
  return state.sectId ? 1.1 : 1.3;
}

/** Gate text when the player may not buy yet, else null. */
export function gateFor(
  state: Doc,
  listing: { kind: string; refId: string; payload: Record<string, unknown> },
): string | null {
  const rep = num(state.reputation) + (str(state.birthplace) === "royal" ? 40 : 0);
  const contrib = num(state.contribution);
  if (listing.kind === "item") {
    const gate = RARE_GATES[listing.refId];
    if (gate && rep < gate.rep && contrib < gate.contrib) {
      return `稀有貨需聲望${gate.rep}或貢獻${gate.contrib}`;
    }
  }
  if (listing.kind === "technique") {
    const realmReq = num(listing.payload.realmReq);
    if (num(state.realmIdx) < realmReq) return "境界不足，尚不能修習";
    const basePrice = num(listing.payload.basePrice);
    if (basePrice >= 3000 && rep < 100 && contrib < 800) return "需聲望100或貢獻800";
    if (basePrice >= 1000 && rep < 50 && contrib < 300) return "需聲望50或貢獻300";
    if (basePrice >= 400 && rep < 20 && contrib < 100) return "需聲望20或貢獻100";
    const techniques = Array.isArray(state.techniques) ? (state.techniques as string[]) : [];
    if (techniques.includes(listing.refId)) return "已學得此功法";
  }
  if (listing.kind === "artifact") {
    const equipment = Array.isArray(state.equipment) ? state.equipment : [];
    if (equipment.length >= 190) return "背包裝備已滿";
  }
  return null;
}

export function listingCategory(listing: { kind: string; refId: string }): string {
  if (listing.kind === "technique") return "cat:technique";
  if (listing.kind === "artifact") return "cat:artifact";
  if (listing.kind === "intel") return "cat:intel";
  if (["pill_pojing", "pill_hujie", "pill_jiuzhuan", "pill_ningshen", "pill_xisui"].includes(listing.refId)) {
    return "cat:rare-pill";
  }
  return "cat:material";
}

export const WISH_CATEGORIES: { key: string; label: string }[] = [
  { key: "cat:rare-pill", label: "稀有丹藥" },
  { key: "cat:technique", label: "功法" },
  { key: "cat:artifact", label: "法寶裝備" },
  { key: "cat:intel", label: "地區情報" },
  { key: "cat:material", label: "珍稀素材" },
];

export function validWishKey(key: string): boolean {
  if (WISH_CATEGORIES.some((c) => c.key === key)) return true;
  const [kind, ref] = key.split(":", 2);
  if (kind === "item") return !!ITEM_INFO[ref ?? ""];
  if (kind === "technique") return !!TECHNIQUE_INFO[ref ?? ""];
  if (kind === "artifact" || kind === "intel") return (ref ?? "").length > 0 && (ref ?? "").length <= 40;
  return false;
}
