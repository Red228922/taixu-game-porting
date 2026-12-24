// Sect disciples （弟子堂）: shared pure module for client display
// and server settlement. Each sect has a named pool; who is in the
// hall rotates on server time (30-minute buckets, deterministic —
// refreshing never rerolls). Established relationships are not
// washed away by rotation: the server pins the player's closest
// disciples into every rotation (see listSectDisciples), affinity
// is server-recorded per life, and interactions are server-settled
// with per-disciple cooldowns so affinity cannot be farmed.

export type DiscipleTrait = "悟道" | "豪爽" | "沉穩" | "勤勉" | "機敏" | "溫厚";

export interface Disciple {
  name: string;
  realmIdx: number;
  layer: number;
  female: boolean;
  trait: DiscipleTrait;
  note: string;
}

const d = (
  name: string, realmIdx: number, layer: number, female: boolean,
  trait: DiscipleTrait, note: string,
): Disciple => ({ name, realmIdx, layer, female, trait, note });

export const DISCIPLE_POOLS: Record<string, Disciple[]> = {
  qingyun: [
    d("沈青崖", 2, 3, false, "沉穩", "大師兄，劍道天才，性情冷峻。"),
    d("陸小漁", 1, 7, true, "機敏", "活潑好動，最愛下山歷練。"),
    d("顧長風", 1, 2, false, "勤勉", "與你同期入門，勤奮刻苦。"),
    d("白蘅", 2, 1, true, "悟道", "劍心澄澈，常在劍塚邊靜坐。"),
    d("江停雲", 1, 9, false, "豪爽", "嗜酒如命，劍法卻越醉越凌厲。"),
    d("蘇青鸞", 1, 5, true, "溫厚", "照顧新入門弟子如姐姐一般。"),
    d("韓鐵衣", 1, 8, false, "勤勉", "每日揮劍三千次，雷打不動。"),
    d("雲想容", 2, 5, true, "悟道", "青雲雙姝之一，劍意如雲卷雲舒。"),
    d("石敢當", 0, 8, false, "豪爽", "新入門的師弟，力氣大得驚人。"),
    d("林晚照", 0, 6, true, "機敏", "消息靈通，山門大小事都瞞不過她。"),
    d("謝無咎", 3, 1, false, "沉穩", "閉關多年的長老首徒，難得露面。"),
    d("阿箏", 0, 4, true, "溫厚", "最小的師妹，抱著木劍到處跑。"),
  ],
  danxia: [
    d("蘇晚晴", 2, 1, true, "悟道", "丹道奇才，一手煉丹術出神入化。"),
    d("白小藥", 1, 5, true, "機敏", "藥園管事，認得天下靈草。"),
    d("程半夏", 0, 9, false, "勤勉", "與你同期，整日泡在丹房。"),
    d("花想容", 1, 8, true, "溫厚", "調香聖手，谷中處處是她的藥香。"),
    d("杜仲", 2, 4, false, "沉穩", "老成持重，煉丹從不出錯。"),
    d("辛夷", 1, 3, true, "機敏", "鬼點子多，總想改良丹方。"),
    d("甘草", 0, 7, false, "溫厚", "人如其名，誰有難處都幫一把。"),
    d("沈丹心", 3, 2, true, "悟道", "谷主親傳，丹火已臻化境。"),
    d("小茴香", 0, 5, true, "豪爽", "嗓門大，笑聲能傳遍藥谷。"),
    d("陸續斷", 1, 6, false, "勤勉", "專攻療傷丹，傷者見他如見救星。"),
    d("白芷", 1, 2, true, "沉穩", "做事一絲不苟，藥櫃從不亂。"),
    d("陳皮", 0, 3, false, "機敏", "新來的師弟，總把藥材認錯。"),
  ],
  xuantian: [
    d("玄機子", 3, 2, false, "悟道", "掌門親傳，深不可測。"),
    d("葉知秋", 2, 5, true, "溫厚", "道法精深，待人和善。"),
    d("林小滿", 1, 3, true, "機敏", "與你同期入門，悟性極佳。"),
    d("張守一", 2, 8, false, "沉穩", "守經閣三十年，倒背如流。"),
    d("清虛子", 3, 6, false, "悟道", "常在雲海打坐，神龍見首不見尾。"),
    d("柳扶風", 1, 7, true, "豪爽", "符籙天才，行事風風火火。"),
    d("王重陽", 1, 9, false, "勤勉", "每日誦經百遍，道心堅定。"),
    d("蘇小小", 0, 8, true, "溫厚", "年紀最小，卻最得長輩疼愛。"),
    d("趙歸真", 2, 2, false, "機敏", "陣法造詣極深，善布迷陣。"),
    d("雲中子", 4, 1, false, "沉穩", "太上長老座下，輩分極高。"),
    d("阿蠻", 0, 5, true, "豪爽", "山下撿來的野丫頭，天賦異稟。"),
    d("李青蓮", 1, 4, false, "悟道", "愛詩愛酒，劍法飄逸如仙。"),
  ],
  wanshou: [
    d("熊大山", 2, 2, false, "豪爽", "力大無窮，坐騎是一頭裂地熊。"),
    d("花小蠻", 1, 8, true, "機敏", "御獸天才，百獸親近。"),
    d("石頭", 0, 8, false, "勤勉", "與你同期，皮糙肉厚。"),
    d("虎妞", 1, 6, true, "豪爽", "養了一頭白虎當寵物，誰都不敢惹。"),
    d("猿通臂", 2, 6, false, "勤勉", "臂長過膝，鍛體功夫登峰造極。"),
    d("蛇姬", 2, 1, true, "機敏", "驅蛇如臂使指，笑裡藏鋒。"),
    d("牛大力", 1, 4, false, "溫厚", "老實巴交，力氣卻能倒拔垂楊柳。"),
    d("鷹眼", 1, 9, false, "沉穩", "目力驚人，百里外飛鳥難逃。"),
    d("小鹿", 0, 6, true, "溫厚", "與靈鹿形影不離，心地善良。"),
    d("豹子頭", 3, 1, false, "豪爽", "山主大弟子，性烈如火。"),
    d("龜丞相", 2, 9, false, "沉穩", "年紀最長，慢條斯理卻深不可測。"),
    d("阿豹", 0, 4, false, "機敏", "跑得比豹子還快的師弟。"),
  ],
  tianji: [
    d("諸葛明", 2, 4, false, "悟道", "閣主之徒，算無遺策。"),
    d("柳如煙", 1, 6, true, "機敏", "情報網遍布天下。"),
    d("阿算", 0, 7, false, "勤勉", "與你同期，整日抱著算盤。"),
    d("司馬錯", 2, 7, false, "沉穩", "棋藝冠絕天機閣，落子無悔。"),
    d("上官婉兒", 1, 9, true, "悟道", "過目不忘，閣中典籍無所不覽。"),
    d("錢多多", 1, 3, false, "豪爽", "管著閣中帳目，出手闊綽。"),
    d("夜無眠", 2, 2, true, "機敏", "夜行者，消息總在深夜送到。"),
    d("白澤", 3, 3, false, "悟道", "通曉天下事，言談如天書。"),
    d("小算盤", 0, 5, true, "機敏", "阿算的妹妹，算得比哥哥還快。"),
    d("鐵口直斷", 1, 8, false, "豪爽", "鐵口神算，說話從不拐彎。"),
    d("沈星河", 1, 5, true, "沉穩", "夜觀星象，推演命數。"),
    d("阿瞞", 0, 3, false, "溫厚", "新來的雜役弟子，老實肯幹。"),
  ],
  alliance: [
    d("老江湖", 1, 9, false, "沉穩", "聯盟執事，消息靈通。"),
    d("小辣椒", 0, 8, true, "豪爽", "熱心腸，愛打抱不平。"),
    d("獨行客", 2, 3, false, "沉穩", "來去無蹤，只在有難時現身。"),
    d("紅娘子", 1, 7, true, "機敏", "八面玲瓏，散修間人緣極好。"),
    d("鐵算盤", 1, 2, false, "勤勉", "聯盟帳房，一文錢都算得清。"),
    d("夜貓子", 0, 9, true, "機敏", "晝伏夜出，專探險地。"),
    d("大鬍子", 1, 5, false, "豪爽", "嗓門震天，酒量無人能敵。"),
    d("青衣客", 2, 6, true, "悟道", "劍法如水，散修中的傳奇。"),
    d("小乞丐", 0, 4, false, "溫厚", "聯盟收留的孤兒，知恩圖報。"),
    d("藥婆婆", 1, 8, true, "溫厚", "散修們的活菩薩，治病不收錢。"),
  ],
  founded: [
    d("大弟子", 1, 3, false, "勤勉", "你收的第一個弟子，忠心耿耿。"),
    d("二弟子", 0, 9, true, "機敏", "聰明伶俐，總想偷懶耍滑。"),
    d("三弟子", 0, 7, false, "豪爽", "嗓門大，幹活也賣力。"),
    d("四弟子", 0, 6, true, "溫厚", "照顧師弟師妹如姐姐。"),
    d("五弟子", 0, 5, false, "沉穩", "話不多，做事卻最可靠。"),
    d("六弟子", 0, 4, true, "悟道", "悟性驚人，常有奇思妙想。"),
    d("七弟子", 0, 3, false, "機敏", "消息靈通，山下跑腿第一名。"),
    d("八弟子", 0, 2, true, "勤勉", "起得最早，睡得最晚。"),
  ],
};

export const DISCIPLE_ROTATION_MS = 30 * 60 * 1000;
export const DISCIPLE_TALK_COOLDOWN_MS = 30 * 60 * 1000;

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededShuffle<T>(arr: readonly T[], seedText: string): T[] {
  const out = [...arr];
  let h = hashSeed(seedText);
  const rand = () => {
    h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Who is in the hall this bucket: deterministic per sect+bucket.
 *  `pinned` names (closest relationships) always appear first and
 *  are never rotated away; the rest fill from the seeded shuffle. */
export function rotatingDisciples(
  sectId: string,
  now: number,
  pinned: string[] = [],
  count = 4,
): { disciples: Disciple[]; nextRotateAt: number; bucket: number } {
  const pool = DISCIPLE_POOLS[sectId] ?? [];
  const bucket = Math.floor(now / DISCIPLE_ROTATION_MS);
  const pinnedList = pinned
    .map((name) => pool.find((x) => x.name === name))
    .filter((x): x is Disciple => !!x)
    .slice(0, 2);
  const rest = seededShuffle(
    pool.filter((x) => !pinnedList.includes(x)),
    `${sectId}:${bucket}`,
  );
  return {
    disciples: [...pinnedList, ...rest].slice(0, Math.max(count, pinnedList.length)),
    nextRotateAt: (bucket + 1) * DISCIPLE_ROTATION_MS,
    bucket,
  };
}

export function affinityTier(points: number): string {
  if (points >= 15) return "摯友";
  if (points >= 8) return "知交";
  if (points >= 3) return "熟識";
  return "初識";
}

/** Deterministic 資質 (spiritual root) for a hall disciple, derived
 *  from the name so it never rerolls between rotations. Senior
 *  disciples skew better — they earned their place. */
export function discipleAptitudeLabel(dsc: Disciple): string {
  const rand = hashSeed(`aptitude:${dsc.name}`) / 4294967296;
  const seniorBoost = dsc.realmIdx * 0.08;
  const roll = Math.min(0.99, rand + seniorBoost);
  return roll < 0.18 ? "雜靈根"
    : roll < 0.45 ? "四靈根"
    : roll < 0.78 ? "三靈根"
    : roll < 0.95 ? "雙靈根"
    : "天靈根";
}

/** 師兄/師姐 when senior to the player, 師弟/師妹 otherwise. */
export function discipleTitle(dsc: Disciple, playerRealmIdx: number, playerLayer: number): string {
  const senior = dsc.realmIdx * 10 + dsc.layer >= playerRealmIdx * 10 + playerLayer;
  return senior ? (dsc.female ? "師姐" : "師兄") : (dsc.female ? "師妹" : "師弟");
}
