// Life + exploration event pools.
//
// Events are resolved against a snapshot of the character when they are
// presented: labels, prices, clues and the hidden branch outcome are
// decided once, then the chosen option applies a deterministic mutation.
// That keeps birthplace / realm / age / reputation / attributes / past
// choices meaningful without re-rolling on every render.

import {
  taipeiDay, XMAS_BELL_END_MS, XMAS_BELL_START_MS, XMAS_DAILY_CAP,
  xmasWindowOpen,
} from "../../server/src/limited-events";
import {
  EQUIP_DEF_BY_ID, EVENTS as LEGACY_EVENTS, ITEMS, LOCATIONS, REALMS, TECHNIQUES, TOP_ENEMIES,
  AFFLICTION_INFO, applyAffliction, aptitudeEventBonus, aptitudePreview,
  battleDefeatDeathChance, derived, discipleAptitude, easeAffliction,
  loyaltyLabel, sanitizedAffliction, syncOwnDisciples,
  equipFromDefId, overLevelFactor,
  randomDropEquip, regionStoneBase, topEnemiesFor,
  type EquipInstance,
  type MapLocation,
  type SaveState,
} from "./game";

export interface ResolvedChoice {
  label: string;
  hint?: string;
  disabledReason?: string;
  outcome: string;
  apply: (s: SaveState) => void;
}

export interface LifeEvent {
  id: string;
  title: string;
  category: string;
  text: string | ((s: SaveState) => string);
  choices: (s: SaveState) => ResolvedChoice[];
  when?: (s: SaveState) => boolean;
  weight?: number | ((s: SaveState) => number);
  ageAt?: number;
  once?: boolean;
}

export interface ResolvedLifeEvent {
  id: string;
  title: string;
  category: string;
  text: string;
  choices: ResolvedChoice[];
  once?: boolean;
  /** 歲末平安夜限定： presentation/claim are server-recorded. */
  limited?: boolean;
}

const rnd = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const chance = (p: number) => Math.random() < Math.max(0, Math.min(0.97, p));
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)] ?? (arr[0] as T);
}
const scaleStones = (s: SaveState, base: number) =>
  Math.max(1, Math.round(base * Math.pow(1.6, s.realmIdx) * rnd(0.85, 1.25)));
const scaleCult = (s: SaveState, base: number) =>
  Math.max(1, Math.round(base * Math.pow(2, s.realmIdx) * rnd(0.85, 1.2)));

function give(s: SaveState, item: string, n = 1) {
  s.items[item] = (s.items[item] ?? 0) + n;
}
function take(s: SaveState, item: string, n = 1): number {
  const have = s.items[item] ?? 0;
  const used = Math.min(have, n);
  if (have - used > 0) s.items[item] = have - used;
  else delete s.items[item];
  return used;
}
const has = (s: SaveState, item: string, n = 1) => (s.items[item] ?? 0) >= n;
function hurt(s: SaveState, pct: number) {
  s.hp = Math.max(1, s.hp - derived(s).maxHp * pct);
}
function heal(s: SaveState, pct: number) {
  const d = derived(s);
  s.hp = Math.min(d.maxHp, s.hp + d.maxHp * pct);
  s.mp = Math.min(d.maxMp, s.mp + d.maxMp * pct * 0.7);
}
function rep(s: SaveState, n: number) {
  s.reputation = Math.max(0, (s.reputation ?? 0) + n);
}
function demon(s: SaveState, n: number) {
  s.heartDemon = Math.max(0, Math.min(100, s.heartDemon + n));
}
function karma(s: SaveState, n: number) {
  s.karma = Math.max(0, Math.min(300, s.karma + n));
}
function attr(s: SaveState, key: keyof SaveState["attrs"], n: number) {
  s.attrs[key] = Math.max(0, Math.min(100, s.attrs[key] + n));
}
function flag(s: SaveState, id: string) {
  if (!s.triggeredEvents.includes(id)) s.triggeredEvents.push(id);
}
const hasFlag = (s: SaveState, id: string) => s.triggeredEvents.includes(id);
function setCd(s: SaveState, key: string, ms: number) {
  s.cooldowns[key] = Date.now() + ms;
}
function addEquip(s: SaveState, danger: number) {
  const eq = randomDropEquip(danger, s.realmIdx);
  s.equipment.push(eq);
  return eq;
}
function ch(
  label: string,
  outcome: string,
  apply: (s: SaveState) => void = () => {},
  opts: { hint?: string; disabledReason?: string } = {},
): ResolvedChoice {
  return { label, outcome, apply, ...opts };
}
function ev(
  id: string,
  title: string,
  category: string,
  text: LifeEvent["text"],
  choices: LifeEvent["choices"],
  opts: Partial<Pick<LifeEvent, "when" | "weight" | "ageAt" | "once">> = {},
): LifeEvent {
  return { id, title, category, text, choices, ...opts };
}
const noSect = (s: SaveState) => !s.sectId;
const inSect = (s: SaveState) => !!s.sectId;
const birthIs = (...ids: string[]) => (s: SaveState) => ids.includes(s.birthplace);

// ---------------------------------------------------------------------------
// 協作者第一批 12 個特別事件 + 第二批 12 個（13–24）
// ---------------------------------------------------------------------------

const SPECIAL_EVENTS: LifeEvent[] = [
  ev("sp_fallen_rogue", "落難散修", "人情世故",
    "路邊一名散修渾身是血，抓住你的衣角求救。他的傷口邊緣整齊，不像妖獸所傷；袖中卻露出半張地圖，神色慌張地往後張望。",
    (s) => {
      const trapP = 0.34 - s.attrs.wu / 500 - (s.birthplace === "rogue" ? 0.08 : 0);
      const trap = chance(trapP);
      const stones = scaleStones(s, 45);
      return [
        ch("出手相救，替他療傷",
          trap
            ? "你剛俯身，他袖中短刃便刺了過來——原是劫匪裝傷！你險險避開，反手將他擊退，奪下他的儲物袋，氣血受損。"
            : "你以靈力封住他的傷口。他感激涕零，交出半張地圖線索與一枚聚氣丹，說日後必報此恩。",
          (st) => {
            if (trap) { hurt(st, 0.18); st.stones += stones; karma(st, -3); rep(st, 2); }
            else { give(st, "pill_juqi"); setCd(st, "intel-clue", 3 * 86400000); rep(st, 5); karma(st, -5); }
          },
          { hint: "悟性高較能看破偽裝" }),
        ch("先盤問來歷再決定",
          s.attrs.wu >= 55
            ? "你指出傷口與血跡不符，他臉色大變，丟下地圖碎片逃走。你拾起碎片，拼出一段去路。"
            : "他支支吾吾，你一時看不出真假。僵持間遠處傳來腳步聲，他趁亂溜走，只留下血跡。",
          (st) => { if (s.attrs.wu >= 55) { setCd(st, "intel-clue", 2 * 86400000); rep(st, 2); } demon(st, 1); }),
        ch("視而不見，繞道離開",
          "你快步離開，身後的求救聲漸漸消失。夜裡打坐時，那聲音又在心底響起。",
          (st) => { demon(st, 3); rep(st, -3); karma(st, 3); }),
      ];
    }),
  ev("sp_ancient_cave", "古修洞府禁制", "特別機緣",
    (s) => `你發現一處古修洞府，石門禁制閃爍不定。${s.attrs.wu >= 60 ? "神識掃過，你看見禁制左下角有一道細微裂紋，是整座陣法的弱點。" : "禁制紋路繁複，貿然強破恐怕觸發機關。"}`,
    (s) => {
      const weak = s.attrs.wu >= 60;
      const forced = chance(0.55);
      const cult = scaleCult(s, 160);
      return [
        ch(weak ? "攻擊禁制弱點" : "強行破開禁制",
          weak
            ? "你一擊點在裂紋上，禁制應聲而碎。洞府中丹藥、遺物與古修手札一應俱全，收穫頗豐！"
            : forced
              ? "禁制轟然破碎，機關箭雨擦身而過。你帶傷入內，尋得古修遺物。"
              : "禁制反震，你被氣浪掀飛，氣血大損，洞府石門也徹底封死。",
          (st) => {
            if (weak) { give(st, "loot_gudong"); give(st, "pill_juqi", 2); st.cultivation += cult; }
            else if (forced) { hurt(st, 0.22); give(st, "loot_gudong"); }
            else hurt(st, 0.3);
          },
          { hint: weak ? "神識（悟性）已看破弱點" : "風險高，收益也高" }),
        ch("慢慢參悟禁制紋路",
          "你盤坐三日，逐紋拆解禁制。雖只取走外室的丹藥與靈草，對陣法的理解卻大進，悟性提升。",
          (st) => { give(st, "herb_zhuguo"); give(st, "pill_ningshen"); attr(st, "wu", 1); st.cultivation += Math.round(cult * 0.5); }),
        ch("記下位置，改日再來",
          "你掩去痕跡離開。洞府線索留在心底，情報打探也便宜了些。",
          (st) => setCd(st, "intel-clue", 2 * 86400000)),
      ];
    }),
  ev("sp_beast_cub", "妖獸產崽", "因果",
    "林間傳來細弱的嗚咽：一頭母獸剛產下幼崽，虛弱地護在窩邊。牠的皮毛與妖丹此刻唾手可得，幼崽卻睜著眼睛看你。",
    (s) => {
      const stones = scaleStones(s, 35);
      return [
        ch("獵殺母獸，取妖丹皮毛",
          "你出手乾脆，取得妖丹與皮毛。幼崽的哀鳴追了你很遠，心底隱隱不安。",
          (st) => { give(st, "mat_yaodan"); give(st, "loot_pimao"); st.stones += stones; karma(st, 6); demon(st, 2); flag(st, "flag:killed-beast-mother"); }),
        ch("放過牠們，留下乾糧",
          "你退開幾步，放下乾糧。母獸警惕地看著你，終究低頭護住幼崽。這份善緣，或許日後會以意想不到的方式回來。",
          (st) => { take(st, "food_ganliang"); karma(st, -6); rep(st, 3); flag(st, "flag:spared-beast-mother"); }),
        ch("只取窩邊靈草，不驚擾牠們",
          "你悄悄採走窩邊的靈草，母獸只是抬頭看了一眼，沒有攻擊。",
          (st) => { give(st, "herb_lingcao", 3); karma(st, -1); }),
      ];
    }),
  ev("sp_market_bargain", "坊市撿漏", "江湖",
    (s) => {
      const royal = s.birthplace === "royal";
      const rogue = s.birthplace === "rogue";
      return `坊市角落，一名攤主壓低聲音兜售一隻舊木匣，說是古修遺物。${royal ? "他認出你衣著不凡，眼珠一轉，開價明顯抬高。" : rogue ? "你常混跡江湖，一眼看出這是黑市路子，攤主也不敢亂開價。" : "匣面紋路古樸，神識探去卻如泥牛入海。"}${s.attrs.wu >= 65 ? "你注意到匣底有一道極淡的靈紋，不像凡物。" : ""}`;
    },
    (s) => {
      const base = scaleStones(s, 70);
      const price = Math.round(3 * (base * (s.birthplace === "royal" ? 1.5 : s.birthplace === "rogue" ? 0.75 : 1)));
      const treasureP = 0.38 + s.attrs.wu / 400 + s.attrs.yun / 500;
      const treasure = chance(treasureP);
      const bargainOk = chance(0.45 + s.attrs.yun / 300);
      return [
        ch(`買下舊木匣（${price} 靈石）`,
          treasure
            ? "匣中竟是一枚寒玉與半卷心得！攤主悔得直拍大腿，你賺大了。"
            : "匣中只有一堆碎瓷與假玉。這次撿漏撿了個寂寞，靈石打了水漂。",
          (st) => { st.stones -= price; if (treasure) { give(st, "mat_hanyu"); st.cultivation += scaleCult(st, 90); } else give(st, "loot_lingkuang"); },
          { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined, hint: "悟性、氣運影響看貨眼光" }),
        ch("討價還價，壓到半價",
          bargainOk
            ? "攤主被你磨得沒脾氣，半價成交。匣中雖非至寶，也值回票價。"
            : "攤主翻了個白眼，抱起木匣轉身就走，連看都不讓你看。",
          (st) => { if (bargainOk && st.stones >= Math.round(price / 2)) { st.stones -= Math.round(price / 2); give(st, "mat_yaodan"); } }),
        ch("不買，只打聽消息",
          "你與攤主閒聊半晌，聽來不少坊市傳聞，哪裡的情報便宜、哪裡有黑市，心裡有了數。",
          (st) => setCd(st, "intel-clue", 86400000)),
      ];
    }),
  ev("sp_sect_signal", "同門求援信號", "宗門江湖",
    (s) => s.sectId
      ? "天邊升起你宗門的求援信號，方向在險地深處。信號一明一滅，像是有人被困，也可能是陷阱。"
      : "天邊升起某宗門的求援信號。與你無關，但若出手相救，便是一份人情；也可能是邪修設的局。",
    (s) => {
      const ambush = chance(0.3 - s.attrs.wu / 600);
      const stones = scaleStones(s, 55);
      return [
        ch("趕去救援",
          ambush
            ? "果然是埋伏！數名邪修圍了上來，你且戰且退，帶傷突圍，繳獲了他們的靈石袋。"
            : s.sectId
              ? "你救下被妖獸圍困的同門。他感激不盡，回宗後替你說了不少好話，貢獻與聲望俱漲。"
              : "你救下被困的宗門弟子。對方鄭重道謝，說宗門長老聽聞此事，定會記你一份人情。",
          (st) => {
            if (ambush) { hurt(st, 0.25); st.stones += stones; karma(st, -4); rep(st, 3); }
            else if (st.sectId) { st.contribution += 60; rep(st, 6); give(st, "pill_huichun"); }
            else { rep(st, 8); setCd(st, "sect-clue", 3 * 86400000); give(st, "pill_juqi"); }
          }),
        ch("先探查周圍再行動",
          "你繞到高處觀察，確認情況後才出手，雖慢了些，卻避開了可能的埋伏。",
          (st) => { rep(st, 3); if (st.sectId) st.contribution += 25; else setCd(st, "sect-clue", 2 * 86400000); }),
        ch("裝作沒看見",
          s.sectId
            ? "你轉身離開。幾日後宗門傳來消息，那名同門重傷歸來，你袖手旁觀的事也被人提起，貢獻被扣。"
            : "你轉身離開。江湖路遠，多一事不如少一事，只是心裡有點不是滋味。",
          (st) => { if (st.sectId) { st.contribution = Math.max(0, st.contribution - 40); rep(st, -4); } demon(st, 2); }),
      ];
    }),
  ev("sp_meteor", "天降異象・流星", "特別機緣",
    "夜空一道流星拖著長尾墜入遠山，靈氣震盪，附近修士紛紛御器趕去。隕鐵、靈草，或許還有別的東西。",
    (s) => {
      const fast = s.attrs.gen >= 55;
      const contest = chance(0.45);
      return [
        ch("立刻趕往墜落處",
          contest
            ? "你與另一名修士同時抵達，雙方僵持後各取一半隕鐵，算是和平收場。"
            : fast
              ? "你身法快人一步，搶先抵達，隕鐵與被靈氣催生的靈草盡入囊中。"
              : "你趕到時只剩坑邊的碎鐵與幾株靈草，好東西已被人取走。",
          (st) => {
            if (contest) { give(st, "mat_xuantie", 2); rep(st, 2); }
            else if (fast) { give(st, "mat_xuantie", 3); give(st, "herb_zhuguo", 2); }
            else { give(st, "loot_lingkuang", 2); give(st, "herb_lingcao", 2); }
          },
          { hint: "根骨高趕路更快" }),
        ch("等人群散去再去撿漏",
          "你耐心等到天亮，在坑邊翻出被遺漏的靈礦碎片與一株朱果。",
          (st) => { give(st, "loot_lingkuang", 2); give(st, "herb_zhuguo"); }),
        ch("不湊熱鬧，繼續修煉",
          "異象雖奇，不如腳踏實地。你閉目吐納，心境反而更穩。",
          (st) => { st.cultivation += scaleCult(st, 70); demon(st, -3); }),
      ];
    }),
  ev("sp_demon_illusion", "心魔幻境", "心魔",
    (s) => `打坐中，你忽然「醒」在金碧輝煌的宮殿裡，眾人俯首，靈石成山，長生唾手可得。${s.birthplace === "royal" ? "這正是你心底最放不下的權勢與榮光。" : "這一切美好得不真實。"}`,
    (s) => [
      ch("識破幻境，斬斷貪念",
        s.attrs.xin >= 50
          ? "你心如明鏡，一劍斬碎幻境。醒來時心境通透，突破的把握都大了幾分，心魔大減。"
          : "你苦苦掙扎，終於從幻境中醒來，冷汗濕透衣背，心性卻更堅韌了。",
        (st) => { demon(st, -18); attr(st, "xin", 1); st.breakBuff = Math.max(st.breakBuff, 8); }),
      ch("沉迷其中，享受片刻",
        "幻境中你修為暴漲、萬人敬仰。醒來時修為確實漲了一截，心魔卻如影隨形，業障纏身。",
        (st) => { st.cultivation += scaleCult(st, 260); demon(st, 16); karma(st, 8); }),
      ch("以凝神丹護住心神",
        "丹藥化開，清涼之意守住靈台。幻境如潮水退去，你安然醒來。",
        (st) => { if (take(st, "pill_ningshen") > 0) demon(st, -12); else demon(st, 4); },
        { disabledReason: has(s, "pill_ningshen") ? undefined : "沒有凝神丹" }),
    ],
    { weight: (s) => 0.7 + s.heartDemon / 60 + (s.birthplace === "royal" ? 0.8 : 0) }),
  ev("sp_elder_chess", "老者棋局", "奇遇",
    "溪邊石桌，一位老者獨自對弈，見你走近，抬手邀道：「小友，陪老夫下一局？贏了，老夫指點你修行；輸了，留下一件東西。」",
    (s) => {
      const winP = 0.35 + s.attrs.wu / 250;
      const win = chance(winP);
      return [
        ch("坐下對弈（連動下棋）",
          win
            ? "你落子如飛，老者撫鬚大笑，點撥你功法運轉的關竅，修為與悟性俱進。"
            : "老者棋高一著，你輸得心服口服，依約留下一枚聚氣丹（無丹則以靈石相抵）。臨走他說：輸棋不輸人，下次再來。",
          (st) => {
            if (win) { st.cultivation += scaleCult(st, 180); attr(st, "wu", 1); rep(st, 2); }
            else if (take(st, "pill_juqi") === 0) st.stones = Math.max(0, st.stones - scaleStones(st, 25));
          },
          { hint: "悟性越高勝算越大" }),
        ch("請教棋理，不賭勝負",
          "老者也不勉強，講了一段棋理與修行相通之處，你聽得若有所悟。",
          (st) => { st.cultivation += scaleCult(st, 70); demon(st, -2); }),
        ch("婉拒趕路",
          "老者點點頭，繼續獨自對弈。走出很遠，你還聽見落子聲。",
          () => {}),
      ];
    }),
  ev("sp_spirit_vein", "靈脈波動", "特別機緣",
    "腳下大地忽然靈氣翻湧——一條隱藏靈脈短暫噴發！在此修煉一日千里，但動靜太大，妖獸與修士都會被引來。",
    (s) => { const greedySafe = chance(0.5); return [
      ch("見好就收，修煉片刻便走",
        "你抓緊時間吐納，修為大漲，趕在旁人到來前悄然離去。",
        (st) => { st.cultivation += scaleCult(st, 220); }),
      ch("貪心久留，修煉到底",
        greedySafe
          ? "靈脈噴發整整一夜，你修為暴漲，天亮時滿載而歸。"
          : "妖獸與修士接連趕到，你被迫中斷修煉，混戰中受傷突圍，修為只漲了一半。",
        (st) => { st.cultivation += scaleCult(st, greedySafe ? 420 : 210); if (!greedySafe) hurt(st, 0.2); }),
      ch("布下隱匿陣法，獨享靈脈",
        s.attrs.wu >= 55
          ? "陣法掩去靈氣波動，你獨享靈脈噴發，修為暴漲且無人知曉。"
          : "陣法粗糙，反而更引人注目。你只好提前撤走，修為小漲。",
        (st) => { st.cultivation += scaleCult(st, s.attrs.wu >= 55 ? 380 : 140); }),
    ]; }),
  ev("sp_mortal_village", "凡人村莊求助", "人情世故",
    "一座凡人村莊被妖獸騷擾，村長帶著全村老小跪求仙師出手。凡人拿不出多少靈石，只有些山貨與一塊祖傳的玉石。",
    (_s) => [
      ch("出手除妖，護村安寧",
        "你斬殺妖獸，村民感激涕零，送上山貨與祖傳寒玉。你的名聲在凡間傳開，聲望大漲，靈石雖少，心卻很安。",
        (st) => { rep(st, 9); karma(st, -8); give(st, "mat_hanyu"); st.stones += scaleStones(st, 15); hurt(st, 0.08); }),
      ch("留下符籙與丹藥，教村民自保",
        "你留下驅妖符與傷藥，教村民布防。雖不如親自出手徹底，也是一份善緣。",
        (st) => { rep(st, 5); karma(st, -4); give(st, "herb_lingcao", 3); }),
      ch("拒絕，修行要緊",
        "你御器離去，村民的哭聲漸漸遠了。省下的時間用來修煉，修為小漲，心底卻留了道痕。",
        (st) => { st.cultivation += scaleCult(st, 80); demon(st, 2); rep(st, -2); }),
    ]),
  ev("sp_auction", "拍賣會邀請", "江湖",
    (s) => `一封燙金請柬送到你手上：坊市拍賣會今晚開場，有稀有丹藥與材料競標，也可寄賣戰利品。${s.birthplace === "royal" ? "主辦方認出你的身分，特意安排了貴賓席，競標有優惠。" : s.birthplace === "rogue" ? "你門路熟，知道寄賣抽成可以談低。" : ""}`,
    (s) => {
      const bid = Math.round(3 * (scaleStones(s, 180) * (s.birthplace === "royal" ? 0.85 : 1)));
      const feeRate = s.birthplace === "rogue" ? 0.05 : 0.1;
      const sellable = ["loot_gudong", "mat_longlin", "herb_longxian", "mat_hanyu", "loot_pimao", "mat_shougu"]
        .find((id) => has(s, id));
      const sellPrice = sellable ? Math.round((ITEMS[sellable]?.price ?? 20) * 1.8 * (1 - feeRate)) : 0;
      const auctionWon = chance(0.6);
      return [
        ch(`競標稀有材料（約 ${bid} 靈石）`,
          auctionWon
            ? "你成功拍下壓軸材料，眾人側目。這筆靈石花得值。"
            : "競標激烈，價格被抬得太高，你及時收手，只拍下一份普通材料。",
          (st) => {
            st.stones -= bid;
            if (auctionWon) give(st, pick(["mat_hanyu", "herb_huolingzhi", "herb_xuelian"]));
            else give(st, "mat_yaodan", 2);
            rep(st, 2);
          },
          { disabledReason: s.stones < bid ? `靈石不足（需 ${bid}）` : undefined }),
        ch(sellable ? `寄賣${ITEMS[sellable]?.name}（抽成 ${Math.round(feeRate * 100)}%）` : "寄賣戰利品",
          sellable
            ? `你的${ITEMS[sellable]?.name}拍出好價錢，扣除手續費後靈石到帳 ${sellPrice}。`
            : "你翻遍儲物袋，沒有適合寄賣的戰利品，只好作罷。",
          (st) => { if (sellable && take(st, sellable) > 0) st.stones += sellPrice; },
          { disabledReason: sellable ? undefined : "沒有可寄賣的戰利品" }),
        ch("只看不買，長長見識",
          "你看完整場拍賣，對稀有物品的行情與各方勢力有了了解。",
          (st) => { setCd(st, "intel-clue", 86400000); attr(st, "wu", 0); }),
      ];
    }),
  ev("sp_past_life", "前世因果", "因果",
    (s) => `你遇見一位似曾相識的人（本輪第${s.soul?.cycleLife ?? s.life}世的你，總覺得與他有未了的因果）。他看你的眼神也有些恍惚，像在夢裡見過。`,
    (_s) => [
      ch("結下善緣，贈丹相助",
        "你贈他一枚丹藥，他愣了許久，鄭重道謝。因果了結，你心境一輕，氣運似乎也好了起來。",
        (st) => { if (take(st, "pill_juqi") === 0) st.stones = Math.max(0, st.stones - scaleStones(st, 20)); karma(st, -10); demon(st, -8); attr(st, "yun", 1); flag(st, "flag:past-life-bond"); }),
      ch("避開因果，轉身離去",
        "你壓下心頭悸動，快步離開。因果未了，或許下輩子還會再遇。",
        (st) => { demon(st, 3); }),
      ch("追問前世之事",
        "他說出一個只有你夢裡才有的地名。你循著線索打聽，得到一份情報優惠與修行感悟。",
        (st) => { setCd(st, "intel-clue", 3 * 86400000); st.cultivation += scaleCult(st, 120); }),
    ],
    { when: (s) => (s.soul?.cycleLife ?? s.life) >= 2, weight: (s) => 0.5 + s.life * 0.45 }),
  // ---- 第二批 13–24 ----
  ev("sp_tribulation_wave", "渡劫餘波", "特別機緣",
    (s) => `遠方有大能渡劫，雷雲壓頂，天威浩蕩。你的境界與他相差${s.realmIdx >= 3 ? "不大" : "甚遠"}，近距離觀摩既能悟道，也可能被雷劫餘波劈傷。`,
    (s) => {
      const gap = Math.max(0, 4 - s.realmIdx);
      const insight = chance(0.72 - gap * 0.08);
      return [
        ch("近距離觀摩悟道",
          insight
            ? "雷劫中的法則紋路在你眼中清晰可見，一朝頓悟，修為大漲，對天劫也有了心理準備。"
            : "一道餘雷劈落，你被震得氣血翻湧，受傷不輕，只悟到一點皮毛。",
          (st) => { st.cultivation += scaleCult(st, insight ? 200 + gap * 90 : 70); st.tribBuff = Math.max(st.tribBuff, 6); if (!insight) hurt(st, 0.22); }),
        ch("遠遠觀望，記下雷劫規律",
          "你在安全距離外觀察完整場天劫，對渡劫的時機與節奏有了體會。",
          (st) => { st.cultivation += scaleCult(st, 90); st.tribBuff = Math.max(st.tribBuff, 4); }),
        ch("避開雷雲，免得遭殃",
          "天威不可測，你繞道而行，平安無事。",
          () => {}),
      ];
    }),
  ev("sp_secret_realm", "秘境開啟", "特別機緣",
    "一處小型秘境即將開啟，入口有散修聯盟的人售賣令牌。秘境內資源豐富，但各方修士都會進去競爭，錯過這次要等很久。",
    (s) => {
      const price = 3 * scaleStones(s, 120);
      const rich = chance(0.55);
      return [
        ch(`買令牌進入秘境（${price} 靈石）`,
          rich
            ? "秘境中靈草遍地，你搶先採得珍稀材料，還尋得一件裝備，滿載而歸！"
            : "秘境中競爭激烈，你與人爭奪靈草受了傷，只帶回普通材料，勉強回本。",
          (st) => {
            st.stones -= price;
            if (rich) { give(st, pick(["herb_huolingzhi", "herb_xuelian", "mat_hanyu"])); addEquip(st, 4); }
            else { hurt(st, 0.2); give(st, "mat_yaodan", 2); give(st, "herb_zhuguo", 2); }
            st.cultivation += scaleCult(st, 150);
          },
          { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
        ch("在入口外擺攤賣丹藥",
          "你不進秘境，反在入口賣療傷丹藥，進出的修士紛紛光顧，賺了一筆。",
          (st) => { const n = take(st, "pill_huichun", 2); st.stones += scaleStones(st, 30 + n * 35); rep(st, 2); }),
        ch("不進，錯過便錯過",
          "你看著眾人湧入秘境，轉身繼續自己的修行。機緣雖好，命更重要。",
          (st) => { demon(st, -2); }),
      ];
    }),
  ev("sp_revenge", "仇家尋仇", "危機",
    (s) => `一名修士攔住你，咬牙道：「當年你${s.karma >= 20 ? "造下的業障" : s.stats.kills >= 10 ? "斬殺我師弟" : "壞我好事"}，今日該還了！」他氣息不弱，身後還跟著幾人。`,
    (s) => {
      const pay = scaleStones(s, 90);
      const canMediate = !!s.sectId || s.reputation >= 40;
      const fightWin = chance(0.55 + s.attrs.gen / 300);
      return [
        ch("迎戰，了結恩怨",
          fightWin
            ? "一番惡戰，你擊退仇家，繳獲他的靈石袋，恩怨暫了，聲望也傳了出去。"
            : "對方人多勢眾，你帶傷突圍，恩怨未了，日後還需提防。",
          (st) => { hurt(st, fightWin ? 0.14 : 0.26); if (fightWin) { st.stones += pay; rep(st, 4); karma(st, -3); } }),
        ch(`賠靈石化解（${pay} 靈石）`,
          "你奉上靈石，對方冷哼一聲收下，撂下狠話離去。破財消災，心裡憋悶。",
          (st) => { st.stones -= pay; demon(st, 4); karma(st, -5); },
          { disabledReason: s.stones < pay ? `靈石不足（需 ${pay}）` : undefined }),
        ch("請宗門／朋友調解",
          canMediate
            ? "你搬出宗門與聲望，對方忌憚之下接受調解，雙方各退一步，恩怨化解。"
            : "你無門無派、聲望也不夠，對方根本不買帳，你只好狼狽逃走。",
          (st) => { if (canMediate) { rep(st, 2); karma(st, -6); } else hurt(st, 0.15); },
          { hint: canMediate ? "你的宗門／聲望足夠調解" : "需要宗門背景或聲望 40" }),
        ch("轉身逃跑",
          s.attrs.gen >= 50 ? "你身法靈活，甩開追兵，毫髮無傷。" : "你逃得狼狽，背上挨了一掌，總算脫身。",
          (st) => { if (s.attrs.gen < 50) hurt(st, 0.18); rep(st, -2); }),
      ];
    },
    { weight: (s) => 0.5 + s.karma / 50 + s.stats.kills / 60 }),
  ev("sp_spirit_pet", "靈寵認主", "因果",
    (s) => hasFlag(s, "flag:spared-beast-mother")
      ? "一隻小獸蹭到你腳邊，正是當年你放過的母獸的孩子！牠叼著一株靈草，像是來報恩，又像是想跟著你。"
      : "一隻通體雪白的小獸跟了你一路，趕也趕不走，眼睛靈動，像是開了靈智，想認你為主。",
    (_s) => [
      ch("收養牠，餵養結緣",
        "小獸歡快地跳上你的肩頭。從此牠陪你修煉歷練，尋寶探路都多了一雙眼睛，機緣也好了起來。",
        (st) => { st.petBond = Math.min(3, (st.petBond ?? 0) + 1); take(st, "food_ganliang"); karma(st, -4); give(st, "herb_zhuguo"); }),
      ch("餵牠一頓，放牠自由",
        "你餵飽小獸，看牠消失在林間。緣分未到，或許日後還會再遇。",
        (st) => { take(st, "food_ganliang"); karma(st, -2); }),
      ch("趕走牠，修行不需要拖累",
        "小獸嗚咽著跑開。你心裡空落落的，總覺得錯過了什麼。",
        (st) => { demon(st, 2); }),
    ],
    { weight: (s) => (hasFlag(s, "flag:spared-beast-mother") ? 2.6 : 0.7), when: (s) => (s.petBond ?? 0) < 3 }),
  ev("sp_technique_fragment", "功法殘頁", "特別機緣",
    "你得到一頁上古功法殘頁，記載的運功法門威力驚人，卻缺了後半，強行修煉有走火入魔之險。",
    (s) => {
      const price = 3 * scaleStones(s, 220);
      return [
        ch("強行修煉殘頁功法",
          "功法運轉，修煉速度明顯提升，但經脈隱隱作痛，心魔也更容易滋生——這是拿根基換速度。",
          (st) => { st.techniqueFragment = true; demon(st, 8); st.cultivation += scaleCult(st, 160); }),
        ch(`請高人補全（${price} 靈石）`,
          "高人參詳三日，補全了大半功法。雖仍有瑕疵，修煉起來安全許多，你也領悟了其中精要。",
          (st) => { st.stones -= price; st.techniqueFragment = true; attr(st, "wu", 1); st.cultivation += scaleCult(st, 120); },
          { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
        ch("賣掉殘頁，換靈石",
          "收藏家出高價買走殘頁。你落袋為安，至於功法缺陷，就讓別人去煩惱吧。",
          (st) => { st.stones += price; }),
      ];
    },
    { when: (s) => !s.techniqueFragment }),
  ev("sp_sect_tournament", "宗門大比・擂台", "宗門江湖",
    (s) => s.sectId
      ? "宗門大比開啟，各峰弟子摩拳擦掌。名次靠前者有豐厚獎勵，更能得到長老關注。"
      : "坊市外搭起散修擂台，勝者有靈石獎勵，圍觀者眾，正是揚名的好機會。",
    (s) => { const tourneyWin = chance(0.5 + s.attrs.gen / 300); const betWin = chance(0.5); return [
      ch("全力參賽",
        tourneyWin
          ? s.sectId
            ? "你一路過關斬將，名次不俗！長老親自嘉獎，貢獻、靈石與聲望俱漲。"
            : "你在擂台上連勝數場，獎金到手，名聲也傳了出去。"
          : "你惜敗於強敵，帶傷下台，只得到安慰獎，但也看清了自己的不足。",
        (st) => {
          hurt(st, 0.18);
          if (tourneyWin) {
            st.stones += scaleStones(st, 90); rep(st, 6);
            if (st.sectId) st.contribution += 90;
          } else { st.stones += scaleStones(st, 25); st.cultivation += scaleCult(st, 80); }
        }),
      ch("觀摩學習，不下場",
        "你看完整場比試，對招式運用有了新理解，修為小漲。",
        (st) => { st.cultivation += scaleCult(st, 110); }),
      ch("下注押熱門選手",
        betWin ? "你眼光毒辣，押中勝者，小賺一筆。" : "熱門選手爆冷落敗，你的靈石打了水漂。",
        (st) => { const bet = scaleStones(st, 40); if (betWin) st.stones += bet; else st.stones = Math.max(0, st.stones - bet); }),
    ]; }),
  ev("sp_spirit_mine", "靈石礦脈", "特別機緣",
    "你在山腹發現一條小型靈石礦脈，儲量可觀。自己慢慢挖穩定但耗時；賣給宗門或商會能一次拿一大筆，卻會被壓價，消息還可能走漏引來搶奪。",
    (s) => { const robbed = chance(0.3); return [
      ch("自己慢慢開採",
        "你封住洞口，隔三差五來挖一些，細水長流，靈石穩定入帳。",
        (st) => { st.stones += scaleStones(st, 160); setCd(st, "spirit-mine", 3 * 86400000); }),
      ch("賣給商會，一次拿一大筆",
        !robbed
          ? "商會驗過礦脈，壓了些價，但一大筆靈石立刻到帳，你的身家厚了不少。"
          : "消息走漏，半路有人攔截搶奪！你帶傷突圍，只保住一半價錢。",
        (st) => { st.stones += scaleStones(st, robbed ? 160 : 320); rep(st, 3); if (robbed) hurt(st, 0.2); }),
      ch(s.sectId ? "上報宗門，換貢獻" : "告知散修聯盟，換人情",
        s.sectId
          ? "宗門派人接管礦脈，記你大功，貢獻與聲望大漲，長老也對你另眼相看。"
          : "散修聯盟記下你的人情，聲望大漲，日後入門或打探消息都方便了。",
        (st) => { if (st.sectId) st.contribution += 150; rep(st, 8); setCd(st, "sect-clue", 3 * 86400000); }),
    ]; }),
  ev("sp_dao_companion", "道侶緣分", "人情世故",
    "一位同道與你相談甚歡，理念相合，提出結為道侶、雙修共進。修行路漫漫，有人相伴是福；但理念若日後不合，也是一場糾葛。",
    (_s) => [
      ch("結為道侶，雙修共進",
        "你們互贈信物，約定共赴仙途。雙修之下修煉更快，心魔也難侵，突破時還有人護法。",
        (st) => { st.daoCompanion = true; demon(st, -10); give(st, "pill_ningshen"); rep(st, 3); }),
      ch("先做朋友，慢慢了解",
        "你們約定常來往論道。緣分不急於一時，修為也在交流中小漲。",
        (st) => { st.cultivation += scaleCult(st, 90); }),
      ch("婉拒，一心向道",
        "你婉言謝絕，對方也不糾纏，灑脫離去。你心境澄明，修煉更專注了。",
        (st) => { demon(st, -4); attr(st, "xin", 1); }),
    ],
    { when: (s) => !s.daoCompanion && s.age >= 18, weight: 0.8 }),
  ev("sp_lifespan_omen", "壽元將盡的預兆", "危機",
    (s) => `你鬢角生出白髮，氣血也不如從前——壽元只剩約 ${Math.max(1, Math.round((derived(s).lifespan - s.age)))} 年。是拚一把突破、尋延壽丹，還是安排後事、坦然面對轉世？`,
    (s) => {
      const price = 3 * scaleStones(s, 260);
      const deathInsight = chance(0.55);
      return [
        ch("閉死關，拚突破延壽",
          deathInsight
            ? "死關之中你置之死地而後生，修為暴漲，離突破只差臨門一腳。"
            : "閉關無果，氣血更衰。你明白，有些事強求不得。",
          (st) => { st.cultivation += scaleCult(st, deathInsight ? 500 : 120); if (deathInsight) st.breakBuff = Math.max(st.breakBuff, 10); else hurt(st, 0.25); }),
        ch(`重金求購延壽丹（${price} 靈石）`,
          "你買到一枚延壽丹，服下後白髮轉黑，壽元添了數年，氣血也恢復不少。",
          (st) => { st.stones -= price; st.age = Math.max(12, st.age - 5); heal(st, 0.4); },
          { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
        ch("安排後事，坦然面對",
          "你散去部分家財行善，寫下修行心得留給後人。心境前所未有地平靜，業障消散。",
          (st) => { karma(st, -15); demon(st, -15); rep(st, 6); }),
      ];
    },
    { when: (s) => s.age / derived(s).lifespan > 0.72 && s.realmIdx < 9, weight: 1.6 }),
  ev("sp_dynasty_offer", "凡間王朝邀請", "江湖",
    (s) => s.birthplace === "royal"
      ? "父皇下旨，命你兼任王朝供奉，處理凡間事務、鎮壓妖患。俸祿豐厚，卻也沾染紅塵因果，宮廷傾軋更不會放過你。"
      : "凡間王朝派人送來聘書，請你擔任供奉，俸祿豐厚，只需偶爾處理妖患與江湖紛爭。只是紅塵因果，沾上便難清淨。",
    (s) => [
      ch("接受供奉，領俸祿辦事",
        "你處理了幾樁妖患，俸祿到帳，凡間聲望大漲。只是因果纏身，心魔也悄悄滋生。",
        (st) => { st.stones += scaleStones(st, 220); rep(st, 8); karma(st, 6); demon(st, s.birthplace === "royal" ? 8 : 4); }),
      ch("只掛名，不辦事",
        "你收下聘書卻深居簡出，王朝也無可奈何。俸祿少了些，清淨保住了。",
        (st) => { st.stones += scaleStones(st, 70); rep(st, 2); }),
      ch("拒絕，清淨修行",
        "你婉拒聘書，繼續雲遊修行。紅塵富貴，於你如浮雲。",
        (st) => { demon(st, -5); st.cultivation += scaleCult(st, 80); }),
    ]),
  ev("sp_mad_cultivator", "走火入魔的同道", "危機",
    "一名同道雙目赤紅、靈力暴走，正在街市中傷人！他顯然走火入魔，再不制止，凡人死傷難免；但他此刻力大無窮，制服他也有受傷風險。",
    (s) => { const subdued = chance(0.62 + s.attrs.gen / 400); return [
      ch("出手制服他",
        subdued
          ? "你冒險近身封住他的經脈，將他制服。他的家人與宗門感激涕零，送上報酬，你的聲望大漲。"
          : "他暴走之下力大無窮，你被震傷，總算等到巡邏修士趕來合力制服他。",
        (st) => { hurt(st, subdued ? 0.14 : 0.28); rep(st, subdued ? 8 : 4); karma(st, -8); if (subdued) { st.stones += scaleStones(st, 70); give(st, "pill_ningshen"); } }),
      ch("疏散凡人，遠程牽制",
        "你先疏散人群，再以法術牽制，拖到他靈力耗盡。雖慢了些，無人傷亡。",
        (st) => { rep(st, 6); karma(st, -6); st.cultivation += scaleCult(st, 60); }),
      ch("放任不管，繞道離開",
        "你轉身離開，身後傳來凡人的哭喊。消息傳開，你的聲望受損，心裡也過意不去。",
        (st) => { rep(st, -8); karma(st, 8); demon(st, 4); }),
    ]; }),
  ev("sp_teleport_array", "上古傳送陣", "特別機緣",
    (s) => `你發現一座上古傳送陣，陣紋殘缺，需要材料修復。對面可能是寶地，也可能是絕地，回程還不一定。${s.explored.length >= 7 ? "你走遍天下，依陣紋走向判斷，對面多半是靈氣充沛之地。" : "你對陣法所知有限，風險難料。"}`,
    (s) => {
      const intel = s.explored.length;
      const goodP = 0.45 + intel * 0.04 + s.attrs.wu / 400;
      const good = chance(goodP);
      return [
        ch("用玄鐵與妖丹修復傳送陣",
          good
            ? "傳送陣光芒大作，你被送到一處靈氣充沛的寶地，採得珍稀材料，修為也大漲，順利返回。"
            : "對面竟是煞氣沖天的絕地！你九死一生才找到回程陣眼，帶傷逃回，只帶回一點材料。",
          (st) => {
            take(st, "mat_xuantie", 2); take(st, "mat_yaodan", 1);
            if (good) { give(st, pick(["mat_hanyu", "herb_xuelian", "loot_gudong"])); st.cultivation += scaleCult(st, 300); }
            else { hurt(st, 0.35); give(st, "loot_lingkuang", 2); }
          },
          { disabledReason: has(s, "mat_xuantie", 2) && has(s, "mat_yaodan") ? undefined : "需要玄鐵×2＋妖丹×1", hint: "探索地點越多、悟性越高，風險越低" }),
        ch("只參悟陣紋，不啟動",
          "你記錄下陣紋，回去慢慢研究，對空間陣法有了初步理解，悟性提升。",
          (st) => { attr(st, "wu", 1); setCd(st, "intel-clue", 2 * 86400000); }),
        ch("毀掉陣眼，免得害人",
          "你毀去陣眼，免得後人誤入絕地。雖斷了機緣，卻也積了陰德。",
          (st) => { karma(st, -5); rep(st, 3); }),
      ];
    }),
];

// ---------------------------------------------------------------------------
// 日常人生事件：人情世故、危機、宗門江湖、出生／年齡／境界連動
// ---------------------------------------------------------------------------

const GENERAL_EVENTS: LifeEvent[] = [
  ev("life_teahouse", "茶樓聽聞", "江湖", "茶樓裡說書人正講江湖秘聞，鄰桌修士低聲談論某地的異象與收徒大典的風聲。", (s) => [
    ch("請鄰桌喝茶，套問消息", "幾杯靈茶下肚，對方知無不言，你對附近情報與宗門動向有了底。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 12)); setCd(st, "intel-clue", 2 * 86400000); setCd(st, "sect-clue", 2 * 86400000); }),
    ch("靜聽說書，悟人生百態", "說書人的故事講到修士坐化、凡人白頭，你心有所感，心魔稍退。", (st) => { demon(st, -4); st.cultivation += scaleCult(st, 50); }),
    ch("與人論道，爭個高下", s.attrs.wu >= 50 ? "你引經據典，滿座喝采，聲望小漲。" : "你被問得啞口無言，灰溜溜結帳走人，倒也知恥後勇。", (st) => { if (s.attrs.wu >= 50) rep(st, 4); else attr(st, "wu", 1); }),
  ]),
  ev("life_beggar_elder", "乞丐老者", "奇遇", "路邊乞丐老者伸手討食，衣衫襤褸，眼神卻清亮得不像凡人。", (_s) => [
    ch("贈乾糧與靈石", "老者吃完，忽然笑道：「心善者，仙路寬。」點了你眉心一下，修為與氣運俱進，人已不見。", (st) => { take(st, "food_ganliang"); st.stones = Math.max(0, st.stones - scaleStones(st, 10)); st.cultivation += scaleCult(st, 150); attr(st, "yun", 1); karma(st, -5); }),
    ch("只給乾糧", "老者道謝，說了句沒頭沒腦的偈語。你琢磨半日，若有所悟。", (st) => { take(st, "food_ganliang"); st.cultivation += scaleCult(st, 60); karma(st, -2); }),
    ch("繞開走", "你繞開老者。走出很遠，總覺得錯過了什麼。", (st) => demon(st, 1)),
  ]),
  ev("life_old_friend", "故人白頭", "人情世故", "你遇見少年時的玩伴，他已白髮蒼蒼、兒孫滿堂，而你容顏未改。他拉著你話當年，唏噓不已。", (_s) => [
    ch("陪他喝一頓酒，話當年", "酒酣耳熱，他笑著說這輩子值了。你心境澄明，對長生與短暫都有了新的體會。", (st) => { demon(st, -8); attr(st, "xin", 1); karma(st, -3); }),
    ch("贈延壽丹藥，了卻牽掛", "他服下丹藥，精神好了許多，拉著你的手久久不放。", (st) => { if (take(st, "pill_huichun") === 0) st.stones = Math.max(0, st.stones - scaleStones(st, 30)); rep(st, 3); karma(st, -5); }),
    ch("匆匆告別，不忍再看", "你御器離去，不敢回頭。仙凡有別，這一別或許就是永別。", (st) => demon(st, 4)),
  ], { when: (s) => s.age >= 35 }),
  ev("life_disciple_guidance", "後輩請教", "人情世故", "一名年輕修士恭敬地向你請教修煉關竅，眼中滿是崇拜。", (_s) => [
    ch("耐心指點", "你講解半日，他茅塞頓開，執弟子禮道謝。教人亦是修行，你的理解也更深了。", (st) => { rep(st, 4); st.cultivation += scaleCult(st, 70); if (st.sectId) st.contribution += 20; }),
    ch("指點一句，點到為止", "你留下一句關鍵提點，飄然而去，頗有高人風範。", (st) => rep(st, 2)),
    ch("拒絕，沒空", "年輕人失望離去。你的時間確實寶貴，只是名聲傳出去不太好聽。", (st) => rep(st, -2)),
  ], { when: (s) => s.realmIdx >= 1 || s.reputation >= 20 }),
  ev("life_sect_inspection", "長老巡查", "宗門", "宗門長老巡查各峰，抽查弟子修為與功課，輪到你時目光如炬。", (s) => [
    ch("坦然應對，展示修為", s.layer >= 5 ? "長老點頭稱許，賞下貢獻與丹藥，說你可堪造就。" : "長老皺眉，勉勵你勤加修煉，倒也給了些指點。", (st) => { if (s.layer >= 5) { st.contribution += 60; give(st, "pill_juqi"); } st.cultivation += scaleCult(st, 80); }),
    ch("請教修煉難題", "長老難得有興致，解答了你積壓已久的疑問，修為大進。", (st) => { st.cultivation += scaleCult(st, 160); attr(st, "wu", 1); }),
    ch("躲開巡查", "你溜之大吉，躲過一劫，卻被執事記了一筆，貢獻被扣。", (st) => { st.contribution = Math.max(0, st.contribution - 30); }),
  ], { when: inSect }),
  ev("life_sect_dispute", "同門爭執", "宗門", "兩名同門為一株靈草的歸屬爭得面紅耳赤，請你評理。雙方都看著你。", (_s) => [
    ch("公正裁斷，各打五十大板", "你查清來龍去脈，靈草歸先發現者，另一人得補償。雙方心服，聲望小漲。", (st) => { rep(st, 4); st.contribution += 25; }),
    ch("自掏腰包，息事寧人", "你拿出靈石補償雙方，爭執平息，同門都記你一份情。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 30)); rep(st, 5); }),
    ch("偏袒強勢一方", "弱勢同門敢怒不敢言。你得了強勢者的好處，名聲卻悄悄壞了。", (st) => { st.stones += scaleStones(st, 35); rep(st, -4); karma(st, 4); }),
  ], { when: inSect }),
  ev("life_caravan_escort", "商隊護送", "江湖", "一支商隊要穿越險地，開出不錯的價錢請修士護送。路上可能有劫匪，也可能平安無事。", (_s) => { const ambush = chance(0.42); return [
    ch("接下護送", ambush ? "半路果然有劫匪攔截！你擊退他們，商隊感激地加了酬金。" : "一路平安，商隊按約付酬，還送你些貨物。", (st) => { st.stones += scaleStones(st, ambush ? 130 : 85); rep(st, 3); if (ambush) hurt(st, 0.15); }),
    ch("只護送最險一段", "你護送商隊走完險地便告辭，酬金少些，風險也低。", (st) => { st.stones += scaleStones(st, 45); }),
    ch("拒絕，嫌麻煩", "商隊另請高明。你繼續自己的行程。", () => {}),
  ]; }),
  ev("life_black_market", "黑市夜集", "江湖", (s) => `子夜黑市開集，來路不明的貨物琳瑯滿目。${s.birthplace === "rogue" ? "你在這裡如魚得水，攤主都給面子。" : s.birthplace === "royal" ? "你一身貴氣，攤主們交換眼神，價格悄悄漲了一截。" : "你小心翼翼，生怕買到假貨或惹上麻煩。"}`, (s) => {
    const price = Math.round(3 * (scaleStones(s, 80) * (s.birthplace === "rogue" ? 0.7 : s.birthplace === "royal" ? 1.4 : 1)));
    const good = chance(0.45 + s.attrs.wu / 400);
    return [
      ch(`買下不明材料（${price} 靈石）`, good ? "材料是真的，還是上品！黑市果然有寶。" : "材料是贗品，攤主早已溜之大吉。", (st) => { st.stones -= price; if (good) give(st, pick(["mat_hanyu", "herb_huolingzhi", "mat_xuantie"])); else give(st, "loot_lingkuang"); }, { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
      ch("賣掉戰利品，不問來路", "黑市收貨不問出處，價格比坊市高些，你清理了庫存。", (st) => { const n = take(st, "loot_pimao", 3) + take(st, "mat_shougu", 3); st.stones += scaleStones(st, 25 + n * 18); }),
      ch("只逛不買，記下門路", "你摸清了黑市的規矩與情報販子的位置，日後打探消息方便了。", (st) => setCd(st, "intel-clue", 2 * 86400000)),
    ];
  }),
  ev("life_fake_pill", "假丹販子", "江湖", "一名販子兜售「祖傳神丹」，吹得天花亂墜，圍觀者將信將疑。丹藥氣味有些不對。", (s) => [
    ch("當眾拆穿他", s.attrs.wu >= 45 ? "你指出丹藥破綻，販子落荒而逃，圍觀者紛紛道謝，聲望小漲。" : "你說不出所以然，反被販子倒打一耙，場面尷尬。", (st) => { if (s.attrs.wu >= 45) { rep(st, 5); karma(st, -3); } else rep(st, -2); }),
    ch("買一枚回去研究", "你買下假丹，拆解成分，對丹道造假手法有了了解，下次不會上當。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 20)); attr(st, "wu", 1); }),
    ch("不理會", "你搖搖頭走開。江湖險惡，各人自求多福。", () => {}),
  ]),
  ev("life_beast_tide", "妖獸潮預警", "危機", "遠山獸吼連連，妖獸潮即將衝擊附近村鎮與宗門外圍。眾修士自發集結防禦。", (_s) => [
    ch("加入防線，斬妖護民", "你浴血奮戰，斬殺多頭妖獸，防線穩住。聲望大漲，繳獲也不少，只是受了傷。", (st) => { hurt(st, 0.22); rep(st, 9); karma(st, -7); give(st, "mat_yaodan", 2); st.stones += scaleStones(st, 60); }),
    ch("在後方救治傷員", "你以丹藥與靈力救治傷員，雖未上前線，也救了不少人。", (st) => { take(st, "pill_huichun", 2); rep(st, 6); karma(st, -5); }),
    ch("避開獸潮，保全自身", "你遠遠避開。獸潮過後聽說死傷不少，心裡有些不是滋味。", (st) => { demon(st, 3); rep(st, -3); }),
  ]),
  ev("life_poison_fog", "瘴氣毒霧", "危機", "你誤入一片瘴氣林，毒霧侵體，頭暈目眩。林中卻有解毒靈草的清香。", (s) => [
    ch("屏息尋找解毒草", s.attrs.wu >= 50 ? "你循香找到解毒草，服下後毒霧盡解，還多採了幾株。" : "你摸索半日才找到解毒草，中毒不輕，氣血受損。", (st) => { if (s.attrs.wu >= 50) { give(st, "herb_lingcao", 3); heal(st, 0.1); } else hurt(st, 0.2); }),
    ch("服回春丹硬撐出去", "丹藥護住心脈，你跌跌撞撞衝出瘴氣林，撿回一條命。", (st) => { if (take(st, "pill_huichun") === 0) hurt(st, 0.25); else hurt(st, 0.08); }),
    ch("原地打坐，逼毒療傷", "你運功逼毒，雖耗了些修為，卻對毒性有了抗性，根骨更堅。", (st) => { st.cultivation = Math.max(0, st.cultivation - scaleCult(st, 60)); attr(st, "gen", 1); heal(st, 0.15); }),
  ]),
  ev("life_bottleneck", "瓶頸感悟", "修行", "你卡在瓶頸已久，修為停滯不前。夜觀星象，忽然心有所感。", (_s) => [
    ch("順勢閉關，衝擊瓶頸", "閉關數日，瓶頸鬆動，突破把握大增，修為也漲了一截。", (st) => { st.breakBuff = Math.max(st.breakBuff, 12); st.cultivation += scaleCult(st, 180); }),
    ch("外出遊歷，尋找契機", "你遊歷山水，見天地之大，瓶頸不知不覺鬆了，心魔也退了。", (st) => { demon(st, -6); st.breakBuff = Math.max(st.breakBuff, 7); }),
    ch("服丹強衝", "丹藥之力衝開淤塞，修為暴漲，但根基有些虛浮，心魔滋生。", (st) => { if (take(st, "pill_juqi") > 0) { st.cultivation += scaleCult(st, 260); demon(st, 6); } }),
  ], { when: (s) => s.layer >= 7, weight: 1.5 }),
  ev("life_root_resonance", "靈根共鳴", "修行", (s) => `天地間的${s.root.name.includes("火") ? "火靈氣" : s.root.name.includes("水") ? "水靈氣" : s.root.name.includes("木") ? "木靈氣" : s.root.name.includes("金") ? "金靈氣" : s.root.name.includes("土") ? "土靈氣" : "靈氣"}忽然與你的靈根共鳴，吐納效率倍增。`, (_s) => [
    ch("抓住共鳴，全力吐納", "靈氣如潮水湧入經脈，修為大漲。共鳴只是吐納加速，靈根品階不變——改靈根需洗髓丹或改資質機緣。", (st) => { st.cultivation += scaleCult(st, 240); }),
    ch("引導共鳴淬煉肉身", "靈氣淬體，氣血更旺，根骨提升。", (st) => { attr(st, "gen", 1); heal(st, 0.3); }),
    ch("記錄共鳴規律", "你記下共鳴的時機與法門，日後修煉事半功倍，悟性提升。", (st) => { attr(st, "wu", 1); st.cultivation += scaleCult(st, 100); }),
  ]),
  ev("life_physique_awaken", "體質異動", "修行", (s) => s.physique.name === "凡體"
    ? "你打坐時氣血忽然翻湧，經脈隱隱發熱，像是凡體深處有什麼在悸動——但悸動不等於覺醒，凡體不會自己變成特殊體質。"
    : `你的${s.physique.name}忽然異動，氣血翻湧，彷彿有什麼在體內甦醒。`, (s) => [
    ch("順勢引導，激發體質潛能", s.physique.name === "凡體"
      ? "你引導氣血走遍經脈，根骨更堅、氣血更旺，但體質仍是凡體。凡體覺醒需洗髓丹或洗髓靈泉、天雷淬體等改資質機緣。"
      : "體質潛能被激發，氣血與根骨俱進。異動只是潛能激發，體質品階不變——改善體質需洗髓丹或改資質機緣。", (st) => { attr(st, "gen", 1); heal(st, 0.5); st.cultivation += scaleCult(st, 140); }),
    ch("壓制異動，穩紮穩打", "你壓下異動，修為穩步增長，心境平和。", (st) => { st.cultivation += scaleCult(st, 120); demon(st, -3); }),
  ]),
  ev("life_dream_immortal", "夢中仙人", "奇遇", "你夢見一位仙人御劍而來，留下半句偈語便消失在雲端。醒來時偈語還在耳邊。", (s) => [
    ch("參悟偈語", s.attrs.wu >= 55 ? "你悟出偈語真意，修為大進，突破也有了新思路。" : "偈語晦澀，你參悟半日只得皮毛，倒也心境寧靜。", (st) => { st.cultivation += scaleCult(st, s.attrs.wu >= 55 ? 220 : 70); demon(st, -3); }),
    ch("記下夢境，日後再悟", "你將偈語記在玉簡上，留待境界高了再參悟。", (st) => { setCd(st, "intel-clue", 86400000); }),
  ]),
  ev("life_old_wound", "舊傷復發", "危機", "你早年的舊傷忽然復發，經脈刺痛，修煉都受影響。", (_s) => [
    ch("服丹療傷，靜養數日", "丹藥與靜養之下，舊傷漸癒，氣血恢復。", (st) => { if (take(st, "pill_huichun") > 0) heal(st, 0.45); else heal(st, 0.15); }),
    ch("請丹師診治（花靈石）", "丹師手法高明，不但治好舊傷，還指出你經脈的隱患，根骨更堅。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 70)); heal(st, 0.6); attr(st, "gen", 1); }),
    ch("咬牙硬撐，繼續修煉", "你強忍疼痛修煉，修為漲了，傷勢卻加重了。", (st) => { st.cultivation += scaleCult(st, 130); hurt(st, 0.18); }),
  ], { when: (s) => s.hp < derived(s).maxHp * 0.75 }),
  ev("life_wealth_thieves", "露富招賊", "危機", "你出手闊綽的消息傳開，夜裡有人摸進你的住處，顯然是衝著靈石來的。", (s) => { const caught = chance(0.55 + s.attrs.wu / 400); return [
    ch("守株待兔，擒賊", caught ? "你早有防備，將賊人擒住，繳獲他的靈石，聲望小漲。" : "賊人身手滑溜，逃走時還順走了你一袋靈石。", (st) => { if (caught) { st.stones += scaleStones(st, 50); rep(st, 3); } else st.stones = Math.max(0, st.stones - scaleStones(st, 90)); }),
    ch("布下警戒陣法", "陣法驚退賊人，你安然無恙，只是耗了些材料。", (st) => { take(st, "loot_lingkuang", 2); }),
    ch("低調行事，藏好靈石", "你收斂鋒芒，賊人無從下手，漸漸散去。", (st) => { demon(st, -2); }),
  ]; }, { when: (s) => s.stones >= 500 }),
  ev("life_poverty_job", "囊中羞澀", "江湖", "你的靈石見底，連丹藥都買不起。坊市有人招短工，報酬雖低，卻能解燃眉之急。", (_s) => [
    ch("接短工，賺靈石", "你幫人搬運材料、看守藥園，賺了些靈石，也聽來不少消息。", (st) => { st.stones += scaleStones(st, 55); setCd(st, "intel-clue", 86400000); }),
    ch("賣掉閒置材料", "你清理儲物袋，賣掉用不上的材料，靈石回血。", (st) => { const n = take(st, "loot_pimao", 5) + take(st, "mat_shougu", 5) + take(st, "herb_lingcao", 5); st.stones += scaleStones(st, 20 + n * 12); }),
    ch("閉關修煉，不問俗事", "沒靈石就修煉，你心無旁騖，修為反而漲得快。", (st) => { st.cultivation += scaleCult(st, 130); }),
  ], { when: (s) => s.stones < 120 }),
  ev("life_lecture_invite", "講道邀請", "江湖", "你的名聲傳開，有小門派邀你去講道，酬金與禮遇都不錯。", (_s) => [
    ch("欣然赴約，開壇講道", "你講道三日，聽者如痴如醉，聲望大漲，酬金到帳，自己也溫故知新。", (st) => { rep(st, 8); st.stones += scaleStones(st, 110); st.cultivation += scaleCult(st, 90); }),
    ch("婉拒，推薦同道", "你推薦了另一位同道，對方承你人情，聲望小漲。", (st) => rep(st, 3)),
  ], { when: (s) => s.reputation >= 30 }),
  ev("life_karma_creditor", "業障纏身", "因果", "你夜夜夢見被你傷害過的人，業障如影隨形，修煉時心神不寧。", (_s) => [
    ch("行善積德，化解業障", "你散財行善、救人濟困，業障漸消，夢也安穩了。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 60)); karma(st, -18); demon(st, -8); rep(st, 4); }),
    ch("以修為強壓業障", "你強行壓制，修為漲了，業障卻更深，心魔滋生。", (st) => { st.cultivation += scaleCult(st, 150); karma(st, 6); demon(st, 8); }),
    ch("尋高僧超度", "高僧誦經三日，業障消去大半，你心境澄明。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 40)); karma(st, -12); demon(st, -6); }),
  ], { when: (s) => s.karma >= 25, weight: 1.6 }),
  ev("life_demon_whisper", "心魔低語", "心魔", "心魔在耳邊低語，許你捷徑：只要放棄底線，修為立刻暴漲。", (_s) => [
    ch("堅守本心，斬斷低語", "你心如鐵石，低語漸漸消失，心性更堅，心魔大減。", (st) => { demon(st, -14); attr(st, "xin", 1); }),
    ch("接受捷徑", "修為暴漲的快感令人沉醉，心魔與業障也隨之暴漲。", (st) => { st.cultivation += scaleCult(st, 320); demon(st, 15); karma(st, 10); }),
    ch("服凝神丹靜心", "丹藥護住靈台，低語退去，你安然打坐到天明。", (st) => { if (take(st, "pill_ningshen") > 0) demon(st, -12); else demon(st, 3); }),
  ], { when: (s) => s.heartDemon >= 35, weight: 1.6 }),
  ev("life_good_karma", "善緣回報", "因果", "你曾幫助過的人如今發達了，特意尋來報恩，送上靈石與材料。", (_s) => [
    ch("坦然接受，結下善緣", "你收下謝禮，雙方約定日後互助。善緣流轉，氣運也好了。", (st) => { st.stones += scaleStones(st, 80); give(st, "herb_zhuguo", 2); attr(st, "yun", 1); }),
    ch("婉拒謝禮，只收心意", "對方感動不已，你的聲望傳了出去。", (st) => { rep(st, 6); karma(st, -5); }),
  ], { when: (s) => s.karma <= 5 && s.reputation >= 15 }),
  ev("life_royal_intrigue", "宮廷傾軋", "出生", "宮中傳來消息：有人在父皇面前進讒言，說你結黨營私。朝堂暗流湧動。", (s) => [
    ch("入宮自辯，陳情明志", s.attrs.wu >= 50 ? "你言辭懇切、證據分明，父皇龍顏大悅，賞下靈石與丹藥。" : "你越辯越亂，父皇面色不虞，罰你閉門思過，心魔滋生。", (st) => { if (s.attrs.wu >= 50) { st.stones += scaleStones(st, 180); give(st, "pill_juqi", 2); rep(st, 4); } else demon(st, 8); }),
    ch("韜光養晦，閉門修煉", "你不爭不辯，閉門修煉。讒言不攻自破，你的修為也漲了。", (st) => { st.cultivation += scaleCult(st, 170); demon(st, -3); }),
    ch("反擊對手，以牙還牙", "你抓住對手把柄反擊，朝堂震動。你贏了這一局，心魔與業障也漲了。", (st) => { rep(st, 3); karma(st, 7); demon(st, 6); st.stones += scaleStones(st, 100); }),
  ], { when: birthIs("royal") }),
  ev("life_family_hall", "家族祠堂", "出生", "家族祭祖，長輩們詢問你的修行進展，族中子弟也都看著你。", (s) => [
    ch("展示修為，光耀門楣", s.layer >= 5 ? "長輩們老懷大慰，賞下家族資源，族人以你為榮。" : "長輩勉勵你勤修，給了些資源，盼你早日成才。", (st) => { st.stones += scaleStones(st, s.layer >= 5 ? 140 : 60); give(st, "herb_zhuguo", 2); rep(st, 3); }),
    ch("指點族中子弟", "你指點後輩修煉，家族聲望與你的名聲都漲了。", (st) => { rep(st, 5); st.cultivation += scaleCult(st, 60); }),
    ch("低調祭祖，不多言", "你默默祭祖，心境平和，對家族的牽掛也淡了些。", (st) => demon(st, -4)),
  ], { when: birthIs("family") }),
  ev("life_village_festival", "山村豐收祭", "出生", "故鄉山村豐收祭，村民們邀你回去同慶，說你是全村的驕傲。", (_s) => [
    ch("回村同慶", "你與村民載歌載舞，臨走村民塞給你一包乾糧。看著熟悉的山水，心境前所未有地安寧。", (st) => { demon(st, -10); rep(st, 5); karma(st, -5); give(st, "food_ganliang", 3); }),
    ch("寄些靈石回去，人不到", "村民收到靈石，修了祠堂，給你立了長生牌位。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 40)); rep(st, 3); karma(st, -3); }),
    ch("仙凡有別，不回去了", "你望著故鄉方向站了許久，終究轉身。心裡有些空。", (st) => demon(st, 3)),
  ], { when: birthIs("village") }),
  ev("life_sect_birth_friend", "兒時同門", "出生", "你在宗門長大，兒時的玩伴如今也成了修士，約你喝酒敘舊。", (_s) => [
    ch("赴約敘舊，交流心得", "酒過三巡，你們交流修煉心得，彼此都有收穫。", (st) => { st.cultivation += scaleCult(st, 110); demon(st, -4); }),
    ch("切磋一番，點到為止", "你們切磋百招，不分勝負，對招式運用都有新理解。", (st) => { hurt(st, 0.08); st.cultivation += scaleCult(st, 130); }),
  ], { when: birthIs("sect") }),
  ev("life_rogue_campfire", "散修篝火", "出生", "一群散修圍著篝火烤肉喝酒，見你路過，熱情邀你加入。散修的日子苦，卻自由。", (_s) => [
    ch("加入篝火，交換消息", "酒肉下肚，眾人交換各地消息與機緣線索，你收穫頗豐。", (st) => { setCd(st, "intel-clue", 2 * 86400000); setCd(st, "sect-clue", 86400000); heal(st, 0.2); }),
    ch("分享丹藥，結交朋友", "你拿出丹藥分享，散修們記下你的人情，日後江湖相見好說話。", (st) => { take(st, "pill_juqi"); rep(st, 4); karma(st, -3); }),
    ch("婉拒，獨自趕路", "你拱手告辭，繼續獨行。自由慣了，熱鬧反而不習慣。", (st) => demon(st, -2)),
  ], { when: birthIs("rogue") }),
  ev("life_age16", "十六歲・及笄加冠", "年齡", "你十六歲了。按凡間禮俗，這是成年之年；按修行之路，不過剛起步。長輩與同道都來道賀。", (_s) => [
    ch("立下修行志向", "你對天立誓，要走出自己的仙路。心性堅定，修為也漲了。", (st) => { attr(st, "xin", 1); st.cultivation += scaleCult(st, 100); }),
    ch("大宴賓客，廣結善緣", "宴席熱鬧，你結識不少同道，聲望小漲。", (st) => { rep(st, 4); st.stones = Math.max(0, st.stones - scaleStones(st, 30)); }),
  ], { ageAt: 16, once: true }),
  ev("life_age30", "三十而立", "年齡", "你三十歲了。凡人到此已成家立業，你卻還在仙路上跋涉。是繼續苦修，還是看看人間煙火？", (_s) => [
    ch("堅定道心，繼續苦修", "你回望來路，心志更堅，修為大進。", (st) => { attr(st, "xin", 1); st.cultivation += scaleCult(st, 200); }),
    ch("遊歷人間，體悟紅塵", "你化身凡人遊歷數月，見生老病死，心境通透，心魔大減。", (st) => { demon(st, -12); attr(st, "wu", 1); }),
  ], { ageAt: 30, once: true }),
  ev("life_age80", "八十壽誕", "年齡", "你八十歲了。凡間故人多已作古，同道們為你賀壽，感慨仙路漫漫。", (_s) => [
    ch("與同道論道賀壽", "論道三日，你對修行有了更深理解，聲望也傳了出去。", (st) => { rep(st, 6); st.cultivation += scaleCult(st, 240); }),
    ch("閉關清修，不辦壽宴", "你婉拒壽宴，閉關清修。歲月於你，不過數字。", (st) => { st.cultivation += scaleCult(st, 280); demon(st, -5); }),
  ], { ageAt: 80, once: true }),
  ev("life_age150", "一百五十歲", "年齡", "你一百五十歲了，已是許多修士口中的前輩。後輩們仰望你，你卻知道仙路還長。", (_s) => [
    ch("開壇講道，提攜後輩", "你講道七日，後輩受益良多，你的聲望如日中天。", (st) => { rep(st, 10); st.cultivation += scaleCult(st, 200); }),
    ch("整理修行心得，著書立說", "你將畢生心得寫成玉簡，流傳後世，也溫故知新。", (st) => { attr(st, "wu", 1); rep(st, 6); }),
  ], { ageAt: 150, once: true }),
  ev("life_founding_followers", "追隨者請願", "開宗立派", "幾名散修慕名而來，懇請你開宗立派，願拜入門下。你的實力與聲望，已足以撐起一方門派。", (_s) => [
    ch("勉勵他們，承諾考慮", "你記下他們的名字，開宗立派的念頭在心底生根。聲望與追隨者都多了。", (st) => { rep(st, 6); setCd(st, "sect-clue", 3 * 86400000); }),
    ch("指點他們修行，暫不收徒", "你指點他們修行，他們感激離去，說願等你開宗那天。", (st) => { rep(st, 4); st.cultivation += scaleCult(st, 80); }),
    ch("婉拒，獨行慣了", "你婉拒了他們。開宗立派是大事，你還沒準備好。", () => {}),
  ], { when: (s) => s.realmIdx >= 2 && s.sectId !== "founded", weight: 1.2 }),
  ev("life_elder_letter", "長老來信", "宗門江湖", "一封宗門長老的親筆信送到你手上，字裡行間透著賞識，邀你參加下次收徒大典。", (_s) => [
    ch("回信致謝，表明意向", "你鄭重回信。長老對你印象更佳，日後長老傳音相邀的機會大增。", (st) => { setCd(st, "sect-clue", 5 * 86400000); rep(st, 3); }),
    ch("婉拒，志在四方", "你婉言謝絕。長老也不勉強，只說宗門大門隨時為你開著。", (st) => { rep(st, 2); demon(st, -2); }),
  ], { when: noSect, weight: (s) => 0.5 + s.reputation / 60 + s.stats.kills / 80 }),
  ev("life_ceremony_news", "收徒大典風聲", "宗門江湖", "坊市傳開消息：各大宗門收徒大典將至，錯過又要等許久。散修們摩拳擦掌。", (_s) => [
    ch("打聽大典詳情", "你打聽到大典的時間與考核方式，心裡有了準備，大典之上更易被長老看中。", (st) => setCd(st, "sect-clue", 3 * 86400000)),
    ch("不感興趣", "宗門雖好，自由更貴。你繼續自己的路。", (st) => demon(st, -2)),
  ], { when: noSect }),
  ev("life_map_fragment", "地圖殘片販子", "江湖", "一名販子兜售地圖殘片，說是某險地的詳細路線。真假難辨，價格不菲。", (s) => { const price = 3 * scaleStones(s, 60); const real = chance(0.5 + s.attrs.wu / 400); return [
    ch(`買下殘片（${price} 靈石）`, real ? "殘片是真的，路線標註詳細，日後買情報都便宜了。" : "殘片是假的，路線全是編的。花錢買教訓。", (st) => { st.stones -= price; if (real) setCd(st, "intel-clue", 4 * 86400000); }, { disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
    ch("只看不買，記下大概", "你瞄了幾眼，記下大致方位，情報打探便宜了些。", (st) => setCd(st, "intel-clue", 86400000)),
  ]; }),
  ev("life_stale_intel", "情報有誤", "江湖", "你之前買的舊情報與實地情況對不上，差點誤入險地。情報這東西，果然分新舊。", (_s) => [
    ch("親自核實，更新情報", "你小心核實了周邊情況，情報更新，日後打探也更謹慎。", (st) => { setCd(st, "intel-clue", 2 * 86400000); attr(st, "wu", 1); }),
    ch("找賣家理論", "賣家自知理虧，退了你一半靈石，賠禮道歉。", (st) => { st.stones += scaleStones(st, 35); rep(st, 2); }),
  ], { when: (s) => (s.intelStale?.length ?? 0) > 0 }),
  ev("life_alchemy_accident", "丹爐異響", "修行", "你煉丹時丹爐忽然異響，藥香中透著焦味——要炸爐了！", (_s) => { const saved = chance(0.5); return [
    ch("果斷停火，保住材料", "你及時停火，材料保住大半，只是這爐丹廢了。", (st) => { give(st, "herb_lingcao", 2); }),
    ch("冒險控火，拚一爐好丹", saved ? "你控火入微，丹成上品！險中求勝，丹道大進。" : "丹爐炸了，你灰頭土臉，受了些傷，材料全毀。", (st) => { if (saved) { give(st, "pill_juqi", 2); attr(st, "wu", 1); } else hurt(st, 0.15); }),
  ]; }, { when: (s) => has(s, "herb_lingcao", 3) }),
  ev("life_smithing_insight", "鍛造靈感", "修行", "你看著手中的玄鐵，忽然對鍛造有了靈感，腦中浮現一件法器的雛形。", (_s) => [
    ch("立刻開爐鍛造", "你趁熱打鐵，鍛出一件趁手法器，雖非極品，卻很合手。", (st) => { take(st, "mat_xuantie", 2); addEquip(st, 3); }),
    ch("記下靈感，日後再說", "你將靈感記在玉簡上，悟性提升。", (st) => attr(st, "wu", 1)),
  ], { when: (s) => has(s, "mat_xuantie", 2) }),
  ev("life_garden_pest", "藥園蟲害", "宗門", "藥園生了蟲害，靈草蔫頭耷腦。管事的弟子急得團團轉，請你幫忙。", (_s) => [
    ch("出手除蟲，救回靈草", "你以靈力驅蟲，靈草恢復生機，管事弟子感激地送你幾株靈草，貢獻也漲了。", (st) => { give(st, "herb_lingcao", 4); give(st, "herb_zhuguo"); if (st.sectId) st.contribution += 30; }),
    ch("配製驅蟲藥粉", "藥粉撒下，蟲害漸退。你對藥理的理解也深了。", (st) => { attr(st, "wu", 1); if (st.sectId) st.contribution += 20; }),
  ], { when: inSect }),
  ev("life_disciple_betrayal", "弟子異心", "宗門", "你察覺一名弟子形跡可疑，似乎與外人勾結。證據還不充分，貿然處置恐傷人心。", (s) => [
    ch("暗中調查，掌握證據", s.attrs.wu >= 50 ? "你查清他是他宗細作，當眾揭穿，宗門上下信服，聲望大漲。" : "你調查無果，反而打草驚蛇，對方收斂了許多。", (st) => { if (s.attrs.wu >= 50) { rep(st, 7); if (st.sectId) st.contribution += 60; } }),
    ch("敲山震虎，點到為止", "你在眾人面前敲打了幾句，那弟子臉色發白，從此老實了。", (st) => { rep(st, 3); }),
    ch("裝作不知，靜觀其變", "你按兵不動。隱患雖在，卻也避免了冤枉好人。", () => {}),
  ], { when: inSect }),
  ev("life_rival_letter", "宿敵戰書", "江湖", "一名與你齊名的修士送來戰書，約你三日後決鬥，勝者揚名，敗者閉關三年。", (s) => { const win = chance(0.5 + s.attrs.gen / 400); return [
    ch("應戰", win ? "決鬥中你技高一籌，對方心服口服，你的名聲傳遍江湖。" : "你惜敗一招，受了傷，卻也看清差距，閉關苦修的決心更堅。", (st) => { hurt(st, win ? 0.12 : 0.25); if (win) { rep(st, 8); st.stones += scaleStones(st, 70); } else st.cultivation += scaleCult(st, 120); }),
    ch("婉拒，閉關修煉", "你回信婉拒，說修行要緊。對方冷笑你怯戰，聲望小損，修為卻漲了。", (st) => { rep(st, -3); st.cultivation += scaleCult(st, 150); }),
    ch("約他論道，不動手", "你們改約論道，相談甚歡，化敵為友。", (st) => { rep(st, 4); st.cultivation += scaleCult(st, 100); }),
  ]; }, { when: (s) => s.realmIdx >= 1 }),
  ev("life_poetry_gathering", "詩會雅集", "人情世故", "文人修士辦詩會，邀你參加。席間觥籌交錯，有人即興賦詩。", (s) => [
    ch("即興賦詩一首", s.attrs.wu >= 50 ? "你詩才驚人，滿座喝采，聲望大漲，還結識了幾位同道。" : "你詩作平平，眾人禮貌鼓掌，倒也盡興。", (st) => { rep(st, s.attrs.wu >= 50 ? 7 : 2); demon(st, -3); }),
    ch("靜聽品酒，享受雅趣", "你品酒聽詩，難得放鬆，心魔退了不少。", (st) => demon(st, -6)),
  ]),
  ev("life_flood_relief", "洪水救災", "人情世故", "大河決堤，凡人村鎮被淹，哭喊聲一片。修士們紛紛出手救災。", (_s) => [
    ch("全力救災，堵堤救人", "你以靈力堵堤、御器救人，累得虛脫，卻救了無數性命，聲望大漲，業障消散。", (st) => { hurt(st, 0.15); rep(st, 10); karma(st, -12); }),
    ch("捐贈靈石與物資", "你捐出靈石物資，救災隊伍感激不盡。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 70)); rep(st, 5); karma(st, -6); }),
    ch("繞道而行", "你繞開災區。身後的哭喊聲，讓你心裡沉甸甸的。", (st) => { demon(st, 3); rep(st, -3); }),
  ]),
  ev("life_drought_rain", "大旱求雨", "人情世故", "凡間大旱，田地龜裂，百姓跪求仙師降雨。你的水系法術或可一試。", (s) => [
    ch("施法降雨", s.root.name.includes("水") || s.attrs.wu >= 55 ? "你引雲布雨，甘霖普降，百姓歡呼，聲望大漲。" : "你法術生疏，只降下毛毛雨，聊勝於無，百姓仍感激。", (st) => { rep(st, s.root.name.includes("水") || s.attrs.wu >= 55 ? 9 : 4); karma(st, -8); st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.4); }),
    ch("贈水與糧食", "你送去清水乾糧，解了燃眉之急。", (st) => { take(st, "food_ganliang", 3); rep(st, 4); karma(st, -4); }),
    ch("無能為力，離開", "天災無情，你也無力回天，只能離開。", (st) => demon(st, 2)),
  ]),
  ev("life_lost_child", "走失孩童", "人情世故", "山林中一名孩童哭著找娘，顯然與家人走散。天色將暗，林中有野獸出沒。", (_s) => [
    ch("護送孩童回家", "你抱起孩童，循著村落方向送他回家。家人感激涕零，送上山貨，你心裡暖暖的。", (st) => { rep(st, 5); karma(st, -6); give(st, "food_ganliang", 2); }),
    ch("指明方向，給些乾糧", "你指了路，給了乾糧。孩童一步三回頭地走了，你有些不放心。", (st) => { take(st, "food_ganliang"); karma(st, -2); }),
    ch("不理會", "你走開了。夜裡想起孩童的哭聲，翻來覆去睡不著。", (st) => { demon(st, 4); karma(st, 4); }),
  ]),
  ev("life_wedding", "婚宴邀請", "人情世故", "一位同道結為道侶，辦婚宴邀你參加。修士婚宴，靈果靈酒，熱鬧非凡。", (_s) => [
    ch("備禮赴宴，沾沾喜氣", "婚宴熱鬧，你結識不少同道，心情大好，心魔退了。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 35)); rep(st, 3); demon(st, -5); heal(st, 0.2); }),
    ch("送禮不到，人到心意到", "你托人送上賀禮，新人回信道謝。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 25)); rep(st, 2); }),
  ]),
  ev("life_funeral", "故人葬禮", "人情世故", "一位故人坐化，葬禮簡單肅穆。看著棺木入土，你對生死有了新的感悟。", (_s) => [
    ch("扶棺送葬，了卻情誼", "你親自扶棺，送故人最後一程。心境澄明，業障與心魔都淡了。", (st) => { demon(st, -8); karma(st, -5); attr(st, "xin", 1); }),
    ch("獻花默哀，匆匆離去", "你獻花默哀，轉身離去。生死有命，修行還要繼續。", (st) => demon(st, -3)),
  ], { when: (s) => s.age >= 40 }),
  ev("life_beast_migration", "靈獸遷徙", "奇遇", "成群靈獸遷徙而過，蹄聲如雷，靈氣隨之流動。這是難得一見的景象，也藏著機緣。", (_s) => [
    ch("跟隨獸群，尋找機緣", "你跟隨獸群來到一處靈泉，飲泉修煉，修為大漲，還採了靈草。", (st) => { st.cultivation += scaleCult(st, 190); give(st, "herb_zhuguo", 2); }),
    ch("獵取落單靈獸", "你獵得一頭落單靈獸，妖丹皮毛到手，獸群卻受驚四散。", (st) => { give(st, "mat_yaodan"); give(st, "loot_pimao", 2); karma(st, 4); }),
    ch("靜觀獸群，悟自然之道", "你看著獸群遠去，對天道自然有了感悟，心境提升。", (st) => { demon(st, -6); attr(st, "wu", 1); }),
  ]),
  ev("life_battlefield_echo", "古戰場迴響", "奇遇", "你路過上古戰場遺跡，煞氣未散，耳邊彷彿有金戈鐵馬之聲。遺跡中或有遺物。", (_s) => { const found = chance(0.55); return [
    ch("深入遺跡尋寶", found ? "你在遺跡深處尋得古修遺物與玄鐵，煞氣侵體，受了些傷。" : "煞氣太重，你被逼退，只撿到幾塊靈礦碎片。", (st) => { if (found) { give(st, "loot_gudong"); give(st, "mat_xuantie", 2); hurt(st, 0.15); } else give(st, "loot_lingkuang", 2); }),
    ch("超度亡魂，化解煞氣", "你誦經超度，煞氣漸散，業障消去，心境澄明。", (st) => { karma(st, -10); demon(st, -6); rep(st, 3); }),
    ch("繞道而行", "煞氣之地不宜久留，你繞道離開。", () => {}),
  ]; }, { when: (s) => s.realmIdx >= 1 }),
  ev("life_sword_tomb", "劍塚共鳴", "奇遇", "一處劍塚，萬劍插地，劍氣沖霄。你的佩劍微微震顫，像在回應。", (s) => { const claimed = chance(0.5 + s.attrs.gen / 400); return [
    ch("入劍塚，尋有緣之劍", claimed ? "一柄古劍自行飛入你手，劍身輕鳴，認你為主！" : "劍氣太盛，你被逼退，手臂被劍氣劃傷，只悟到一點劍意。", (st) => { if (claimed) addEquip(st, 5); else { hurt(st, 0.15); st.cultivation += scaleCult(st, 100); } }),
    ch("在塚外參悟劍意", "你盤坐參悟劍意，修為大進，對劍道有了新理解。", (st) => { st.cultivation += scaleCult(st, 180); attr(st, "gen", 1); }),
  ]; }),
  ev("life_bandit_toll", "山賊攔路", "危機", "一夥山賊攔路收過路費，領頭的是個練氣修士，囂張得很。", (_s) => [
    ch("教訓他們，替天行道", "你三兩下打翻山賊，繳獲他們的贓款靈石，附近百姓拍手稱快，聲望小漲。", (st) => { st.stones += scaleStones(st, 60); rep(st, 5); karma(st, -4); }),
    ch("交過路費，息事寧人", "你交了靈石，山賊放行。破財消災，只是憋屈。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 40)); demon(st, 2); }),
    ch("繞道走小路", "你繞道小路，耽誤了些時間，倒也平安。", () => {}),
  ]),
  ev("life_evil_recruit", "邪教招攬", "危機", "一名邪修暗中接觸你，許以速成之法與豐厚資源，邀你加入他們。條件是獻上投名狀。", (s) => [
    ch("嚴詞拒絕，警告他離開", "你義正詞嚴，邪修悻悻離去。你的道心更堅，聲望小漲。", (st) => { demon(st, -6); rep(st, 3); }),
    ch("假意答應，套取情報", s.attrs.wu >= 55 ? "你套出邪教據點情報，報給正道聯盟，立下大功。" : "你演技不佳，被對方識破，險些被圍攻，帶傷逃走。", (st) => { if (s.attrs.wu >= 55) { rep(st, 8); st.stones += scaleStones(st, 90); } else hurt(st, 0.2); }),
    ch("心動了，接受速成之法", "邪法速成，修為暴漲，心魔與業障也暴漲，從此難以回頭。", (st) => { st.cultivation += scaleCult(st, 380); demon(st, 16); karma(st, 14); }),
  ]),
  ev("life_righteous_call", "正道聯盟徵召", "宗門江湖", "正道聯盟發出徵召，討伐盤踞一方的邪修據點，邀各方修士共襄盛舉。", (_s) => [
    ch("響應徵召，參與討伐", "討伐大戰，你奮勇殺敵，邪修據點被攻破。聲望大漲，繳獲豐厚，只是受了傷。", (st) => { hurt(st, 0.22); rep(st, 10); karma(st, -8); st.stones += scaleStones(st, 120); give(st, "mat_yaodan"); }),
    ch("捐贈丹藥物資支援", "你捐出丹藥支援前線，聯盟記你一份功勞。", (st) => { take(st, "pill_huichun", 2); take(st, "pill_juqi", 2); rep(st, 5); }),
    ch("不參與，明哲保身", "你沒有響應。討伐勝利的消息傳來，你有些遺憾。", (st) => rep(st, -2)),
  ], { when: (s) => s.realmIdx >= 1 }),
  ev("life_mysterious_egg", "神秘獸卵", "奇遇", "你撿到一枚溫熱的獸卵，蛋殼有天然紋路，裡面傳來微弱心跳。不知是什麼靈獸。", (_s) => [
    ch("帶回去孵化", "你小心呵護獸卵，幾日後孵出一隻小靈獸，親暱地蹭你。從此你多了一個夥伴。", (st) => { st.petBond = Math.min(3, (st.petBond ?? 0) + 1); karma(st, -3); }),
    ch("賣給靈獸商人", "商人出高價買走獸卵，你賺了一筆。只是不知那小傢伙命運如何。", (st) => { st.stones += scaleStones(st, 110); }),
    ch("放回原處，等母獸回來", "你將獸卵放回窩中，悄悄離開。萬物有靈，各安天命。", (st) => { karma(st, -4); demon(st, -3); }),
  ], { when: (s) => (s.petBond ?? 0) < 3 }),
  ev("life_companion_quarrel", "道侶爭執", "人情世故", "你與道侶因修行理念起了爭執，氣氛僵硬。修行路上的分歧，最傷感情。", (_s) => [
    ch("冷靜溝通，求同存異", "你們長談一夜，理解了彼此，感情更深，雙修也更契合。", (st) => { demon(st, -6); st.cultivation += scaleCult(st, 120); }),
    ch("贈禮賠罪", "你備了禮物賠罪，道侶轉怒為喜，約定日後多溝通。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 45)); demon(st, -4); }),
    ch("冷戰到底", "冷戰數日，心魔滋生，修煉都受影響。", (st) => { demon(st, 7); }),
  ], { when: (s) => !!s.daoCompanion }),
  ev("life_pet_mischief", "靈寵闖禍", "人情世故", "你的靈寵偷吃了鄰居的靈草，還打翻了丹爐。鄰居氣沖沖找上門。", (_s) => [
    ch("賠禮道歉，賠償損失", "你賠了靈石道歉，鄰居消了氣。靈寵躲在你身後，知道錯了。", (st) => { st.stones = Math.max(0, st.stones - scaleStones(st, 40)); rep(st, 2); }),
    ch("教訓靈寵，嚴加管教", "你訓了靈寵一頓，牠委屈巴巴，卻也學乖了。羈絆反而更深。", (st) => { st.petBond = Math.min(3, (st.petBond ?? 0) + 1); }),
    ch("護短，拒不賠償", "你護著靈寵，鄰居敢怒不敢言，聲望小損。", (st) => rep(st, -4)),
  ], { when: (s) => (s.petBond ?? 0) > 0 }),
];

const LEGACY_LIFE_EVENTS: LifeEvent[] = LEGACY_EVENTS.map((e) => ({
  id: e.id,
  title: e.title,
  category: "日常機緣",
  text: e.text,
  choices: (s) => e.choices.map((o) => ch(o.label, o.outcome, o.apply, { disabledReason: o.disabledReason?.(s) })),
  when: e.when,
  ageAt: e.ageAt,
  once: !!e.ageAt,
}));


// ---------------------------------------------------------------------------
// 歲末平安夜限定事件（12/24 18:00–12/26 23:59 Asia/Taipei）
// 同一世每事件最多一次、每日最多 3 個，呈現與領取皆由伺服器記錄
// （presentLimitedEvent / claimLimitedEvent），改手機時鐘、重生、重登
// 都不能刷。獎勵以丹藥素材、心境、聲望為主，靈石少量、不給靈玉、
// 不給能賣大量靈石的稀有品；每個選項都攤開代價。活動結束後事件
// 下架，已得的平安結與平安靈果保留作紀念。
// ---------------------------------------------------------------------------

const XMAS_CAT = "歲末限定";
function xmasEv(
  id: string, title: string, text: string,
  choices: LifeEvent["choices"],
  when?: (s: SaveState) => boolean,
): LifeEvent {
  return ev(id, title, XMAS_CAT, text, choices, { once: true, when });
}

const XMAS_EVENTS: LifeEvent[] = [
  xmasEv("xmas_knock", "雪夜敲門聲",
    "平安夜大雪紛飛，洞府外忽然響起敲門聲，節奏三長兩短，不像凡人。門外之人氣息微弱，似受了傷，又似刻意壓低了修為。",
    (_s) => {
      const guest = chance(0.7);
      return [
        ch("開門迎入（業障-2，七成是貴客、三成是細作）",
          guest
            ? "來者是避雪的情報販子，感念你的收留，留下一份鄰近險地的線索，業障消減。"
            : "門外竟是探子！你及時察覺將其逼退，自己也受了輕傷，業障仍因善意消減。",
          (st) => {
            karma(st, -2);
            if (guest) setCd(st, "intel-clue", 2 * 86400000);
            else hurt(st, 0.1);
          },
          { hint: "代價：可能受傷；好處：情報線索、業障-2" }),
        ch("隔門遞出乾糧（耗乾糧×1，無乾糧則耗少許氣血）",
          "門外之人道謝離去，雪地上留下一枚紅繩平安結。",
          (st) => {
            if (take(st, "food_ganliang") === 0) hurt(st, 0.03);
            give(st, "item_pingan_jie");
          },
          { hint: "代價：乾糧×1；好處：平安結（紀念保留）" }),
        ch("閉門不理（心魔+2）",
          "敲門聲漸漸遠去，你卻整夜心神不寧，心魔滋生。",
          (st) => demon(st, 2),
          { hint: "代價：心魔+2；無好處" }),
      ];
    }),
  xmasEv("xmas_sleigh", "紅衣老者鹿車",
    "雪原上，一位紅衣老者的鹿車陷在雪溝裡，車上堆滿禮盒，靈鹿噴著白氣。老者笑呵呵地朝你招手：「小友，搭把手？」",
    (_s) => {
      const follow = chance(0.55);
      return [
        ch("幫忙推車（靈力-20%）",
          "鹿車脫困，老者塞給你一塊暖玉襪碎片，還指了指遠處秘境的方向。",
          (st) => {
            st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.2);
            give(st, "loot_lingkuang");
            setCd(st, "intel-clue", 86400000);
          },
          { hint: "代價：靈力-20%；好處：靈礦碎片、秘境線索" }),
        ch("索要報酬（得靈石 3，業障+3）",
          "老者愣了愣，摸出 3 枚靈石給你，搖頭駕車而去。",
          (st) => { st.stones += 3; karma(st, 3); },
          { hint: "代價：業障+3；好處：靈石 3" }),
        ch("暗中跟蹤鹿車（五成悟性+1、五成氣血-8%）",
          follow
            ? "你跟著鹿車痕跡悟出一套雪地步法，悟性提升。"
            : "鹿車忽然加速，你追得氣喘吁吁，還摔了一跤。",
          (st) => { if (follow) attr(st, "wu", 1); else hurt(st, 0.08); },
          { hint: "代價：可能氣血-8%；好處：悟性+1" }),
      ];
    }),
  xmasEv("xmas_apple_tree", "平安果樹",
    "雪地裡一株老樹反季節結滿紅果，果香清甜，樹身隱隱有靈光流轉——是傳說中的平安果樹，歲末才現身。",
    (s) => {
      const win = chance(0.45 + s.realmIdx * 0.08 + s.attrs.gen / 400);
      return [
        ch("摘一顆平安靈果（心魔-10）",
          "你恭敬摘下一顆平安靈果，果香入鼻，心境澄明。",
          (st) => { give(st, "item_pingan_guo"); demon(st, -10); },
          { hint: "好處：平安靈果×1（紀念保留）、心魔-10" }),
        ch("摘滿五顆（與樹靈一戰，勝得五顆、敗氣血-25%）",
          win
            ? "樹靈現身試你身手，你險勝一招，摘滿五顆平安靈果。"
            : "樹靈藤蔓如鞭，你被抽得遍體鱗傷，只得退走。",
          (st) => { if (win) give(st, "item_pingan_guo", 5); else hurt(st, 0.25); },
          { hint: "代價：可能氣血-25%；好處：平安靈果×5" }),
        ch("守樹一夜（得兩顆，氣運+1）",
          "你守在樹下防野獸啃食，天亮時樹靈贈你兩顆靈果，氣運加身。",
          (st) => { give(st, "item_pingan_guo", 2); attr(st, "yun", 1); },
          { hint: "代價：一夜時間；好處：平安靈果×2、氣運+1" }),
      ];
    }),
  xmasEv("xmas_sect_banquet", "宗門歲末宴",
    "宗門歲末大宴，長老與同門圍爐而坐，靈酒飄香。席間氣氛熱絡，正是結交同門、打探消息的好時機。",
    (_s) => {
      const caught = chance(0.35);
      return [
        ch("向長老敬酒請教（功法熟練，修為提升）",
          "長老酒酣耳熱，指點你功法關竅，修為精進。",
          (st) => { st.cultivation += scaleCult(st, 90); },
          { hint: "好處：修為提升（隨境界縮放）" }),
        ch("替同門擋酒（得丹藥，醉意停滯修煉約10分鐘、心魔+3）",
          "你替同門擋下三壇靈酒，對方感激地塞給你一枚丹藥，你卻醉得修煉停滯。",
          (st) => {
            give(st, pick(["pill_juqi", "pill_huichun", "pill_ningshen"]));
            demon(st, 3);
            setCd(st, "xmas-drunk", 10 * 60000);
          },
          { hint: "代價：心魔+3、醉意；好處：丹藥×1" }),
        ch("偷聽長老談話（情報與聲望，或被發現聲望受損）",
          caught
            ? "你被長老神識掃到，尷尬退席，聲望小損。"
            : "你聽到一樁鄰近險地的消息，還被誇機靈，聲望小漲。",
          (st) => {
            if (caught) rep(st, -3);
            else { setCd(st, "intel-clue", 2 * 86400000); rep(st, 3); }
          },
          { hint: "代價：可能聲望-3；好處：情報線索、聲望+3" }),
      ];
    },
    inSect),
  xmasEv("xmas_footprints", "雪地腳印",
    "雪地上有一串帶血的腳印，步履踉蹌，通向林深處。血跡尚新，腳印旁還有妖獸爪痕。",
    (_s) => [
      ch("追蹤救治（聲望+5、業障-3，耗少許靈力）",
        "你找到受傷的獵戶，替他包紮送回村口，村民感激不已。",
        (st) => {
          st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.1);
          rep(st, 5); karma(st, -3);
        },
        { hint: "代價：靈力-10%；好處：聲望+5、業障-3" }),
      ch("追蹤下手奪妖丹（得妖丹，業障+5）",
        "腳印盡頭是一頭重傷妖獸，你趁其不備取了妖丹，心中卻有些不安。",
        (st) => { give(st, "mat_yaodan"); karma(st, 5); },
        { hint: "代價：業障+5；好處：妖丹×1" }),
      ch("繞道而行，順手採靈草",
        "你繞開血跡，在雪下挖到幾株靈草。",
        (st) => give(st, "herb_lingcao", 3),
        { hint: "好處：靈草×3" }),
      ch("在腳印旁設陷阱（耗獸骨×1，無則耗靈力；得材料）",
        "陷阱逮住一頭雪兔妖，收穫皮毛與獸骨。",
        (st) => {
          if (take(st, "mat_shougu") === 0) st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.1);
          give(st, "loot_pimao"); give(st, "mat_shougu");
        },
        { hint: "代價：獸骨×1或靈力；好處：皮毛、獸骨" }),
    ]),
  xmasEv("xmas_lantern_fair", "坊市燈會",
    "坊市歲末燈會，千盞花燈映雪，猜謎攤、盲盒攤人聲鼎沸，攤主們吆喝著歲末彩頭。",
    (s) => {
      const riddle = chance(0.7);
      const blindCost = s.birthplace === "royal" ? 10 : 5;
      return [
        ch("免費猜謎（七成中獎得小禮）",
          riddle
            ? "你猜中燈謎，攤主送上一份小禮。"
            : "謎底揭曉，你差了一點，攤主笑著送你一杯熱茶。",
          (st) => { if (riddle) give(st, pick(["herb_zhuguo", "pill_juqi", "loot_lingkuang"])); else heal(st, 0.05); },
          { hint: "免費；好處：小禮或回氣血" }),
        ch("付 2 靈石買謎底提示（必得小禮）",
          "有了提示，你穩穩猜中，領走小禮。",
          (st) => { st.stones -= 2; give(st, pick(["herb_zhuguo", "pill_juqi", "mat_yaodan"])); },
          { hint: "代價：靈石 2；好處：小禮必得",
            disabledReason: s.stones < 2 ? "靈石不足（需 2）" : undefined }),
        ch(`買盲盒（${blindCost} 靈石${s.birthplace === "royal" ? "，皇族翻倍" : ""}，內容隨機）`,
          "盲盒開啟，裡面是一份歲末小驚喜。",
          (st) => {
            st.stones -= blindCost;
            give(st, pick(["pill_ningshen", "herb_huolingzhi", "mat_xuantie", "herb_lingcao"]));
          },
          { hint: `代價：靈石 ${blindCost}；好處：隨機材料丹藥`,
            disabledReason: s.stones < blindCost ? `靈石不足（需 ${blindCost}）` : undefined }),
        ch("靜靜看燈（心魔-3，得平安結）",
          "燈火映雪，你心境平和，攤主老婆婆送你一枚平安結。",
          (st) => { demon(st, -3); give(st, "item_pingan_jie"); },
          { hint: "好處：心魔-3、平安結（紀念保留）" }),
      ];
    }),
  xmasEv("xmas_cold_demon", "凡人村寒妖",
    "山下凡人村被寒妖騷擾，井水結冰、牲畜凍斃。村民跪求你出手，村長捧著全村湊的靈石，欲言又止。",
    (s) => {
      const win = chance(0.55 + s.realmIdx * 0.07);
      const hardWin = chance(0.4 + s.realmIdx * 0.07);
      return [
        ch("無償除妖（戰鬥，聲望+10、業障-3，敗氣血-20%）",
          win
            ? "你斬了寒妖，村民歡呼，聲望大漲。"
            : "寒妖狡猾，你負傷將其逼退，村民仍感激不已。",
          (st) => { rep(st, 10); karma(st, -3); if (!win) hurt(st, 0.2); },
          { hint: "代價：可能氣血-20%；好處：聲望+10、業障-3" }),
        ch("索要 4 靈石再出手（業障+4，寒妖更難纏）",
          hardWin
            ? "你收了靈石斬妖，村民道謝，神色卻有些複雜。"
            : "拖延之下寒妖暴怒，你負傷才將其逼退。",
          (st) => { st.stones += 4; karma(st, 4); rep(st, 3); if (!hardWin) hurt(st, 0.25); },
          { hint: "代價：業障+4、戰鬥更難；好處：靈石 4" }),
        ch("教村民布驅寒陣（悟性+1，村子成補給點）",
          "你教村民以灶灰與桃木布陣，寒妖不敢再近，村民奉你為座上賓。",
          (st) => { attr(st, "wu", 1); rep(st, 5); give(st, "food_ganliang", 2); },
          { hint: "代價：時間；好處：悟性+1、聲望+5、乾糧×2" }),
      ];
    }),
  xmasEv("xmas_demon_gift", "心魔送禮",
    "深夜，心魔化作你的模樣，捧著一隻繫紅繩的禮盒笑吟吟道：「歲末了，送你一份大禮——敢開嗎？」盒中靈光濃郁得不像假的。",
    (s) => {
      const calm = chance(0.5 + s.attrs.xin / 300);
      const debate = chance(0.55 + s.attrs.xin / 300);
      return [
        ch("開盒取禮（得資源，心魔+15）",
          "盒中是丹藥與材料，你照單全收，心魔卻在耳邊低笑。",
          (st) => {
            give(st, "pill_juqi", 2); give(st, "mat_yaodan");
            st.cultivation += scaleCult(st, 60);
            demon(st, 15);
          },
          { hint: "代價：心魔+15；好處：丹藥材料修為" }),
        ch("默念清心訣（心魔-15，或被反噬+5）",
          calm
            ? "你心如止水，禮盒化作青煙，心魔退散。"
            : "心魔趁你運功擾亂心神，心魔不減反增。",
          (st) => demon(st, calm ? -15 : 5),
          { hint: "代價：可能心魔+5；好處：心魔-15" }),
        ch("與心魔論道（心魔-10、突破+5%，或負傷）",
          debate
            ? "你以道心壓服心魔，它悻悻退去，你對突破更有把握。"
            : "論道落入下風，心魔反噬經脈，你負傷調息。",
          (st) => {
            if (debate) {
              demon(st, -10);
              st.breakBuff = Math.max(st.breakBuff, 5);
              st.tribBuff = Math.max(st.tribBuff, 5);
            } else hurt(st, 0.15);
          },
          { hint: "代價：可能氣血-15%；好處：心魔-10、突破成功率+5%" }),
      ];
    },
    (s) => s.heartDemon >= 40),
  xmasEv("xmas_ice_sword", "寒潭冰下劍光",
    "寒潭冰面之下，一道劍光緩緩游動，冰層被劍氣劃出細紋。傳說歲末寒潭會吐出古修遺劍，也有妖獸守在冰下。",
    (_s) => {
      const beast = chance(0.4);
      return [
        ch("破冰取劍（氣血-15%，得飛劍與玄鐵，可能驚動妖獸）",
          beast
            ? "冰下妖獸暴起，你負傷斬之，取劍而歸。"
            : "你破冰取出古劍，寒氣入體，氣血受損。",
          (st) => {
            hurt(st, beast ? 0.25 : 0.15);
            addEquip(st, 3);
            give(st, "mat_xuantie");
          },
          { hint: "代價：氣血-15%起；好處：裝備、玄鐵" }),
        ch("賣情報給坊市（得靈石 3–6）",
          "坊市掌櫃買下寒潭劍光的消息，付了靈石。",
          (st) => { st.stones += 3 + Math.floor(Math.random() * 4); },
          { hint: "好處：靈石 3–6；放棄取劍" }),
        ch("在潭邊打坐參悟（悟性或心魔改善）",
          "劍光映心，你參悟一夜，心境與悟性俱進。",
          (st) => { attr(st, "wu", 1); demon(st, -5); },
          { hint: "好處：悟性+1、心魔-5" }),
      ];
    }),
  xmasEv("xmas_gift_exchange", "同門交換禮物",
    "同門歲末交換禮物，眾人把禮盒堆成小山，抽籤互換。你被推到前面，該拿出你的禮物了。",
    (s) => {
      const double = chance(0.5);
      const emptyGood = chance(0.5);
      const pillId = ["pill_juqi", "pill_huichun", "pill_ningshen"].find((id) => has(s, id));
      return [
        ch("送一枚丹藥（回贈材料）",
          "同門拆開禮盒大喜，回贈你一份材料。",
          (st) => {
            if (pillId) take(st, pillId);
            give(st, pick(["mat_xuantie", "mat_yaodan", "herb_zhuguo"]));
            rep(st, 2);
          },
          { hint: "代價：丹藥×1；好處：材料、聲望+2",
            disabledReason: pillId ? undefined : "背包沒有可送的丹藥" }),
        ch("送靈礦碎片（回贈兩倍或小術法心得）",
          double
            ? "同門回贈兩份材料，禮尚往來。"
            : "同門回贈一冊小術法心得，你修為精進。",
          (st) => {
            take(st, "loot_lingkuang");
            if (double) { give(st, "loot_lingkuang", 2); }
            else st.cultivation += scaleCult(st, 70);
          },
          { hint: "代價：靈礦碎片×1；好處：兩倍回贈或修為",
            disabledReason: has(s, "loot_lingkuang") ? undefined : "背包沒有靈礦碎片" }),
        ch("送空盒充數（熟識升降看運氣）",
          emptyGood
            ? "同門以為是禪意之禮，反而對你另眼相看。"
            : "空盒被拆穿，眾人鬨笑，你聲望小損。",
          (st) => rep(st, emptyGood ? 3 : -3),
          { hint: "代價：可能聲望-3；好處：可能聲望+3" }),
      ];
    },
    inSect),
  xmasEv("xmas_auction", "歲末拍賣殘頁",
    "坊市歲末拍賣壓軸：一頁功法殘頁，起價 10 靈石。台下修士目光灼灼，真贗難辨——真品能補全功法，贗品不過廢紙。",
    (s) => {
      const real = chance(0.5);
      return [
        ch("競價買下（10 靈石，真贗各半）",
          real
            ? "殘頁是真的！你參悟其中關竅，修煉更上一層。"
            : "殘頁是贗品，字跡遇熱便褪，你花錢買了教訓。",
          (st) => {
            st.stones -= 10;
            if (real) {
              if (!st.techniqueFragment) st.techniqueFragment = true;
              else st.cultivation += scaleCult(st, 120);
            } else attr(st, "wu", 1);
          },
          { hint: "代價：靈石 10；好處：功法殘頁或悟性+1",
            disabledReason: s.stones < 10 ? "靈石不足（需 10）" : undefined }),
        ch("觀察買家動向（得線索）",
          "你記下競價者的來歷，日後打探情報方便許多。",
          (st) => setCd(st, "intel-clue", 2 * 86400000),
          { hint: "好處：情報線索" }),
        ch("離場不爭（心魔+1）",
          "你轉身離場，心中卻惦記那頁殘頁，心魔微生。",
          (st) => demon(st, 1),
          { hint: "代價：心魔+1" }),
      ];
    },
    (s) => s.realmIdx >= 1),
  xmasEv("xmas_midnight_bell", "子時鐘聲",
    "平安夜子時，遠山古寺鐘聲穿雪而來，一聲一聲，敲在道心上。歲末將盡，新年將至，正是立願之時。",
    (_s) => [
      ch("登高聽鐘（修為提升，心魔-5）",
        "你在山巔聽完整夜鐘聲，修為與心境俱進。",
        (st) => { st.cultivation += scaleCult(st, 100); demon(st, -5); },
        { hint: "好處：修為提升、心魔-5" }),
      ch("對鐘許願（機緣上升，氣運+1）",
        "你許下新年之願，冥冥中機緣牽引，氣運加身。",
        (st) => { attr(st, "yun", 1); setCd(st, "intel-clue", 86400000); },
        { hint: "好處：氣運+1、情報線索" }),
      ch("早早休息（氣血回滿，隔日修煉加速）",
        "你睡了個好覺，氣血盡復，醒來神清氣爽，修煉格外順暢。",
        (st) => {
          const d = derived(st);
          st.hp = d.maxHp; st.mp = d.maxMp;
          st.secretUntil = Math.max(st.secretUntil, Date.now() + 10 * 60000);
        },
        { hint: "好處：氣血靈力回滿、修煉加速10分鐘" }),
    ],
    () => {
      const now = Date.now();
      return now >= XMAS_BELL_START_MS && now <= XMAS_BELL_END_MS;
    }),
];

/** Client-side eligibility mirror (server re-checks on presentation):
 *  window open, not yet done this life, under today's cap. */
export function xmasEligibleEvents(s: SaveState, now = Date.now()): LifeEvent[] {
  if (!xmasWindowOpen(now)) return [];
  const day = taipeiDay(now);
  const todayCount = s.triggeredEvents.filter((id) =>
    id.startsWith(`xmasday:${day}:`)).length;
  if (todayCount >= XMAS_DAILY_CAP) return [];
  return XMAS_EVENTS.filter((e) =>
    !s.triggeredEvents.includes(e.id) && (!e.when || e.when(s)));
}

export function resolveLimitedEvent(id: string, s: SaveState): ResolvedLifeEvent | null {
  const e = XMAS_EVENTS.find((x) => x.id === id);
  return e ? resolveLifeEvent(e, s) : null;
}


// ---------------------------------------------------------------------------
// 前世積累事件：遇到前世法寶、回憶起前世功法。機率隨前世積累等級與
// 最高境界上升，事件觸發才給，不在開局全給。
// ---------------------------------------------------------------------------

const pastEquipCandidate = (s: SaveState) => {
  const owned = new Set(s.equipment.map((e) => e.defId ?? e.name));
  const ids = (s.legacy?.pastEquipDefIds ?? []).filter((id) => !owned.has(id) && EQUIP_DEF_BY_ID[id]);
  return ids.length > 0 ? EQUIP_DEF_BY_ID[pick(ids)] : undefined;
};
const pastTechniqueCandidate = (s: SaveState) => {
  const ids = (s.legacy?.pastTechniques ?? []).filter((id) => !s.techniques.includes(id));
  const t = ids.map((id) => TECHNIQUES.find((x) => x.id === id)).filter(Boolean);
  return t.length > 0 ? pick(t) : undefined;
};

const LEGACY_MEMORY_EVENTS: LifeEvent[] = [
  ev("legacy_past_artifact", "前世法寶重逢", "前世機緣",
    (s) => {
      const def = pastEquipCandidate(s);
      return def
        ? `一處荒廢的古修遺跡中，一件${def.grade}靜靜懸浮——${def.name}（${REALMS[def.realmReq]?.name}期）。你心頭劇震：這分明是前世曾握在手中的法寶，器靈殘念認出了你的魂魄氣息。`
        : "夢中你握著一件熟悉的法寶，醒來卻只剩悵然。";
    },
    (s) => {
      const def = pastEquipCandidate(s);
      if (!def) return [ch("收斂心神，繼續修行", "夢境散去，你將悵然化作修行的動力。", (st) => { st.cultivation += scaleCult(st, 40); })];
      const cost = Math.max(10, Math.round(30 * Math.pow(1.8, def.realmReq)));
      return [
        ch(`以靈石溫養器靈，喚醒${def.name}（${cost} 靈石）`,
          `器靈殘念甦醒，${def.name}化作流光落入你掌心。前世的羈絆，今生續上了。`,
          (st) => {
            st.stones = Math.max(0, st.stones - cost);
            const eq = equipFromDefId(def.id, "前世法寶重逢");
            if (eq) st.equipment.push(eq);
            demon(st, -4);
          },
          { disabledReason: s.stones < cost ? `靈石不足（需 ${cost}）` : undefined, hint: `${REALMS[def.realmReq]?.name}期・${def.grade}${def.kind ? `・${def.kind === "normal" ? "普通攻擊類" : "技能傷害類"}` : ""}；境界不足強穿有反噬` }),
        ch("以神識溝通，不花靈石",
          s.attrs.wu >= 55
            ? "你以神識輕觸器靈，前世的記憶碎片湧入——它認主了，雖靈光黯淡，仍願隨你而去。"
            : "器靈殘念太弱，你的神識只激起一圈漣漪。它沉回遺跡深處，等待下一個緣分。",
          (st) => {
            if (s.attrs.wu >= 55) {
              const eq = equipFromDefId(def.id, "前世法寶重逢");
              if (eq) st.equipment.push(eq);
            } else demon(st, 2);
          },
          { hint: "悟性（神識）55 以上較穩" }),
        ch("不打擾前世遺物，轉身離開",
          "你對著遺跡深深一揖。前世已矣，今生自有今生的路。心境反而通透了。",
          (st) => { demon(st, -6); attr(st, "xin", 1); }),
      ];
    },
    {
      when: (s) => !!pastEquipCandidate(s),
      weight: (s) => 0.35 + (s.legacy?.level ?? 0) * 0.22 + (s.legacy?.bestRealmIdx ?? 0) * 0.08,
      once: true,
    }),
  ev("legacy_past_technique", "回憶起前世功法", "前世機緣",
    (s) => {
      const t = pastTechniqueCandidate(s);
      return t
        ? `打坐入定之際，一段口訣自行浮現在腦海——《${t.name}》，正是前世修煉多年的功法。經脈走向、發力訣竅，歷歷在目。`
        : "入定時腦海閃過一段陌生口訣，轉瞬即逝。";
    },
    (s) => {
      const t = pastTechniqueCandidate(s);
      if (!t) return [ch("收斂心神", "口訣散去，你繼續吐納。", (st) => { st.cultivation += scaleCult(st, 40); })];
      return [
        ch(`潛心回憶，重新修煉《${t.name}》`,
          `三日閉關，前世的功法在今生經脈中重新運轉。《${t.name}》已學會，可至修煉頁配置技能欄。`,
          (st) => {
            if (!st.techniques.includes(t.id)) st.techniques.push(t.id);
            const empty = st.skills.indexOf(null);
            if (empty >= 0) st.skills[empty] = t.id;
            demon(st, 3);
          },
          { hint: `${t.element}系・威力×${t.power}；回憶前世添少許心魔` }),
        ch("只取口訣精華，化入修為",
          "你不執著於完整功法，將記憶碎片化作修為，境界感悟大進。",
          (st) => { st.cultivation += scaleCult(st, 180); attr(st, "wu", 1); }),
        ch("斬斷前世牽絆",
          "你默念今生道號，將前世記憶壓回心底。心魔消退，道心更堅。",
          (st) => { demon(st, -8); attr(st, "xin", 1); }),
      ];
    },
    {
      when: (s) => !!pastTechniqueCandidate(s),
      weight: (s) => 0.35 + (s.legacy?.level ?? 0) * 0.22,
      once: true,
    }),
  ev("legacy_dream_cultivation", "前世夢中悟道", "前世機緣",
    "連續數夜，你夢見自己站在前世的洞府前，看著「自己」一招一式演練。醒來時，經脈中的靈力運轉竟順暢了幾分。",
    (s) => [
      ch("依夢中感悟調整吐納", "前世的修煉經驗化作今生的捷徑，修為大進。", (st) => {
        st.cultivation += scaleCult(st, 120 + (s.legacy?.level ?? 0) * 40);
      }, { hint: "前世積累越高，感悟越深" }),
      ch("記錄夢境，參悟心法", "你將夢境細節記下，反覆參悟，心性與悟性皆有精進。", (st) => {
        attr(st, "wu", 1); attr(st, "xin", 1); demon(st, -3);
      }),
    ],
    { when: (s) => (s.legacy?.level ?? 0) >= 1, weight: 0.7 }),
];

// ---------------------------------------------------------------------------
// 危險機緣：真取捨、風險線索寫明，選錯重傷或引來頂尖敵人；
// 退讓有代價但保命。身死只經戰鬥伺服器判定，不無預警暴斃。
// ---------------------------------------------------------------------------

const DANGER_LIFE_EVENTS: LifeEvent[] = [
  ev("danger_blood_altar", "血祭祭壇", "兇險機緣",
    (s) => `荒野深處一座血祭祭壇，壇心懸著一枚血色丹藥，靈氣濃得化不開。壇邊白骨累累，石碑刻著：「以血換丹，十人九死。」${s.attrs.wu >= 60 ? "你看出祭壇陣眼在左側石柱，破之可安全取丹。" : "陣紋詭異，看不出破綻。"}`,
    (s) => {
      const weak = s.attrs.wu >= 60;
      const greedy = chance(0.45 + s.attrs.gen / 600);
      return [
        ch(weak ? "擊碎陣眼，安全取丹" : "伸手取丹，賭一把",
          weak
            ? "石柱應聲而碎，血光散盡。你取下血丹——竟是一枚九轉金丹，藥力溫和純淨，修為大進。"
            : greedy
              ? "你搶下血丹轉身就跑，身後血光追出百丈才散。破境丹到手，氣血卻被抽走不少。"
              : "血光纏上你的手臂，精血狂瀉！你自斷一截衣袖才掙脫，重傷遁走，丹藥也沒拿到。",
          (st) => {
            if (weak) { give(st, "pill_jiuzhuan"); st.cultivation += scaleCult(st, 200); }
            else if (greedy) { hurt(st, 0.3); give(st, "pill_pojing"); }
            else { hurt(st, 0.55); demon(st, 8); setCd(st, "injury", 3 * 60000); }
          },
          { hint: weak ? "神識已看破陣眼" : "碑文警告十人九死：重傷機率高" }),
        ch("以妖獸血代替獻祭", "你將儲物袋中的妖丹與獸骨投入祭壇，血光吞噬祭品後吐出一枚普通丹藥。雖不珍貴，勝在安全。",
          (st) => { take(st, "mat_yaodan"); take(st, "mat_shougu"); give(st, "pill_juqi", 2); },
          { disabledReason: has(s, "mat_yaodan") ? undefined : "需要妖丹×1", hint: "耗妖丹獸骨，安全換丹" }),
        ch("毀掉祭壇，救後來者", "你運功震碎祭壇，血光沖天而散。功德一件，聲望提升，心魔消退。",
          (st) => { rep(st, 8); karma(st, -10); demon(st, -5); }),
        ch("遠遠避開", "你繞開這片血色之地。機緣再好，也得有命享用。", (st) => { demon(st, 1); },
          { hint: "保命放棄" }),
      ];
    },
    { when: (s) => s.realmIdx >= 1, weight: 0.55 }),
  ev("danger_heavenly_treasure", "天材地寶出世", "兇險機緣",
    (s) => `天邊異象沖霄，一株龍涎草在峭壁上成熟，香氣引得群獸躁動。${s.realmIdx >= 2 ? "以你的境界，守護妖獸未必是對手，但群獸圍攻仍兇險。" : "守護的妖獸氣息遠超你此刻的境界，硬搶恐怕身死道消。"}`,
    (s) => {
      const win = chance(0.35 + s.realmIdx * 0.12 + s.attrs.gen / 500);
      return [
        ch("衝上峭壁搶摘",
          win
            ? "你在群獸合圍前摘下龍涎草，踏著獸背躍下峭壁，險之又險！"
            : "守護妖獸一爪拍來，你被擊落峭壁，靠著藤蔓才止住墜勢，重傷爬回。",
          (st) => {
            if (win) { give(st, "herb_longxian"); rep(st, 5); }
            else { hurt(st, 0.5); demon(st, 5); setCd(st, "injury", 3 * 60000); }
          },
          { hint: s.realmIdx >= 2 ? "境界夠，仍有重傷風險" : "⚠ 境界不足，硬搶可能重傷甚至身死" }),
        ch("等群獸自相殘殺後撿漏", "你伏在遠處等了半日，群獸兩敗俱傷。你撿到幾株伴生靈草與一枚妖丹，龍涎草卻被勝者吞了。",
          (st) => { give(st, "herb_lingcao", 3); give(st, "mat_yaodan"); }),
        ch("放棄，記下地點", "你記下異象方位離開。等境界更高，再來也不遲。", (st) => setCd(st, "intel-clue", 2 * 86400000),
          { hint: "保命放棄，情報線索" }),
      ];
    },
    { weight: 0.55 }),
  ev("danger_demon_offer", "魔修的邀請", "兇險機緣",
    "一名黑袍魔修攔住你，笑著遞出一卷血色功法：「此法進境十倍，只需以生魂祭煉。道友，可敢一試？」他身後陰風陣陣，境界深不可測。",
    (_s) => [
      ch("接下功法，轉修魔道", "血色功法入體，修為暴漲，心魔與業障也隨之纏身。正道修士看你的眼神，從此不同了。",
        (st) => { st.cultivation += scaleCult(st, 320); demon(st, 25); karma(st, 40); rep(st, -15); flag(st, "flag:demon-path"); },
        { hint: "修為暴漲，但心魔業障大增、聲望受損" }),
      ch("義正辭嚴拒絕", "魔修冷笑一聲，陰風撲面。你運功抵擋，雖受輕傷，道心卻更堅定。",
        (st) => { hurt(st, 0.15); demon(st, -6); rep(st, 6); attr(st, "xin", 1); }),
      ch("假意答應，趁機遁走", "你接過功法假裝翻看，趁他不備捏碎遁符逃走。功法是假的，裡面夾著一張追蹤符——你將其燒毀，心有餘悸。",
        (st) => { demon(st, 4); attr(st, "wu", 1); },
        { hint: "悟性高更易脫身" }),
    ],
    { when: (s) => s.realmIdx >= 1, weight: 0.5 }),
  ev("danger_ancient_tomb", "古墓機關", "兇險機緣",
    (s) => `你誤入一座古墓，主墓室石棺半開，金光溢出；甬道兩側箭孔密布，地面石板顏色深淺不一。${s.attrs.wu >= 55 ? "你看出深色石板是機關，踩淺色可安全通過。" : "看不出機關規律，貿然前進恐怕萬箭穿心。"}`,
    (s) => {
      const safe = s.attrs.wu >= 55;
      const lucky = chance(0.4 + s.attrs.yun / 400);
      return [
        ch(safe ? "踩淺色石板入墓室" : "硬闖甬道",
          safe
            ? "你步步為營走入墓室，石棺中陪葬的古董與丹藥盡歸你手。"
            : lucky
              ? "箭雨擦身而過，你連滾帶爬衝入墓室，抓起陪葬品就跑，身上多了幾道傷口。"
              : "箭雨齊發，你被射成刺蝟般狼狽，靠護體靈力才爬出古墓，重傷休養。",
          (st) => {
            if (safe) { give(st, "loot_gudong"); give(st, "pill_juqi"); st.stones += scaleStones(st, 80); }
            else if (lucky) { hurt(st, 0.25); give(st, "loot_gudong"); }
            else { hurt(st, 0.55); setCd(st, "injury", 3 * 60000); }
          },
          { hint: safe ? "神識已看破機關" : "⚠ 機關不明，硬闖可能重傷" }),
        ch("只取甬道口的陪葬品", "你小心取走入口處的陶罐與靈礦，不深入險地。收穫雖少，平安無事。",
          (st) => { give(st, "loot_lingkuang", 2); st.stones += scaleStones(st, 25); }),
        ch("退出古墓，封好入口", "你退出並掩好墓門。死者為大，這份機緣不屬於你。", (st) => { karma(st, -4); demon(st, -3); },
          { hint: "保命放棄" }),
      ];
    },
    { weight: 0.55 }),
];

// 2026-12-24 擴充批：綁出生/境界/聲望/心魔/前世積累分層，同一事件
// 不同出身選項不同，抉擇有真取捨與因果延續（flag），獎勵物品確實
// 入包；近期事件由既有 recent 降權處理，不刷屏。
const EXPANSION_LIFE_EVENTS: LifeEvent[] = [
  ev("xp_sect_tournament", "宗門大比", "宗門",
    (s) => `${s.sectName}三年一度的大比開鑼，演武場人聲鼎沸。長老點名要你下場，你目前${REALMS[s.realmIdx]?.name}期，同輩中不乏好手。`,
    (s) => {
      const winChance = Math.max(0.15, Math.min(0.85, 0.3 + (s.attrs.gen + s.attrs.wu) / 250));
      const win = chance(winChance);
      return [
        ch(`下場比試（勝率約 ${Math.round(winChance * 100)}%）`,
          win ? "你連勝三場，劍光壓得對手抬不起頭。長老頷首，賞下靈石與貢獻，聲望大漲。" : "你苦戰落敗，氣血翻湧，台下竊笑聲刺耳。心魔悄然滋生，但實戰經驗是真的。",
          (st) => {
            if (win) { st.stones += scaleStones(st, 120); st.contribution += 40; rep(st, 6); st.cultivation += scaleCult(st, 100); }
            else { hurt(st, 0.25); demon(st, 5); st.cultivation += scaleCult(st, 60); }
          },
          { hint: "勝：靈石＋貢獻＋聲望；敗：受傷、心魔+5，修為仍有進益" }),
        ch("在台下觀摩悟道", "你盯著台上劍招變化，忽然對自身功法有了新解，悟性隱隱提升。", (st) => {
          st.cultivation += scaleCult(st, 80);
          if (chance(0.4)) attr(st, "wu", 1);
        }, { hint: "修為進益，悟性可能+1，無風險" }),
        ch("閉關避開大比", "你掛上閉關牌，任外面鑼鼓喧天。清淨是清淨，長老看你的眼神卻淡了幾分。", (st) => {
          st.cultivation += scaleCult(st, 110); demon(st, -3); rep(st, -2);
        }, { hint: "修為較多、心魔-3，但聲望-2" }),
      ];
    },
    { when: (s) => inSect(s) && s.realmIdx >= 1, weight: 0.8 }),
  ev("xp_library_epiphany", "藏經閣頓悟", "宗門",
    "藏經閣深處一本無名手札，字跡與你的功法運轉隱隱相合。參悟下去，或有突破之機，也可能走火入魔。",
    (s) => [
      ch("盤坐參悟手札", s.attrs.xin >= 50 ? "你心如止水，手札精要盡數化入經脈，修為大漲。" : "手札中的霸道法門衝擊心神，你強行壓下，修為雖漲，心魔也跟著漲。",
        (st) => {
          st.cultivation += scaleCult(st, 220);
          if (st.attrs.xin < 50) demon(st, 6);
        },
        { hint: s.attrs.xin >= 50 ? "心性足夠，修為大漲" : "心性不足，修為大漲但心魔+6" }),
      ch("抄錄要點，慢慢消化", "你不貪快，抄下要點回去慢慢參詳，悟性有所精進。", (st) => {
        st.cultivation += scaleCult(st, 70);
        if (chance(0.5)) attr(st, "wu", 1);
      }, { hint: "修為小漲，悟性可能+1" }),
      ch("合上書離開", "前人手札雖好，路終究要自己走。你合上書，心境反而更穩。", (st) => { demon(st, -4); attr(st, "xin", 1); },
        { hint: "心魔-4、心性+1" }),
    ],
    { when: inSect, weight: 0.7 }),
  ev("xp_royal_banquet", "皇宮夜宴", "皇室",
    "宮中夜宴，皇親國戚觥籌交錯。幾位王爺話裡有話，試探你的修為與立場；角落裡，內庫管事正低聲與人交談。",
    (_s) => [
      ch("應酬周旋，展露修為", "你談笑間露了一手，眾人側目，聲望與賞賜都有了，只是宮廷傾軋更盯上你。", (st) => {
        rep(st, 5); st.stones += scaleStones(st, 100); demon(st, 4);
      }, { hint: "聲望+5、靈石，心魔+4" }),
      ch("稱病告退，回府修煉", "你推說身體不適，早早離席。清淨修煉一夜，心魔漸消，只是失了聖眷。", (st) => {
        st.cultivation += scaleCult(st, 130); demon(st, -5); rep(st, -3);
      }, { hint: "修為、心魔-5，聲望-3" }),
      ch("借勢向內庫管事打探", "管事看在皇族面子上，透露內庫新到一批靈材，還塞給你一枚聚氣丹。", (st) => {
        give(st, "pill_juqi", 1); give(st, "herb_zhuguo", 1); rep(st, 2);
      }, { hint: "得聚氣丹、朱果入包，聲望+2" }),
    ],
    { when: birthIs("royal"), weight: 0.9 }),
  ev("xp_family_letter", "家族來信", "家族",
    "家族來信：族中靈田遭妖獸踐踏，長輩盼你寄些靈石回去修繕，也問你修行可還順利。字裡行間，期望如山。",
    (s) => {
      const cost = Math.min(s.stones, scaleStones(s, 80));
      return [
        ch(`寄回靈石 ${cost} 修繕靈田`, "你寄回靈石，附信安慰長輩。家族是根，根穩了，道心也穩。", (st) => {
          st.stones -= cost; attr(st, "xin", 1); demon(st, -3); flag(st, "xp_family_helped");
        }, { hint: "花靈石，心性+1、心魔-3，家族記下這份情", disabledReason: s.stones < 10 ? "靈石不足" : undefined }),
        ch("回信婉拒，專心修行", "你回信說修行緊要，靈石實在抽不出。信寄出後，心裡卻一直堵著。", (st) => { demon(st, 5); st.cultivation += scaleCult(st, 60); },
          { hint: "修為小漲，心魔+5" }),
        ch("親自回去一趟", "你趕回家族，斬了踐踏靈田的妖獸，還指點族中子弟修行。長輩老淚縱橫。", (st) => {
          hurt(st, 0.12); rep(st, 4); flag(st, "xp_family_helped"); give(st, "mat_yaodan", 1);
        }, { hint: "受少許傷，聲望+4，得妖丹，家族記下這份情" }),
      ];
    },
    { when: birthIs("family"), weight: 0.9 }),
  ev("xp_family_return", "家族回報", "家族",
    "家族捎來一個木匣：靈田豐收，族中把最好的靈材留給了你。長輩在信中說，當年你雪中送炭，家族上下都記著。",
    () => [
      ch("收下木匣", "匣中有朱果、聚氣丹與一封家書。你看完信，久久不語，道心愈發堅定。", (st) => {
        give(st, "herb_zhuguo", 2); give(st, "pill_juqi", 2); attr(st, "xin", 1); demon(st, -4);
      }, { hint: "朱果×2、聚氣丹×2 入包，心性+1" }),
      ch("退回大半，只留家書", "你只留下家書，靈材退回族中培養子弟。長輩回信只有四字：吾家麒麟。", (st) => {
        rep(st, 5); attr(st, "xin", 2); demon(st, -6);
      }, { hint: "聲望+5、心性+2、心魔-6" }),
    ],
    { when: (s) => hasFlag(s, "xp_family_helped"), once: true, weight: 1.2 }),
  ev("xp_village_old", "村莊舊人", "故鄉",
    "回村路上，你遇見兒時玩伴，如今已是村中獵戶。他說山裡妖獸漸多，村人夜裡都不敢出門，盼你這位「仙人」幫一把。",
    (s) => [
      ch("進山清剿妖獸", "你連夜進山，斬了幾頭作亂妖獸。村人擺酒相謝，你的名字在村裡傳開了。", (st) => {
        hurt(st, 0.15); rep(st, 5); give(st, "loot_pimao", 2); flag(st, "xp_village_helped");
      }, { hint: "受傷，聲望+5，得皮毛，村人記下這份情" }),
      ch("留下丹藥與乾糧", "你留下回春丹與乾糧，教他們簡單的防身法子。玩伴紅著眼眶送你到村口。", (st) => {
        take(st, "pill_huichun", 1); take(st, "food_ganliang", 2); rep(st, 3); flag(st, "xp_village_helped");
      }, has(s, "pill_huichun", 1) && has(s, "food_ganliang", 2)
        ? { hint: "失去回春丹×1、乾糧×2，聲望+3，村人記下這份情" }
        : { hint: "需回春丹×1、乾糧×2", disabledReason: "回春丹或乾糧不足" }),
      ch("匆匆趕路，不作停留", "仙凡有別，你只點點頭便御風而去。身後村莊越來越小，心裡卻空了一塊。", (st) => { demon(st, 4); st.cultivation += scaleCult(st, 50); },
        { hint: "修為小漲，心魔+4" }),
    ],
    { when: birthIs("village"), weight: 0.9 }),
  ev("xp_village_return", "故鄉的供奉", "故鄉",
    "村人托商隊捎來一包東西：曬乾的靈草、山貨，還有一塊刻著你名字的木牌——村裡給你立了長生牌位，日日上香。",
    () => [
      ch("收下供奉", "靈草山貨入包，香火願力雖微，卻讓你心境安寧。", (st) => {
        give(st, "herb_lingcao", 4); give(st, "food_ganliang", 2); demon(st, -5);
      }, { hint: "靈草×4、乾糧×2 入包，心魔-5" }),
      ch("回贈丹藥給村裡", "你托商隊帶回回春丹與聚氣丹。仙人回贈的消息傳開，聲望又漲了一截。", (st) => {
        take(st, "pill_huichun", 1); take(st, "pill_juqi", 1); rep(st, 4); attr(st, "xin", 1);
      }, { hint: "失去回春丹×1、聚氣丹×1（有才扣），聲望+4、心性+1" }),
    ],
    { when: (s) => hasFlag(s, "xp_village_helped"), once: true, weight: 1.2 }),
  ev("xp_rogue_mutual", "散修互助會", "江湖",
    "幾個散修在茶攤上結互助會：互通消息、輪流護法。為首的老散修看向你：「道友，獨行雖自由，抱團才活得久。」",
    () => [
      ch("加入互助會", "你與眾人交換了歷練情報，還分到一批靈草。江湖路，從此不那麼孤單。", (st) => {
        give(st, "herb_lingcao", 3); rep(st, 3); flag(st, "xp_rogue_mutual");
      }, { hint: "靈草×3 入包，聲望+3" }),
      ch("婉拒，獨行慣了", "你拱手告辭。獨行的路清淨，修為進境也快，只是消息閉塞。", (st) => {
        st.cultivation += scaleCult(st, 90); demon(st, -2);
      }, { hint: "修為、心魔-2" }),
      ch("出資請眾人喝酒打探消息", "酒過三巡，眾人把壓箱底的險地消息都說了，你還得了張舊地圖。", (st) => {
        st.stones = Math.max(0, st.stones - scaleStones(st, 30));
        give(st, "loot_lingkuang", 1); rep(st, 2);
      }, { hint: "花靈石，得靈礦碎片，聲望+2" }),
    ],
    { when: (s) => noSect(s), weight: 0.8 }),
  ev("xp_demon_whisper", "心魔低語", "心魔",
    "夜深人靜，心魔在耳邊低語，許你捷徑：只要放開心防，修為一日千里。你的手微微發抖。",
    (s) => [
      ch("斬心魔，守本心", s.attrs.xin >= 55 ? "你默念清心訣，一劍斬碎幻象，心魔退散，道心更堅。" : "你與心魔苦鬥一夜，雖將其逼退，自己也元氣大傷。",
        (st) => {
          if (st.attrs.xin >= 55) { demon(st, -15); attr(st, "xin", 1); }
          else { demon(st, -8); hurt(st, 0.2); }
        },
        { hint: s.attrs.xin >= 55 ? "心魔-15、心性+1" : "心魔-8，但氣血受損" }),
      ch("順從低語，走捷徑", "魔氣灌體，修為暴漲，鏡中的你眼神漸漸陌生。業障與心魔，一同纏了上來。", (st) => {
        st.cultivation += scaleCult(st, 320); demon(st, 12); karma(st, 8);
      }, { hint: "修為暴漲，心魔+12、業障+8" }),
      ch("服凝神丹壓制", "丹藥入腹，清涼之意直透識海，心魔暫退。", (st) => {
        take(st, "pill_ningshen", 1); demon(st, -12);
      }, { hint: "耗凝神丹，心魔-12", disabledReason: has(s, "pill_ningshen") ? undefined : "沒有凝神丹" }),
    ],
    { when: (s) => s.heartDemon >= 40, weight: 1.1 }),
  ev("xp_fame_visitors", "慕名而來", "聲望",
    (_s) => `你的名聲傳開，幾名後輩修士慕名登門求教，還帶著禮物。為首的年輕人眼神熱切：「前輩指點一句，勝我苦修三年。」`,
    () => [
      ch("開壇指點後輩", "你講了半日修行心得，教學相長，自己也有領悟，聲望更盛。", (st) => {
        rep(st, 4); st.cultivation += scaleCult(st, 80); attr(st, "wu", 1);
      }, { hint: "聲望+4、修為、悟性+1" }),
      ch("收下禮物，敷衍幾句", "禮物頗豐，你隨口點撥兩句便送客。心裡那點不安，很快被靈石壓下去了。", (st) => {
        st.stones += scaleStones(st, 90); karma(st, 3); demon(st, 2);
      }, { hint: "靈石，業障+3、心魔+2" }),
      ch("閉門謝客，專心修煉", "你掛上閉關牌，任門外人來人往。清淨修煉，心魔漸消。", (st) => {
        st.cultivation += scaleCult(st, 120); demon(st, -4);
      }, { hint: "修為、心魔-4" }),
    ],
    { when: (s) => (s.reputation ?? 0) >= 50, weight: 0.8 }),
  ev("xp_past_dream", "前世夢境", "前世",
    "夢中你站在熟悉的山巔，衣袂與今生不同，功法運轉卻如臂使指。醒來時，經脈中還留著那股熟悉的暖意。",
    (_s) => [
      ch("循夢中法門運功", "你依夢中記憶運轉周天，修為精進，彷彿前世的積累在今生開花。", (st) => {
        st.cultivation += scaleCult(st, 160 + (st.legacy?.level ?? 0) * 40);
      }, { hint: "修為大漲，前世積累越深漲得越多" }),
      ch("記錄夢境，參悟心法", "你將夢境細節記下反覆參詳，心性與悟性皆有精進。", (st) => {
        attr(st, "wu", 1); attr(st, "xin", 1); demon(st, -3);
      }, { hint: "悟性+1、心性+1、心魔-3" }),
      ch("斬斷前塵，專注今生", "前世已矣。你斬斷雜念，今生的路自己走，心魔為之一清。", (st) => {
        demon(st, -8); attr(st, "xin", 1);
      }, { hint: "心魔-8、心性+1" }),
    ],
    { when: (s) => (s.legacy?.level ?? 0) >= 1, weight: 0.8 }),
  ev("xp_lifespan_sense", "壽元感應", "壽元",
    "你忽然感應到壽元流逝的速度——大限雖未至，歲月已不饒人。修行路上，該做些抉擇了。",
    (_s) => {
      const foundHerb = chance(0.5);
      return [
      ch("拚一把，準備衝關", "你收斂心神打磨根基，下一次突破多了幾分把握。", (st) => {
        st.breakBuff = Math.min(15, (st.breakBuff ?? 0) + 8); st.cultivation += scaleCult(st, 60);
      }, { hint: "下次突破成功率+8%，修為小漲" }),
      ch("安排身後事，了卻牽掛", "你把積蓄分贈故舊，了卻牽掛。心無掛礙，反而更近大道。", (st) => {
        st.stones = Math.max(0, st.stones - scaleStones(st, 60));
        karma(st, -6); demon(st, -6); rep(st, 3);
      }, { hint: "花靈石，業障-6、心魔-6、聲望+3" }),
      ch("尋訪延壽之法", foundHerb ? "你尋到一株延壽靈草，服下後氣血充盈，精神煥發。" : "延壽之法渺茫，你花了靈石只換來一場空，心魔滋生。",
        (st) => {
          st.stones = Math.max(0, st.stones - scaleStones(st, 70));
          if (foundHerb) { heal(st, 0.5); give(st, "herb_xuelian", 1); }
          else demon(st, 5);
        },
        { hint: "花靈石，半數機會得雪蓮並回血，否則心魔+5" }),
      ];
    },
    { when: (s) => s.age >= 60 && s.realmIdx <= 2, weight: 0.7 }),
];

// 開宗後收弟子事件：來投皆有因緣與代價，結果弟子數實際增加
// （明細由 eventChangeSummary 列出），伺服器 discipleBurst 慢速額度防刷。
const addDisciples = (s: SaveState, n: number) => {
  s.sectDisciples = Math.min(500, (s.sectDisciples ?? 0) + n);
};
const foundedOnly = (s: SaveState) => s.sectId === "founded";
const FOUNDED_LIFE_EVENTS: LifeEvent[] = [
  ev("xp_founded_admirers", "慕名來投", "宗門",
    (s) => `山門外來了兩名散修，說是聽聞${s.sectName}宗主聲名，願拜入門下修行。資質平平，眼神卻誠懇。`,
    (s) => {
      const testPass = s.attrs.xin >= 45;
      return [
        ch("收下兩人，發安家費", "兩人叩首拜師，領了安家費便去灑掃山門，宗門多了兩分人氣。", (st) => {
          st.stones = Math.max(0, st.stones - 100); addDisciples(st, 2); rep(st, 2);
        }, { hint: "弟子+2、聲望+2，靈石-100" }),
        ch("先考心性再決定", testPass ? "你問了幾句修行本心，兩人答得坦蕩，還引來同鄉一人同拜。" : "你考問心性，一人答得支吾，只留下一人，另一人黯然離去。",
          (st) => { addDisciples(st, testPass ? 3 : 1); rep(st, 1); },
          { hint: testPass ? "心性足夠識人，弟子+3" : "心性不足識人，弟子+1" }),
        ch("婉謝，贈盤纏指路", "你說宗門初創資源有限，贈了盤纏並指點去處，兩人感激而去，聲名反而傳開。", (st) => {
          st.stones = Math.max(0, st.stones - 40); rep(st, 4);
        }, { hint: "聲望+4，靈石-40，不收弟子" }),
      ];
    },
    { when: (s) => foundedOnly(s) && (s.reputation ?? 0) >= 20, weight: 0.9 }),
  ev("xp_founded_refugees", "災民叩門", "宗門",
    "山下鬧了災，幾戶人家扶老攜幼叩響山門，求一口飯、一個容身處。其中兩個少年根骨不錯，眼巴巴望著你。",
    (_s) => [
      ch("開倉收留，少年入門", "你開倉放糧，兩個少年拜入門下，其餘災民在山下安頓下來，宗門口碑大漲。", (st) => {
        st.stones = Math.max(0, st.stones - 80); addDisciples(st, 2); rep(st, 5); karma(st, -3); demon(st, -2);
      }, { hint: "弟子+2、聲望+5、業障-3、心魔-2，靈石-80" }),
      ch("只給糧食盤纏", "你贈了糧食盤纏送他們去城裡，災民千恩萬謝，聲望小漲。", (st) => {
        st.stones = Math.max(0, st.stones - 50); rep(st, 4);
      }, { hint: "聲望+4，靈石-50" }),
      ch("閉門不納", "山門緊閉，哭聲漸遠。你心裡堵得慌，夜裡打坐總靜不下來。", (st) => {
        karma(st, 4); demon(st, 4); rep(st, -3);
      }, { hint: "業障+4、心魔+4、聲望-3" }),
    ],
    { when: foundedOnly, weight: 0.8 }),
  ev("xp_founded_wanderer", "散修帶藝投師", "宗門",
    "一名築基散修登門，說願以家傳心得換一個宗門歸宿。他修為不弱，只是心氣也高。",
    (s) => {
      const sparWin = chance(0.35 + s.realmIdx * 0.12);
      return [
        ch("收下，互換心得", "他拜入門下，家傳心得與你的功法互補，修為與弟子一同進益。", (st) => {
          addDisciples(st, 1); st.cultivation += scaleCult(st, 140);
        }, { hint: "弟子+1，修為進益" }),
        ch("切磋考校再收", sparWin ? "你三招壓服他，他心服口服，還招來舊友一同入門。" : "切磋中你雖勝卻受了輕傷，他覺得宗門不過爾爾，轉身離去。",
          (st) => { if (sparWin) { addDisciples(st, 2); rep(st, 3); } else hurt(st, 0.12); },
          { hint: "勝：弟子+2、聲望+3；敗：受輕傷，他離去" }),
        ch("婉謝，贈丹結緣", "你贈了一枚聚氣丹結個善緣，他拱手而去，江湖上多了一句你的好話。", (st) => {
          rep(st, 3);
        }, { hint: "聲望+3" }),
      ];
    },
    { when: (s) => foundedOnly(s) && s.realmIdx >= 1, weight: 0.8 }),
  ev("xp_founded_family", "世家送子弟", "宗門",
    "城中世家備了厚禮，送三名子弟來拜師，說是仰慕宗主威名。子弟資質不錯，只是世家的人情不好欠。",
    (_s) => [
      ch("全數收下，收束脩", "三名子弟拜入門下，束脩入庫；世家的人情記下了，日後或有回報，也或有麻煩。", (st) => {
        addDisciples(st, 3); st.stones += 200; flag(st, "xp_sect_family_favor");
      }, { hint: "弟子+3、靈石+200，欠世家人情（因果延續）" }),
      ch("只收資質最佳一人", "你只留一人，言明宗門收徒看緣分不看門第，世家雖失望，聲望反而更清。", (st) => {
        addDisciples(st, 1); rep(st, 4);
      }, { hint: "弟子+1、聲望+4" }),
      ch("婉拒世家", "你婉拒了厚禮，世家拂袖而去，城中傳言你不識抬舉。", (st) => { rep(st, -2); demon(st, -2); },
        { hint: "聲望-2、心魔-2" }),
    ],
    { when: (s) => foundedOnly(s) && (s.reputation ?? 0) >= 40, weight: 0.7 }),
  ev("xp_founded_referral", "弟子引薦同鄉", "宗門",
    "門下弟子回鄉探親，帶回兩名同鄉少年，說是根骨不錯、吃苦耐勞，求宗主給個機會。",
    (_s) => [
      ch("看弟子面子收下", "兩名少年拜入門下，幹活勤快，弟子們也覺得宗門有人情味。", (st) => {
        addDisciples(st, 2); rep(st, 2);
      }, { hint: "弟子+2、聲望+2" }),
      ch("設下入門考驗", "你設了挑水登山的考驗，一人堅持下來拜入門下，另一人知難而退，門規威嚴立住了。", (st) => {
        addDisciples(st, 1); rep(st, 3);
      }, { hint: "弟子+1、聲望+3" }),
      ch("暫緩收徒，贈書勉勵", "你贈了入門心法抄本，讓他們在家自修，來年再來。少年們感激涕零。", (st) => { rep(st, 2); },
        { hint: "聲望+2" }),
    ],
    { when: (s) => foundedOnly(s) && (s.sectDisciples ?? 0) >= 5, weight: 0.8 }),
  ev("xp_founded_family_return", "世家回報", "宗門",
    "當年送子弟入門的世家派人登門，說子弟在宗門長進不少，特送來謝禮與兩名旁支子弟。",
    (_s) => [
      ch("收下謝禮與子弟", "謝禮入庫，兩名旁支子弟拜入門下，世家與宗門的情誼更深了。", (st) => {
        addDisciples(st, 2); st.stones += scaleStones(st, 120); rep(st, 3);
      }, { hint: "弟子+2、靈石、聲望+3" }),
      ch("只收謝禮，子弟從嚴考校", "你收下謝禮，子弟通過考校才入門，世家敬你門規嚴明。", (st) => {
        addDisciples(st, 1); st.stones += scaleStones(st, 80); rep(st, 4);
      }, { hint: "弟子+1、靈石、聲望+4" }),
    ],
    { when: (s) => foundedOnly(s) && hasFlag(s, "xp_sect_family_favor"), weight: 0.6 }),
];

// ---------------------------------------------------------------------------
// 負面事件：壞事、敵人與選錯的代價。同一選項依境界／屬性／聲望／心魔／
// 出生與機率分出不同結果，分支在事件呈現當下一次擲定（不因重開重擲）；
// 線索攤開風險與退路，代價有上限（氣血不歸零、靈石修為只扣持有的一部分），
// 絕不無預警必死；低境界遇高敵會先警告，逃避與賠付都是保命退路。
// ---------------------------------------------------------------------------

const loseStones = (s: SaveState, base: number) => {
  s.stones -= Math.min(s.stones, scaleStones(s, base));
};
const loseCult = (s: SaveState, base: number) => {
  s.cultivation = Math.max(0, s.cultivation - Math.min(s.cultivation * 0.15, scaleCult(s, base)));
};

const NEGATIVE_LIFE_EVENTS: LifeEvent[] = [
  ev("neg_robbers", "劫修攔路", "危機",
    (s) => `山道轉角，三名劫修攔住去路，為首者氣息${s.realmIdx >= 2 ? "與你相仿" : "明顯高你一截"}，刀上還沾著未乾的血。他們只要靈石，眼睛卻一直瞟你的儲物袋。`,
    (s) => {
      const fightWin = chance(0.42 + s.realmIdx * 0.07 + s.attrs.gen / 400 - s.heartDemon / 600);
      const fleeOk = chance(0.5 + s.attrs.gen / 300 + s.attrs.yun / 500 + (s.birthplace === "rogue" ? 0.08 : 0));
      return [
        ch("拔劍迎戰", fightWin
          ? "你先下手為強，劫修沒料到你如此果決，丟下靈石袋倉皇逃竄。"
          : "劫修人多勢眾，你且戰且退，負傷突圍，儲物袋被劃破，靈石撒了一地。",
          fightWin
            ? (st) => { hurt(st, 0.08); st.stones += scaleStones(st, 55); rep(st, 2); }
            : (st) => { hurt(st, 0.24); loseStones(st, 45); demon(st, 3); },
          { hint: "風險：敵眾我寡；境界與根骨越高越有勝算，敗則負傷失財" }),
        ch("虛晃一招，轉身逃跑", fleeOk
          ? "你佯裝交袋，趁他們分神竄入林中，甩掉了追兵。"
          : "劫修早有防備，暗器打中你的腿，你忍痛逃脫，靈石也丟了大半。",
          fleeOk ? (st) => { demon(st, -2); } : (st) => { hurt(st, 0.16); loseStones(st, 35); },
          { hint: "退路：根骨與氣運高、散修出身更易脫身；失敗負傷失財" }),
        ch("交出買路財", "你交出一袋靈石，劫修掂了掂，嘿嘿一笑讓開道路。破財消災，至少全須全尾。",
          (st) => { loseStones(st, 40); demon(st, 2); },
          { hint: "保命退路：只失靈石（有上限），不戰鬥" }),
      ];
    }, { weight: 1.1 }),
  ev("neg_fake_pill", "坊市假丹", "人情世故",
    "坊市攤販神神秘秘掏出一瓶「聚氣丹」，價格只要市價三成，丹香卻淡得可疑，瓶底還沾著新泥。",
    (s) => {
      const poisoned = chance(0.62 - s.attrs.wu / 350 - ((s.birthplace === "family" || s.birthplace === "royal") ? 0.12 : 0));
      const exposeOk = chance(0.4 + s.attrs.wu / 250 + (s.reputation ?? 0) / 600);
      return [
        ch("貪便宜買下服用", poisoned
          ? "丹藥入腹如吞炭火——是劣質廢丹！你運功逼毒，經脈受損，心魔趁虛而入。"
          : "你仔細聞了聞，竟是真丹，攤販急著脫手才賤賣，修為大漲。",
          poisoned
            ? (st) => { hurt(st, 0.18); demon(st, 8); loseCult(st, 60); loseStones(st, 15); }
            : (st) => { st.cultivation += scaleCult(st, 130); loseStones(st, 15); },
          { hint: "風險：便宜沒好貨；悟性高、世家皇族見多識廣較能分辨真偽" }),
        ch("當場驗丹拆穿", exposeOk
          ? "你刮下丹粉以靈力一激，黑煙直冒。攤販臉色大變，坊市管事趕來，你的名聲傳開了。"
          : "攤販反咬你砸場子，圍觀者起鬨，你被迫賠了「名譽損失」才脫身。",
          exposeOk ? (st) => { rep(st, 5); karma(st, -3); } : (st) => { loseStones(st, 25); rep(st, -2); },
          { hint: "悟性與聲望高較能服眾；失敗賠靈石損聲望" }),
        ch("不買，轉身離開", "你搖搖頭離開。便宜沒佔到，至少沒吃虧——江湖上這種丹，十有八九是坑。",
          () => {}, { hint: "退路：毫髮無傷，只是錯過可能的便宜" }),
      ];
    }, { weight: 1 }),
  ev("neg_night_beast", "夜半妖獸襲營", "危機",
    (s) => `夜半，營地外獸吼驟起，一頭妖獸撲向你的行囊，血盆大口近在咫尺。${s.realmIdx === 0 ? "牠的氣息遠超練氣期，硬拼恐怕重傷！" : "牠雖兇猛，境界與你相去不遠。"}`,
    (s) => {
      const fightWin = chance(0.45 + s.realmIdx * 0.08 + s.attrs.gen / 400);
      const trapOk = chance(0.42 + s.attrs.wu / 280);
      return [
        ch("迎戰妖獸", fightWin
          ? "你與妖獸纏鬥半夜，終於將牠斬殺，妖丹與皮毛都是上等貨。"
          : "妖獸皮糙肉厚，你被撞飛出去，靠著地形周旋到天亮才將牠逼退，傷得不輕。",
          fightWin
            ? (st) => { hurt(st, 0.14); give(st, "mat_yaodan", 1); give(st, "loot_pimao", 1); }
            : (st) => { hurt(st, 0.28); demon(st, 4); },
          { hint: "風險：夜戰不利；境界根骨越高越穩，敗則重傷" }),
        ch("以行囊為餌設陷阱", trapOk
          ? "你將乾糧與靈草堆在陷阱上，妖獸中計被困，你趁機取了妖丹。"
          : "妖獸嗅出陷阱，一爪拍碎機關，叼走你的行囊揚長而去。",
          trapOk
            ? (st) => { give(st, "mat_yaodan", 1); take(st, "food_ganliang", 1); }
            : (st) => { take(st, "food_ganliang", 2); take(st, "herb_lingcao", 2); loseStones(st, 20); },
          { hint: "悟性高陷阱更巧；失敗失行囊物資" }),
        ch("棄營退避", "你棄了營地連夜退走，天亮回來只剩一地狼藉。命保住了，物資沒了大半。",
          (st) => { take(st, "food_ganliang", 2); loseStones(st, 15); },
          { hint: "保命退路：只失物資靈石，不受傷" }),
      ];
    }, { weight: 1 }),
  ev("neg_fake_master", "假高人收徒", "人情世故",
    "一名仙風道骨的老者攔住你，說你骨骼清奇，要收你為徒傳授絕學，只需先交「拜師禮」靈石。他袖口的補丁與嶄新的拂塵不太相稱。",
    (s) => {
      const real = chance(0.22 + s.attrs.yun / 500);
      const seeThrough = chance(0.45 + s.attrs.wu / 260 + (s.birthplace === "rogue" || s.birthplace === "family" ? 0.1 : 0));
      return [
        ch("交拜師禮，拜師學藝", real
          ? "老者竟真是隱世高人！三日指點，你茅塞頓開，修為精進。"
          : "老者收了靈石，說去取秘籍，一去不回。你在原地等到天黑，心魔都等出來了。",
          real
            ? (st) => { loseStones(st, 30); st.cultivation += scaleCult(st, 220); attr(st, "wu", 2); }
            : (st) => { loseStones(st, 60); demon(st, 7); rep(st, -1); },
          { hint: "風險：十有八九是騙局；氣運逆天才遇真高人" }),
        ch("出言試探其修為", seeThrough
          ? "你問了幾個修煉關竅，老者答得驢唇不對馬嘴，灰溜溜走了。圍觀散修紛紛叫好。"
          : "老者勃然大怒，威壓如山——竟真有幾分修為！你被震傷經脈，賠禮才脫身。",
          seeThrough ? (st) => { rep(st, 3); } : (st) => { hurt(st, 0.12); loseStones(st, 30); },
          { hint: "悟性高、江湖出身較易識破；看走眼會受傷賠禮" }),
        ch("婉拒離開", "你恭敬行禮，說已有師承。老者也不糾纏，轉身去攔下一個「骨骼清奇」的人。",
          () => {}, { hint: "退路：不失財不受傷" }),
      ];
    }, { weight: 0.9 }),
  ev("neg_deviation", "走火入魔徵兆", "災禍",
    (s) => `打坐時靈力忽然逆行，經脈如針扎，心魔低語在耳邊放大。${s.heartDemon >= 50 ? "你心魔本就深重，這次格外兇險！" : "若處置不當，輕則修為倒退，重則經脈受損。"}`,
    (s) => {
      const suppressOk = chance(0.55 + s.attrs.xin / 300 - s.heartDemon / 250);
      const pushOk = chance(0.35 + s.attrs.gen / 350 + s.attrs.xin / 400 - s.heartDemon / 300);
      return [
        ch("運功壓制，穩住經脈", suppressOk
          ? "你咬牙引導靈力歸位，汗透重衣，總算壓下逆行，心境反而更穩。"
          : "靈力衝破壓制，你噴出一口血，修為倒退，心魔滋生。",
          suppressOk ? (st) => { demon(st, -6); } : (st) => { hurt(st, 0.2); demon(st, 9); loseCult(st, 90); },
          { hint: "心性高、心魔低較易壓制；失敗傷身折修為" }),
        ch("停止修煉，靜心調息", "你立刻收功，焚香靜坐三日。修為原地踏步，至少經脈無損，心魔也淡了。",
          (st) => { demon(st, -8); loseCult(st, 25); },
          { hint: "退路：折少許修為，換心魔消退與安全" }),
        ch("順勢衝關，險中求進", pushOk
          ? "逆行靈力被你強行扭轉，竟沖開一處竅穴，修為暴漲！"
          : "你貪功冒進，靈力在經脈中炸開，重傷倒地，修為大損。",
          pushOk
            ? (st) => { st.cultivation += scaleCult(st, 260); demon(st, 4); }
            : (st) => { hurt(st, 0.3); demon(st, 12); loseCult(st, 140); },
          { hint: "高風險：根骨心性俱佳、心魔低才有機會；失敗重傷" }),
      ];
    }, { weight: 1 }),
  ev("neg_thief", "樑上君子", "危機",
    "深夜，你聽見儲物袋被輕輕扯動——一名小賊正躡手躡腳摸向你的行囊，身法輕靈，顯然是慣犯。",
    (s) => {
      const catchOk = chance(0.45 + s.attrs.gen / 300 + s.realmIdx * 0.05);
      const ambushOk = chance(0.5 + s.attrs.wu / 320);
      return [
        ch("暴起追捕", catchOk
          ? "你一把扣住小賊手腕，奪回行囊，還搜出他偷的靈石。"
          : "小賊滑如泥鰍，丟下煙霧彈逃走，你的行囊也被順走一半。",
          catchOk
            ? (st) => { st.stones += scaleStones(st, 35); rep(st, 2); }
            : (st) => { loseStones(st, 40); take(st, "herb_lingcao", 2); demon(st, 3); },
          { hint: "根骨境界高較易擒賊；失敗失財" }),
        ch("裝睡設伏", ambushOk
          ? "你屏息裝睡，待小賊靠近猛然出手，將他捆了個結實送官。"
          : "小賊警覺異常，察覺你裝睡，搶先下手點了你的穴道，搜刮一番才走。",
          ambushOk ? (st) => { rep(st, 4); karma(st, -2); } : (st) => { loseStones(st, 55); demon(st, 5); },
          { hint: "悟性高設伏更穩；被識破失財更多" }),
        ch("出聲喝退，加強禁制", "你一聲斷喝，小賊翻窗而逃。你花靈石買了警戒禁制，後半夜睡得安穩。",
          (st) => { loseStones(st, 12); demon(st, -2); },
          { hint: "退路：花小錢保平安" }),
      ];
    }, { weight: 0.9 }),
  ev("neg_slander", "同道構陷", "人情世故",
    "有人散布謠言，說你私吞了共同歷練的收穫，還偽造了「證據」。幾個同道堵上門來討說法，圍觀者越來越多。",
    (s) => {
      const clearOk = chance(0.4 + s.attrs.wu / 300 + (s.reputation ?? 0) / 350);
      const fightOk = chance(0.45 + s.realmIdx * 0.07 + s.attrs.gen / 400);
      return [
        ch("當眾對質，拿出證據", clearOk
          ? "你條理分明逐一駁斥，造謠者自露馬腳，眾人紛紛向你致歉，聲望更勝從前。"
          : "你越辯越亂，圍觀者半信半疑，名聲受損，還賠了「和解金」。",
          clearOk ? (st) => { rep(st, 6); karma(st, -2); } : (st) => { rep(st, -6); loseStones(st, 30); demon(st, 5); },
          { hint: "悟性與既有聲望高較能洗清；失敗損名賠財" }),
        ch("忍氣吞聲，息事寧人", "你不願糾纏，賠了些靈石打發。謠言慢慢淡了，但你心裡堵得慌，心魔滋生。",
          (st) => { loseStones(st, 35); rep(st, -3); demon(st, 6); },
          { hint: "退路：破財忍讓，不起衝突但傷心境" }),
        ch("以實力說話，約戰擂台", fightOk
          ? "擂台上你三招敗敵，造謠者灰頭土臉，謠言不攻自破。"
          : "對方請來幫手，你寡不敵眾被打下擂台，傷身又丟臉。",
          fightOk ? (st) => { hurt(st, 0.08); rep(st, 5); } : (st) => { hurt(st, 0.22); rep(st, -5); demon(st, 6); },
          { hint: "境界根骨高較穩；敗則傷身損名" }),
      ];
    }, { weight: 0.9 }),
  ev("neg_spirit_storm", "靈氣亂流", "災禍",
    "天地靈氣忽然狂暴如潮，亂流捲起砂石，修士們紛紛尋地躲避。亂流中心靈氣濃得化不開，卻也最危險。",
    (s) => {
      const rideOk = chance(0.38 + s.attrs.yun / 320 + s.realmIdx * 0.05 - s.heartDemon / 500);
      const shieldOk = chance(0.55 + s.attrs.gen / 320 + s.realmIdx * 0.05);
      return [
        ch("衝入亂流中心修煉", rideOk
          ? "你在亂流中穩住身形，靈氣如江河灌體，修為暴漲！"
          : "亂流撕扯經脈，你被掀飛出去，重傷落地，修為也散了不少。",
          rideOk ? (st) => { st.cultivation += scaleCult(st, 300); hurt(st, 0.06); }
            : (st) => { hurt(st, 0.26); loseCult(st, 100); demon(st, 6); },
          { hint: "高風險高回報：氣運境界高、心魔低較有機會" }),
        ch("運功護體，硬扛亂流", shieldOk
          ? "你扎穩馬步以靈力護體，亂流過後毫髮無傷，還順手收了些靈礦碎片。"
          : "護體靈力被亂流衝散，你被砂石打得遍體鱗傷。",
          shieldOk ? (st) => { give(st, "loot_lingkuang", 2); } : (st) => { hurt(st, 0.18); },
          { hint: "根骨境界高較穩；失敗受傷" }),
        ch("尋洞躲避", "你躲進山洞等亂流過去，錯過了機緣，也避開了危險。",
          () => {}, { hint: "退路：安全無收穫" }),
      ];
    }, { weight: 0.9 }),
  ev("neg_debt", "舊債上門", "人情世故",
    "一名債主帶著借據找上門，說你（或你的前世／族人）欠下靈石，利滾利已是天文數字，限你今日還清，否則「江湖規矩辦事」。",
    (s) => {
      const stallOk = chance(0.42 + s.attrs.wu / 320 + (s.reputation ?? 0) / 500);
      return [
        ch("認賬還債", "你咬牙還清債務，債主滿意離去。錢包大出血，但無債一身輕，心魔也淡了。",
          (st) => { loseStones(st, 90); demon(st, -4); karma(st, -3); },
          { hint: "退路：失靈石有上限，換清淨與業障消退" }),
        ch("查驗借據，據理力爭", stallOk
          ? "你發現借據印章有假，當場拆穿，債主自知理虧，灰溜溜走了。"
          : "借據滴水不漏，你爭辯無果，還被加收了「跑腿費」。",
          stallOk ? (st) => { rep(st, 3); } : (st) => { loseStones(st, 110); demon(st, 5); },
          { hint: "悟性聲望高較能查出破綻；失敗賠更多" }),
        ch("拖延推諉，改日再說", stallOk
          ? "你軟磨硬泡，債主同意寬限，暫時躲過一劫。"
          : "債主翻臉動手，你負傷突圍，名聲也臭了。",
          stallOk ? (st) => { demon(st, 3); } : (st) => { hurt(st, 0.18); rep(st, -5); karma(st, 4); },
          { hint: "風險：拖延可能激怒債主，傷身損名" }),
      ];
    }, { weight: 0.8 }),
  ev("neg_cursed_relic", "邪物低語", "因果",
    "你得到一件古修遺物，夜裡總聽見低語誘你滴血認主，許諾力量。遺物表面有乾涸的血跡，來歷不祥。",
    (s) => {
      const tameOk = chance(0.4 + s.attrs.xin / 300 - s.heartDemon / 280 - Math.max(0, s.karma) / 600);
      return [
        ch("滴血認主，煉化邪物", tameOk
          ? "你以心性壓制邪念，遺物臣服，力量灌體，修為大漲。"
          : "邪念反噬，低語變成咆哮，你心魔暴漲，業障纏身，險些被奪舍。",
          tameOk ? (st) => { st.cultivation += scaleCult(st, 240); demon(st, 3); }
            : (st) => { hurt(st, 0.2); demon(st, 14); karma(st, 8); },
          { hint: "高風險：心性高、心魔業障低才壓得住" }),
        ch("封印後賣給收藏家", "你以符籙封印遺物，高價賣出。只是不知下一個買家會不會被低語蠱惑，業障暗生。",
          (st) => { st.stones += scaleStones(st, 120); karma(st, 5); },
          { hint: "得靈石，但轉嫁災禍增業障" }),
        ch("以真火銷毀", "你將遺物投入真火，低語化作尖叫消散。心境清明，心魔消退。",
          (st) => { demon(st, -8); karma(st, -4); },
          { hint: "退路：無收穫，換心境安穩" }),
      ];
    }, { weight: 0.8 }),
  ev("neg_revenge", "仇家尋仇", "危機",
    (s) => `一名修士攔住你，雙目赤紅：「你當年${s.karma >= 30 ? "造的孽" : "壞我好事"}，今日血債血償！」他氣息${s.realmIdx >= 2 ? "與你伯仲之間" : "高你一截，來者不善"}。`,
    (s) => {
      const fightWin = chance(0.44 + s.realmIdx * 0.07 + s.attrs.gen / 400);
      const fleeOk = chance(0.48 + s.attrs.gen / 300 + s.attrs.yun / 520);
      return [
        ch("迎戰了結恩怨", fightWin
          ? "你與仇家大戰一場，終將他擊退，恩怨暫時了結，繳獲了他的靈石袋。"
          : "仇家招招拚命，你被重創，靠著地形才逃出生天。",
          fightWin ? (st) => { hurt(st, 0.16); st.stones += scaleStones(st, 60); karma(st, 3); }
            : (st) => { hurt(st, 0.3); demon(st, 7); },
          { hint: "風險：仇家拚命，敗則重傷；境界根骨高較穩" }),
        ch("轉身逃跑", fleeOk
          ? "你不與他糾纏，仗著身法甩掉追兵。恩怨未了，但命保住了。"
          : "仇家輕功了得，追上你一掌拍在背心，你吐血逃脫。",
          fleeOk ? () => {} : (st) => { hurt(st, 0.2); demon(st, 4); },
          { hint: "退路：根骨氣運高較易脫身" }),
        ch("賠禮道歉，化解恩怨", "你誠懇賠禮並奉上靈石，仇家沉默良久，收下賠償轉身離去。冤家宜解不宜結。",
          (st) => { loseStones(st, 70); karma(st, -6); demon(st, -3); },
          { hint: "保命退路：失靈石有上限，業障消退" }),
      ];
    }, { weight: 0.9 }),
  ev("neg_plague", "瘴疫蔓延", "災禍",
    "附近村鎮爆發瘴疫，病氣隨風而來，修士也難免疫。村民跪求仙師救治，藥鋪的避瘴丹已被搶購一空。",
    (s) => {
      const cureOk = chance(0.48 + s.attrs.wu / 320 + (s.birthplace === "sect" ? 0.06 : 0));
      const herbOk = chance(0.5 + s.attrs.yun / 340);
      return [
        ch("入村救治病患", cureOk
          ? "你以靈力驅瘴、配藥救人，瘟疫漸退，村民立碑感恩，聲望大漲。"
          : "瘴氣侵入你的經脈，你病倒三日，修為停滯，還花了不少靈石買藥。",
          cureOk ? (st) => { rep(st, 9); karma(st, -8); st.stones += scaleStones(st, 30); }
            : (st) => { hurt(st, 0.22); demon(st, 5); loseStones(st, 40); loseCult(st, 50); },
          { hint: "風險：可能染疫；悟性高、宗門出身較懂醫理" }),
        ch("採避瘴靈草自保", herbOk
          ? "你在山中採到避瘴靈草，服下後百毒不侵，還多採了幾株。"
          : "你誤採毒草，腹痛如絞，運功逼毒才緩過來。",
          herbOk ? (st) => { give(st, "herb_lingcao", 3); demon(st, -2); }
            : (st) => { hurt(st, 0.15); demon(st, 4); },
          { hint: "氣運高較易採對藥；誤採中毒受傷" }),
        ch("避疫離開", "你繞道離開疫區，明哲保身。只是夜裡想起村民的眼神，心裡有些不安。",
          (st) => { demon(st, 3); }, { hint: "退路：不受傷，微增心魔" }),
      ];
    }, { weight: 0.9 }),
];


// ---------------------------------------------------------------------------
// 因果事件鏈：救人、欠人情、結仇都不是一次性的——旗標留在身上，
// 日後散修來投報恩、人情來討、仇家尋仇。同一個選項依境界/屬性/
// 聲望/心魔與機率分好壞結果，成功率寫在提示裡；負面後遺（經脈
// 暗傷等）會拖慢修煉，但靜養、丹藥、宗門療傷都能恢復。
// ---------------------------------------------------------------------------

const rosterOf = (s: SaveState) =>
  syncOwnDisciples({ ...s, ownDisciples: [...(s.ownDisciples ?? [])] });
const pct = (p: number) => `${Math.round(Math.max(0.05, Math.min(0.95, p)) * 100)}%`;

const CAUSAL_LIFE_EVENTS: LifeEvent[] = [
  ev("cause_rescue_rogue", "救下重傷散修", "因果",
    "山道旁躺著一名重傷散修，氣息奄奄，儲物袋還掛在腰間。他抓著你的衣角：「道友……救我……」",
    (s) => {
      const saveP = 0.45 + s.attrs.gen / 250 + s.attrs.xin / 400 + s.realmIdx * 0.03;
      const saved = chance(saveP);
      const loot = scaleStones(s, 90);
      return [
        ch("運功療傷救他", saved
          ? "你耗去大半靈力穩住他的傷勢。他記下你的名號，說這份恩情日後必報。"
          : "他傷勢太重，你運功時被反震的真氣所傷；人是救活了，你卻落下經脈暗傷。",
          saved
            ? (st) => { flag(st, "flag:cause-saved-rogue"); rep(st, 4); karma(st, -4); demon(st, -3); st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.4); }
            : (st) => { flag(st, "flag:cause-saved-rogue"); rep(st, 3); karma(st, -3); hurt(st, 0.18); applyAffliction(st, "meridian", 1, 30); },
          { hint: `成功率約 ${pct(saveP)}（根骨/心性/境界越高越穩）；失敗受傷並留經脈暗傷（修煉-5%，可恢復）` }),
        ch("給丹藥靈石讓他自救", "你留下回春丹與靈石。他服丹後自行運功，臨走深深一揖：「恩情記下了。」",
          (st) => { flag(st, "flag:cause-saved-rogue"); take(st, "pill_huichun", 1); st.stones = Math.max(0, st.stones - 40); rep(st, 3); karma(st, -3); },
          { hint: "穩妥：耗回春丹×1（有才扣）與靈石 40，結下善緣",
            disabledReason: s.stones < 40 ? "靈石不足 40" : undefined }),
        ch("趁火打劫奪儲物袋", `你奪走儲物袋揚長而去，裡面有靈石 ${loot} 與丹藥。他在身後嘶聲道：「我記住你了……」`,
          (st) => { flag(st, "flag:cause-robbed-rogue"); st.stones += loot; give(st, "pill_juqi", 1); karma(st, 10); demon(st, 4); rep(st, -3); },
          { hint: "眼前得利，但結下仇家，日後可能尋仇" }),
        ch("見死不救離開", "你繞道離開。走出老遠，還能聽見他微弱的呼救聲，道心蒙上一層陰影。",
          (st) => { flag(st, "flag:cause-ignored-rogue"); demon(st, 6); karma(st, 4); },
          { hint: "不受傷，但心魔與業障增加，也可能被記恨" }),
      ];
    }, { weight: 1.0 }),

  ev("cause_rogue_returns", "散修來投報恩", "因果",
    (s) => s.sectId === "founded"
      ? "當年你救下的散修尋上山門，傷已痊癒，修為還精進了。他跪在山門前：「恩公，我想拜入貴宗，鞍前馬後報答救命之恩。」"
      : "當年你救下的散修找上門來，傷已痊癒，帶著謝禮：「恩公，這份恩情我一直記著。」",
    (s) => {
      const gift = scaleStones(s, 120);
      if (s.sectId === "founded") {
        return [
          ch("收他入門", "他正式拜入門下，忠心耿耿，門下又添一員。江湖上也傳開你重情重義的名聲。",
            (st) => { addDisciples(st, 1); rep(st, 5); karma(st, -3); },
            { hint: "弟子+1、聲望+5；新弟子可在弟子名冊輔導培養" }),
          ch("婉拒，收下謝禮", `你婉拒入門，他留下靈石 ${gift} 與丹藥，說日後有事儘管開口——這份人情還欠著。`,
            (st) => { flag(st, "flag:cause-owed-favor"); st.stones += gift; give(st, "pill_huichun", 1); rep(st, 2); },
            { hint: "得謝禮，並留一份人情日後兌現" }),
          ch("請他幫忙探路", "他二話不說替你探了附近險地，帶回情報與靈草，算是還了大半恩情。",
            (st) => { give(st, "herb_lingcao", 3); st.cultivation += scaleCult(st, 90); rep(st, 2); },
            { hint: "靈草與修為，恩情兩清" }),
        ];
      }
      return [
        ch("收下謝禮", `他留下靈石 ${gift} 與丹藥，說這只是利息，日後有事儘管開口——人情還欠著。`,
          (st) => { flag(st, "flag:cause-owed-favor"); st.stones += gift; give(st, "pill_huichun", 1); rep(st, 3); },
          { hint: "得謝禮，並留一份人情日後兌現" }),
        ch("婉拒謝禮", "你擺手說舉手之勞。他怔了怔，鄭重行禮：「恩公高義，我欠你一條命。」",
          (st) => { flag(st, "flag:cause-owed-favor"); rep(st, 6); karma(st, -4); demon(st, -4); },
          { hint: "聲望大漲，人情更重，日後回報更豐" }),
        ch("請他指點修煉", "他把散修摸爬滾打的經驗傾囊相授，幾處關竅讓你豁然開朗。",
          (st) => { st.cultivation += scaleCult(st, 160); attr(st, "wu", 1); rep(st, 2); },
          { hint: "修為與悟性，恩情兩清" }),
      ];
    },
    { when: (s) => hasFlag(s, "flag:cause-saved-rogue"), weight: 2.2, once: true }),

  ev("cause_favor_called", "人情兌現", "因果",
    "你救過的散修捎來消息：他探得一處靈氣充沛的修煉地，還備了謝禮，說這下總算能還你的人情了。",
    (s) => {
      const gift = scaleStones(s, 160);
      return [
        ch("前往修煉地閉關", "靈氣如潮，你閉關數日，修為大進，出關時神清氣爽。",
          (st) => { st.cultivation += scaleCult(st, 260); heal(st, 0.3); demon(st, -4); },
          { hint: "修為大進、回氣血、心魔下降" }),
        ch("收下謝禮靈石", `他送上靈石 ${gift} 與朱果，恩情兩清，賓主盡歡。`,
          (st) => { st.stones += gift; give(st, "herb_zhuguo", 1); rep(st, 2); },
          { hint: "靈石與朱果" }),
        ch("轉贈宗門/散修", "你把謝禮轉贈給更需要的人。消息傳開，你的名聲又上了一層樓。",
          (st) => { rep(st, 8); karma(st, -6); if (st.sectId && st.sectId !== "founded") st.contribution += 30; },
          { hint: s.sectId && s.sectId !== "founded" ? "聲望+8、貢獻+30、業障下降" : "聲望+8、業障下降" }),
      ];
    },
    { when: (s) => hasFlag(s, "flag:cause-owed-favor"), weight: 2.0, once: true }),

  ev("cause_owe_favor", "欠下人情", "因果",
    "你重傷昏迷在路邊，醒來時已被一位採藥婆婆救回茅屋。她擺擺手：「老身不要你的靈石，日後我家小子有難，你幫一把就是。」",
    (s) => {
      const toughP = 0.4 + s.attrs.gen / 200 + s.realmIdx * 0.03;
      const toughOk = chance(toughP);
      return [
        ch("接受，欠下人情", "你傷勢痊癒，鄭重許諾日後必報。這份人情記在心裡，也記在因果裡。",
          (st) => { flag(st, "flag:cause-owe-favor"); heal(st, 0.6); demon(st, -3); },
          { hint: "回氣血；日後對方可能來討這份人情" }),
        ch("付靈石兩清", "你堅持付了靈石，婆婆嘆口氣收下。錢貨兩清，不欠因果。",
          (st) => { st.stones = Math.max(0, st.stones - 120); heal(st, 0.6); },
          { hint: "耗靈石 120，不欠人情",
            disabledReason: s.stones < 120 ? "靈石不足 120" : undefined }),
        ch("拒絕，硬撐離開", toughOk
          ? "你咬牙運功穩住傷勢，踉蹌離開，倒也沒欠下什麼。"
          : "你硬撐著走出茅屋，傷勢復發，經脈落下暗傷，只得在路邊調息半日。",
          toughOk
            ? (st) => { heal(st, 0.25); attr(st, "gen", 1); }
            : (st) => { hurt(st, 0.15); applyAffliction(st, "meridian", 1, 30); demon(st, 3); },
          { hint: `成功率約 ${pct(toughP)}（根骨/境界越高越穩）；失敗留經脈暗傷` }),
      ];
    }, { weight: 0.9 }),

  ev("cause_favor_repay", "人情來討", "因果",
    "採藥婆婆的孫子找上門：他押送藥材去鄰鎮，路上不太平，想請你護送一程——正是當年那份人情。",
    (s) => {
      const escortP = 0.5 + s.realmIdx * 0.05 + s.attrs.gen / 300 - s.heartDemon / 500;
      const escortOk = chance(escortP);
      const pay = scaleStones(s, 140);
      return [
        ch("護送藥材", escortOk
          ? "路上果然有劫匪，你三兩下打發了。藥材平安送到，婆婆一家千恩萬謝，人情兩清。"
          : "劫匪人多勢眾，你護住藥材卻受了傷，寒毒趁虛入體。好在人情算是還了。",
          escortOk
            ? (st) => { rep(st, 6); karma(st, -5); st.stones += Math.round(pay / 2); give(st, "herb_zhuguo", 1); }
            : (st) => { rep(st, 4); karma(st, -4); hurt(st, 0.2); applyAffliction(st, "cold", 1, 30); },
          { hint: `成功率約 ${pct(escortP)}（境界/根骨越高越穩，心魔太重會分心）；失敗受傷留寒毒` }),
        ch("付靈石抵人情", `你拿出靈石 ${pay} 讓他雇鏢師。人情以錢抵了，婆婆那邊怕是要唸叨幾句。`,
          (st) => { st.stones = Math.max(0, st.stones - pay); rep(st, -1); },
          { hint: `耗靈石 ${pay}，聲望微降`,
            disabledReason: s.stones < pay ? `靈石不足 ${pay}` : undefined }),
        ch("翻臉不認", "你冷臉送客。當晚江湖上就傳開你忘恩負義，婆婆的孫子眼裡全是恨意。",
          (st) => { flag(st, "flag:cause-grudge"); rep(st, -8); karma(st, 8); demon(st, 5); },
          { hint: "省事，但結下仇家、聲望大跌" }),
      ];
    },
    { when: (s) => hasFlag(s, "flag:cause-owe-favor"), weight: 2.0, once: true }),

  ev("cause_revenge", "仇家尋仇", "因果",
    (s) => hasFlag(s, "flag:cause-robbed-rogue")
      ? "當年被你奪了儲物袋的散修找上門來，修為大進，還帶了兩個幫手：「當年的帳，今天算清！」"
      : "與你結下樑子的人找上門來，帶著幫手堵在路口：「欠的帳，該還了！」",
    (s) => {
      const fightP = 0.42 + s.realmIdx * 0.05 + s.attrs.gen / 280 + (s.reputation ?? 0) / 600 - s.heartDemon / 400;
      const fightOk = chance(fightP);
      const mediateP = 0.35 + (s.reputation ?? 0) / 250 + s.attrs.xin / 350 + (s.sectId ? 0.12 : 0);
      const mediateOk = chance(mediateP);
      const comp = scaleStones(s, 180);
      const spoils = scaleStones(s, 150);
      return [
        ch("迎戰", fightOk
          ? `你以一敵眾不落下風，擊退來人，還繳了靈石 ${spoils}。仇怨就此了結。`
          : "對方有備而來，你寡不敵眾，負傷突圍，經脈又添暗傷，仇怨算是以血抵了。",
          fightOk
            ? (st) => { st.stones += spoils; rep(st, 5); karma(st, -2); hurt(st, 0.1); }
            : (st) => { hurt(st, 0.3); applyAffliction(st, "meridian", 2, 45); st.stones = Math.max(0, st.stones - Math.round(comp / 2)); demon(st, 4); },
          { hint: `勝率約 ${pct(fightP)}（境界/根骨/聲望越高越穩，心魔太重不利）；敗則重傷留暗傷` }),
        ch("賠付靈石和解", `你拿出靈石 ${comp} 賠罪。對方掂了掂，冷哼一聲：「算你識相。」仇怨兩清。`,
          (st) => { st.stones = Math.max(0, st.stones - comp); karma(st, -4); rep(st, -2); },
          { hint: `耗靈石 ${comp}，穩妥了結`,
            disabledReason: s.stones < comp ? `靈石不足 ${comp}` : undefined }),
        ch(s.sectId ? "搬出宗門調停" : "請江湖人士調停", mediateOk
          ? "調停人出面說和，對方看在面子上收了手，仇怨化解，你還落了個明事理的名聲。"
          : "對方不買調停的帳，混戰一場，你受了傷才脫身，仇怨算是打完了。",
          mediateOk
            ? (st) => { rep(st, 4); karma(st, -4); demon(st, -3); }
            : (st) => { hurt(st, 0.22); applyAffliction(st, "meridian", 1, 30); rep(st, -2); },
          { hint: `成功率約 ${pct(mediateP)}（聲望/心性越高越好${s.sectId ? "，有宗門撐腰" : ""}）` }),
        ch("轉身逃避", "你施展身法遁走，甩開了追兵。只是這口氣憋在心裡，道心不暢。",
          (st) => { demon(st, 7); rep(st, -4); st.mp = Math.max(0, st.mp - derived(st).maxMp * 0.5); },
          { hint: "不受傷，但心魔大增、聲望下降" }),
      ];
    },
    { when: (s) => hasFlag(s, "flag:cause-robbed-rogue") || hasFlag(s, "flag:cause-grudge") || hasFlag(s, "flag:cause-ignored-rogue"), weight: 2.0, once: true }),

  ev("cause_affliction_flare", "舊傷復發", "後遺",
    (s) => {
      const a = sanitizedAffliction(s.affliction);
      const info = a ? AFFLICTION_INFO[a.kind] : null;
      return info
        ? `你的${info.name}又發作了：${info.desc}，修煉速度打了折扣。得想辦法調理。`
        : "你體內暗傷隱隱作痛，修煉速度打了折扣。得想辦法調理。";
    },
    (s) => {
      const pushP = 0.45 + s.attrs.gen / 250 + s.attrs.xin / 400;
      const pushOk = chance(pushP);
      return [
        ch("靜養調息", "你放下修煉靜養調息，暗傷緩了大半，氣血也回復不少。",
          (st) => { easeAffliction(st, 1); heal(st, 0.35); demon(st, -3); },
          { hint: "後遺減輕一級、回氣血；到期也會自癒" }),
        ch("服回春丹/凝神丹", "丹藥下肚，藥力化開淤滯，暗傷明顯好轉。",
          (st) => {
            if ((st.items.pill_huichun ?? 0) > 0) take(st, "pill_huichun", 1);
            else take(st, "pill_ningshen", 1);
            easeAffliction(st, 2); heal(st, 0.4);
          },
          { hint: "耗回春丹或凝神丹×1，後遺減輕兩級",
            disabledReason: (s.items.pill_huichun ?? 0) + (s.items.pill_ningshen ?? 0) <= 0
              ? "沒有回春丹/凝神丹（丹房/坊市可得）" : undefined }),
        ch("花靈石求醫", "你請來名醫針灸推拿，暗傷被徹底拔除，渾身輕鬆。",
          (st) => { st.stones = Math.max(0, st.stones - 150); easeAffliction(st, 3); heal(st, 0.5); },
          { hint: "耗靈石 150，後遺全消",
            disabledReason: s.stones < 150 ? "靈石不足 150" : undefined }),
        ch("硬撐繼續修煉", pushOk
          ? "你咬牙運功，竟把淤滯衝開一截，修為還精進了。"
          : "你硬撐修煉，暗傷加重，修煉更慢了，得不償失。",
          pushOk
            ? (st) => { easeAffliction(st, 1); st.cultivation += scaleCult(st, 120); }
            : (st) => { applyAffliction(st, sanitizedAffliction(st.affliction)?.kind ?? "meridian", 3, 45); hurt(st, 0.12); demon(st, 4); },
          { hint: `成功率約 ${pct(pushP)}（根骨/心性越高越穩）；失敗後遺加重` }),
      ];
    },
    { when: (s) => {
        const a = sanitizedAffliction(s.affliction);
        return !!a && a.until > Date.now();
      }, weight: 1.6 }),

  ev("xp_disciple_poach", "他宗挖角", "宗門",
    (s) => {
      const roster = rosterOf(s);
      const best = [...roster].sort(
        (a, b) => discipleAptitude(b.root) - discipleAptitude(a.root),
      )[0];
      return best
        ? `他宗長老私下接觸你的弟子${best.name}（${best.root}・${best.trait}），許以丹藥與功法，想挖他過門。${best.name}忠誠${best.loyalty}（${loyaltyLabel(best.loyalty)}），來向你稟報時神色猶豫。`
        : "他宗長老想挖你的弟子過門。";
    },
    (s) => {
      const roster = rosterOf(s);
      const best = [...roster].sort(
        (a, b) => discipleAptitude(b.root) - discipleAptitude(a.root),
      )[0];
      const keepP = best
        ? 0.35 + best.loyalty / 200 + s.attrs.xin / 400
        : 0.5;
      const keepOk = chance(keepP);
      const comp = scaleStones(s, 200);
      const removeBest = (st: SaveState) => {
        syncOwnDisciples(st);
        st.ownDisciples = (st.ownDisciples ?? []).filter((d) => d.slot !== best?.slot);
        st.sectDisciples = Math.max(0, (st.sectDisciples ?? 0) - 1);
      };
      const boostBest = (st: SaveState, loyalty: number) => {
        syncOwnDisciples(st);
        const d = (st.ownDisciples ?? []).find((x) => x.slot === best?.slot);
        if (d) d.loyalty = Math.max(0, Math.min(100, d.loyalty + loyalty));
      };
      return [
        ch("談心挽留", keepOk
          ? `${best?.name ?? "弟子"}被你的誠意打動，拒了對方，忠誠大增。`
          : `${best?.name ?? "弟子"}表面應承，心裡卻動搖了，忠誠下降，日後怕是留不住。`,
          keepOk
            ? (st) => { boostBest(st, 10); rep(st, 2); }
            : (st) => { boostBest(st, -12); demon(st, 3); },
          { hint: `成功率約 ${pct(keepP)}（弟子忠誠/你的心性越高越穩）；平日輔導能養忠誠` }),
        ch("許以資源待遇", `你拿出靈石 ${comp} 改善他的待遇。${best?.name ?? "弟子"}安心留下，忠誠大增。`,
          (st) => { st.stones = Math.max(0, st.stones - comp); boostBest(st, 14); },
          { hint: `耗靈石 ${comp}，穩妥挽留`,
            disabledReason: s.stones < comp ? `靈石不足 ${comp}` : undefined }),
        ch("放他走，收補償", `${best?.name ?? "弟子"}拜別山門投了新主，對方送來靈石 ${comp} 作補償。門下少了一員，聲望也受了點影響。`,
          (st) => { removeBest(st); st.stones += comp; rep(st, -3); },
          { hint: "弟子-1，得靈石補償，聲望下降" }),
        ch("嚴詞拒絕他宗", keepOk
          ? "你嚴詞回絕挖角，弟子感念宗門維護，忠誠上升，江湖上也敬你三分。"
          : "你嚴詞回絕，弟子卻覺得前途被斷，忠誠大跌，埋下叛離的種子。",
          keepOk
            ? (st) => { boostBest(st, 8); rep(st, 4); }
            : (st) => { boostBest(st, -16); rep(st, 1); },
          { hint: `弟子買帳率約 ${pct(keepP)}（忠誠越高越買帳）` }),
      ];
    },
    { when: (s) => foundedOnly(s) && rosterOf(s).length >= 1 && (s.reputation ?? 0) >= 30, weight: 0.9 }),

  ev("xp_disciple_unrest", "弟子心生去意", "宗門",
    (s) => {
      const roster = rosterOf(s);
      const low = [...roster].sort((a, b) => a.loyalty - b.loyalty)[0];
      return low
        ? `弟子${low.name}（${low.root}・${low.trait}）近來心不在焉，忠誠只剩${low.loyalty}（${loyaltyLabel(low.loyalty)}），私下打聽散修的出路。再不管，他怕是要叛離了。`
        : "一名弟子心生去意。";
    },
    (s) => {
      const roster = rosterOf(s);
      const low = [...roster].sort((a, b) => a.loyalty - b.loyalty)[0];
      const talkP = low ? 0.4 + low.loyalty / 250 + s.attrs.xin / 350 : 0.5;
      const talkOk = chance(talkP);
      const adjust = (st: SaveState, loyalty: number) => {
        syncOwnDisciples(st);
        const d = (st.ownDisciples ?? []).find((x) => x.slot === low?.slot);
        if (d) d.loyalty = Math.max(0, Math.min(100, d.loyalty + loyalty));
      };
      return [
        ch("親自談心開導", talkOk
          ? `${low?.name ?? "弟子"}敞開心扉，說出委屈後安心留下，忠誠回升。`
          : `${low?.name ?? "弟子"}表面點頭，心結未解，忠誠反而更低了。`,
          talkOk
            ? (st) => { adjust(st, 12); demon(st, -2); }
            : (st) => { adjust(st, -8); demon(st, 2); },
          { hint: `成功率約 ${pct(talkP)}（忠誠/心性越高越好談）；輔導弟子也能養忠誠` }),
        ch("贈丹藥靈石安撫", `你贈他丹藥與靈石，${low?.name ?? "弟子"}受寵若驚，忠誠大增。`,
          (st) => { st.stones = Math.max(0, st.stones - 100); adjust(st, 16); },
          { hint: "耗靈石 100，穩妥安撫",
            disabledReason: s.stones < 100 ? "靈石不足 100" : undefined }),
        ch("放他下山", `${low?.name ?? "弟子"}拜別山門下山去了。好聚好散，門下少了一員。`,
          (st) => {
            syncOwnDisciples(st);
            st.ownDisciples = (st.ownDisciples ?? []).filter((d) => d.slot !== low?.slot);
            st.sectDisciples = Math.max(0, (st.sectDisciples ?? 0) - 1);
            rep(st, -2);
          },
          { hint: "弟子-1，聲望微降，不結仇" }),
      ];
    },
    { when: (s) => foundedOnly(s) && rosterOf(s).some((d) => d.loyalty < 55), weight: 1.4 }),

  ev("xp_disciple_breakthrough", "弟子突破在即", "宗門",
    (s) => {
      const roster = rosterOf(s);
      const ready = [...roster].sort((a, b) => b.progress - a.progress)[0];
      return ready
        ? `弟子${ready.name}（${ready.root}・${ready.trait}）修煉進度已滿，突破在即，眼巴巴等著你護法指點。`
        : "一名弟子突破在即。";
    },
    (s) => {
      const roster = rosterOf(s);
      const ready = [...roster].sort((a, b) => b.progress - a.progress)[0];
      const apt = ready ? discipleAptitude(ready.root) : 3;
      const guardP = 0.45 + apt * 0.05 + s.realmIdx * 0.03;
      const guardOk = chance(guardP);
      const soloP = 0.3 + apt * 0.05;
      const soloOk = chance(soloP);
      const grow = (st: SaveState, ok: boolean) => {
        syncOwnDisciples(st);
        const d = (st.ownDisciples ?? []).find((x) => x.slot === ready?.slot);
        if (!d) return;
        if (ok) {
          if (d.layer >= 9 && d.realmIdx < 9) { d.realmIdx += 1; d.layer = 1; }
          else d.layer = Math.min(9, d.layer + 1);
          d.progress = 0;
          d.loyalty = Math.min(100, d.loyalty + 6);
        } else {
          d.progress = Math.max(0, d.progress - 35);
          d.loyalty = Math.max(0, d.loyalty - 4);
        }
      };
      return [
        ch("親自護法指點", guardOk
          ? `${ready?.name ?? "弟子"}在你護法下順利突破，忠誠大增，宗門聲望也漲了。`
          : `${ready?.name ?? "弟子"}突破未成，進度倒退，垂頭喪氣。`,
          guardOk
            ? (st) => { grow(st, true); rep(st, 3); st.cultivation += scaleCult(st, 60); }
            : (st) => { grow(st, false); demon(st, 2); },
          { hint: `成功率約 ${pct(guardP)}（弟子資質/你的境界越高越穩）` }),
        ch("讓他自行突破", soloOk
          ? `${ready?.name ?? "弟子"}靠自己衝關成功，自信心大增。`
          : `${ready?.name ?? "弟子"}自行衝關失敗，進度倒退，還埋怨你沒護法。`,
          soloOk
            ? (st) => { grow(st, true); rep(st, 2); }
            : (st) => { grow(st, false); },
          { hint: `成功率約 ${pct(soloP)}（看弟子資質）` }),
        ch("賜丹藥助他衝關", guardOk
          ? `丹藥下肚，${ready?.name ?? "弟子"}順利突破，感激涕零。`
          : `丹藥也沒能幫他衝過去，進度倒退，丹藥白費了。`,
          guardOk
            ? (st) => { take(st, "pill_juqi", 1); grow(st, true); rep(st, 3); }
            : (st) => { take(st, "pill_juqi", 1); grow(st, false); },
          { hint: `耗聚氣丹×1，成功率約 ${pct(guardP)}`,
            disabledReason: (s.items.pill_juqi ?? 0) <= 0 ? "沒有聚氣丹" : undefined }),
      ];
    },
    { when: (s) => foundedOnly(s) && rosterOf(s).some((d) => d.progress >= 70 || d.mentored >= 3), weight: 1.1 }),
];

export const LIFE_EVENTS: LifeEvent[] = [...SPECIAL_EVENTS, ...GENERAL_EVENTS, ...EXPANSION_LIFE_EVENTS, ...FOUNDED_LIFE_EVENTS, ...LEGACY_MEMORY_EVENTS, ...DANGER_LIFE_EVENTS, ...NEGATIVE_LIFE_EVENTS, ...CAUSAL_LIFE_EVENTS, ...LEGACY_LIFE_EVENTS];
export const LIFE_EVENT_COUNT = LIFE_EVENTS.length;

export function resolveLifeEvent(e: LifeEvent, s: SaveState): ResolvedLifeEvent {
  return {
    id: e.id,
    title: e.title,
    category: e.category,
    text: typeof e.text === "function" ? e.text(s) : e.text,
    choices: e.choices(s),
    once: e.once,
    limited: e.category === XMAS_CAT,
  };
}

function weightedPick<T>(items: T[], weightOf: (item: T) => number): T | null {
  let total = 0;
  const weights = items.map((item) => {
    const w = Math.max(0.01, weightOf(item));
    total += w;
    return w;
  });
  if (total <= 0 || items.length === 0) return null;
  let roll = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i] ?? 0;
    if (roll <= 0) return items[i] ?? null;
  }
  return items[items.length - 1] ?? null;
}

export function pickLifeEvent(s: SaveState): ResolvedLifeEvent | null {
  const xmas = xmasEligibleEvents(s);
  if (xmas.length > 0 && Math.random() < 0.9) {
    return resolveLifeEvent(pick(xmas), s);
  }
  const recent = s.recentEvents ?? [];
  const pool = LIFE_EVENTS.filter((e) =>
    !e.ageAt &&
    (!e.once || !s.triggeredEvents.includes(e.id)) &&
    (!e.when || e.when(s)));
  const picked = weightedPick(pool, (e) => {
    const base = typeof e.weight === "function" ? e.weight(s) : e.weight ?? 1;
    const recentMul = recent.includes(e.id) ? 0.1 : 1;
    const luckMul = e.category.includes("機緣") || e.category.includes("奇遇")
      ? derived(s).luckMul
      : 1;
    return base * recentMul * luckMul;
  });
  return picked ? resolveLifeEvent(picked, s) : null;
}

export function ageEventFor(s: SaveState, prevAge: number): ResolvedLifeEvent | null {
  const e = LIFE_EVENTS.find((x) =>
    x.ageAt !== undefined &&
    prevAge < x.ageAt &&
    s.age >= x.ageAt &&
    !s.triggeredEvents.includes(x.id) &&
    (!x.when || x.when(s)));
  return e ? resolveLifeEvent(e, s) : null;
}

/**
 * Every age event crossed between prevAge and the current age, oldest
 * first — offline aging can cross several birthdays at once and none
 * of them may be skipped on return.
 */
export function ageEventsFor(s: SaveState, prevAge: number): ResolvedLifeEvent[] {
  return LIFE_EVENTS
    .filter((x) =>
      x.ageAt !== undefined &&
      prevAge < x.ageAt &&
      s.age >= x.ageAt &&
      !s.triggeredEvents.includes(x.id) &&
      (!x.when || x.when(s)))
    .sort((a, b) => (a.ageAt ?? 0) - (b.ageAt ?? 0))
    .map((e) => resolveLifeEvent(e, s));
}

// ---------------------------------------------------------------------------
// 歷練事件：抉擇、風險線索、屬性判定、宗門連動
// 悟性＝神識洞察、根骨＝身法體魄、氣運＝機緣、心性＝定力抗心魔
// ---------------------------------------------------------------------------

export interface ExploreBattleSpec {
  name: string;
  scale: number;
  dangerBonus?: number;
  bonusStones?: number;
  bonusItems?: Record<string, number>;
  /** 頂尖敵人：境界/弱點/固定掉落裝備。 */
  tier?: number;
  weakness?: string;
  top?: boolean;
  dropDefId?: string;
  atkMul?: number;
}

export interface ExploreResolvedChoice {
  label: string;
  hint?: string;
  disabledReason?: string;
  outcome: string;
  applyState: (s: SaveState) => void;
  bagItems: Record<string, number>;
  bagStones: number;
  bagEquip: EquipInstance[];
  battle?: ExploreBattleSpec;
  depthDelta: number;
  /** 改資質機緣：settled by the server (attemptAptitudeEvent), never
   *  by applyState — the outcome text comes back from the server. */
  aptitude?: { kind: string; target: "root" | "physique" | "pill" };
  /** 機緣秘籍： settled by the server (attemptFateManual). */
  fateManual?: boolean;
}

interface XOpts {
  hint?: string;
  disabledReason?: string;
  applyState?: (s: SaveState) => void;
  items?: Record<string, number>;
  stones?: number;
  equipDanger?: number;
  equipRealm?: number;
  equipRegionTier?: number;
  equipDefId?: string;
  battle?: ExploreBattleSpec;
  depthDelta?: number;
  aptitude?: { kind: string; target: "root" | "physique" | "pill" };
  fateManual?: boolean;
}

function xch(label: string, outcome: string, opts: XOpts = {}): ExploreResolvedChoice {
  return {
    label,
    hint: opts.hint,
    disabledReason: opts.disabledReason,
    outcome,
    applyState: opts.applyState ?? (() => {}),
    bagItems: opts.items ?? {},
    bagStones: opts.stones ?? 0,
    bagEquip: opts.equipDefId
      ? [equipFromDefId(opts.equipDefId)].filter((e): e is EquipInstance => !!e)
      : opts.equipDanger ? [randomDropEquip(opts.equipDanger, opts.equipRealm ?? 0, opts.equipRegionTier)] : [],
    battle: opts.battle,
    depthDelta: opts.depthDelta ?? 0,
    aptitude: opts.aptitude,
    fateManual: opts.fateManual,
  };
}

export interface ExploreEvent {
  id: string;
  title: string;
  category: string;
  locations?: string[];
  when?: (s: SaveState, loc: MapLocation, depth: number) => boolean;
  weight?: number | ((s: SaveState, loc: MapLocation, depth: number) => number);
  text: string | ((s: SaveState, loc: MapLocation, depth: number) => string);
  choices: (s: SaveState, loc: MapLocation, depth: number) => ExploreResolvedChoice[];
}

export interface ResolvedExploreEvent {
  id: string;
  title: string;
  category: string;
  text: string;
  choices: ExploreResolvedChoice[];
}

function xev(
  id: string,
  title: string,
  category: string,
  text: ExploreEvent["text"],
  choices: ExploreEvent["choices"],
  opts: Partial<Pick<ExploreEvent, "locations" | "when" | "weight">> = {},
): ExploreEvent {
  return { id, title, category, text, choices, ...opts };
}

const lootOf = (loc: MapLocation) => pick(loc.loot.length ? loc.loot : ["herb_lingcao"]);
const enemyOf = (loc: MapLocation) => pick(loc.enemies.length ? loc.enemies : ["妖獸"]);
// 歷練機緣靈石看區域不看境界：base 50 約等於該區一次尋石量級，
  // 境界遠高於區域時衰減（低階區刷不出高階收入）。
const xStones = (s: SaveState, loc: MapLocation, base: number) =>
  Math.max(1, Math.round(
    (base / 50) * regionStoneBase(loc.tier) * (0.9 + loc.danger * 0.05) *
    overLevelFactor(s.realmIdx, loc.tier) * rnd(0.85, 1.25),
  ));
const detourDepth = (s: SaveState) => (s.attrs.gen >= 60 ? 0 : 1);

export const EXPLORE_FLAVOR: string[] = [
  "山風拂面，靈氣如絲，你邊走邊吐納。",
  "遠處傳來不知名妖獸的長嘯，又漸漸遠去。",
  "你在一棵古松下歇腳，聽泉水叮咚，心境平和。",
  "雲霧漫過山徑，能見度只剩數丈，你放慢腳步。",
  "路邊野花盛開，蜂蝶飛舞，倒不像險地。",
  "你發現前人留下的刻痕，年代久遠，字跡已模糊。",
  "天色漸暗，你尋了處背風地調息片刻。",
  "一陣靈氣微風吹過，衣袂飄飄，修為隱隱增長。",
  "你聽見溪水聲，循聲洗了把臉，精神一振。",
  "枯葉被踩得沙沙作響，林間一片寂靜。",
];

export const EXPLORE_FLAVOR_BY_LOC: Record<string, string[]> = {
  qingming: ["青冥山脈雲霧繚繞，松濤陣陣。", "山徑邊靈草搖曳，藥香淡淡。", "遠山有劍光一閃而逝，不知是哪位同道。"],
  bibo: ["湖光瀲灩，水鳥驚飛，蘆葦蕩沙沙作響。", "水汽氤氳，靈氣帶著濕潤的清香。", "湖面泛起漣漪，水下有黑影游過。"],
  tianjing: ["帝都街市人聲鼎沸，修士與凡人摩肩接踵。", "坊市招牌林立，丹藥法器琳瑯滿目。", "巡邏修士御器掠過，京城秩序井然。"],
  wanshoulin: ["萬獸林古木參天，獸吼此起彼伏。", "林間藤蔓交錯，陽光只漏下斑駁光影。", "地面滿是獸足印，大小不一。"],
  yanhuo: ["熱浪撲面，地面龜裂，硫磺味刺鼻。", "遠處火山低鳴，熔岩如血脈流淌。", "熱風捲起火星，你以靈力護體前行。"],
  heifeng: ["黑風嶺陰風陣陣，枯枝如鬼爪。", "嶺上霧氣濃重，隱約有哭聲傳來。", "碎石遍地，每一步都小心翼翼。"],
  xueyu: ["雪域天山白茫茫一片，寒風如刀。", "雪地反射日光，刺得人睜不開眼。", "冰層下傳來悶響，不知凍著什麼。"],
  yunmeng: ["雲夢大澤雲霧繚繞，水天一色。", "澤中蘆葦無邊，偶有蛟影閃過。", "水汽帶著龍涎草的清香。"],
  youming: ["幽冥古戰場煞氣沖天，白骨半埋。", "幽火點點，似有亡魂徘徊。", "斷劍殘甲散落，訴說上古大戰。"],
  longyuan: ["龍淵海眼漩渦轟鳴，深不見底。", "海水倒灌，龍威若有若無。", "礁石上龍鱗閃光，令人心悸。"],
};

const GENERIC_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_beast_growl", "妖獸低吼", "危機抉擇",
    (s, _loc) => `前方林間傳來妖獸低吼，空氣中有淡淡血腥味，地上還有拖行痕跡。${s.attrs.wu >= 60 ? "神識掃過，你察覺不止一頭妖獸，似在圍獵什麼。" : "看不清林中情形，貿然前去可能撞上埋伏。"}`,
    (s, loc) => {
      const ambush = chance(0.42 - s.attrs.wu / 500);
      const loot = lootOf(loc);
      return [
        xch("前去察看", ambush ? "你剛踏入林間，妖獸便從側面撲來——是埋伏！只能迎戰。" : "原來是一頭受傷的妖獸守著靈草，你趁機採走靈草，妖獸虛弱地退開。", {
          battle: ambush ? { name: enemyOf(loc), scale: 1.15, bonusItems: { [loot]: 2 } } : undefined,
          items: ambush ? {} : { [loot]: 2, herb_lingcao: 2 },
          hint: "悟性（神識）高較能察覺埋伏",
        }),
        xch("繞道而行", s.attrs.gen >= 60 ? "你身法輕靈，繞開林間，毫髮無傷，也沒耽誤多少路程。" : "你繞了遠路避開妖獸，安全是安全，卻錯過了林中的收穫，還多走了不少路。", { depthDelta: detourDepth(s), hint: "根骨高繞道更快" }),
        xch("放出氣息震懾", s.realmIdx >= 1 ? "你放出境界威壓，林中妖獸嗚咽退去，留下一地狼藉與戰利品。" : "你境界太低，氣息反而激怒了妖獸，只能迎戰！", {
          battle: s.realmIdx >= 1 ? undefined : { name: enemyOf(loc), scale: 1.05 },
          items: s.realmIdx >= 1 ? { loot_pimao: 1, [loot]: 1 } : {},
        }),
      ];
    }),
  xev("x_blood_trail", "血跡小徑", "危機抉擇",
    "小徑上有新鮮血跡一路延伸進深處，血點間距越來越大，像是有人重傷奔逃。",
    (s, loc) => {
      const trap = chance(0.32 - s.attrs.wu / 600);
      return [
        xch("循血跡追去", trap ? "血跡盡頭是邪修的陷阱！對方獰笑著現身，只能迎戰。" : "你找到重傷的修士，替他包紮後，他交出地圖線索與靈石道謝。", {
          battle: trap ? { name: "設伏邪修", scale: 1.1, bonusStones: xStones(s, loc, 50) } : undefined,
          stones: trap ? 0 : xStones(s, loc, 40),
          applyState: trap ? undefined : (st) => { rep(st, 4); setCd(st, "intel-clue", 2 * 86400000); },
        }),
        xch("不追，繼續趕路", "你壓下好奇心繼續前行。江湖事，少管為妙。", { depthDelta: 0 }),
        xch("設下警戒，遠遠觀察", "你觀察半晌，確認無埋伏後才靠近，救下傷者，穩妥地得了謝禮。", { stones: xStones(s, loc, 25), applyState: (st) => rep(st, 3), depthDelta: 1 }),
      ];
    }),
  xev("x_rogue_camp", "散修營地", "人情世故",
    "前方有散修營地，篝火旁幾人正在分贓，看見你來，警惕地握住兵器。",
    (s, loc) => [
      xch("表明來意，交換情報", s.birthplace === "rogue" ? "同是散修，對方放下戒心，分享了附近的情報與收穫。" : "你表明無惡意，對方半信半疑，勉強交換了些消息。", { items: { [lootOf(loc)]: 1 }, applyState: (st) => setCd(st, "intel-clue", 86400000) }),
      xch("用丹藥換材料", "你以丹藥換到他們多餘的材料，各取所需。", { items: { mat_yaodan: 1, [lootOf(loc)]: 1 }, applyState: (st) => { take(st, "pill_juqi"); } }),
      xch("繞開營地", "你不想惹麻煩，繞道離開。", { depthDelta: detourDepth(s) }),
    ]),
  xev("x_cliff_herb", "懸崖靈草", "機緣抉擇",
    (_s, loc) => `懸崖峭壁上長著一株${loc.loot.includes("herb_xuelian") ? "雪蓮" : "靈草"}，靈氣逼人。崖壁濕滑，下方雲霧深不見底。`,
    (s, loc) => {
      const fall = chance(0.38 - s.attrs.gen / 350);
      const herb = loc.loot.find((id) => id.startsWith("herb_")) ?? "herb_zhuguo";
      return [
        xch("攀崖採摘", fall ? "你腳下一滑，險些墜崖，抓住藤蔓才穩住，靈草到手，人也受了傷。" : "你身手矯健，攀上峭壁採下靈草，平安返回。", { items: { [herb]: 2 }, applyState: fall ? (st) => hurt(st, 0.18) : undefined, hint: "根骨高攀崖更穩" }),
        xch("以靈力隔空攝取", s.attrs.wu >= 55 ? "你以神識引導靈力，穩穩攝來靈草，毫髮無傷。" : "靈力控制不精，靈草被震落崖下，白忙一場。", { items: s.attrs.wu >= 55 ? { [herb]: 1 } : {} }),
        xch("放棄，太危險", "你望崖興嘆，轉身離開。命比靈草重要。", {}),
      ];
    }),
  xev("x_injured_rogue", "受傷的散修", "人情世故",
    "一名散修靠在樹下，腿傷嚴重，見你走近，苦笑著求一枚療傷丹。",
    (_s, loc) => [
      xch("贈回春丹相助", "他服丹後傷勢好轉，感激地交出採到的材料與情報線索。", { items: { [lootOf(loc)]: 2 }, applyState: (st) => { take(st, "pill_huichun"); rep(st, 4); karma(st, -4); } }),
      xch("替他包紮，不給丹藥", "你簡單包紮後離開，他連聲道謝。", { applyState: (st) => { rep(st, 2); karma(st, -2); } }),
      xch("視而不見", "你快步離開，身後的嘆息聲讓你有些心虛。", { applyState: (st) => { demon(st, 2); rep(st, -2); } }),
    ]),
  xev("x_ancient_restriction", "古修禁制", "特別機緣",
    (s) => `一座古修洞府的禁制擋在面前，紋路閃爍。${s.attrs.wu >= 60 ? "你看出禁制弱點所在。" : "強破可能觸發機關，參悟則耗時。"}`,
    (s, loc) => {
      const weak = s.attrs.wu >= 60;
      const forced = chance(0.5);
      return [
        xch(weak ? "攻擊禁制弱點" : "強行破禁", weak ? "禁制應聲而碎，洞府寶物盡入囊中！" : forced ? "禁制破碎，機關擦身而過，你帶傷取走遺物。" : "禁制反震，你被氣浪掀傷，洞府封死。", {
          items: weak ? { loot_gudong: 1, pill_juqi: 2 } : forced ? { loot_gudong: 1 } : {},
          stones: weak ? xStones(s, loc, 60) : 0,
          applyState: weak ? undefined : (st) => hurt(st, forced ? 0.15 : 0.28),
        }),
        xch("慢慢參悟", "你參悟半日，只取走外室丹藥，悟性卻有提升。", { items: { pill_ningshen: 1, herb_zhuguo: 1 }, applyState: (st) => attr(st, "wu", 1), depthDelta: 1 }),
        xch("記下位置離開", "你記下洞府位置，日後再來。", { applyState: (st) => setCd(st, "intel-clue", 2 * 86400000) }),
      ];
    }),
  xev("x_beast_cub_den", "妖獸幼崽窩", "因果",
    "你發現一窩妖獸幼崽，母獸不在。幼崽嗚嗚叫著，窩邊有母獸收集的靈草與獸骨。",
    (_s, _loc) => [
      xch("取走靈草獸骨，不傷幼崽", "你取走窩邊材料，幼崽好奇地看著你，沒有攻擊。", { items: { herb_zhuguo: 2, mat_shougu: 2 } }),
      xch("獵殺幼崽取妖丹", "你出手獵殺，取得妖丹。母獸的哀嚎從遠處傳來，你心頭一緊，迅速離開。", { items: { mat_yaodan: 2, loot_pimao: 1 }, applyState: (st) => { karma(st, 7); flag(st, "flag:killed-beast-mother"); } }),
      xch("留下乾糧，悄悄離開", "你放下乾糧離開。這份善緣，或許日後有報。", { applyState: (st) => { take(st, "food_ganliang"); karma(st, -5); flag(st, "flag:spared-beast-mother"); } }),
    ]),
  xev("x_sect_distress", "求援信號", "宗門江湖",
    (s) => s.sectId ? "天邊升起你宗門的求援信號！同門有難，方向就在附近。" : "天邊升起某宗門的求援信號。出手相救是一份人情，也可能是陷阱。",
    (s, loc) => {
      const ambush = chance(0.28 - s.attrs.wu / 600);
      return [
        xch("趕去救援", ambush ? "是邪修設的局！對方圍了上來，只能迎戰。" : s.sectId ? "你救下同門，他感激不盡，回宗後替你請功。" : "你救下宗門弟子，對方鄭重道謝，長老聽聞後記你一份人情。", {
          battle: ambush ? { name: "設伏邪修", scale: 1.12, bonusStones: xStones(s, loc, 55) } : undefined,
          items: ambush ? {} : { pill_huichun: 1 },
          applyState: ambush ? undefined : (st) => { if (st.sectId) st.contribution += 50; else setCd(st, "sect-clue", 3 * 86400000); rep(st, 5); },
        }),
        xch("先探查再行動", "你確認情況後才出手，穩妥地救下傷者。", { applyState: (st) => { rep(st, 3); if (st.sectId) st.contribution += 25; else setCd(st, "sect-clue", 2 * 86400000); }, depthDelta: 1 }),
        xch("裝作沒看見", s.sectId ? "你轉身離開。回宗後此事被提起，貢獻被扣。" : "你轉身離開，多一事不如少一事。", { applyState: (st) => { if (st.sectId) st.contribution = Math.max(0, st.contribution - 35); demon(st, 2); } }),
      ];
    }),
  xev("x_meteor_shard", "隕星碎片", "特別機緣",
    "一顆流星剛墜落在前方，隕坑中靈氣翻湧，隕鐵與被催生的靈草閃著光。遠處已有修士趕來。",
    (s, _loc) => [
      xch("搶先衝進隕坑", s.attrs.gen >= 50 ? "你快人一步，隕鐵靈草盡入囊中，趕在旁人前離開。" : "你與趕來的修士撞個正著，雙方各取一半，和平收場。", { items: s.attrs.gen >= 50 ? { mat_xuantie: 3, herb_zhuguo: 2 } : { mat_xuantie: 1, herb_zhuguo: 1 } }),
      xch("等人群散去撿漏", "你耐心等待，在坑邊翻出被遺漏的靈礦與朱果。", { items: { loot_lingkuang: 2, herb_zhuguo: 1 }, depthDelta: 1 }),
      xch("不湊熱鬧", "你遠遠看了一眼，繼續趕路。", {}),
    ]),
  xev("x_spirit_vein_surge", "靈脈噴發", "特別機緣",
    "腳下靈脈忽然噴發，靈氣濃得化不開！在此修煉一日千里，但動靜會引來妖獸。",
    (s, loc) => {
      const greedySafe = chance(0.5);
      return [
        xch("見好就收，修煉片刻", "你抓緊吐納，修為大漲，趕在妖獸來前離去。", { applyState: (st) => { st.cultivation += scaleCult(st, 200); } }),
        xch("貪心久留", greedySafe ? "靈脈噴發許久，你修為暴漲，滿載而歸。" : "妖獸被靈氣引來，你被迫迎戰！", { applyState: greedySafe ? (st) => { st.cultivation += scaleCult(st, 400); } : (st) => { st.cultivation += scaleCult(st, 180); }, battle: greedySafe ? undefined : { name: enemyOf(loc), scale: 1.1 } }),
        xch("收集靈氣凝成的靈石", "你收集靈脈噴發凝成的靈石，收穫不小。", { stones: xStones(s, loc, 90) }),
      ];
    }),
  xev("x_hunter_trap", "獵戶陷阱", "危機抉擇",
    (s) => `草叢中隱約有金屬反光——是陷阱！${s.attrs.wu >= 55 ? "你看清了陷阱的布置，繞開不難，還能反過來利用。" : "你差點一腳踩進去，驚出一身冷汗。"}`,
    (s, _loc) => [
      xch("小心繞開", "你繞開陷阱，平安通過。", { depthDelta: detourDepth(s) }),
      xch("拆解陷阱，取走材料", s.attrs.wu >= 55 ? "你熟練拆解陷阱，取走玄鐵與獸骨，還發現陷阱旁藏著獵戶的補給。" : "你拆解時觸發機關，被夾傷了腿，只取走一點材料。", { items: s.attrs.wu >= 55 ? { mat_xuantie: 2, mat_shougu: 1, food_ganliang: 2 } : { mat_shougu: 1 }, applyState: s.attrs.wu >= 55 ? undefined : (st) => hurt(st, 0.15) }),
      xch("在陷阱旁守株待兔", "你埋伏半日，等來一頭妖獸自投羅網，輕鬆收穫。", { items: { mat_yaodan: 1, loot_pimao: 1 }, depthDelta: 1 }),
    ]),
  xev("x_caravan", "商隊遇襲", "人情世故",
    "一支商隊正被劫匪圍攻，護衛節節敗退，商隊首領高喊求救，許以重酬。",
    (s, loc) => [
      xch("出手相助，擊退劫匪", "你加入戰團，劫匪見勢不妙逃散。商隊重酬相謝，聲望小漲。", { stones: xStones(s, loc, 100), items: { [lootOf(loc)]: 1 }, applyState: (st) => { hurt(st, 0.12); rep(st, 5); } }),
      xch("趁亂取走貨物", "你趁亂順走一箱貨物，商隊與劫匪都沒注意。只是心裡有愧。", { items: { [lootOf(loc)]: 2, mat_yaodan: 1 }, applyState: (st) => { karma(st, 6); demon(st, 3); } }),
      xch("繞道離開", "你不想捲入紛爭，繞道離開。", { depthDelta: detourDepth(s) }),
    ]),
  xev("x_evil_altar", "邪修祭壇", "危機",
    "林間空地有一座邪修祭壇，血跡未乾，祭壇上供著一枚血色丹藥，煞氣逼人。",
    (s, loc) => [
      xch("毀掉祭壇", "你一掌拍碎祭壇，煞氣消散，業障減輕，還在廢墟中尋得靈石。", { stones: xStones(s, loc, 55), applyState: (st) => { karma(st, -8); rep(st, 4); } }),
      xch("取走血色丹藥", "你取走丹藥，煞氣侵體，心魔滋生。這丹藥藥力霸道，不知是福是禍。", { items: { pill_juqi: 2 }, applyState: (st) => { demon(st, 9); karma(st, 6); } }),
      xch("埋伏等待邪修回來", "你埋伏半日，邪修回來時被你偷襲得手，繳獲他的儲物袋。", { stones: xStones(s, loc, 85), items: { loot_gudong: 1 }, applyState: (st) => { hurt(st, 0.12); rep(st, 5); }, depthDelta: 1 }),
    ]),
  xev("x_chess_table", "石桌棋局", "奇遇",
    "溪邊石桌擺著殘局，一位老者獨坐，邀你對弈：贏了指點修行，輸了留下東西。",
    (s, _loc) => {
      const win = chance(0.35 + s.attrs.wu / 250);
      return [
        xch("坐下對弈", win ? "你棋高一著，老者撫鬚大笑，點撥你修行關竅。" : "老者棋藝精湛，你輸得心服，依約留下一枚聚氣丹（無丹則以靈石相抵）。", { applyState: win ? (st) => { st.cultivation += scaleCult(st, 170); attr(st, "wu", 1); } : (st) => { if (take(st, "pill_juqi") === 0) st.stones = Math.max(0, st.stones - scaleStones(st, 25)); } }),
        xch("請教棋理", "老者講了一段棋理與修行相通之處，你若有所悟。", { applyState: (st) => { st.cultivation += scaleCult(st, 80); } }),
        xch("婉拒趕路", "老者點頭，繼續獨自對弈。", {}),
      ];
    }),
  xev("x_traveling_seller", "行腳商人", "江湖",
    (s) => `一名行腳商人挑著擔子，兜售丹藥材料。${s.birthplace === "royal" ? "他認出你身分不凡，價格抬高了些。" : s.birthplace === "rogue" ? "同是江湖人，他給你實在價。" : "價格還算公道。"}`,
    (s, loc) => {
      const price = Math.round(3 * (xStones(s, loc, 45) * (s.birthplace === "royal" ? 1.35 : s.birthplace === "rogue" ? 0.8 : 1)));
      return [
        xch(`買丹藥材料（${price} 靈石）`, "你買下丹藥與材料，商人還附贈了附近的消息。", { items: { pill_huichun: 1, pill_juqi: 1, [lootOf(loc)]: 1 }, applyState: (st) => { st.stones -= price; setCd(st, "intel-clue", 86400000); }, disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
        xch("賣戰利品給他", "商人收下你的戰利品，價格不錯。", { stones: xStones(s, loc, 55), applyState: (st) => { take(st, "loot_pimao", 2); take(st, "mat_shougu", 2); } }),
        xch("只打聽消息", "商人走南闖北，消息靈通，你聽來不少傳聞。", { applyState: (st) => setCd(st, "intel-clue", 86400000) }),
      ];
    }),
  xev("x_past_life_ruin", "前世遺跡", "因果",
    (s) => `你來到一處遺跡，心頭忽然悸動——這地方你${(s.soul?.cycleLife ?? s.life) >= 2 ? "前世似乎來過" : "從未見過，卻莫名熟悉"}。斷壁上的刻痕，像是你自己的筆跡。`,
    (_s, loc) => [
      xch("循著記憶深入", "你憑著模糊記憶找到暗格，裡面是前人留下的材料與心得，修為大進。", { items: { loot_gudong: 1, [lootOf(loc)]: 1 }, applyState: (st) => { st.cultivation += scaleCult(st, 160); karma(st, -4); } }),
      xch("在遺跡中打坐感悟", "你盤坐感悟，因果流轉，心境通透，心魔大減。", { applyState: (st) => { demon(st, -10); st.cultivation += scaleCult(st, 110); } }),
      xch("離開，不沾因果", "你壓下悸動離開。有些因果，不碰為妙。", { applyState: (st) => demon(st, 2) }),
    ],
    { weight: (s) => 0.6 + s.life * 0.35 }),
  xev("x_elder_patrol", "宗門巡邏隊", "宗門江湖",
    (s) => s.sectId ? "你遇見自家宗門的巡邏隊，領隊長老見你歷練辛苦，點頭嘉許。" : "一隊宗門巡邏修士攔下你盤查，領隊長老目光如炬，打量你的靈根與修為。",
    (s, _loc) => [
      xch(s.sectId ? "向長老匯報歷練見聞" : "坦然應對，展示修為", s.sectId ? "長老聽完匯報，賞下貢獻與丹藥，勉勵你繼續努力。" : "長老對你的資質頗為欣賞，說下次收徒大典，你可來一試。", { items: { pill_juqi: 1 }, applyState: (st) => { if (st.sectId) st.contribution += 40; else setCd(st, "sect-clue", 4 * 86400000); rep(st, 3); } }),
      xch("請教附近情報", "巡邏隊分享了附近的險地與機緣情報，你受益匪淺。", { applyState: (st) => setCd(st, "intel-clue", 2 * 86400000) }),
      xch("低調告辭", "你拱手告辭，繼續歷練。", {}),
    ]),
  xev("x_ceremony_clue", "大典傳聞", "宗門江湖",
    "路邊茶棚裡，修士們議論著即將舉行的收徒大典，說今年各宗門都擴大招收。",
    (_s, _loc) => [
      xch("打聽大典詳情", "你打聽到大典時間與考核要點，心裡有了準備。", { applyState: (st) => setCd(st, "sect-clue", 3 * 86400000) }),
      xch("不感興趣，繼續趕路", "宗門之事與你無關，你繼續歷練。", {}),
    ],
    { when: (s) => !s.sectId }),
  xev("x_founding_opportunity", "散修投奔", "開宗立派",
    "幾名散修在歷練中遇險被你所救，感激之下表示願追隨你，若你開宗立派，他們願為門下弟子。",
    (_s, _loc) => [
      xch("勉勵他們，記下名字", "你記下他們的名字，開宗立派的種子在心底發芽，聲望也漲了。", { applyState: (st) => { rep(st, 6); setCd(st, "sect-clue", 3 * 86400000); } }),
      xch("指點他們修行", "你指點他們修行，他們感激離去，說願等你開宗那天。", { applyState: (st) => { rep(st, 4); st.cultivation += scaleCult(st, 70); } }),
    ],
    { when: (s) => s.realmIdx >= 2 && s.sectId !== "founded" }),
  xev("x_map_fragment", "殘破地圖", "江湖",
    "你在石縫中發現一張殘破地圖，標註著附近的險地與寶地，雖不完整，卻很有用。",
    (s, loc) => { const accurate = chance(0.55); return [
      xch("收好地圖，仔細研究", "你研究地圖，對附近地形了然於胸，情報打探便宜了，歷練也更安全。", { applyState: (st) => setCd(st, "intel-clue", 3 * 86400000) }),
      xch("按圖尋寶", accurate ? "你按圖找到一處藏寶點，材料靈石盡入囊中！" : "地圖標註有誤，你撲了個空，還驚動了妖獸，只能迎戰。", { items: accurate ? { [lootOf(loc)]: 2 } : {}, stones: accurate ? xStones(s, loc, 45) : 0, battle: accurate ? undefined : { name: enemyOf(loc), scale: 1.05 } }),
    ]; }),
  xev("x_spirit_spring", "靈泉", "機緣",
    "你發現一汪靈泉，泉水清澈，靈氣氤氳。泉邊有妖獸足跡，顯然常有妖獸來飲水。",
    (_s, _loc) => [
      xch("飲泉修煉", "靈泉入體，修為大漲，氣血也恢復不少。", { applyState: (st) => { st.cultivation += scaleCult(st, 170); heal(st, 0.35); } }),
      xch("裝滿水囊，帶回去", "你裝滿靈泉水，回去慢慢用，還採了泉邊靈草。", { items: { herb_lingcao: 3, pill_huichun: 1 } }),
      xch("在泉邊埋伏獵妖", "你埋伏半日，獵得來飲水的妖獸，妖丹到手。", { items: { mat_yaodan: 1, loot_pimao: 1 }, depthDelta: 1 }),
    ]),
  xev("x_poison_fog", "毒霧瀰漫", "危機",
    "前方毒霧瀰漫，草木枯黃。霧中有靈草的清香，顯然有寶物，但毒性不弱。",
    (s, loc) => [
      xch("屏息闖入採寶", s.attrs.gen >= 55 ? "你屏息闖入，採得靈草後迅速退出，只受輕微毒傷。" : "毒霧侵體，你頭暈目眩，勉強採到靈草，氣血大損。", { items: { herb_zhuguo: 2, [lootOf(loc)]: 1 }, applyState: (st) => hurt(st, s.attrs.gen >= 55 ? 0.08 : 0.24) }),
      xch("繞道而行", "你繞開毒霧，安全通過，錯過了霧中寶物。", { depthDelta: detourDepth(s) }),
      xch("以靈力驅散毒霧", s.attrs.wu >= 55 ? "你以靈力緩緩驅散毒霧，寶物盡收眼底，從容採摘。" : "毒霧太濃，靈力驅散不開，你只好放棄。", { items: s.attrs.wu >= 55 ? { herb_zhuguo: 2 } : {}, depthDelta: 1 }),
    ]),
  xev("x_beast_tide", "獸潮邊緣", "危機",
    "遠處獸潮滾滾而來，煙塵蔽日。你正處在獸潮邊緣，必須立刻決定。",
    (s, _loc) => [
      xch("登高避開獸潮", "你躍上高岩，看著獸潮從腳下奔過，驚險萬分，毫髮無傷。", { depthDelta: 1 }),
      xch("逆流獵取落單妖獸", "你在獸潮邊緣獵取落單妖獸，收穫頗豐，卻也受了傷。", { items: { mat_yaodan: 2, loot_pimao: 2 }, applyState: (st) => hurt(st, 0.2) }),
      xch("全力逃跑", s.attrs.gen >= 55 ? "你身法如風，甩開獸潮，平安脫身。" : "你逃得狼狽，被獸潮邊緣擦傷，總算脫身。", { applyState: s.attrs.gen >= 55 ? undefined : (st) => hurt(st, 0.16) }),
    ]),
  xev("x_trapped_chest", "機關寶箱", "機緣抉擇",
    (s) => `一隻寶箱半埋在土裡，箱蓋有細微的機關紋路。${s.attrs.wu >= 58 ? "你看出機關的觸發方式，有把握安全開啟。" : "貿然開啟可能觸發陷阱。"}`,
    (s, loc) => {
      const safe = s.attrs.wu >= 58;
      const triggered = chance(0.45);
      return [
        xch("小心開啟寶箱", safe ? "你避開機關，寶箱開啟，靈石材料盡入囊中！" : triggered ? "機關觸發，毒針射出！你閃避不及受了傷，寶箱裡只有少量材料。" : "你運氣不錯，寶箱順利開啟，收穫不小。", { stones: safe || !triggered ? xStones(s, loc, 75) : xStones(s, loc, 20), items: { [lootOf(loc)]: 1 }, applyState: !safe && triggered ? (st) => hurt(st, 0.2) : undefined, hint: "悟性高能看破機關" }),
        xch("遠程以靈力開啟", "你退到遠處以靈力掀開箱蓋，機關毒針射空，你從容取走寶物，只是少了些。", { stones: xStones(s, loc, 45), items: { [lootOf(loc)]: 1 } }),
        xch("不碰來路不明的寶箱", "你繞開寶箱。江湖險惡，貪心是大忌。", {}),
      ];
    }),
  xev("x_teleport_remnant", "傳送陣殘跡", "特別機緣",
    (s) => `一座傳送陣殘跡，陣紋殘缺。${s.explored.length >= 7 ? "你見多識廣，判斷對面多半是寶地。" : "對面是寶地還是絕地，難以判斷。"}`,
    (s, loc) => {
      const good = chance(0.45 + s.explored.length * 0.04 + s.attrs.wu / 400);
      return [
        xch("修復陣紋，啟動傳送", good ? "傳送陣光芒大作，你被送到靈氣充沛的寶地，滿載而歸！" : "對面是煞氣絕地，你九死一生逃回，受了重傷。", { items: good ? { [lootOf(loc)]: 2, loot_gudong: 1 } : { loot_lingkuang: 1 }, stones: good ? xStones(s, loc, 80) : 0, applyState: good ? (st) => { st.cultivation += scaleCult(st, 200); } : (st) => hurt(st, 0.32), hint: "探索地點越多風險越低" }),
        xch("參悟陣紋，不啟動", "你記錄陣紋，悟性提升，情報也便宜了。", { applyState: (st) => { attr(st, "wu", 1); setCd(st, "intel-clue", 86400000); } }),
        xch("毀掉陣眼", "你毀去陣眼，免得後人誤入，積了陰德。", { applyState: (st) => { karma(st, -4); rep(st, 2); } }),
      ];
    }),
  xev("x_sword_tomb", "劍塚", "奇遇",
    "萬劍插地，劍氣沖霄的劍塚。你的兵器微微震顫。",
    (s, loc) => {
      const claimed = chance(0.48 + s.attrs.gen / 400);
      return [
        xch("入塚尋劍", claimed ? "一柄古劍飛入你手，認你為主！" : "劍氣逼退了你，手臂劃傷，只悟到一點劍意。", { equipDanger: claimed ? loc.danger + 2 : undefined, equipRealm: s.realmIdx, equipRegionTier: loc.tier, applyState: claimed ? undefined : (st) => { hurt(st, 0.14); st.cultivation += scaleCult(st, 90); } }),
        xch("塚外參悟劍意", "你參悟劍意，修為大進。", { applyState: (st) => { st.cultivation += scaleCult(st, 170); } }),
      ];
    }),
  xev("x_herb_garden_guard", "守護妖獸的藥園", "機緣抉擇",
    "一片天然藥園，靈草遍地，卻有一頭妖獸守護，虎視眈眈。",
    (s, loc) => [
      xch("挑戰守護妖獸", "你與妖獸大戰，勝者得藥園！", { battle: { name: enemyOf(loc), scale: 1.18, bonusItems: { herb_zhuguo: 3, [lootOf(loc)]: 2 } } }),
      xch("引開妖獸，偷採靈草", s.attrs.wu >= 52 ? "你聲東擊西引開妖獸，偷採大半靈草，全身而退。" : "妖獸識破你的計謀，撲了過來，只能迎戰！", { items: s.attrs.wu >= 52 ? { herb_zhuguo: 2, herb_lingcao: 3 } : {}, battle: s.attrs.wu >= 52 ? undefined : { name: enemyOf(loc), scale: 1.1 } }),
      xch("放棄藥園", "妖獸不好惹，你轉身離開。", {}),
    ]),
  xev("x_wounded_beast", "受傷的靈獸", "因果",
    "一頭靈獸被捕獸夾夾住，哀鳴不止。牠的妖丹值不少靈石，放了牠則是一份善緣。",
    (_s, _loc) => [
      xch("放開捕獸夾，救牠", "靈獸脫困，蹭了蹭你的手，消失在林間。善緣結下，氣運似乎好了。", { applyState: (st) => { karma(st, -6); flag(st, "flag:spared-beast-mother"); attr(st, "yun", 1); } }),
      xch("獵殺取丹", "你取了妖丹與皮毛。靈獸的哀鳴讓你心裡有些堵。", { items: { mat_yaodan: 1, loot_pimao: 1 }, applyState: (st) => karma(st, 5) }),
      xch("不理會", "你走開了。弱肉強食，本是天道。", {}),
    ]),
  xev("x_rival_cultivator", "爭奪機緣的修士", "危機抉擇",
    "你與另一名修士同時發現一株珍稀靈草，雙方僵持，氣氛緊張。",
    (s, loc) => { const grabWin = chance(0.52 + s.attrs.gen / 400); return [
      xch("提議平分", "對方同意平分，雙方各得一半，還交換了情報，和氣收場。", { items: { herb_zhuguo: 1, [lootOf(loc)]: 1 }, applyState: (st) => setCd(st, "intel-clue", 86400000) }),
      xch("出手搶奪", grabWin ? "你技高一籌，搶得靈草，對方恨恨離去。" : "對方更勝一籌，你被擊退受傷，靈草被奪。", { items: grabWin ? { herb_zhuguo: 2 } : {}, applyState: (st) => { hurt(st, grabWin ? 0.08 : 0.2); karma(st, 4); } }),
      xch("退讓，結個善緣", "你主動退讓，對方感激地分你一些材料，結下善緣。", { items: { [lootOf(loc)]: 1 }, applyState: (st) => { rep(st, 3); karma(st, -3); } }),
    ]; }),
  xev("x_campfire_rumor", "篝火傳聞", "江湖",
    "一處廢棄營地的篝火還溫熱，地上散落著地圖碎片與未吃完的乾糧。",
    (_s, _loc) => [
      xch("收集地圖碎片研究", "碎片拼出附近地形，情報打探便宜了。", { items: { food_ganliang: 2 }, applyState: (st) => setCd(st, "intel-clue", 2 * 86400000) }),
      xch("在此休整調息", "你借篝火休整，氣血恢復，精神煥發。", { applyState: (st) => heal(st, 0.3) }),
      xch("警惕離開，怕有埋伏", "你迅速離開，不給埋伏者機會。", {}),
    ]),
  xev("x_heart_demon_mirage", "心魔幻象", "心魔",
    (s) => `霧氣中浮現你最渴望的景象：修為暴漲、萬人敬仰。${s.birthplace === "royal" ? "正是你放不下的權勢榮光。" : "美好得不真實。"}這是心魔幻象。`,
    (s, _loc) => [
      xch("識破幻象，斬斷貪念", s.attrs.xin >= 50 ? "你心如明鏡，幻象消散，心境通透，突破把握大增。" : "你苦苦掙扎才醒來，心性更堅韌了。", { applyState: (st) => { demon(st, -14); attr(st, "xin", 1); st.breakBuff = Math.max(st.breakBuff, 8); } }),
      xch("沉迷幻象", "幻象中修為暴漲，醒來修為確實漲了，心魔卻大增。", { applyState: (st) => { st.cultivation += scaleCult(st, 260); demon(st, 14); karma(st, 6); } }),
    ],
    { weight: (s) => 0.6 + s.heartDemon / 70 + (s.birthplace === "royal" ? 0.7 : 0) }),
  xev("x_lost_mortal", "迷路的凡人", "人情世故",
    "一名凡人樵夫在山中迷路，又餓又怕，見你如見救星。",
    (s, loc) => [
      xch("護送他出山", "你護送樵夫出山，他感激地送上山貨與一塊祖傳玉石，聲望小漲。", { items: { food_ganliang: 2 }, stones: xStones(s, loc, 18), applyState: (st) => { rep(st, 5); karma(st, -5); } }),
      xch("指明方向，給乾糧", "你指了路給了乾糧，樵夫千恩萬謝地走了。", { applyState: (st) => { take(st, "food_ganliang"); rep(st, 2); karma(st, -2); } }),
      xch("不理會", "你御器離去，樵夫的呼喊聲漸漸遠了。", { applyState: (st) => { demon(st, 2); karma(st, 3); } }),
    ]),
  xev("x_stone_vein", "靈石礦脈露頭", "特別機緣",
    "岩壁上露出靈石礦脈的一角，靈光閃爍。自己挖穩定，賣消息給商會則一次拿一大筆。",
    (s, loc) => { const robbed = chance(0.3); return [
      xch("自己開採", "你挖了半日，靈石入帳，細水長流。", { stones: xStones(s, loc, 130), depthDelta: 1 }),
      xch("賣消息給商會", !robbed ? "商會驗過礦脈，一大筆靈石到帳。" : "消息走漏，半路有人攔截，你帶傷突圍，只保住一半。", { stones: xStones(s, loc, robbed ? 120 : 240), applyState: (st) => { rep(st, 2); if (robbed) hurt(st, 0.18); } }),
      xch(s.sectId ? "上報宗門換貢獻" : "告知散修聯盟換人情", s.sectId ? "宗門記你大功，貢獻大漲。" : "散修聯盟記下人情，聲望大漲。", { applyState: (st) => { if (st.sectId) st.contribution += 120; rep(st, 7); setCd(st, "sect-clue", 2 * 86400000); } }),
    ]; }),
  xev("x_storm_shelter", "暴雨山洞", "危機抉擇",
    "暴雨傾盆，你躲進一處山洞。洞深處傳來滴水聲與微弱靈光，像是有什麼東西。",
    (_s, loc) => { const treasure = chance(0.55); return [
      xch("深入山洞探查", treasure ? "洞深處有前人留下的補給與材料，你滿載而歸。" : "洞中有妖獸棲息，你驚動了它，只能迎戰！", { items: treasure ? { [lootOf(loc)]: 2, food_ganliang: 2 } : {}, battle: treasure ? undefined : { name: enemyOf(loc), scale: 1.05 } }),
      xch("在洞口休整等雨停", "你休整調息，雨停時氣血恢復，精神煥發。", { applyState: (st) => heal(st, 0.3), depthDelta: 1 }),
      xch("冒雨趕路", "你冒雨前行，淋得透濕，倒也沒耽誤路程。", { applyState: (st) => hurt(st, 0.06) }),
    ]; }),
  xev("x_beast_den", "妖獸巢穴", "危機抉擇",
    (s, loc) => `前方是${enemyOf(loc)}的巢穴，腥氣撲面。巢穴中必有收藏，但妖獸也可能在家。${s.attrs.wu >= 58 ? "神識探去，巢穴中暫時無妖獸氣息。" : "看不清巢穴內情形。"}`,
    (s, loc) => {
      const empty = s.attrs.wu >= 58 || chance(0.45);
      return [
        xch("潛入巢穴搜刮", empty ? "巢穴空無一獸，你搜刮了妖獸的收藏，滿載而歸！" : "妖獸正在巢中，你與它撞個正著，只能迎戰！", { items: empty ? { mat_yaodan: 1, [lootOf(loc)]: 2 } : {}, stones: empty ? xStones(s, loc, 60) : 0, battle: empty ? undefined : { name: enemyOf(loc), scale: 1.15, bonusItems: { mat_yaodan: 1 } }, hint: "悟性高能探知巢穴虛實" }),
        xch("在巢外設伏", "你埋伏等妖獸歸來，偷襲得手，繳獲頗豐。", { items: { mat_yaodan: 1, loot_pimao: 1 }, applyState: (st) => hurt(st, 0.1), depthDelta: 1 }),
        xch("繞開巢穴", "你不想招惹妖獸，繞道離開。", { depthDelta: detourDepth(s) }),
      ];
    }),
  xev("x_auction_invite", "拍賣會請柬", "江湖",
    "一名信使送來拍賣會請柬，說今晚有稀有材料競標，也可寄賣戰利品。",
    (s, loc) => {
      const bid = 3 * xStones(s, loc, 150);
      const won = chance(0.58);
      return [
        xch(`參加競標（約 ${bid} 靈石）`, won ? "你拍下稀有材料，物有所值。" : "競標太激烈，你只拍下普通材料。", { items: won ? { mat_hanyu: 1 } : { mat_yaodan: 1 }, applyState: (st) => { st.stones -= bid; rep(st, 2); }, disabledReason: s.stones < bid ? `靈石不足（需 ${bid}）` : undefined }),
        xch("寄賣戰利品", "你的戰利品拍出好價，扣除手續費後到帳。", { stones: xStones(s, loc, 90), applyState: (st) => { take(st, "loot_pimao", 3); take(st, "mat_shougu", 2); } }),
        xch("不去，繼續歷練", "拍賣會再熱鬧，不如歷練實在。", {}),
      ];
    }),
  xev("x_secret_realm_gate", "秘境入口", "特別機緣",
    "一處小型秘境入口開啟，守門人售賣令牌。秘境內資源豐富，競爭也激烈。",
    (s, loc) => {
      const price = 3 * xStones(s, loc, 110);
      const rich = chance(0.55);
      return [
        xch(`買令牌進入（${price} 靈石）`, rich ? "秘境中靈草遍地，你搶先採得珍稀材料，還尋得裝備！" : "競爭激烈，你帶傷而出，只帶回普通材料。", { items: rich ? { [lootOf(loc)]: 2, herb_zhuguo: 2 } : { mat_yaodan: 1 }, equipDanger: rich ? loc.danger + 1 : undefined, equipRealm: s.realmIdx, equipRegionTier: loc.tier, applyState: (st) => { st.stones -= price; if (!rich) hurt(st, 0.18); st.cultivation += scaleCult(st, 130); }, disabledReason: s.stones < price ? `靈石不足（需 ${price}）` : undefined }),
        xch("在入口賣丹藥", "你不進秘境，在入口賣療傷丹藥，進出修士紛紛光顧。", { stones: xStones(s, loc, 70), applyState: (st) => { take(st, "pill_huichun", 2); rep(st, 2); } }),
        xch("不進，錯過便錯過", "你看著眾人湧入，轉身繼續歷練。", { applyState: (st) => demon(st, -2) }),
      ];
    }),
];

// 地區專屬事件：每地 4 個，文字與獎勵貼合當地生態
type RegionCfg = {
  loc: string; title: string; text: string; go: string;
  win: string; lose: string; items: Record<string, number>;
  safe: string; battle?: boolean;
  /** What the cautious choice actually picks up — only set when the
   *  safe text says so; the reward must match the narration. */
  safeItems?: Record<string, number>;
};
function regionEvent(cfg: RegionCfg): ExploreEvent {
  return xev(`x_${cfg.loc}_${cfg.title}`, cfg.title, "地區事件", cfg.text, (s, loc) => {
    const ok = chance(0.52 + s.attrs.gen / 500 + s.attrs.wu / 600);
    return [
      xch(cfg.go, ok ? cfg.win : cfg.lose, {
        items: ok ? cfg.items : {},
        stones: ok ? xStones(s, loc, 35) : 0,
        battle: !ok && cfg.battle ? { name: enemyOf(loc), scale: 1.12, bonusItems: cfg.items } : undefined,
        applyState: !ok && !cfg.battle ? (st) => hurt(st, 0.16) : undefined,
        hint: "根骨、悟性影響成敗",
      }),
      xch("謹慎繞開／見好就收", cfg.safe, { items: cfg.safeItems ?? {}, depthDelta: detourDepth(s) }),
      xch("駐足觀察，記錄地形", "你仔細記錄此地地形與生態，情報打探便宜了，修為也小漲。", {
        applyState: (st) => { setCd(st, "intel-clue", 86400000); st.cultivation += scaleCult(st, 60); },
        depthDelta: 1,
      }),
    ];
  }, { locations: [cfg.loc], weight: 1.35 });
}

const REGION_EXPLORE_EVENTS: ExploreEvent[] = [
  regionEvent({ loc: "qingming", title: "青冥狼群", text: "青冥狼群在前方山徑徘徊，狼王眼神銳利。山徑兩側有靈草，硬闖或繞路各有代價。", go: "硬闖山徑", win: "你擊退狼群，採走山徑靈草，滿載而歸。", lose: "狼群圍了上來，只能迎戰！", items: { herb_lingcao: 3, loot_pimao: 1 }, safe: "你繞山而行，避開狼群，只採到路邊靈草。", safeItems: { herb_lingcao: 1 }, battle: true }),
  regionEvent({ loc: "qingming", title: "山魈戲人", text: "一隻山魈在樹上學你走路，還朝你扔果子。牠身後樹洞裡閃著靈光。", go: "追山魈奪寶", win: "你追上山魈，牠丟下樹洞中的靈草與獸骨逃走。", lose: "山魈靈活異常，你追得氣喘吁吁，還被果子砸中。", items: { herb_zhuguo: 1, mat_shougu: 2 }, safe: "你不理山魈，繼續趕路，牠無趣地消失了。" }),
  regionEvent({ loc: "qingming", title: "採藥老人", text: "一位採藥老人在山腰採靈草，見你路過，笑著招呼，說這山裡哪裡有好藥他最清楚。", go: "請教採藥門道", win: "老人傾囊相授，你學會辨藥，採到不少靈草。", lose: "老人說的藥點已被採空，你白跑一趟。", items: { herb_lingcao: 4, herb_zhuguo: 1 }, safe: "你道謝後繼續趕路，老人哼著山歌遠去。" }),
  regionEvent({ loc: "qingming", title: "毒尾蠍窩", text: "石縫中傳來窸窣聲，是毒尾蠍的巢穴。蠍毒是煉丹材料，蠍尾更是寶貝。", go: "掏蠍窩", win: "你小心掏窩，取得獸骨與靈草，毫髮無傷。", lose: "毒蠍竄出蟄傷你，毒性蔓延，氣血受損。", items: { mat_shougu: 2, herb_lingcao: 2 }, safe: "你繞開石縫，不招惹毒蠍。" }),
  regionEvent({ loc: "bibo", title: "碧水蟒守珠", text: "湖心小島上，一條碧水蟒盤著一顆水靈珠，周圍水系靈草遍地。", go: "渡湖奪珠", win: "你引開巨蟒，奪得靈草與妖丹，全身而退。", lose: "巨蟒驚醒，掀起巨浪，你被迫迎戰！", items: { herb_zhuguo: 2, mat_yaodan: 1 }, safe: "你在湖邊採了些靈草，不招惹巨蟒。", safeItems: { herb_lingcao: 1 }, battle: true }),
  regionEvent({ loc: "bibo", title: "漁翁的警告", text: "老漁翁警告你：今日湖中有水魅出沒，歌聲惑人，千萬別循聲而去。", go: "循歌聲探查", win: "你守住心神，識破水魅幻術，取得它守護的靈草。", lose: "歌聲惑人，你差點走進深水，驚醒時氣血受損。", items: { herb_zhuguo: 2, herb_lingcao: 2 }, safe: "你聽從警告，繞湖而行，平安無事。" }),
  regionEvent({ loc: "bibo", title: "沼澤陷阱", text: "前方沼澤咕嘟冒泡，表面平靜，實則深不見底。沼澤中央有株朱果。", go: "踏水取果", win: "你輕功踏水，取走朱果，衣不沾泥。", lose: "你陷進沼澤，掙扎半日才脫身，狼狽不堪。", items: { herb_zhuguo: 2 }, safe: "你繞沼澤而行，錯過朱果，保住平安。" }),
  regionEvent({ loc: "bibo", title: "鐵甲龜曬背", text: "一隻鐵甲龜在礁石上曬背，龜殼上有天然紋路，旁邊散落著靈礦。", go: "取靈礦，驚動巨龜", win: "你悄悄取走靈礦，巨龜只是抬了抬眼皮。", lose: "巨龜受驚撞來，你被撞得氣血翻湧。", items: { loot_lingkuang: 2, mat_yaodan: 1 }, safe: "你遠遠看著巨龜，不打擾它。" }),
  regionEvent({ loc: "tianjing", title: "坊市撿漏攤", text: "帝都坊市角落，攤主兜售舊物，說是古修遺物。圍觀者將信將疑。", go: "買下舊物賭一把", win: "舊物中竟有靈礦與朱果，你賺了！", lose: "舊物全是贗品，靈石打了水漂。", items: { loot_lingkuang: 2, herb_zhuguo: 1 }, safe: "你只看不買，記下行情。" }),
  regionEvent({ loc: "tianjing", title: "黑衣刺客", text: "巷口黑影一閃，有人跟蹤你。帝都繁華之下，暗流湧動。", go: "反跟蹤刺客", win: "你反制刺客，繳獲他的靈石袋與情報。", lose: "刺客身手不凡，你帶傷擺脫追蹤。", items: { loot_lingkuang: 1 }, safe: "你混入人群，甩掉跟蹤者。" }),
  regionEvent({ loc: "tianjing", title: "江湖惡霸", text: "江湖惡霸在街市欺壓攤販，圍觀者敢怒不敢言。", go: "出手教訓惡霸", win: "你教訓惡霸，攤販感激，聲望小漲，還得了謝禮。", lose: "惡霸人多勢眾，你帶傷退走。", items: { herb_zhuguo: 1, loot_lingkuang: 1 }, safe: "你不想惹事，繞道離開。" }),
  regionEvent({ loc: "tianjing", title: "拍賣行預展", text: "拍賣行預展稀有材料，人潮湧動。預展品中有一件你心儀之物。", go: "參加預展競拍", win: "你拍下心儀材料，物有所值。", lose: "競價太高，你及時收手，只看了熱鬧。", items: { mat_yaodan: 1, herb_zhuguo: 1 }, safe: "你只看預展，記下行情。" }),
  regionEvent({ loc: "wanshoulin", title: "裂地熊領地", text: "裂地熊的領地標記遍地，熊掌印深達半尺。領地中央有火靈芝。", go: "潛入領地採芝", win: "你趁巨熊外出，採走火靈芝，全身而退。", lose: "巨熊歸來撞見你，怒吼著撲來，只能迎戰！", items: { herb_huolingzhi: 1, mat_shougu: 2 }, safe: "你繞開熊領地，不招惹它。", battle: true }),
  regionEvent({ loc: "wanshoulin", title: "人面蜘蛛網", text: "林間巨網攔路，網上黏著獵物殘骸與靈草。人面蜘蛛不知藏在哪裡。", go: "燒網取寶", win: "你燒掉蛛網，取得靈草與獸骨，蜘蛛逃之夭夭。", lose: "蜘蛛從天而降，你被蛛絲纏住，掙扎受傷。", items: { herb_huolingzhi: 1, mat_shougu: 1 }, safe: "你繞網而行，不驚動蜘蛛。" }),
  regionEvent({ loc: "wanshoulin", title: "疾風豹追獵", text: "疾風豹正在追獵，獵物朝你這邊跑來。豹子的速度快得只剩殘影。", go: "截胡獵物", win: "你截下獵物，豹子忌憚你的氣息，退開了。", lose: "豹子轉而攻擊你，只能迎戰！", items: { loot_pimao: 2, mat_yaodan: 1 }, safe: "你閃身避開，讓豹子追獵而去。", battle: true }),
  regionEvent({ loc: "wanshoulin", title: "獨角犀水源", text: "獨角犀守著林中水源，犀角閃著靈光。水源邊靈草茂盛。", go: "引開犀牛採草", win: "你引開犀牛，採走靈草，平安離開。", lose: "犀牛衝撞而來，你被撞傷，狼狽逃走。", items: { herb_huolingzhi: 1, herb_lingcao: 3 }, safe: "你等犀牛離開才去取水採草。", safeItems: { herb_lingcao: 1 } }),
  regionEvent({ loc: "yanhuo", title: "玄鐵礦脈", text: "荒原岩壁露出玄鐵礦脈，礦石在熱浪中閃光。沙漠巨蠍在附近徘徊。", go: "開採玄鐵", win: "你挖得玄鐵，趕在巨蠍來前離開。", lose: "巨蠍襲來，你被迫迎戰！", items: { mat_xuantie: 3, loot_lingkuang: 2 }, safe: "你只撿了表面的礦石碎片。", safeItems: { loot_lingkuang: 1 }, battle: true }),
  regionEvent({ loc: "yanhuo", title: "火靈芝群", text: "熔岩裂縫邊長著一叢火靈芝，熱浪逼人，炎火蜥守在一旁。", go: "冒險採芝", win: "你以靈力護體，採走火靈芝，炎火蜥追之不及。", lose: "熱浪與蜥蜴夾擊，你受傷退走，只採到一株。", items: { herb_huolingzhi: 2 }, safe: "你在遠處採了普通靈草，不靠近裂縫。", safeItems: { herb_lingcao: 1 } }),
  regionEvent({ loc: "yanhuo", title: "沙暴來襲", text: "天邊黃沙滾滾，沙暴即將來襲。沙暴獸的吼聲混在風中。", go: "迎著沙暴前進", win: "你頂著沙暴前進，在風眼中發現靈礦，收穫不小。", lose: "沙暴中你迷失方向，還被沙暴獸襲擊受傷。", items: { loot_lingkuang: 3, mat_xuantie: 1 }, safe: "你尋岩洞躲避沙暴，平安等風停。" }),
  regionEvent({ loc: "yanhuo", title: "火鴉群巢", text: "枯樹上火鴉群築巢，巢中閃著靈光，似有寶物。火鴉脾氣暴躁。", go: "掏火鴉巢", win: "你引開火鴉群，掏得巢中靈礦與獸骨。", lose: "火鴉群起攻之，你被啄傷燒傷，狼狽逃走。", items: { loot_lingkuang: 2, mat_shougu: 1 }, safe: "你繞開枯樹，不招惹火鴉。" }),
  regionEvent({ loc: "heifeng", title: "黑風寨哨卡", text: "黑風嶺要道有黑風寨哨卡，寨兵盤查過往修士，收取買路錢。", go: "硬闖哨卡", win: "你擊退寨兵，繳獲他們的靈石與材料。", lose: "寨主親自出手，你被迫迎戰！", items: { mat_yaodan: 1, loot_gudong: 1 }, safe: "你繞山間小路，避開哨卡。", battle: true }),
  regionEvent({ loc: "heifeng", title: "噬魂鴉群", text: "噬魂鴉群在嶺上盤旋，叫聲攝人心魄。鴉群之下有古修遺物。", go: "驅鴉取寶", win: "你守住心神驅散鴉群，取得古修遺物。", lose: "鴉叫擾亂心神，你頭痛欲裂，受傷退走。", items: { loot_gudong: 1, mat_hanyu: 1 }, safe: "你掩耳繞行，不與鴉群糾纏。" }),
  regionEvent({ loc: "heifeng", title: "血煞教祭壇", text: "嶺間有血煞教祭壇，血跡未乾，教徒剛離開。祭壇上供著寒玉。", go: "取寒玉毀祭壇", win: "你取走寒玉，毀掉祭壇，業障減輕。", lose: "教徒去而復返，你被圍攻，只能迎戰！", items: { mat_hanyu: 1, mat_yaodan: 1 }, safe: "你遠遠看了一眼，繞道離開。", battle: true }),
  regionEvent({ loc: "heifeng", title: "黑熊精洞府", text: "黑熊精的洞府口堆著白骨與寶物，洞內傳來鼾聲。", go: "潛入洞府搜刮", win: "你趁黑熊精酣睡，搜刮寶物，全身而退。", lose: "黑熊精驚醒，怒吼著撲來，只能迎戰！", items: { loot_gudong: 1, mat_yaodan: 2 }, safe: "你繞開洞府，不招惹黑熊精。", battle: true }),
  regionEvent({ loc: "xueyu", title: "雪蓮峭壁", text: "雪峰峭壁上雪蓮綻放，寒風如刀，冰狼在崖下徘徊。", go: "攀崖採蓮", win: "你攀上峭壁採下雪蓮，冰狼望崖興嘆。", lose: "寒風與冰狼夾擊，你受傷退走，只採到一株。", items: { herb_xuelian: 2 }, safe: "你在崖下採了普通靈草。", safeItems: { herb_lingcao: 1 } }),
  regionEvent({ loc: "xueyu", title: "寒冰巨猿", text: "寒冰巨猿守著一處寒玉礦，猿臂如柱，寒氣逼人。", go: "挑戰巨猿奪玉", win: "你擊退巨猿，取得寒玉與妖丹。", lose: "巨猿力大無窮，你被迫迎戰！", items: { mat_hanyu: 2, mat_yaodan: 1 }, safe: "你繞開巨猿領地。", battle: true }),
  regionEvent({ loc: "xueyu", title: "雪魅歌聲", text: "風雪中傳來女子歌聲，哀婉動人。雪魅以歌聲惑人，歌聲深處有雪蓮。", go: "循歌聲而去", win: "你守住心神，識破雪魅，取得雪蓮。", lose: "歌聲惑人，你迷失在風雪中，凍傷退走。", items: { herb_xuelian: 1, mat_hanyu: 1 }, safe: "你掩耳前行，不循歌聲。" }),
  regionEvent({ loc: "xueyu", title: "冰晶鳳羽", text: "雪地上有一根冰晶鳳羽，寒氣逼人，價值不菲。鳳羽旁有冰狼足跡。", go: "取鳳羽", win: "你取走鳳羽與寒玉，冰狼追之不及。", lose: "冰狼群襲來，你被迫迎戰！", items: { mat_hanyu: 2, herb_xuelian: 1 }, safe: "你只遠遠看了一眼，不敢取。", battle: true }),
  regionEvent({ loc: "yunmeng", title: "雲夢蛟影", text: "大澤深處蛟影閃過，龍涎草的清香隨風而來。蛟龍守護著這片水域。", go: "潛入採龍涎草", win: "你趁蛟龍遠去，採走龍涎草，全身而退。", lose: "蛟龍驚醒，掀起巨浪，你被迫迎戰！", items: { herb_longxian: 1, herb_zhuguo: 2 }, safe: "你在澤邊採了朱果，不深入。", safeItems: { herb_zhuguo: 1 }, battle: true }),
  regionEvent({ loc: "yunmeng", title: "霧隱蛇毒", text: "濃霧中霧隱蛇潛伏，毒液是煉丹材料，蛇膽更珍貴。霧中有龍涎草香。", go: "入霧獵蛇", win: "你獵得霧隱蛇，取得妖丹與朱果。", lose: "毒蛇咬傷你，毒性蔓延，氣血大損。", items: { mat_yaodan: 2, herb_zhuguo: 1 }, safe: "你繞開濃霧區。" }),
  regionEvent({ loc: "yunmeng", title: "澤國水君廟", text: "澤邊有座水君廟，香火鼎盛。廟祝說，水君庇佑一方，誠心祭拜可得福澤。", go: "入廟祭拜", win: "你誠心祭拜，廟祝贈你朱果與靈草，說水君賜福。", lose: "你心不誠，廟祝搖頭，只給了普通靈草。", items: { herb_zhuguo: 2, herb_lingcao: 2 }, safe: "你在廟外歇腳，不入廟。" }),
  regionEvent({ loc: "yunmeng", title: "千年龜背", text: "一隻千年龜浮出水面，龜背上長滿靈草，牠緩緩游動，不理世事。", go: "登龜背採草", win: "你輕手輕腳登上龜背，採走靈草，巨龜毫無反應。", lose: "巨龜受驚下沉，你落水受傷，狼狽爬出。", items: { herb_longxian: 1, herb_zhuguo: 2 }, safe: "你遠遠看著巨龜，不打擾它。" }),
  regionEvent({ loc: "youming", title: "亡魂將軍", text: "古戰場上，亡魂將軍的虛影持槍而立，煞氣沖天。他身後是古修遺物。", go: "挑戰亡魂將軍", win: "你擊散亡魂，取得古修遺物與寒玉。", lose: "亡魂將軍槍法如神，你被迫迎戰！", items: { loot_gudong: 2, mat_hanyu: 1 }, safe: "你繞開亡魂，不招惹他。", battle: true }),
  regionEvent({ loc: "youming", title: "血煞魔氣", text: "一團血煞魔氣在戰場上飄蕩，侵蝕心神。魔氣中心有妖丹。", go: "驅散魔氣取丹", win: "你以靈力驅散魔氣，取得妖丹，心境更堅。", lose: "魔氣侵體，心魔滋生，你受傷退走。", items: { mat_yaodan: 2, loot_gudong: 1 }, safe: "你繞開魔氣，不沾煞氣。" }),
  regionEvent({ loc: "youming", title: "古戰傀儡", text: "一具古戰傀儡半埋土中，核心還閃著光。喚醒它可能得到寶物，也可能被攻擊。", go: "喚醒傀儡", win: "傀儡認你為主，交出核心材料後沉睡。", lose: "傀儡暴走攻擊你，只能迎戰！", items: { loot_gudong: 1, mat_hanyu: 2 }, safe: "你不碰傀儡，繞道離開。", battle: true }),
  regionEvent({ loc: "youming", title: "幽冥鬼王殿", text: "戰場深處有座破敗殿宇，幽冥鬼王盤踞其中，殿內寶物無數。", go: "潛入殿宇搜刮", win: "你趁鬼王外出，搜刮寶物，全身而退。", lose: "鬼王歸來撞見你，陰風撲面，只能迎戰！", items: { loot_gudong: 2, mat_yaodan: 2 }, safe: "你在殿外撿了些遺物便離開。", safeItems: { loot_gudong: 1 }, battle: true }),
  regionEvent({ loc: "longyuan", title: "深海蛟龍", text: "龍淵海眼邊，深海蛟龍盤旋，龍鱗閃光。海眼深處有龍涎草。", go: "挑戰蛟龍", win: "你擊退蛟龍，取得龍鱗與龍涎草，威震海眼！", lose: "蛟龍怒吼，海浪滔天，你被迫迎戰！", items: { mat_longlin: 1, herb_longxian: 1 }, safe: "你在海眼邊緣撿了些遺物。", safeItems: { loot_gudong: 1 }, battle: true }),
  regionEvent({ loc: "longyuan", title: "龍淵守衛", text: "龍淵守衛攔住去路，說龍族禁地，擅入者死。但他的眼神在你的靈石袋上停留。", go: "賄賂守衛通行", win: "守衛收下靈石，睜一隻眼閉一隻眼，你深入海眼取得寶物。", lose: "守衛翻臉，揮戟攻來，只能迎戰！", items: { mat_longlin: 1, loot_gudong: 1 }, safe: "你退回海眼邊緣，不深入。", battle: true }),
  regionEvent({ loc: "longyuan", title: "海眼巨獸", text: "海眼漩渦中巨獸翻騰，吞吐靈氣。巨獸背上有龍涎草。", go: "登巨獸背採草", win: "你躍上巨獸背，採走龍涎草，在它翻身前離開。", lose: "巨獸翻身，你被甩入漩渦，受傷逃出。", items: { herb_longxian: 2 }, safe: "你在漩渦外採了普通靈草。", safeItems: { herb_lingcao: 1 } }),
  regionEvent({ loc: "longyuan", title: "真龍殘魂", text: "海眼深處，真龍殘魂盤旋，龍威浩蕩。殘魂似乎在等待有緣人。", go: "上前參拜殘魂", win: "殘魂認可你，賜下龍鱗與修行感悟，修為大進！", lose: "龍威壓得你喘不過氣，受傷退走，只悟到一點皮毛。", items: { mat_longlin: 1, loot_gudong: 1 }, safe: "你遠遠參拜，不敢靠近。" }),
];


/** 頂尖敵人遭遇：先警告（名稱/境界/戰力/弱點/掉落線索）再抉擇，
 *  繞道與引開都有代價但能保命，迎戰不敵可能身死道消。 */
export function topEncounterEvent(
  s: SaveState, loc: MapLocation, depth: number, topId?: string,
): ResolvedExploreEvent | null {
  const tops = topEnemiesFor(loc.id);
  if (tops.length === 0 || depth < 3) return null;
  const top = (topId ? tops.find((t) => t.id === topId) : undefined)
    ?? tops[Math.floor(Math.random() * tops.length)]!;
  const drop = EQUIP_DEF_BY_ID[top.dropDefId];
  const gap = top.tier - s.realmIdx;
  const deathChance = battleDefeatDeathChance({
    realmIdx: s.realmIdx, enemyTier: top.tier, top: true,
    hpFracBefore: 0.5, hasPill: (s.items.pill_huichun ?? 0) > 0,
    hasArtifact: !!s.equipped.artifact, fleeAttempts: 0,
  });
  const detourCost = Math.max(5, Math.round(regionStoneBase(loc.tier) * 0.4));
  const spec: ExploreBattleSpec = {
    name: top.name, scale: top.scale, tier: top.tier,
    weakness: top.weakness, top: true, dropDefId: top.dropDefId,
    dangerBonus: 2,
  };
  return {
    id: `top_${top.id}`,
    title: `頂尖敵人・${top.name}`,
    category: "兇險遭遇",
    text: `${top.warning}${top.name}約${REALMS[top.tier]?.name}期實力，弱點${top.weakness}系。${top.dropClue}${drop ? `（${drop.name}・${REALMS[drop.realmReq]?.name}期・${drop.grade}）` : ""}。${gap >= 2 ? "牠的境界遠高於你，迎戰九死一生。" : gap === 1 ? "牠的境界高你一階，迎戰兇險。" : "你與牠境界相近，但牠是此地霸主，不可輕敵。"}不敵時身死道消機率約 ${deathChance}%（依氣血與準備增減，伺服器判定）。`,
    choices: [
      xch("迎戰頂尖敵人", `你迎向${top.name}，大戰一觸即發！`, {
        hint: `約${REALMS[top.tier]?.name}期・弱點${top.weakness}系・戰勝必得${drop?.name ?? "裝備"}；不敵身死約 ${deathChance}%`,
        battle: spec,
      }),
      xch("先觀察弱點再迎戰", `你屏息觀察${top.name}的破綻，抓住時機出手。`, {
        hint: s.attrs.wu >= 55
          ? "悟性足夠：敵人攻擊降低約兩成"
          : "悟性不足，看不出破綻，反被察覺（敵人攻擊不降）",
        battle: { ...spec, atkMul: s.attrs.wu >= 55 ? 0.8 : 1.05 },
      }),
      xch("繞道避開", `你繞了遠路避開${top.name}，深入程度倒退，平安無事。`, {
        hint: "保命：深入 -3 層，不戰鬥",
        depthDelta: -3,
      }),
      xch(`丟下靈石引開（${detourCost} 靈石）`, `你丟下靈石引開${top.name}的注意，趁機溜走。`, {
        hint: s.stones >= detourCost ? `花費 ${detourCost} 靈石保命，深入不變` : `靈石不足 ${detourCost}`,
        disabledReason: s.stones >= detourCost ? undefined : `靈石不足（需 ${detourCost}）`,
        applyState: (st) => { st.stones = Math.max(0, st.stones - detourCost); },
      }),
    ],
  };
}


const DANGER_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_danger_treasure_vault", "古修遺藏", "兇險機緣",
    (s, loc) => `石壁後藏著古修遺藏，寶光透縫而出；但門前陣紋密布，隱有殺機。${s.attrs.wu >= 60 ? "神識掃過，你看見陣眼在門楣左角。" : "看不出陣法破綻，強闖恐怕觸發殺陣。"}遺藏深處似有一件${REALMS[Math.min(8, loc.tier + 1)]?.name}期裝備。`,
    (s, loc) => {
      const safe = s.attrs.wu >= 60;
      const forced = chance(0.45 + s.attrs.gen / 600);
      const defId = ["drop_hulu", "drop_hunyuan_umbrella", "drop_liekong_shuttle", "drop_zhenyue_seal", "drop_hundun_orb", "drop_jiuxiao_tower"][Math.min(5, loc.tier)]!;
      return [
        xch(safe ? "破陣眼入遺藏" : "強闖殺陣取寶",
          safe
            ? "陣眼碎裂，殺陣停轉。遺藏中的裝備與靈石盡歸你手！"
            : forced
              ? "殺陣劍光如雨，你拼著重傷衝入遺藏，搶下裝備遁走。"
              : "殺陣爆發，你被劍光逼退，重傷逃出，遺藏大門轟然封死。",
          {
            equipDefId: safe || forced ? defId : undefined,
            stones: safe ? xStones(s, loc, 120) : 0,
            applyState: safe ? undefined : forced
              ? (st) => { hurt(st, 0.35); setCd(st, "injury", 3 * 60000); }
              : (st) => { hurt(st, 0.55); demon(st, 6); setCd(st, "injury", 3 * 60000); },
            hint: safe ? "神識已看破陣眼" : "⚠ 殺陣不明：重傷機率高，選錯可能身死道消",
          }),
        xch("只取門外散落的靈石", "你撿走門外散落的靈石與材料，不碰殺陣，平安離開。", {
          stones: xStones(s, loc, 45), items: { [lootOf(loc)]: 1 },
        }),
        xch("記下位置，境界更高再來", "你掩去痕跡離開。遺藏不會跑，命只有一條。", {
          applyState: (st) => setCd(st, "intel-clue", 2 * 86400000), hint: "保命放棄",
        }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 4, weight: 0.6 }),
  xev("x_danger_beast_den", "獸王巢穴", "兇險機緣",
    (s, loc) => `前方是獸王巢穴，洞口堆滿白骨，洞內寶光與腥氣交雜。獸王此刻似乎不在，但隨時可能回來。${loc.tier > s.realmIdx ? "以你的境界，撞上獸王恐怕身死道消。" : "以你的境界，未必怕牠，但巢穴地形對牠有利。"}`,
    (s, loc) => {
      const returns = chance(0.5);
      return [
        xch("潛入巢穴搜刮",
          returns
            ? "你剛搜刮到一半，洞口一暗——獸王回來了！只能迎戰！"
            : "獸王未歸，你搜刮了巢穴中的靈石、妖丹與材料，滿載而歸。",
          {
            battle: returns ? { name: `${enemyOf(loc)}王`, scale: 1.6, tier: loc.tier + 1, top: true, dangerBonus: 2 } : undefined,
            items: returns ? {} : { mat_yaodan: 2, [lootOf(loc)]: 2 },
            stones: returns ? 0 : xStones(s, loc, 90),
            hint: "獸王可能返回：迎戰不敵可能身死道消",
          }),
        xch("在洞口設伏等獸王", "你埋伏在洞口，獸王歸來時先手偷襲，佔了先機。", {
          battle: { name: `${enemyOf(loc)}王`, scale: 1.35, tier: loc.tier + 1, top: true, dangerBonus: 2, atkMul: 0.85 },
          hint: "先手優勢：敵人攻擊降低",
        }),
        xch("繞開巢穴", "你屏息繞開這片白骨之地，平安通過。", { depthDelta: -2, hint: "保命：深入 -2 層" }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 5, weight: 0.55 }),
  xev("x_danger_teleport", "上古傳送陣", "兇險機緣",
    "一座上古傳送陣半埋在土中，陣紋仍有微光。另一端不知通往何處——可能是秘境寶地，也可能是絕地死域。",
    (s, loc) => {
      const good = chance(0.45 + s.attrs.yun / 400);
      return [
        xch("踏入傳送陣",
          good
            ? "光芒一閃，你被傳到一處靈氣充沛的秘境角落，採得靈草靈石後，傳送陣又把你送了回來。"
            : "傳送陣失控！空間亂流撕扯你的護體靈力，你被甩回原地，重傷嘔血。",
          {
            items: good ? { [lootOf(loc)]: 2, herb_zhuguo: 1 } : {},
            stones: good ? xStones(s, loc, 80) : 0,
            applyState: good ? (st) => { st.cultivation += scaleCult(st, 80); } : (st) => { hurt(st, 0.45); setCd(st, "injury", 3 * 60000); },
            hint: "氣運影響落點；失控重傷",
          }),
        xch("研究陣紋，拆取陣石", "你小心拆下幾塊陣石材料，傳送陣徹底熄滅。收穫穩定，毫無風險。", {
          items: { loot_lingkuang: 2, mat_xuantie: 1 },
        }),
        xch("不碰傳送陣", "未知之地太兇險，你繞道離開。", { depthDelta: -1, hint: "保命放棄" }),
      ];
    },
    { weight: 0.5 }),
  xev("x_danger_ambush", "邪修埋伏", "兇險機緣",
    (s) => `林間忽然安靜得可怕。${s.attrs.wu >= 58 ? "神識預警：前方三處有邪修埋伏，氣息約與你相近，左側是包圍圈的缺口。" : "你隱隱覺得不對，卻看不出埋伏在哪。"}`,
    (s, loc) => {
      const spotted = s.attrs.wu >= 58;
      return [
        xch(spotted ? "從左側缺口突圍" : "硬闖過去",
          spotted
            ? "你從缺口疾掠而出，邪修們撲了個空，還被你順手奪了儲物袋。"
            : "邪修從三面殺出！包圍之下只能死戰。",
          {
            battle: spotted ? undefined : { name: "埋伏邪修首領", scale: 1.35, dangerBonus: 1, bonusStones: xStones(s, loc, 70) },
            stones: spotted ? xStones(s, loc, 60) : 0,
            items: spotted ? { mat_yaodan: 1 } : {},
            hint: spotted ? "神識已看破包圍圈" : "⚠ 埋伏不明：死戰不敵可能身死道消",
          }),
        xch("丟下部分靈石買路", "你丟下靈石，邪修們分贓爭吵，你趁機溜走。破財消災。", {
          applyState: (st) => { st.stones = Math.max(0, st.stones - Math.round(xStones(s, loc, 60))); },
          hint: "花靈石保命",
        }),
        xch("原路退回", "你緩緩退回來路，深入倒退，但平安無事。", { depthDelta: -3, hint: "保命：深入 -3 層" }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 4, weight: 0.55 }),
];

// 改資質機緣：rare, deep/dangerous-ground opportunities that can truly
// change root/physique (server-settled). Every attempt choice spells
// out current → next, success/death chance, remaining successes and
// the cap before the player commits; the safe choice always exists.
function aptitudeChoice(
  s: SaveState, loc: MapLocation, depth: number,
  kind: string, target: "root" | "physique", label: string,
): ExploreResolvedChoice {
  const bonus = aptitudeEventBonus(kind, depth, loc.danger);
  const o = aptitudePreview(s, target, "event", bonus);
  const targetName = target === "root" ? "靈根" : "體質";
  if (!o.eligible) {
    return xch(`${label}（${o.currentName}）`, o.reason, {
      hint: o.reason,
      disabledReason: o.reason,
    });
  }
  return xch(
    `${label}：${o.currentName} → ${o.nextName}`,
    "機緣結算中……",
    {
      aptitude: { kind, target },
      hint: `成功率 ${o.successChance.toFixed(1)}%・身死 ${o.deathChance.toFixed(1)}%・失敗氣血-${o.failHpLossPct}%上限、心魔+${o.failHeartDemon}・本世${targetName}機緣還可成功 ${o.remaining} 次・機緣最高${o.capName}`,
    },
  );
}
const aptitudeEligible = (s: SaveState, loc: MapLocation, depth: number, kind: string) => {
  const bonus = aptitudeEventBonus(kind, depth, loc.danger);
  return aptitudePreview(s, "root", "event", bonus).eligible ||
    aptitudePreview(s, "physique", "event", bonus).eligible;
};

const APTITUDE_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_apt_spirit_spring", "洗髓靈泉", "改資質機緣",
    (s, loc) => `深入${loc.name}，你發現一汪洗髓靈泉：泉水泛著玉色靈光，泉底沉著洗髓靈髓，藥香直透經脈。傳說浸泡此泉能洗去靈根雜質、喚醒沉睡體質——但泉力霸道，失敗者經脈逆亂、重傷嘔血。你目前${s.root.name}・${s.physique.name}。`,
    (s, loc, depth) => [
      aptitudeChoice(s, loc, depth, "spirit_spring", "root", "引泉洗髓，洗去靈根雜質"),
      aptitudeChoice(s, loc, depth, "spirit_spring", "physique", "借泉淬體，喚醒體質"),
      xch("只取泉邊靈草，不入泉", "你採走泉邊被靈氣滋養的靈草，泉力雖好，命更重要。", {
        items: { herb_zhuguo: 2, [lootOf(loc)]: 1 },
        hint: "保命收穫，不改資質",
      }),
      xch("繞道離開", "你記下泉眼位置，繞道離開。洗髓機緣可遇不可求，下次未必還在。", {
        depthDelta: -1, hint: "保命放棄，深入 -1 層",
      }),
    ],
    {
      locations: ["bibo", "yunmeng", "xueyu", "qingming"],
      when: (s, loc, depth) => depth >= 5 && aptitudeEligible(s, loc, depth, "spirit_spring"),
      weight: 0.32,
    }),
  xev("x_apt_thunder", "天雷淬體", "改資質機緣",
    (s, loc) => `${loc.name}上空雷雲翻滾，一道天雷劈在前方焦岩上，雷光久久不散——這是傳說中的淬體天雷。引雷入體可重塑體質、洗去靈根雜質；接不住，便是經脈焦裂、身死道消。你目前${s.root.name}・${s.physique.name}，氣血${s.hp < derived(s).maxHp * 0.5 ? "已不足一半，此刻引雷格外兇險" : "尚算充盈"}。`,
    (s, loc, depth) => [
      aptitudeChoice(s, loc, depth, "thunder_temper", "physique", "引天雷淬體，重塑肉身"),
      aptitudeChoice(s, loc, depth, "thunder_temper", "root", "借雷光洗根，劈去雜質"),
      xch("避雷取雷擊木", "你等雷勢稍歇，取走被天雷劈中的焦木與礦石，平安離開。", {
        items: { mat_xuantie: 2, loot_lingkuang: 1 },
        hint: "保命收穫，不改資質",
      }),
      xch("遠離雷雲", "雷聲在身後滾滾，你頭也不回地離開。", {
        depthDelta: -2, hint: "保命放棄，深入 -2 層",
      }),
    ],
    {
      locations: ["heifeng", "xueyu", "youming", "longyuan", "yanhuo"],
      when: (s, loc, depth) => depth >= 7 && aptitudeEligible(s, loc, depth, "thunder_temper"),
      weight: 0.3,
    }),
  xev("x_apt_dragon_blood", "龍血洗禮", "改資質機緣",
    (s, loc) => `${loc.name}深處，一頭蛟龍剛蛻下龍皮，石窟中積著一池溫熱龍血，血氣沖天。龍血洗禮能喚醒血脈體質、洗去靈根雜質；但龍血狂暴，凡人之軀未必承受得住。你目前${s.root.name}・${s.physique.name}。`,
    (s, loc, depth) => [
      aptitudeChoice(s, loc, depth, "dragon_blood", "physique", "入池接受龍血洗禮"),
      aptitudeChoice(s, loc, depth, "dragon_blood", "root", "煉化龍血，洗去靈根雜質"),
      xch("只取龍鱗與龍涎草", "你屏息取走池邊龍鱗與靈草，不碰龍血，悄然退走。", {
        items: { mat_longlin: 1, herb_longxian: 1 },
        hint: "珍稀材料，保命收穫，不改資質",
      }),
      xch("退走，不沾龍血", "龍威若有若無，你退回來路。有些機緣，命格不夠便接不住。", {
        depthDelta: -2, hint: "保命放棄，深入 -2 層",
      }),
    ],
    {
      locations: ["yunmeng", "longyuan"],
      when: (s, loc, depth) => depth >= 8 && aptitudeEligible(s, loc, depth, "dragon_blood"),
      weight: 0.3,
    }),
  xev("x_apt_ancient_legacy", "古修洗髓傳承", "改資質機緣",
    (s, loc) => `${loc.name}深處的石室中，一具古修遺蛻盤坐如生，身前玉簡寫著洗髓傳承的法門，旁邊玉匣中似有一枚丹藥。接受傳承可改靈根或體質，但古修的洗髓法霸道，失敗經脈逆亂；也可以只取玉匣中的洗髓丹，日後再服。你目前${s.root.name}・${s.physique.name}。`,
    (s, loc, depth) => [
      aptitudeChoice(s, loc, depth, "ancient_legacy", "root", "接受傳承，洗去靈根雜質"),
      aptitudeChoice(s, loc, depth, "ancient_legacy", "physique", "接受傳承，重塑體質"),
      xch("只取玉匣中的洗髓丹", "機緣結算中……", {
        aptitude: { kind: "ancient_legacy", target: "pill" },
        hint: "得洗髓丹×1 入背包，日後服用（成功率與上限在背包攤開）；傳承靈機隨之消散",
      }),
      xch("拜謝古修，轉身離開", "你向遺蛻行了一禮，轉身離開石室。傳承雖好，命是自己的。", {
        depthDelta: -1, hint: "保命放棄，深入 -1 層",
      }),
    ],
    {
      locations: ["heifeng", "youming", "longyuan", "xueyu"],
      when: (_s, _loc, depth) => depth >= 6,
      weight: 0.3,
    }),
];


// 改資質機緣 is NOT in the client pool: the server rolls encounter
// rarity (rollAptitudeOpportunity) and issues a single-use token;
// only then does the client present the matching event below.
const EXPANSION_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_xp_beast_den", "妖獸巢穴", "歷練抉擇",
    (_s, loc) => `${loc.name}深處傳來腥風，一處妖獸巢穴藏在岩縫後，洞口散落著獸骨與靈礦。巢中妖獸似乎不在，但隨時可能回來。`,
    (s, loc) => {
      const ambush = chance(0.45);
      return [
        xch("進洞搜刮", ambush ? "你剛摸到靈礦，巢主回來了！" : "巢中空無一獸，你搜刮一空，滿載而歸。", {
          items: { loot_lingkuang: 2, mat_shougu: 2 },
          battle: ambush ? { name: enemyOf(loc), scale: 1.15, bonusItems: { mat_yaodan: 1 } } : undefined,
          hint: "得靈礦、獸骨；約四成半機率巢主回巢開戰",
        }),
        xch("洞口設陷阱守候", "你設下陷阱守了一夜，獵到回巢的妖獸，材料與靈石都有了。", {
          items: { mat_yaodan: 1, loot_pimao: 1 }, stones: xStones(s, loc, 45), depthDelta: -1,
          hint: "得妖丹、皮毛、靈石，深入-1層",
        }),
        xch("繞道而行", "巢穴雖富，命更重要。你繞開腥風，繼續深入。", { hint: "平安無事" }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 3, weight: 0.8 }),
  xev("x_xp_spirit_spring", "靈泉分支", "機緣",
    (_s, loc) => `${loc.name}的石縫中滲出一汪靈泉，泉水泛著玉色，喝一口便覺經脈舒暢。泉眼不大，靈氣卻精純。`,
    (_s, loc) => {
      const guard = chance(0.35);
      return [
      xch("飲泉療傷調息", "靈泉入腹，傷勢與疲憊一掃而空。", {
        applyState: (st) => heal(st, 0.45), hint: "氣血靈力大幅恢復",
      }),
      xch("裝瓶帶走", "你裝了滿滿一瓶靈泉水，回去煉丹或出售都是好東西。", {
        items: { herb_zhuguo: 1, herb_lingcao: 2 }, hint: "得朱果、靈草入包",
      }),
      xch("守泉打坐修煉", guard ? "你正打坐，守泉妖獸撲來！" : "你在泉邊打坐，靈氣灌體，修為精進。", {
        applyState: (st) => { st.cultivation += scaleCult(st, 140); },
        battle: guard ? { name: enemyOf(loc), scale: 1.1 } : undefined,
        hint: "修為大漲；約三成半機率守泉妖獸來襲",
      }),
      ];
    },
    { weight: 0.7 }),
  xev("x_xp_ancient_chess", "古修棋局", "機緣",
    (_s, loc) => `${loc.name}的石亭中，一盤殘棋靜置千年，棋子竟是靈玉所雕。棋局中似藏著一套功法運轉的道理。`,
    (s, loc) => {
      const smart = s.attrs.wu >= 55;
      return [
        xch("坐下對弈參悟", smart ? "你落子如飛，棋局豁然開朗，功法道理盡入心中，悟性大進。" : "棋局玄奧，你參悟半日只得皮毛，頭痛欲裂。",
          { applyState: (st) => { st.cultivation += scaleCult(st, smart ? 200 : 60); if (smart) attr(st, "wu", 1); else demon(st, 3); },
            hint: smart ? "悟性足夠，修為大漲、悟性+1" : "悟性不足，修為小漲、心魔+3" }),
        xch("掀棋盤取靈玉棋子", "你把靈玉棋子一掃而空，亭中禁制嗡鳴，心魔悄然滋生。", {
          items: { loot_lingkuang: 3 }, stones: xStones(s, loc, 60),
          applyState: (st) => { demon(st, 4); karma(st, 3); },
          hint: "得靈礦與靈石，心魔+4、業障+3",
        }),
        xch("行禮離開", "古人棋局，不敢褻瀆。你行禮離開，心境反而更穩。", {
          applyState: (st) => { demon(st, -3); }, hint: "心魔-3",
        }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 4, weight: 0.65 }),
  xev("x_xp_wounded_rogue", "受傷散修", "人情世故",
    (_s, loc) => `${loc.name}的樹下，一名散修捂著傷口，見你來了，警惕地握緊法器。他懷裡鼓鼓的，像是剛得了什麼寶貝。`,
    (s, loc) => [
      xch("出手救治", "你為他止血療傷。他感激涕零，分你一半收穫，還告訴你一處險地消息。", {
        items: { [lootOf(loc)]: 2 }, stones: xStones(s, loc, 40),
        applyState: (st) => { rep(st, 3); flag(st, "xp_saved_rogue"); },
        hint: "得材料靈石，聲望+3，結下善緣",
      }),
      xch("趁人之危，奪寶而去", "你奪了他的包裹揚長而去。身後傳來咒罵聲，業障纏身。", {
        items: { loot_gudong: 1 }, stones: xStones(s, loc, 70),
        applyState: (st) => { karma(st, 8); demon(st, 5); },
        hint: "得古修遺物與靈石，業障+8、心魔+5",
      }),
      xch("裝作沒看見", "江湖險惡，你目不斜視地走過。走遠了，心裡卻有點不是滋味。", {
        applyState: (st) => { demon(st, 2); }, hint: "心魔+2",
      }),
    ],
    { weight: 0.75 }),
  xev("x_xp_ore_vein", "靈礦脈", "歷練抉擇",
    (_s, loc) => `${loc.name}的岩壁上，靈礦脈如星河般閃爍，儲量不小。開採需要時間與力氣，動靜還可能引來妖獸。`,
    (s, loc) => {
      const ambush = chance(0.4);
      return [
      xch("全力開採", ambush ? "礦鎬聲引來了妖獸！" : "你採得滿滿一袋靈礦，累得手臂發麻。", {
        items: { loot_lingkuang: 3, mat_xuantie: 1 }, stones: xStones(s, loc, 60),
        applyState: (st) => hurt(st, 0.08),
        battle: ambush ? { name: enemyOf(loc), scale: 1.05 } : undefined,
        hint: "得靈礦玄鐵靈石，耗氣血；四成機率引來妖獸",
      }),
      xch(s.sectId ? "標記位置，回報宗門" : "標記位置，賣給坊市", s.sectId ? "你標記礦脈回報宗門，貢獻與獎賞都有了。" : "你把礦脈位置賣給坊市商人，換了一筆靈石。", {
        stones: xStones(s, loc, 55),
        applyState: (st) => { if (st.sectId) st.contribution += 25; else rep(st, 2); },
        hint: s.sectId ? "貢獻+25、靈石" : "靈石、聲望+2",
      }),
      xch("淺挖幾塊就走", "你撬下幾塊露頭的靈礦，見好就收。", {
        items: { loot_lingkuang: 1 }, hint: "得靈礦碎片，平安",
      }),
      ];
    },
    { when: (_s, _loc, depth) => depth >= 2, weight: 0.8 }),
  xev("x_xp_mist_array", "迷霧幻陣", "險地",
    (_s, loc) => `${loc.name}的霧氣忽然濃得化不開，耳邊傳來故人的聲音——這是天然幻陣，專迷修士心神。`,
    (s) => {
      const steady = s.attrs.xin >= 55;
      return [
        xch("守心破陣", steady ? "你心如止水，幻象不攻自破，陣眼處還留著前人遺物。" : "幻象層層疊疊，你咬破舌尖才勉強走出，心神大損。",
          { items: steady ? { loot_gudong: 1 } : {}, depthDelta: 1,
            applyState: (st) => { if (steady) { st.cultivation += scaleCult(st, 100); } else { demon(st, 7); hurt(st, 0.12); } },
            hint: steady ? "心性足夠，得古修遺物、修為，深入+1" : "心性不足，心魔+7、受傷，深入+1" }),
        xch("強闖霧中", "你仗著修為硬闖，霧中妖獸偷襲，傷痕累累才衝出去，深入卻大進。", {
          depthDelta: 2, applyState: (st) => hurt(st, 0.22), hint: "受傷，深入+2層",
        }),
        xch("原路退回", "你循著來路退回霧外，深入倒退，但平安無事。", {
          depthDelta: -2, hint: "保命，深入-2層",
        }),
      ];
    },
    { when: (_s, loc, depth) => depth >= 4 && loc.danger >= 3, weight: 0.7 }),
  xev("x_xp_beast_cub", "妖獸幼崽", "人情世故",
    (_s, _loc) => `草叢中傳來嗚咽，一隻妖獸幼崽瑟瑟發抖，母獸不知去向。它睜著濕漉漉的眼睛看著你。`,
    (s, loc) => [
      xch("收養幼崽", "你把幼崽揣進懷裡，它蹭了蹭你的手。靈寵緣分，或許就此結下。", {
        applyState: (st) => { st.petBond = Math.min(3, (st.petBond ?? 0) + 1); demon(st, -3); },
        hint: "靈寵羈絆+1、心魔-3",
      }),
      xch("放回草叢，留些食物", "你留下乾糧，悄悄退開。母獸的氣息正在接近，願它平安。", {
        applyState: (st) => { karma(st, -4); }, hint: "業障-4",
      }),
      xch("抓去賣給坊市", "幼崽在坊市賣了好價錢，只是那雙眼睛，夜裡總在夢裡看你。", {
        stones: xStones(s, loc, 65), applyState: (st) => { karma(st, 6); demon(st, 3); },
        hint: "靈石，業障+6、心魔+3",
      }),
    ],
    { weight: 0.6 }),
  xev("x_xp_treasure_guardian", "天材地寶", "機緣",
    (_s, loc) => `${loc.name}的崖壁上，一株靈藥泛著寶光，旁邊盤踞著守護妖獸，氣息強橫，顯然不好惹。`,
    (s, loc) => [
      xch("智取靈藥", s.attrs.yun >= 55 ? "你聲東擊西，趁妖獸撲空，摘下靈藥全身而退。" : "你的小動作被妖獸識破，它怒吼著撲來！",
        { items: s.attrs.yun >= 55 ? { herb_xuelian: 1 } : {},
          battle: s.attrs.yun >= 55 ? undefined : { name: enemyOf(loc), scale: 1.25, bonusItems: { herb_xuelian: 1 } },
          hint: s.attrs.yun >= 55 ? "氣運足夠，得雪蓮" : "氣運不足，開戰（勝得雪蓮）" }),
      xch("正面強搶", "你提劍直上，與守護妖獸正面交鋒！", {
        battle: { name: enemyOf(loc), scale: 1.25, bonusItems: { herb_xuelian: 1, mat_yaodan: 1 } },
        hint: "開戰，勝得雪蓮與妖丹",
      }),
      xch("守株待兔，等妖獸離巢", "你守了半日，妖獸終於離巢覓食，你摘下幾片藥葉悄然退走。", {
        items: { herb_zhuguo: 1 }, depthDelta: -1, hint: "得朱果，深入-1層",
      }),
    ],
    { when: (_s, _loc, depth) => depth >= 5, weight: 0.65 }),
  xev("x_xp_sect_rescue", "同門求救", "宗門",
    (s, loc) => `天邊升起${s.sectName}的求救信號——有同門在${loc.name}遇險！信號急促，情況危急。`,
    (s, loc) => [
      xch("立刻趕去救援", "你趕到時同門正被妖獸圍攻，你提劍殺入！", {
        battle: { name: enemyOf(loc), scale: 1.15, bonusStones: xStones(s, loc, 50) },
        applyState: (st) => { st.contribution += 30; rep(st, 3); },
        hint: "開戰，貢獻+30、聲望+3",
      }),
      xch("傳訊長老，自己先探路", "你傳訊宗門後小心接近，拖住妖獸等到援軍。功勞雖小，穩妥。", {
        applyState: (st) => { st.contribution += 12; hurt(st, 0.08); },
        hint: "貢獻+12，受少許傷",
      }),
      xch("裝作沒看見", "信號在天邊熄滅。你加快腳步，心裡卻沉甸甸的。", {
        applyState: (st) => { demon(st, 6); }, hint: "心魔+6",
      }),
    ],
    { when: (s) => inSect(s), weight: 0.7 }),
  xev("x_xp_demon_qi", "魔氣侵蝕", "險地",
    (_s, loc) => `${loc.name}的地面裂開一道縫，魔氣如黑霧湧出，沾衣欲燃。魔氣中靈氣也格外濃郁，誘人又危險。`,
    (_s) => [
      xch("運功淨化魔氣", "你以靈力淨化魔氣，功德與修為都有進益，只是消耗不小。", {
        applyState: (st) => { karma(st, -5); st.cultivation += scaleCult(st, 90); hurt(st, 0.06); },
        hint: "業障-5、修為，耗氣血",
      }),
      xch("吸收魔氣修煉", "魔氣灌體，修為暴漲，眼底卻泛起一絲血色。", {
        applyState: (st) => { st.cultivation += scaleCult(st, 260); demon(st, 10); karma(st, 6); },
        hint: "修為暴漲，心魔+10、業障+6",
      }),
      xch("遠離裂縫", "你繞開魔氣，繼續深入。有些便宜，佔不得。", { hint: "平安無事" }),
    ],
    { when: (_s, loc, depth) => depth >= 3 && loc.danger >= 4, weight: 0.7 }),
];

const FOUNDED_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_xp_rescue_disciple", "救人拜師", "機緣",
    (_s, loc) => `${loc.name}邊緣，一名少年被妖獸追得走投無路，見你如見救星，撲通跪下求救。他根骨清奇，是塊修行的料。`,
    (_s, _loc) => [
      xch("出手救下，收為弟子", "你擊退妖獸，少年叩首拜師，說願隨你回山門修行，宗門又添一人。", {
        applyState: (st) => { if (st.sectId === "founded") addDisciples(st, 1); rep(st, 3); },
        hint: "開宗者弟子+1，聲望+3",
      }),
      xch("救下後指點送回", "你救下少年，指點了幾句入門法門，送他回家。他家人送來謝禮，聲望也傳開了。", {
        stones: 40, applyState: (st) => { rep(st, 4); },
        hint: "靈石+40、聲望+4",
      }),
      xch("引開妖獸，悄然離去", "你引開妖獸便悄然離去，深藏功與名，心境反而更穩。", {
        applyState: (st) => { demon(st, -3); karma(st, -2); },
        hint: "心魔-3、業障-2",
      }),
    ],
    { when: (s, _loc, depth) => s.sectId === "founded" && depth >= 2, weight: 0.7 }),
];

// 負面歷練事件：埋伏、獸群、毒瘴、陷阱與奪寶惡修。敵人一律走正式
// 戰鬥（遭遇窗攤開境界氣血攻擊戰力與逃避成功率），逃避／賠付是退路；
// 同一選項依屬性境界聲望心魔出生與機率分支，代價有上限、不無預警必死。
const NEGATIVE_EXPLORE_EVENTS: ExploreEvent[] = [
  xev("x_neg_ambush", "劫修埋伏", "危機抉擇",
    (s, loc) => `${loc.name}的窄道兩側忽然竄出三名劫修，封死退路。為首者${s.realmIdx >= loc.tier ? "境界與你相仿" : "氣息高你一截——硬拼兇險，逃避或賠付更穩"}，獰笑道：「留下買路財！」`,
    (s, loc) => {
      const fleeOk = chance(0.5 + s.attrs.gen / 300 + s.attrs.yun / 520 + (s.birthplace === "rogue" ? 0.08 : 0));
      return [
        xch("應戰劫修", "你拔劍迎上，與劫修廝殺起來！", {
          battle: { name: "劫修頭目", scale: 1.12, bonusStones: xStones(s, loc, 60) },
          hint: "進入戰鬥：遭遇窗看敵境界戰力，可應戰或逃避",
        }),
        xch("突圍逃跑", fleeOk ? "你虛晃一招竄入岔路，甩掉劫修，只是多繞了些路。" : "劫修早有防備，攔住你的去路，只能迎戰！", {
          depthDelta: fleeOk ? 1 : 0,
          battle: fleeOk ? undefined : { name: "劫修頭目", scale: 1.08 },
          hint: "根骨氣運高、散修出身較易突圍；失敗被迫迎戰",
        }),
        xch("交靈石脫身", "你交出一袋靈石，劫修掂量後讓開道路。破財消災。", {
          applyState: (st) => { st.stones -= Math.min(st.stones, xStones(s, loc, 45)); demon(st, 2); },
          hint: "保命退路：只失靈石（有上限），不戰鬥",
        }),
      ];
    }, { weight: 1.1 }),
  xev("x_neg_beast_pack", "獸群圍獵", "危機抉擇",
    (s, loc) => `四周獸吼此起彼伏，一群${enemyOf(loc)}將你圍在中間，頭獸死死盯著你的行囊。${s.realmIdx < loc.tier ? "獸群實力高你一截，突圍或丟食引開更穩！" : "獸群雖眾，頭獸境界與你相去不遠。"}`,
    (s, loc) => {
      const breakOk = chance(0.46 + s.attrs.gen / 300 + s.realmIdx * 0.04);
      return [
        xch("迎戰頭獸", "你直取頭獸，獸群頓時騷動，戰鬥一觸即發！", {
          battle: { name: `${enemyOf(loc)}頭獸`, scale: 1.15, bonusItems: { mat_yaodan: 2, loot_pimao: 2 } },
          hint: "進入戰鬥：勝得妖丹皮毛，敗可能重傷",
        }),
        xch("強行突圍", breakOk ? "你仗著身法從獸群縫隙竄出，毫髮無傷。" : "獸群合圍，你被抓傷多處才衝出包圍，行囊也被撕破。", {
          depthDelta: breakOk ? 1 : 0,
          applyState: breakOk ? undefined : (st) => { hurt(st, 0.2); take(st, "food_ganliang", 2); },
          hint: "根骨境界高較易突圍；失敗受傷失物資",
        }),
        xch("丟乾糧靈草引開獸群", "你將乾糧與靈草拋向遠處，獸群爭食，你趁機脫身。", {
          applyState: (st) => { take(st, "food_ganliang", 3); take(st, "herb_lingcao", 2); },
          hint: "保命退路：失食物靈草，不戰鬥",
        }),
      ];
    }, { weight: 1 }),
  xev("x_neg_poison_mist", "毒瘴瀰漫", "危機抉擇",
    (_s, loc) => `${loc.name}前方瘴氣如牆，草木枯黃，地上有妖獸腐爛的屍體。瘴中隱約有靈草寶光，但毒性顯然不輕。`,
    (s, loc) => {
      const ok = chance(0.45 + s.attrs.gen / 340 + s.attrs.yun / 480);
      const smart = chance(0.48 + s.attrs.wu / 300);
      return [
        xch("閉氣硬闖採藥", ok ? "你閉氣衝入瘴中，採得靈草全身而退，只有些頭暈。" : "毒瘴侵入經脈，你踉蹌退出，氣血大損，心魔滋生。", {
          items: ok ? { herb_zhuguo: 2, [lootOf(loc)]: 1 } : {},
          applyState: ok ? (st) => hurt(st, 0.05) : (st) => { hurt(st, 0.22); demon(st, 6); },
          hint: "風險：根骨氣運高較耐毒；失敗中毒受傷",
        }),
        xch("辨認風向，順風潛入", smart ? "你算準風向與瘴氣薄弱處，悄然採藥而出。" : "風向突變，毒瘴倒卷，你被嗆得經脈刺痛，空手退出。", {
          items: smart ? { herb_zhuguo: 1, herb_lingcao: 3 } : {},
          applyState: smart ? undefined : (st) => { hurt(st, 0.14); demon(st, 3); },
          hint: "悟性高較能辨風；失敗受傷無收穫",
        }),
        xch("繞道避開毒瘴", "你繞了遠路避開瘴氣，安全是安全，只是多走不少路。", {
          depthDelta: detourDepth(s), hint: "退路：不受傷，繞道費時",
        }),
      ];
    }, { weight: 1 }),
  xev("x_neg_ruin_trap", "遺跡陷阱", "危機抉擇",
    (_s, loc) => `${loc.name}一處遺跡石門半開，門內寶光隱現，地面卻散落著前人的白骨與斷箭——機關顯然還在運作。`,
    (s, loc) => {
      const disarmOk = chance(0.46 + s.attrs.wu / 290);
      const rushOk = chance(0.4 + s.attrs.gen / 320 + s.attrs.yun / 500);
      return [
        xch("仔細拆解機關", disarmOk ? "你逐一拆解機關，安全進入遺跡，滿載而歸。" : "你觸動暗樞，毒箭齊發，負傷退出遺跡。", {
          items: disarmOk ? { [lootOf(loc)]: 2, loot_lingkuang: 2 } : {},
          stones: disarmOk ? xStones(s, loc, 55) : 0,
          applyState: disarmOk ? undefined : (st) => { hurt(st, 0.2); demon(st, 4); },
          hint: "悟性高較能拆機關；失敗中箭受傷",
        }),
        xch("仗身法強闖", rushOk ? "你身法如電，箭雨中穿梭而過，搶得寶物全身而退。" : "箭雨太密，你被射傷多處，只搶到一點材料便狼狽退出。", {
          items: rushOk ? { [lootOf(loc)]: 2 } : { loot_lingkuang: 1 },
          applyState: (st) => hurt(st, rushOk ? 0.06 : 0.24),
          hint: "根骨氣運高較易闖過；失敗重傷",
        }),
        xch("不入遺跡，轉身離開", "白骨就是警告。你轉身離開，寶物再好也不值得送命。", {
          hint: "退路：安全無收穫",
        }),
      ];
    }, { weight: 1 }),
  xev("x_neg_evil_cultivator", "奪寶惡修", "危機抉擇",
    (s, loc) => `你剛採到一株靈草，一名惡修從暗處現身，目光貪婪：「小輩，靈草留下，人可以走。」他${s.realmIdx >= loc.tier ? "境界與你相仿" : "氣息高你一截，硬拼兇險"}。`,
    (s, loc) => {
      const fleeOk = chance(0.48 + s.attrs.gen / 300 + s.attrs.yun / 500);
      const bluffOk = chance(0.4 + s.attrs.wu / 320 + (s.reputation ?? 0) / 450);
      return [
        xch("應戰惡修", "你將靈草收入懷中，拔劍迎戰！", {
          battle: { name: "奪寶惡修", scale: 1.14, bonusItems: { herb_zhuguo: 1 }, bonusStones: xStones(s, loc, 40) },
          hint: "進入戰鬥：遭遇窗看敵境界戰力，可應戰或逃避",
        }),
        xch("帶著靈草逃跑", fleeOk ? "你轉身疾奔，惡修追之不及，靈草保住了。" : "惡修身法更快，攔住去路，只能迎戰！", {
          items: fleeOk ? { herb_zhuguo: 1 } : {},
          depthDelta: fleeOk ? 1 : 0,
          battle: fleeOk ? undefined : { name: "奪寶惡修", scale: 1.1 },
          hint: "根骨氣運高較易逃脫；失敗被迫迎戰",
        }),
        xch("虛張聲勢，搬出靠山", bluffOk ? "你故作鎮定報出宗門長老名號，惡修忌憚之下退走。" : "惡修識破你的虛張聲勢，冷笑逼近，只能迎戰！", {
          items: bluffOk ? { herb_zhuguo: 1 } : {},
          battle: bluffOk ? undefined : { name: "奪寶惡修", scale: 1.12 },
          hint: "悟性聲望高較能唬人；被識破被迫迎戰",
        }),
        xch("交出靈草保命", "你將靈草拋給惡修，他得意離去。留得青山在，不怕沒柴燒。", {
          hint: "保命退路：失靈草，不戰鬥不受傷",
        }),
      ];
    }, { weight: 1 }),
  xev("x_neg_quicksand", "流沙陷阱", "危機抉擇",
    (_s, loc) => `${loc.name}的地面忽然塌陷，流沙沒過腳踝，越掙扎陷得越快。沙下隱約有金屬光澤，像是前人遺落的裝備。`,
    (s, loc) => {
      const calmOk = chance(0.5 + s.attrs.xin / 340 + s.attrs.gen / 420);
      const grabOk = chance(0.42 + s.attrs.yun / 340);
      return [
        xch("冷靜自救，緩緩脫身", calmOk ? "你放平身體緩緩移動，終於爬出流沙，毫髮無傷。" : "你越急陷越深，費了九牛二虎之力才爬出，氣血大損。", {
          applyState: calmOk ? undefined : (st) => { hurt(st, 0.16); demon(st, 3); },
          hint: "心性根骨高較沉穩；失敗耗氣血",
        }),
        xch("先撈沙下寶物再脫身", grabOk ? "你撈起沙下的靈礦與材料，借力躍出流沙！" : "你貪心撈寶，流沙沒到腰際，丟下行囊才勉強爬出。", {
          items: grabOk ? { loot_lingkuang: 3, [lootOf(loc)]: 1 } : {},
          applyState: grabOk ? (st) => hurt(st, 0.05)
            : (st) => { hurt(st, 0.2); take(st, "food_ganliang", 2); st.stones -= Math.min(st.stones, xStones(s, loc, 25)); },
          hint: "高風險：氣運高才撈得到；失敗傷身失財",
        }),
        xch("呼救等待路人", "你大聲呼救，等來路過散修拉你一把。對方收了些靈石作謝禮。", {
          applyState: (st) => { st.stones -= Math.min(st.stones, xStones(s, loc, 20)); },
          hint: "退路：花靈石獲救，不受傷",
        }),
      ];
    }, { weight: 0.9 }),
  xev("x_neg_haunted", "古戰場怨靈", "危機抉擇",
    (s, loc) => `${loc.name}陰風驟起，怨靈的哭聲在耳邊迴盪，幻象叢生：你看見自己戰死的模樣。${s.heartDemon >= 50 ? "你心魔深重，幻象格外逼真兇險！" : "守住心神，或許能全身而退。"}`,
    (s, _loc) => {
      const mindOk = chance(0.5 + s.attrs.xin / 300 - s.heartDemon / 260);
      return [
        xch("守心神，超度怨靈", mindOk ? "你誦經超度，怨靈散去，留下一件古修遺物，心境更穩。" : "幻象攻破心防，你心魔暴漲，踉蹌逃出這片區域。", {
          items: mindOk ? { loot_gudong: 1 } : {},
          applyState: mindOk ? (st) => { demon(st, -6); karma(st, -4); }
            : (st) => { hurt(st, 0.14); demon(st, 12); },
          depthDelta: mindOk ? 0 : 1,
          hint: "心性高、心魔低較穩；失敗心魔暴漲",
        }),
        xch("以靈力強行驅散", mindOk ? "你靈力如潮沖散陰氣，怨靈退避，還拾得靈礦。" : "怨靈反撲，你經脈受陰氣侵蝕，氣血大損。", {
          items: mindOk ? { loot_lingkuang: 2 } : {},
          applyState: mindOk ? (st) => hurt(st, 0.05) : (st) => { hurt(st, 0.22); demon(st, 8); },
          hint: "境界心性高較穩；失敗陰氣傷身",
        }),
        xch("立刻退走，避開怨靈", "你不與怨靈糾纏，迅速退走。陰風在身後漸漸平息。", {
          depthDelta: detourDepth(s), hint: "退路：繞道費時，不傷心神",
        }),
      ];
    }, { weight: 0.9 }),
  xev("x_neg_landslide", "山崩落石", "危機抉擇",
    (_s, loc) => `${loc.name}上方傳來轟隆巨響，山崩了！巨石如雨落下，前方道路被堵，石堆中隱約有靈礦閃光。`,
    (s, _loc) => {
      const dodgeOk = chance(0.5 + s.attrs.gen / 300 + s.attrs.yun / 520);
      const digOk = chance(0.46 + s.attrs.gen / 340);
      return [
        xch("疾奔衝過落石區", dodgeOk ? "你身法靈動，在落石間穿梭而過，毫髮無傷。" : "一塊落石擦中肩膀，你負傷衝出落石區。", {
          depthDelta: 1,
          applyState: dodgeOk ? undefined : (st) => hurt(st, 0.18),
          hint: "根骨氣運高較易閃避；失敗受傷",
        }),
        xch("等山崩平息，挖掘靈礦", digOk ? "山崩平息後，你在石堆中挖出不少靈礦。" : "你挖掘時餘震再起，落石砸傷手臂，只挖到一點靈礦。", {
          items: digOk ? { loot_lingkuang: 3 } : { loot_lingkuang: 1 },
          applyState: digOk ? undefined : (st) => hurt(st, 0.15),
          hint: "根骨高挖掘更穩；餘震可能傷人",
        }),
        xch("繞道而行", "你繞開山崩區域，多走不少路，至少安全。", {
          depthDelta: detourDepth(s), hint: "退路：繞道費時不受傷",
        }),
      ];
    }, { weight: 0.9 }),
  xev("x_neg_wounded_beast", "垂死妖獸反撲", "危機抉擇",
    (_s, loc) => `一頭${enemyOf(loc)}倒在血泊中奄奄一息，妖丹的氣息清晰可聞。但牠的眼神依然兇狠——垂死反撲最是致命。`,
    (s, loc) => {
      const finishOk = chance(0.52 + s.realmIdx * 0.05 + s.attrs.wu / 420);
      return [
        xch("上前補刀取丹", finishOk ? "你謹慎補刀，順利取得妖丹與皮毛。" : "妖獸垂死反撲，一爪撕開你的防禦，你負傷才將牠斬殺。", {
          items: { mat_yaodan: 1, loot_pimao: 1 },
          applyState: (st) => hurt(st, finishOk ? 0.03 : 0.24),
          hint: "風險：垂死反撲；境界悟性高較謹慎",
        }),
        xch("遠距離以法術轟殺", finishOk ? "你遠遠以法術轟殺妖獸，安全取得妖丹，只是妖丹有些破損。" : "法術驚動妖獸，牠拖著傷體撲來，只能迎戰！", {
          items: finishOk ? { mat_yaodan: 1 } : {},
          battle: finishOk ? undefined : { name: enemyOf(loc), scale: 0.85, bonusItems: { mat_yaodan: 1 } },
          hint: "悟性高出手更準；失手被迫迎戰（敵已重傷）",
        }),
        xch("放牠一條生路", "你收起武器轉身離開。妖獸低鳴一聲，似是感激。心境安穩。", {
          applyState: (st) => { demon(st, -4); karma(st, -3); },
          hint: "退路：無收穫，心魔業障消退",
        }),
      ];
    }, { weight: 1 }),
  xev("x_neg_false_treasure", "藏寶圖騙局", "人情世故",
    (_s, loc) => `一名散修兜售${loc.name}的「藏寶圖」，說寶藏就在前方，價格不菲。地圖紙張嶄新，墨跡未乾，怎麼看都可疑。`,
    (s, loc) => {
      const real = chance(0.3 + s.attrs.yun / 460);
      const seeOk = chance(0.46 + s.attrs.wu / 300 + ((s.birthplace === "family" || s.birthplace === "royal") ? 0.12 : 0));
      return [
        xch("買圖尋寶", real ? "地圖竟是真的！你按圖找到藏寶點，材料靈石滿載而歸。" : "按圖尋去只有一個陷阱坑，你掉進去負傷爬出，賣圖者早已無影無蹤。", {
          items: real ? { [lootOf(loc)]: 2, loot_lingkuang: 2 } : {},
          stones: real ? xStones(s, loc, 70) : 0,
          applyState: real ? (st) => { st.stones -= Math.min(st.stones, xStones(s, loc, 35)); }
            : (st) => { hurt(st, 0.16); st.stones -= Math.min(st.stones, xStones(s, loc, 35)); demon(st, 5); },
          hint: "高風險：多半是騙局；氣運高才遇真圖",
        }),
        xch("驗圖拆穿騙局", seeOk ? "你指出地圖破綻，散修灰溜溜逃走，圍觀者紛紛道謝。" : "散修反咬你污衊，糾纏之下你賠了靈石才脫身。", {
          applyState: seeOk ? (st) => { rep(st, 3); }
            : (st) => { st.stones -= Math.min(st.stones, xStones(s, loc, 25)); rep(st, -2); },
          hint: "悟性高、世家皇族見多識廣較易識破；失敗賠靈石",
        }),
        xch("不買，繼續趕路", "你搖頭離開。藏寶圖這種東西，十張有九張是坑。", {
          hint: "退路：不失財不受傷",
        }),
      ];
    }, { weight: 0.9 }),
];

export const EXPLORE_EVENTS: ExploreEvent[] = [...GENERIC_EXPLORE_EVENTS, ...EXPANSION_EXPLORE_EVENTS, ...FOUNDED_EXPLORE_EVENTS, ...DANGER_EXPLORE_EVENTS, ...NEGATIVE_EXPLORE_EVENTS, ...REGION_EXPLORE_EVENTS];

const APTITUDE_EVENT_ID_BY_KIND: Record<string, string> = {
  spirit_spring: "x_apt_spirit_spring",
  thunder_temper: "x_apt_thunder",
  dragon_blood: "x_apt_dragon_blood",
  ancient_legacy: "x_apt_ancient_legacy",
};

/** Present a server-issued 改資質機緣 opportunity as a choice event. */
export function aptitudeExploreEvent(
  kind: string,
  s: SaveState,
  loc: MapLocation,
  depth: number,
): ResolvedExploreEvent | null {
  const def = APTITUDE_EXPLORE_EVENTS.find((e) => e.id === APTITUDE_EVENT_ID_BY_KIND[kind]);
  if (!def) return null;
  return {
    id: def.id,
    title: def.title,
    category: def.category,
    text: typeof def.text === "function" ? def.text(s, loc, depth) : def.text,
    choices: def.choices(s, loc, depth),
  };
}

/** Present a server-issued 機緣秘籍 opportunity as a choice event.
 *  The manual's contents are rolled by the server at settlement;
 *  comprehension can fail with real cost, and walking away is
 *  always an option. */
export function fateManualExploreEvent(
  s: SaveState,
  loc: MapLocation,
  depth: number,
): ResolvedExploreEvent {
  const scenes = [
    `深入${loc.name}，一具古修遺蛻盤坐石台，膝上玉簡泛著微光，字跡如活物游走——這是一部機緣秘籍，所載功法心法皆非市井可買。`,
    `${loc.name}深處的石壁裂開一道縫，縫中嵌著一卷獸皮秘籍，靈光內斂，顯是前人畢生所學。`,
    `你追著一縷若有若無的藥香走進${loc.name}的隱秘洞窟，石案上供著一冊無名秘籍，封面無字，翻開卻劍意撲面。`,
  ];
  const text = scenes[Math.abs(depth + loc.name.length) % scenes.length]!;
  return {
    id: "x_fate_manual",
    title: "機緣秘籍",
    category: "機緣秘籍",
    text: `${text}參悟成功或得一門機緣功法／心法；失敗則經脈逆亂、氣血大損、心魔滋生。你目前${REALMS[s.realmIdx]?.name}期，深入 ${depth} 層。`,
    choices: [
      xch("盤坐參悟秘籍", "機緣結算中……", {
        fateManual: true,
        hint: "成功率約七至八成（越深入越高）；失敗氣血-18%上限、心魔+8，秘籍化灰",
      }),
      xch("只取洞中靈物，不碰秘籍", "你取走周邊靈草礦石，對秘籍行了一禮，悄然退走。有些機緣，命格不夠便接不住。", {
        items: { [lootOf(loc)]: 2, herb_zhuguo: 1 },
        hint: "保命收穫，不參悟",
      }),
      xch("記下位置，繞道離開", "你記下此處方位，繞道離開。機緣秘籍可遇不可求，下次未必還在。", {
        depthDelta: -1, hint: "保命放棄，深入 -1 層",
      }),
    ],
  };
}

export const EXPLORE_EVENT_COUNT = EXPLORE_EVENTS.length;

export function pickExploreEvent(
  s: SaveState,
  loc: MapLocation,
  depth: number,
  recent: string[],
): ResolvedExploreEvent | null {
  const pool = EXPLORE_EVENTS.filter((e) =>
    (!e.locations || e.locations.includes(loc.id)) &&
    (!e.when || e.when(s, loc, depth)));
  const picked = weightedPick(pool, (e) => {
    const base = typeof e.weight === "function" ? e.weight(s, loc, depth) : e.weight ?? 1;
    const recentMul = recent.includes(e.id) ? 0.08 : 1;
    const luckMul = e.category.includes("機緣") || e.category.includes("奇遇") ? derived(s).luckMul : 1;
    return base * recentMul * luckMul;
  });
  if (!picked) return null;
  return {
    id: picked.id,
    title: picked.title,
    category: picked.category,
    text: typeof picked.text === "function" ? picked.text(s, loc, depth) : picked.text,
    choices: picked.choices(s, loc, depth),
  };
}

export function exploreFlavor(loc: MapLocation): string {
  const local = EXPLORE_FLAVOR_BY_LOC[loc.id] ?? [];
  return chance(0.55) && local.length ? pick(local) : pick(EXPLORE_FLAVOR);
}

// ---------------------------------------------------------------------------
// 圖鑑事件目錄： every encounterable event, grouped for the codex.
// Unseen entries are only ever rendered as ？？？ by the UI; resolving
// an entry (text + choices) happens solely for events the player has
// already met, against their current state, so numbers scale with
// realm/attributes exactly like a fresh presentation would.
// ---------------------------------------------------------------------------

export type CodexEventGroup =
  | "日常" | "歷練" | "歲末限定" | "改資質機緣" | "機緣秘籍" | "頂尖敵人";

export interface CodexChoiceView {
  label: string;
  hint?: string;
  disabledReason?: string;
  /** One possible outcome branch (random branches re-roll live). */
  outcome: string;
  /** Simulated effect on a clone; never committed. */
  apply: (s: SaveState) => void;
  /** Non-state effects worth naming: battle, depth, bag stones… */
  extra: string[];
}

export interface CodexEventEntry {
  id: string;
  title: string;
  category: string;
  group: CodexEventGroup;
  resolve: (s: SaveState) => { text: string; choices: CodexChoiceView[] };
}

function lifeEntry(e: LifeEvent, group: CodexEventGroup): CodexEventEntry {
  return {
    id: e.id,
    title: e.title,
    category: e.category,
    group,
    resolve: (s) => {
      const r = resolveLifeEvent(e, s);
      return {
        text: r.text,
        choices: r.choices.map((c) => ({
          label: c.label,
          hint: c.hint,
          disabledReason: c.disabledReason,
          outcome: c.outcome,
          apply: c.apply,
          extra: [],
        })),
      };
    },
  };
}

function exploreChoiceView(c: ExploreResolvedChoice): CodexChoiceView {
  const extra: string[] = [];
  if (c.battle) {
    extra.push(
      `進入戰鬥：${c.battle.name}${c.battle.top ? "（頂尖敵人）" : ""}` +
      `${c.battle.tier !== undefined ? `，約${REALMS[c.battle.tier]?.name}期實力` : ""}` +
      `${c.battle.weakness ? `，弱點${c.battle.weakness}系` : ""}` +
      `${c.battle.dropDefId && EQUIP_DEF_BY_ID[c.battle.dropDefId] ? `，戰勝得${EQUIP_DEF_BY_ID[c.battle.dropDefId]!.name}` : ""}`,
    );
  }
  if (c.depthDelta !== 0) {
    extra.push(`深入程度 ${c.depthDelta > 0 ? "+" : ""}${c.depthDelta} 層`);
  }
  if (c.bagStones > 0) extra.push(`行囊靈石 +${c.bagStones}（返回時結算）`);
  if (c.aptitude) extra.push("伺服器結算改資質：成功率、失敗代價與身死率以遭遇當下攤開的數字為準");
  if (c.fateManual) extra.push("伺服器結算參悟：成功學得機緣功法／心法，失敗氣血大損、心魔滋生");
  return {
    label: c.label,
    hint: c.hint,
    disabledReason: c.disabledReason,
    outcome: c.outcome,
    apply: (s) => {
      c.applyState(s);
      for (const [id, n] of Object.entries(c.bagItems)) give(s, id, n);
      s.equipment.push(...c.bagEquip.map((eq) => ({ ...eq })));
    },
    extra,
  };
}

function exploreEntry(
  e: ExploreEvent,
  group: CodexEventGroup,
  depth = 6,
): CodexEventEntry {
  return {
    id: e.id,
    title: e.title,
    category: e.category,
    group,
    resolve: (s) => {
      const loc = LOCATIONS.find((l) => e.locations?.includes(l.id))
        ?? LOCATIONS[0]!;
      return {
        text: typeof e.text === "function" ? e.text(s, loc, depth) : e.text,
        choices: e.choices(s, loc, depth).map(exploreChoiceView),
      };
    },
  };
}

export const CODEX_EVENT_GROUPS: CodexEventGroup[] = [
  "日常", "歷練", "歲末限定", "改資質機緣", "機緣秘籍", "頂尖敵人",
];

export const CODEX_EVENTS: CodexEventEntry[] = [
  ...LIFE_EVENTS.map((e) => lifeEntry(e, "日常")),
  ...EXPLORE_EVENTS.map((e) => exploreEntry(e, "歷練")),
  ...XMAS_EVENTS.map((e) => lifeEntry(e, "歲末限定")),
  ...APTITUDE_EXPLORE_EVENTS.map((e) => exploreEntry(e, "改資質機緣", 8)),
  {
    id: "x_fate_manual",
    title: "機緣秘籍",
    category: "機緣秘籍",
    group: "機緣秘籍" as const,
    resolve: (s) => {
      const r = fateManualExploreEvent(s, LOCATIONS[0]!, 8);
      return { text: r.text, choices: r.choices.map(exploreChoiceView) };
    },
  },
  ...TOP_ENEMIES.map((top): CodexEventEntry => ({
    id: `top_${top.id}`,
    title: `頂尖敵人・${top.name}`,
    category: "兇險遭遇",
    group: "頂尖敵人",
    resolve: (s) => {
      const loc = LOCATIONS.find((l) => top.locIds.includes(l.id))
        ?? LOCATIONS[0]!;
      const r = topEncounterEvent(s, loc, 6, top.id);
      return r
        ? { text: r.text, choices: r.choices.map(exploreChoiceView) }
        : { text: top.warning, choices: [] };
    },
  })),
];
