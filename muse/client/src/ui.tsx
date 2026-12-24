import { useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight, Gem, X } from "lucide-react";
import {
  BIRTHPLACES, EQUIP_DEFS, ITEMS, LOCATIONS, PHYSIQUES, REALMS, ROOTS, SECTS, TECHNIQUES, XINFAS,
  artifactBonusMul, crossRealmFactor, effectivePower, eventChangeSummary,
  CODEX_MILESTONES, FACILITIES, codexMilestone, fmt, fmtInt,
  manualSourceLabel, newCharacter, sectFacilityPool,
  type CodexRecord, type SaveState,
} from "./game";
import { EquipIcon, ItemIcon, StoneIcon, TechniqueIcon, XinfaIcon } from "./icons";
import {
  CODEX_EVENTS, CODEX_EVENT_GROUPS, EXPLORE_EVENT_COUNT, LIFE_EVENT_COUNT,
  type CodexChoiceView,
} from "./events";
import { mergeCodex, sanitizedCodex } from "../../server/src/codex";
import { damagePercent, tribulationFormula } from "../../server/src/tribulation";

/**
 * Exploration tab-lock phase reported by ExploreTab. Anything other
 * than "none" locks the bottom tab bar to 緣/歷練 until the run is
 * terminated and the player returns; choice/encounter/battle only
 * change the wording of the locked-tap prompt.
 */
export type ExploreLockPhase = "none" | "explore" | "choice" | "encounter" | "battle";

export interface GameCtx {
  state: SaveState;
  update: (fn: (s: SaveState) => void, saveNow?: boolean) => void;
  jade: number;
  setJade: (n: number) => void;
  toast: (msg: string) => void;
  goTab: (t: string) => void;
  /** expectedLife guards stale timers from a previous life. */
  die: (cause: string, expectedLife?: number) => void;
  /** Server-settled equip (cross-realm backlash roll included). */
  equipItem: (equipId: string | null, slot: "weapon" | "armor" | "accessory" | "artifact", force: boolean) => Promise<{
    ok: boolean; needsConfirm: boolean; message: string; outcome: string;
    backlashChance: number; deathChance: number; hpLossPct: number;
    heartDemonGain: number; factor: number; diff: number;
  }>;
  /** Server-settled fixed forge. */
  forgeEquip: (defId: string) => Promise<{ ok: boolean; success: boolean; message: string }>;
  /** Server roll when a lethal battle blow lands. */
  resolveDefeat: (args: {
    enemyName: string; enemyTier: number; top: boolean;
    hpFracBefore: number; fleeAttempts: number; sessionId?: string;
  }) => Promise<{ ok: boolean; died: boolean; deathChance: number; message: string }>;
  /** Save local state (unless skipSave), then pull server state back. */
  refreshFromServer: (skipSave?: boolean) => Promise<void>;
  saveNow: () => Promise<void>;
  /** Adopt a server-settled state document (breakthrough / market). */
  replaceState: (stateJson: string) => void;
  /** Battle/encounter active: idle HP/MP regen pauses so waiting on
   *  the battle screen cannot recover (round-based regen instead). */
  setBattleActive: (active: boolean) => void;
  /** Report the exploration lock phase; App locks the tab bar while
   *  a run is live (including choice / encounter / battle). */
  setExploreLock: (phase: ExploreLockPhase) => void;
}

export function JadeBadge({ jade, big }: { jade: number; big?: boolean }) {
  return (
    <div
      className={`flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-emerald-300/40 bg-black/45 px-2.5 backdrop-blur-sm ${big ? "text-base" : "text-sm"}`}
      aria-label={`靈玉 ${jade}`}
    >
      <Gem size={big ? 20 : 16} className="text-emerald-300" />
      <span className="font-bold tabular-nums text-emerald-100">{fmtInt(jade)}</span>
      <span className="hidden text-emerald-200/70 min-[420px]:inline">靈玉</span>
    </div>
  );
}

export function StoneBadge({ stones }: { stones: number }) {
  return (
    <div className="flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border)] bg-black/35 px-2.5 text-sm" aria-label={`靈石 ${stones}`}>
      <StoneIcon size={20} />
      <span className="font-bold tabular-nums">{fmtInt(stones)}</span>
      <span className="hidden text-[var(--dim)] min-[420px]:inline">靈石</span>
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" role="dialog" aria-label={title}>
      <div className={`rise-in flex h-[min(92dvh,720px)] w-full flex-col overflow-hidden rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-4 pb-safe-offset-4 sm:rounded-3xl ${wide ? "max-w-2xl" : "max-w-md"}`}>
        <div className="mb-3 flex h-11 shrink-0 items-center justify-between">
          <h2 className="name-ellipsis flex-1 font-display text-lg font-bold leading-7 text-[var(--gold)]" title={title}>{title}</h2>
          <button type="button" onClick={onClose} aria-label="關閉" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface2)]">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{children}</div>
      </div>
    </div>
  );
}

export function Bar({ value, max, color, label }: { value: number; max: number; color: string; label: string }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div>
      <div className="mb-0.5 flex items-baseline justify-between gap-2 text-xs leading-5 text-[var(--dim)]">
        <span className="min-w-0">{label}</span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">{fmt(value)} / {fmt(max)}</span>
      </div>
      <div className="h-2.5 overflow-hidden rounded-full bg-black/50">
        <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
}

export function ExpandText({ text, defaultOpen }: { text: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(!!defaultOpen);
  if (text.length <= 42) {
    return (
      <div className="flex min-h-10 items-start">
        <p className="text-sm leading-6 text-[var(--dim)]">{text}</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-[76px] flex-col">
      <p className={`text-sm leading-6 text-[var(--dim)] ${open ? "fixed-scroll scroll-fade max-h-40 pr-1" : "line-clamp-2"}`}>{text}</p>
      <button type="button" onClick={() => setOpen(!open)} className="flex min-h-8 shrink-0 items-center gap-0.5 py-1 text-xs font-medium leading-5 text-[var(--accent)]" aria-label={open ? "收合全文" : "展開全文"}>
        {open ? "收合" : "展開全文"}
        <ChevronDown size={14} className={open ? "rotate-180" : ""} />
      </button>
    </div>
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="font-display mb-2 mt-5 text-base font-bold text-[var(--gold)] first:mt-0">{children}</h3>;
}

const RARITY_FRAME: Record<string, string> = {
  "常見": "#5b7267", "少見": "#34d399", "稀有": "#38bdf8",
  "珍稀": "#c084fc", "傳說": "#d4af37",
};
const SOURCE_FRAME: Record<string, string> = {
  common: "#5b7267", sect: "#2dd4bf", exclusive: "#d4af37", fate: "#f472b6",
};
const SOURCE_LABEL: Record<string, string> = {
  common: "通用", sect: "宗門傳授", exclusive: "宗門限定", fate: "機緣秘籍",
};
const SLOT_LABEL: Record<string, string> = {
  weapon: "武器", armor: "防具", accessory: "飾品", artifact: "法寶",
};
const ITEM_KIND_LABEL: Record<string, string> = {
  herb: "靈草", pill: "丹藥", material: "材料", loot: "戰利品",
};
const EFFECT_LABEL: Record<string, string> = {
  damage: "傷害", heal: "療傷", shield: "護盾", dot: "持續傷害",
};

function CodexProgress({ label, done, total }: { label: string; done: number; total: number }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="mb-2 rounded-xl bg-[var(--surface2)] px-3 py-2">
      <div className="flex items-baseline justify-between gap-2 text-sm leading-6">
        <span className="phrase font-medium">{label}收集進度</span>
        <span className="phrase tabular-nums text-[var(--dim)]">
          目前 <b className="text-[var(--gold)]">{done}</b> / 總數 {total}（{pct}%）
        </span>
      </div>
      <div className="mt-1 h-2 overflow-hidden rounded-full bg-black/50">
        <div className="h-full rounded-full bg-[var(--accent)] transition-all" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Sticky filter row: stays pinned at the top of the codex scroll
 *  box while the grid scrolls under it, one compact row so it never
 *  covers the cells. Every collection tab filters by 已遇/未遇 plus
 *  its own 來源/稀有度/境界/分類 dimensions. */
function FilterBar({ fields }: {
  fields: {
    label: string;
    value: string;
    onChange: (id: string) => void;
    options: { id: string; label: string }[];
  }[];
}) {
  return (
    <div
      className="sticky top-0 z-10 grid gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-[0_6px_16px_rgba(0,0,0,0.45)]"
      style={{ gridTemplateColumns: `repeat(${fields.length}, minmax(0, 1fr))` }}
    >
      {fields.map((f) => (
        <label key={f.label} className="min-w-0">
          <span className="block px-0.5 text-[11px] font-medium leading-4 text-[var(--dim)]">{f.label}</span>
          <select
            value={f.value}
            onChange={(e) => f.onChange(e.target.value)}
            aria-label={f.label}
            className="min-h-9 w-full min-w-0 rounded-lg bg-[var(--surface2)] px-1.5 py-1.5 text-sm font-medium leading-5 text-[var(--text)]"
          >
            {f.options.map((o) => (
              <option key={o.id} value={o.id}>{o.label}</option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}

/** One collection grid cell: icon + name + status badge only, fixed
 *  height — source/realm/stats live in the detail sheet, written
 *  once. Unseen entries show only ？？？ — no name, icon, rarity or
 *  stats leak. */
function GridCell({ seen, name, badge, frame, icon, onClick }: {
  seen: boolean;
  name: string;
  badge?: string;
  frame: string;
  icon: ReactNode;
  onClick?: () => void;
}) {
  if (!seen) {
    return (
      <div
        className="flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-[var(--border)] bg-black/25 px-1.5 py-2 text-center"
        aria-label="尚未取得，內容未知"
      >
        <span className="font-display text-xl font-black tracking-widest text-[var(--dim)]">？？？</span>
        <span className="text-xs leading-5 text-[var(--dim)]">尚未取得</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`查看${name}詳細${badge ? `，${badge}` : ""}`}
      className="flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl bg-[var(--surface2)] px-1 py-1.5 text-center"
      style={{ border: `2px solid ${frame}` }}
    >
      {icon}
      <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={name}>{name}</span>
      <span className="flex min-h-5 shrink-0 items-center justify-center">
        {badge && (
          <span className="tag-nowrap rounded-full bg-[var(--gold)] px-2 py-0.5 text-[11px] font-bold leading-4 text-black">{badge}</span>
        )}
      </span>
    </button>
  );
}

function DetailShell({ title, sub, backLabel, onBack, children }: {
  title: string;
  sub: string;
  backLabel: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={onBack}
        aria-label={backLabel}
        className="flex min-h-10 items-center gap-1 rounded-full bg-[var(--surface2)] px-3 py-1.5 text-sm font-medium leading-5 text-[var(--accent)]"
      >
        <ChevronLeft size={16} />
        <span className="phrase">{backLabel}</span>
      </button>
      <div className="rounded-xl bg-[var(--surface2)] p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <span className="font-display text-lg font-bold leading-7 text-[var(--gold)]">{title}</span>
          <span className="phrase text-xs leading-5 text-[var(--dim)]">{sub}</span>
        </div>
        {children}
      </div>
    </div>
  );
}

function DetailRows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-2 space-y-1 text-sm leading-6">
      {rows.map(([k, v]) => (
        <div key={k} className="flex gap-2">
          <dt className="phrase shrink-0 text-[var(--dim)]">{k}</dt>
          <dd className="min-w-0 flex-1">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Choice labels embed live numbers (prices, current→next aptitude);
 *  compare picks with digits stripped so 已選過 still matches. */
function normalizePick(label: string): string {
  return label.replace(/[0-9０-９,，.。%％\s]/g, "");
}

/** Simulated impact of one codex choice on a clone of the current
 *  state: exact item/stone/disciples diff plus the stat deltas the
 *  outcome prose only implies. Random branches re-roll live, so the
 *  UI labels this a 試算， never a guarantee. */
function choiceImpact(base: SaveState, apply: (s: SaveState) => void): string {
  try {
    const after = structuredClone(base);
    apply(after);
    const parts: string[] = [];
    const summary = eventChangeSummary(base, after);
    if (summary) parts.push(summary);
    const signed = (label: string, d: number, unit = "") => {
      if (Math.abs(d) >= 0.05) parts.push(`${label}${d > 0 ? "+" : ""}${fmt(d)}${unit}`);
    };
    signed("修為", after.cultivation - base.cultivation);
    signed("氣血", after.hp - base.hp);
    signed("靈力", after.mp - base.mp);
    signed("心魔", after.heartDemon - base.heartDemon);
    signed("業障", after.karma - base.karma);
    signed("聲望", (after.reputation ?? 0) - (base.reputation ?? 0));
    signed("宗門貢獻", after.contribution - base.contribution);
    signed("根骨", after.attrs.gen - base.attrs.gen);
    signed("悟性", after.attrs.wu - base.attrs.wu);
    signed("氣運", after.attrs.yun - base.attrs.yun);
    signed("心性", after.attrs.xin - base.attrs.xin);
    signed("靈寵羈絆", (after.petBond ?? 0) - (base.petBond ?? 0));
    if (after.daoCompanion && !base.daoCompanion) parts.push("結為道侶");
    if (after.techniqueFragment && !base.techniqueFragment) parts.push("得功法殘頁感悟");
    for (const t of after.techniques) {
      if (!base.techniques.includes(t)) {
        parts.push(`學會功法：${TECHNIQUES.find((x) => x.id === t)?.name ?? t}`);
      }
    }
    if (after.xinfa && after.xinfa !== base.xinfa) {
      parts.push(`心法改運轉：${XINFAS.find((x) => x.id === after.xinfa)?.name ?? after.xinfa}`);
    }
    return parts.join("；");
  } catch {
    return "";
  }
}

export function Codex({ state, codexJson }: { state: SaveState | null; codexJson?: string }) {
  const [tab, setTab] = useState("事件");
  const [detail, setDetail] = useState<string | null>(null);
  const [eventGroup, setEventGroup] = useState("全部");
  const [eventSeen, setEventSeen] = useState("全部");
  const [techSource, setTechSource] = useState("全部");
  const [techSeen, setTechSeen] = useState("全部");
  const [techRealm, setTechRealm] = useState("全部");
  const [xinfaSource, setXinfaSource] = useState("全部");
  const [xinfaSeen, setXinfaSeen] = useState("全部");
  const [xinfaRealm, setXinfaRealm] = useState("全部");
  const [equipSlot, setEquipSlot] = useState("全部");
  const [equipSeen, setEquipSeen] = useState("全部");
  const [equipRarity, setEquipRarity] = useState("全部");
  const [equipRealm, setEquipRealm] = useState("全部");
  const [itemKind, setItemKind] = useState("全部");
  const [itemSeen, setItemSeen] = useState("全部");
  const tabs = ["事件", "功法", "心法", "裝備", "物品", "境界", "靈根", "體質", "出生", "宗門", "地圖"];

  // Collection record: player-level server record ∪ this life's
  // document ∪ whatever is currently learned/held (instant display
  // before the next save round-trip merges it server-side).
  const codex = useMemo<CodexRecord>(() => {
    let fromServer: CodexRecord | null = null;
    try {
      fromServer = codexJson ? sanitizedCodex(JSON.parse(codexJson)) : null;
    } catch { fromServer = null; }
    const merged = mergeCodex(
      sanitizedCodex(state?.codex),
      fromServer ?? sanitizedCodex(null),
    );
    if (state) {
      merged.techniques = [...new Set([...merged.techniques, ...state.techniques])];
      merged.xinfas = [...new Set([
        ...merged.xinfas, ...(state.learnedXinfas ?? []),
        ...(state.xinfa ? [state.xinfa] : []),
      ])];
      merged.equip = [...new Set([
        ...merged.equip,
        ...state.equipment
          .map((e) => e.defId ?? EQUIP_DEFS.find((d) => d.name === e.name)?.id ?? "")
          .filter(Boolean),
      ])];
      merged.items = [...new Set([...merged.items, ...Object.keys(state.items)])];
      if (state.sectId) merged.sects = [...new Set([...merged.sects, state.sectId])];
      for (const id of [
        ...(state.recentEvents ?? []),
        ...(state.triggeredEvents ?? []).filter((id) => !id.includes(":")),
      ]) {
        if (id && !merged.events[id]) merged.events[id] = { n: 1, picks: [] };
      }
    }
    return merged;
  }, [state, codexJson]);

  // Event text/choices resolve against the current character; with
  // no character (menu after a reset) a neutral stand-in still lets
  // already-collected entries be read.
  const simState = useMemo<SaveState>(() => state ?? newCharacter({
    gender: "男", startAge: 15, birthplace: "rogue", sectId: null, locked: true,
    root: { name: "三靈根", elements: [] }, physique: { name: "凡體" },
    attrs: { gen: 50, wu: 50, yun: 50, xin: 50 }, rerolls: 0,
  }, "無名道友", 1), [state]);

  // Resolve each opened event once per codex session: random
  // branches and scaled numbers stay stable while reading instead
  // of re-rolling on every idle tick.
  const resolvedCache = useRef(new Map<string, {
    text: string;
    choices: CodexChoiceView[];
    base: SaveState;
  }>());

  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollRef = useRef(0);
  const switchTab = (t: string) => {
    setTab(t);
    setDetail(null);
    savedScrollRef.current = 0;
    requestAnimationFrame(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0; });
  };
  const openDetail = (id: string) => {
    savedScrollRef.current = scrollRef.current?.scrollTop ?? 0;
    setDetail(id);
    requestAnimationFrame(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0; });
  };
  const closeDetail = () => {
    setDetail(null);
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = savedScrollRef.current;
    });
  };

  const seenEventCount = CODEX_EVENTS.filter((e) => codex.events[e.id]).length;
  const seenTechCount = TECHNIQUES.filter((t) => codex.techniques.includes(t.id)).length;
  const seenXinfaCount = XINFAS.filter((x) => codex.xinfas.includes(x.id)).length;
  const seenEquipCount = EQUIP_DEFS.filter((d) => codex.equip.includes(d.id)).length;
  const filteredTechniques = TECHNIQUES
    .filter((t) => techSource === "全部" || t.source === techSource)
    .filter((t) => techRealm === "全部" || t.realmReq === Number(techRealm))
    .filter((t) => techSeen === "全部" || (techSeen === "已學過") === codex.techniques.includes(t.id));
  const filteredXinfas = XINFAS
    .filter((x) => xinfaSource === "全部" || x.source === xinfaSource)
    .filter((x) => xinfaRealm === "全部" || x.realmReq === Number(xinfaRealm))
    .filter((x) => xinfaSeen === "全部" || (xinfaSeen === "已學過") === codex.xinfas.includes(x.id));
  const filteredEquip = EQUIP_DEFS
    .filter((d) => equipSlot === "全部" || d.slot === equipSlot)
    .filter((d) => equipRarity === "全部" || d.rarity === equipRarity)
    .filter((d) => equipRealm === "全部" || d.realmReq === Number(equipRealm))
    .filter((d) => equipSeen === "全部" || (equipSeen === "已取得") === codex.equip.includes(d.id));
  const seenItemCount = Object.values(ITEMS).filter((i) => codex.items.includes(i.id)).length;
  const filteredItems = Object.values(ITEMS)
    .filter((i) => itemKind === "全部" || i.kind === itemKind)
    .filter((i) => itemSeen === "全部" || (itemSeen === "已取得") === codex.items.includes(i.id));
  const realmOptions = (reqs: number[]) => [
    { id: "全部", label: "全部境界" },
    ...[...new Set(reqs)].sort((a, b) => a - b)
      .map((r) => ({ id: String(r), label: `${REALMS[r]?.name ?? ""}期` })),
  ];
  const seenOptions = (seenLabel: string, unseenLabel: string, seen: number, total: number) => [
    { id: "全部", label: `全部 ${seen}/${total}` },
    { id: seenLabel, label: `${seenLabel} ${seen}` },
    { id: unseenLabel, label: `${unseenLabel} ${total - seen}` },
  ];
  const detailEvent = detail?.startsWith("event:")
    ? CODEX_EVENTS.find((e) => e.id === detail.slice(6))
    : undefined;
  const detailTech = detail?.startsWith("tech:")
    ? TECHNIQUES.find((t) => t.id === detail.slice(5))
    : undefined;
  const detailXinfa = detail?.startsWith("xinfa:")
    ? XINFAS.find((x) => x.id === detail.slice(6))
    : undefined;
  const detailEquip = detail?.startsWith("equip:")
    ? EQUIP_DEFS.find((d) => d.id === detail.slice(6))
    : undefined;
  const detailItem = detail?.startsWith("item:")
    ? ITEMS[detail.slice(5)]
    : undefined;

  const manualRows = (m: {
    source: string; sectId?: string; price: number; realmReq: number;
    contribReq?: number; rankReq?: number;
  }): [string, string][] => {
    const rows: [string, string][] = [
      ["來源", manualSourceLabel(m as never)],
      ["需求境界", `${REALMS[m.realmReq]?.name ?? "練氣"}期`],
    ];
    if (m.source === "fate") rows.push(["取得方式", "深入歷練遇機緣秘籍，參悟成功習得（不可購買）"]);
    else if (m.source === "exclusive") {
      rows.push(["取得方式", `拜入${SECTS[m.sectId ?? ""]?.name ?? "該宗門"}，於藏經閣學習`]);
    } else if (m.source === "sect") rows.push(["取得方式", "拜入宗門後於藏經閣學習"]);
    else rows.push(["取得方式", "藏經閣／皇宮／坊市購買"]);
    if (m.price > 0 && m.source !== "fate") rows.push(["價格", `${fmtInt(m.price)} 靈石起（依設施與價格分級浮動）`]);
    if (m.contribReq) rows.push(["貢獻需求", `${fmtInt(m.contribReq)}`]);
    if (m.rankReq) rows.push(["位階需求", m.rankReq >= 2 ? "核心弟子" : "內門弟子"]);
    return rows;
  };

  const milestone = codexMilestone(codex);
  return (
    <div>
      <div className="mb-3 rounded-xl bg-[var(--surface2)] px-3 py-2.5 text-sm leading-6">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-display font-bold text-[var(--gold)]">圖鑑里程碑</span>
          <span className="tag-nowrap tabular-nums text-[var(--dim)]">收集 {milestone.count} 件</span>
          <span className="tag-nowrap font-bold text-emerald-300">
            {milestone.current ? `稱號「${milestone.current.title}」` : "尚無稱號"}
          </span>
          {milestone.next ? (
            <span className="tag-nowrap tabular-nums text-[var(--dim)]">
              距「{milestone.next.title}」還差 {milestone.next.count - milestone.count} 件
            </span>
          ) : (
            <span className="tag-nowrap text-[var(--dim)]">已達最高稱號</span>
          )}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {CODEX_MILESTONES.map((m) => {
            const done = milestone.count >= m.count;
            return (
              <span
                key={m.count}
                className={`rounded-full border px-2 py-0.5 text-xs leading-5 ${done ? "border-amber-400/60 bg-amber-950/50 text-amber-200" : "border-[var(--border)] text-[var(--dim)]"}`}
                title={`${m.title}：收集 ${m.count} 件・修煉+${Math.round((m.cultMul - 1) * 1000) / 10}%・機緣+${Math.round((m.luckMul - 1) * 100)}%`}
              >
                <span className="phrase">{done ? "✓ " : ""}{m.title}</span>
                <span className="phrase tabular-nums"> {m.count}</span>
              </span>
            );
          })}
        </div>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          目前加成：修煉+{Math.round((milestone.cultMul - 1) * 1000) / 10}%・機緣+{Math.round((milestone.luckMul - 1) * 100)}%
          {milestone.next ? `；下一階「${milestone.next.title}」修煉+${Math.round((milestone.next.cultMul - 1) * 1000) / 10}%・機緣+${Math.round((milestone.next.luckMul - 1) * 100)}%` : ""}
          。事件、功法、心法、裝備、物品、宗門都算收集，跨世保留。
        </p>
      </div>
      <div className="mb-3 grid grid-cols-4 gap-1.5">
        {tabs.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => switchTab(t)}
            aria-label={`圖鑑${t}`}
            className={`min-h-9 rounded-full px-1 py-1.5 text-sm font-medium leading-5 ${tab === t ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)] text-[var(--dim)]"}`}
          >
            {t}
          </button>
        ))}
      </div>
      <div ref={scrollRef} className="fixed-scroll scroll-fade h-[52dvh] space-y-2 pr-1">
        {tab === "事件" && !detailEvent && (
          <>
            <CodexProgress label="事件" done={seenEventCount} total={CODEX_EVENTS.length} />
            <FilterBar fields={[
              {
                label: "事件分類", value: eventGroup, onChange: setEventGroup,
                options: [
                  { id: "全部", label: `全部分類 ${seenEventCount}/${CODEX_EVENTS.length}` },
                  ...CODEX_EVENT_GROUPS.map((g) => {
                    const all = CODEX_EVENTS.filter((e) => e.group === g);
                    const seen = all.filter((e) => codex.events[e.id]).length;
                    return { id: g, label: `${g} ${seen}/${all.length}` };
                  }),
                ],
              },
              {
                label: "收集狀態", value: eventSeen, onChange: setEventSeen,
                options: seenOptions("已遇到", "未遇到", seenEventCount, CODEX_EVENTS.length),
              },
            ]} />
            {CODEX_EVENTS
              .filter((e) => eventGroup === "全部" || e.group === eventGroup)
              .filter((e) => eventSeen === "全部"
                || (eventSeen === "已遇到") === !!codex.events[e.id]).length === 0 && (
              <p className="rounded-xl bg-[var(--surface2)] px-3 py-4 text-center text-sm leading-6 text-[var(--dim)]">此篩選下沒有事件。</p>
            )}
            {CODEX_EVENTS
              .filter((e) => eventGroup === "全部" || e.group === eventGroup)
              .filter((e) => eventSeen === "全部"
                || (eventSeen === "已遇到") === !!codex.events[e.id])
              .map((e) => {
                const rec = codex.events[e.id];
                if (!rec) {
                  return (
                    <div
                      key={e.id}
                      className="flex min-h-[64px] items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--border)] bg-black/25 px-3 py-2"
                      aria-label="尚未遇到的事件"
                    >
                      <span className="font-display text-lg font-black tracking-widest text-[var(--dim)]">？？？</span>
                      <span className="phrase text-xs leading-5 text-[var(--dim)]">尚未遇到</span>
                    </div>
                  );
                }
                return (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => openDetail(`event:${e.id}`)}
                    aria-label={`查看事件${e.title}詳細`}
                    className="flex min-h-[64px] w-full items-center gap-2 rounded-xl bg-[var(--surface2)] px-3 py-2 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-display font-bold leading-6">{e.title}</span>
                      <span className="mt-0.5 flex flex-wrap gap-1">
                        <span className="phrase rounded-full bg-black/35 px-1.5 py-0.5 text-[11px] leading-4 text-[var(--dim)]">遇過 {rec.n} 次</span>
                      </span>
                    </span>
                    <ChevronRight size={18} className="shrink-0 text-[var(--dim)]" />
                  </button>
                );
              })}
          </>
        )}
        {tab === "事件" && detailEvent && (() => {
          const rec = codex.events[detailEvent.id];
          let resolved = resolvedCache.current.get(detailEvent.id);
          if (!resolved) {
            const r = detailEvent.resolve(simState);
            resolved = { ...r, base: structuredClone(simState) };
            resolvedCache.current.set(detailEvent.id, resolved);
          }
          const picked = new Set((rec?.picks ?? []).map(normalizePick));
          return (
            <DetailShell
              title={detailEvent.title}
              sub={`${detailEvent.group}・${detailEvent.category}・遇過 ${rec?.n ?? 1} 次`}
              backLabel="返回事件圖鑑"
              onBack={closeDetail}
            >
              <p className="mt-2 whitespace-pre-wrap text-sm leading-6">{resolved.text}</p>
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                以下揭露全部選項（含未選過的）：結果與影響以目前境界／狀態試算，隨機分支每次不同，不保證與實際遭遇相同；標「已選過」的是你曾經選過的選項。
              </p>
              <div className="mt-2 space-y-2">
                {resolved.choices.map((c) => {
                  const impact = choiceImpact(resolved.base, c.apply);
                  const wasPicked = picked.has(normalizePick(c.label));
                  return (
                    <div key={c.label} className="rounded-xl bg-black/30 p-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="min-w-0 flex-1 break-words font-bold leading-6">{c.label}</span>
                        {wasPicked && (
                          <span className="phrase rounded-full bg-[var(--gold)] px-1.5 py-0.5 text-[11px] font-bold leading-4 text-black">已選過</span>
                        )}
                      </div>
                      {(c.hint || c.disabledReason) && (
                        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                          {c.disabledReason ? `目前條件不足：${c.disabledReason}` : `線索：${c.hint}`}
                        </p>
                      )}
                      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
                        <span className="phrase font-medium text-[var(--text)]">可能結果：</span>{c.outcome}
                      </p>
                      {(impact || c.extra.length > 0) && (
                        <p className="mt-1 text-sm leading-6 text-emerald-200/90">
                          <span className="phrase font-medium">影響試算：</span>
                          {[impact, ...c.extra].filter(Boolean).join("；")}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </DetailShell>
          );
        })()}
        {tab === "功法" && !detailTech && (
          <>
            <CodexProgress
              label="功法"
              done={seenTechCount}
              total={TECHNIQUES.length}
            />
            <FilterBar fields={[
              {
                label: "來源", value: techSource, onChange: setTechSource,
                options: [
                  { id: "全部", label: "全部來源" },
                  ...Object.entries(SOURCE_LABEL).map(([id, label]) => ({ id, label })),
                ],
              },
              {
                label: "境界", value: techRealm, onChange: setTechRealm,
                options: realmOptions(TECHNIQUES.map((t) => t.realmReq)),
              },
              {
                label: "收集狀態", value: techSeen, onChange: setTechSeen,
                options: seenOptions("已學過", "未學過", seenTechCount, TECHNIQUES.length),
              },
            ]} />
            {filteredTechniques.length === 0 && (
              <p className="rounded-xl bg-[var(--surface2)] px-3 py-4 text-center text-sm leading-6 text-[var(--dim)]">
                此篩選下沒有功法。
              </p>
            )}
            <div className="grid grid-cols-4 gap-2">
              {filteredTechniques
                .map((t) => {
                  const seen = codex.techniques.includes(t.id);
                  return (
                    <GridCell
                      key={t.id}
                      seen={seen}
                      name={t.name}
                      badge={state?.techniques.includes(t.id) ? "已學" : seen ? "曾學" : undefined}
                      frame={SOURCE_FRAME[t.source] ?? "#5b7267"}
                      icon={<TechniqueIcon id={t.id} size={36} />}
                      onClick={() => openDetail(`tech:${t.id}`)}
                    />
                  );
                })}
            </div>
          </>
        )}
        {tab === "功法" && detailTech && (
          <DetailShell
            title={detailTech.name}
            sub={`${detailTech.element}系・${EFFECT_LABEL[detailTech.effect] ?? detailTech.effect}`}
            backLabel="返回功法圖鑑"
            onBack={closeDetail}
          >
            <div className="mt-2 flex justify-center">
              <TechniqueIcon id={detailTech.id} size={72} />
            </div>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{detailTech.desc}</p>
            <DetailRows rows={[
              ...manualRows(detailTech),
              ["威力", detailTech.effect === "heal"
                ? `恢復氣血上限 ${Math.round(detailTech.power * 100)}%`
                : detailTech.effect === "shield"
                  ? `護盾吸收氣血上限 ${Math.round(detailTech.power * 100)}%`
                  : `×${fmt(detailTech.power)}${detailTech.effect === "dot" ? "（持續傷害）" : ""}`],
              ...(state && detailTech.effect !== "heal" && detailTech.effect !== "shield"
                ? [["目前實際威力", `×${fmt(effectivePower(detailTech, state.realmIdx))}（低境界功法用到高境界會衰減，每高一境約 -13%，下限 35%）`] as [string, string]]
                : []),
              ["消耗靈力", `${detailTech.mp}`],
              ["冷卻", detailTech.cd > 0 ? `${detailTech.cd} 回合` : "無冷卻"],
              ["狀態", state?.techniques.includes(detailTech.id) ? "本世已學，可配置四格技能" : "曾經學過（本世尚未學）"],
            ]} />
          </DetailShell>
        )}
        {tab === "心法" && !detailXinfa && (
          <>
            <CodexProgress
              label="心法"
              done={seenXinfaCount}
              total={XINFAS.length}
            />
            <FilterBar fields={[
              {
                label: "來源", value: xinfaSource, onChange: setXinfaSource,
                options: [
                  { id: "全部", label: "全部來源" },
                  ...Object.entries(SOURCE_LABEL).map(([id, label]) => ({ id, label })),
                ],
              },
              {
                label: "境界", value: xinfaRealm, onChange: setXinfaRealm,
                options: realmOptions(XINFAS.map((x) => x.realmReq)),
              },
              {
                label: "收集狀態", value: xinfaSeen, onChange: setXinfaSeen,
                options: seenOptions("已學過", "未學過", seenXinfaCount, XINFAS.length),
              },
            ]} />
            {filteredXinfas.length === 0 && (
              <p className="rounded-xl bg-[var(--surface2)] px-3 py-4 text-center text-sm leading-6 text-[var(--dim)]">
                此篩選下沒有心法。
              </p>
            )}
            <div className="grid grid-cols-4 gap-2">
              {filteredXinfas
                .map((x) => {
                  const seen = codex.xinfas.includes(x.id);
                  return (
                    <GridCell
                      key={x.id}
                      seen={seen}
                      name={x.name}
                      badge={state?.xinfa === x.id ? "運轉中" : state?.learnedXinfas?.includes(x.id) ? "已學" : seen ? "曾學" : undefined}
                      frame={SOURCE_FRAME[x.source] ?? "#5b7267"}
                      icon={<XinfaIcon id={x.id} size={36} />}
                      onClick={() => openDetail(`xinfa:${x.id}`)}
                    />
                  );
                })}
            </div>
          </>
        )}
        {tab === "心法" && detailXinfa && (
          <DetailShell
            title={detailXinfa.name}
            sub="心法"
            backLabel="返回心法圖鑑"
            onBack={closeDetail}
          >
            <div className="mt-2 flex justify-center">
              <XinfaIcon id={detailXinfa.id} size={72} />
            </div>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{detailXinfa.desc}</p>
            <DetailRows rows={[
              ...manualRows(detailXinfa),
              ["修煉加成", `×${fmt(detailXinfa.cult)}`],
              ["攻擊加成", `×${fmt(detailXinfa.atk)}`],
              ["氣血加成", `×${fmt(detailXinfa.hp)}`],
              ["狀態", state?.xinfa === detailXinfa.id
                ? "本世運轉中"
                : state?.learnedXinfas?.includes(detailXinfa.id)
                  ? "本世已學，可隨時免費切換運轉"
                  : "曾經學過（本世尚未學）"],
            ]} />
          </DetailShell>
        )}
        {tab === "裝備" && !detailEquip && (
          <>
            <CodexProgress
              label="裝備"
              done={seenEquipCount}
              total={EQUIP_DEFS.length}
            />
            <FilterBar fields={[
              {
                label: "部位", value: equipSlot, onChange: setEquipSlot,
                options: [
                  { id: "全部", label: "全部部位" },
                  ...Object.entries(SLOT_LABEL).map(([id, label]) => ({ id, label })),
                ],
              },
              {
                label: "稀有度", value: equipRarity, onChange: setEquipRarity,
                options: [
                  { id: "全部", label: "全部稀有" },
                  ...["常見", "少見", "稀有", "珍稀", "傳說"]
                    .filter((r) => EQUIP_DEFS.some((d) => d.rarity === r))
                    .map((r) => ({ id: r, label: r })),
                ],
              },
              {
                label: "境界", value: equipRealm, onChange: setEquipRealm,
                options: realmOptions(EQUIP_DEFS.map((d) => d.realmReq)),
              },
              {
                label: "收集狀態", value: equipSeen, onChange: setEquipSeen,
                options: seenOptions("已取得", "未取得", seenEquipCount, EQUIP_DEFS.length),
              },
            ]} />
            {filteredEquip.length === 0 && (
              <p className="rounded-xl bg-[var(--surface2)] px-3 py-4 text-center text-sm leading-6 text-[var(--dim)]">
                此篩選下沒有裝備。
              </p>
            )}
            <div className="grid grid-cols-4 gap-2">
              {filteredEquip
                .map((d) => {
                  const seen = codex.equip.includes(d.id);
                  const owned = state?.equipment.some(
                    (e) => e.defId === d.id || e.name === d.name,
                  );
                  const equipped = owned && state?.equipment.some(
                    (e) => (e.defId === d.id || e.name === d.name)
                      && Object.values(state.equipped).includes(e.id),
                  );
                  return (
                    <GridCell
                      key={d.id}
                      seen={seen}
                      name={d.name}
                      badge={equipped ? "已裝備" : owned ? "持有" : seen ? "曾取得" : undefined}
                      frame={RARITY_FRAME[d.rarity] ?? "#5b7267"}
                      icon={<EquipIcon slot={d.slot} grade={d.grade} size={36} name={d.name} variant={d.iconVariant} />}
                      onClick={() => openDetail(`equip:${d.id}`)}
                    />
                  );
                })}
            </div>
          </>
        )}
        {tab === "裝備" && detailEquip && (
          <DetailShell
            title={detailEquip.name}
            sub={`${SLOT_LABEL[detailEquip.slot]}・${detailEquip.rarity}・${detailEquip.grade}`}
            backLabel="返回裝備圖鑑"
            onBack={closeDetail}
          >
            <div className="mt-2 flex justify-center">
              <EquipIcon slot={detailEquip.slot} grade={detailEquip.grade} size={72} name={detailEquip.name} variant={detailEquip.iconVariant} />
            </div>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{detailEquip.desc}</p>
            <DetailRows rows={[
              ["來源", detailEquip.source],
              ["需求境界", `${REALMS[detailEquip.realmReq]?.name}期（同境界或以下正常穿戴）`],
              ["攻擊", `+${fmtInt(detailEquip.atk)}`],
              ["氣血", `+${fmtInt(detailEquip.hp)}`],
              ...(detailEquip.cultMul > 1
                ? [["修煉加成", `+${Math.round((detailEquip.cultMul - 1) * 100)}%`] as [string, string]]
                : []),
              ...(detailEquip.slot === "artifact"
                ? [[
                    "法寶效果",
                    `${detailEquip.kind === "skill" ? "技能傷害類" : "普通攻擊類"}：${detailEquip.kind === "skill" ? "技能" : "普攻"}傷害 +${Math.round((artifactBonusMul(detailEquip) - 1) * 100)}%${detailEquip.kind === "skill" ? "" : "，普攻另回靈力 6"}（只加成對應那一類）`,
                  ] as [string, string]]
                : []),
              ...(state
                ? [[
                    "目前實際發揮",
                    state.realmIdx >= detailEquip.realmReq
                      ? "境界足夠，數值與法寶加成全額發揮"
                      : `跨 ${detailEquip.realmReq - state.realmIdx} 個大境界強穿，只發揮 ${Math.round(crossRealmFactor(state.realmIdx, detailEquip.realmReq) * 100)}% 威力，且有反噬風險（扣氣血、心魔、負傷，嚴重身死）`,
                  ] as [string, string]]
                : []),
            ]} />
          </DetailShell>
        )}
        {tab === "物品" && !detailItem && (
          <>
            <CodexProgress
              label="物品"
              done={seenItemCount}
              total={Object.keys(ITEMS).length}
            />
            <FilterBar fields={[
              {
                label: "分類", value: itemKind, onChange: setItemKind,
                options: [
                  { id: "全部", label: "全部分類" },
                  ...Object.entries(ITEM_KIND_LABEL).map(([id, label]) => ({ id, label })),
                ],
              },
              {
                label: "收集狀態", value: itemSeen, onChange: setItemSeen,
                options: seenOptions("已取得", "未取得", seenItemCount, Object.keys(ITEMS).length),
              },
            ]} />
            {filteredItems.length === 0 && (
              <p className="rounded-xl bg-[var(--surface2)] px-3 py-4 text-center text-sm leading-6 text-[var(--dim)]">此篩選下沒有物品。</p>
            )}
            <div className="grid grid-cols-4 gap-2">
              {filteredItems
                .map((i) => {
                  const seen = codex.items.includes(i.id);
                  const held = state?.items[i.id] ?? 0;
                  return (
                    <GridCell
                      key={i.id}
                      seen={seen}
                      name={i.name}
                      badge={held > 0 ? `持有×${held}` : seen ? "曾取得" : undefined}
                      frame="#5b7267"
                      icon={<ItemIcon id={i.id} size={36} />}
                      onClick={() => openDetail(`item:${i.id}`)}
                    />
                  );
                })}
            </div>
          </>
        )}
        {tab === "物品" && detailItem && (
          <DetailShell
            title={detailItem.name}
            sub={ITEM_KIND_LABEL[detailItem.kind] ?? detailItem.kind}
            backLabel="返回物品圖鑑"
            onBack={closeDetail}
          >
            <div className="mt-2 flex justify-center">
              <ItemIcon id={detailItem.id} size={72} />
            </div>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{detailItem.desc}</p>
            <DetailRows rows={[
              ["出售價格", `${fmtInt(detailItem.price)} 靈石`],
              ...(detailItem.use
                ? [[
                    "服用效果",
                    [
                      detailItem.use.cultivation ? `修為 +${fmtInt(detailItem.use.cultivation)}` : "",
                      detailItem.use.hp ? (detailItem.use.hp > 9000 ? "氣血全復" : `氣血 +${fmtInt(detailItem.use.hp)}`) : "",
                      detailItem.use.mp ? `靈力 +${fmtInt(detailItem.use.mp)}` : "",
                      detailItem.use.heartDemon ? `心魔 ${detailItem.use.heartDemon}` : "",
                      detailItem.use.breakBuff ? `下一次突破成功率 +${detailItem.use.breakBuff}%` : "",
                      detailItem.use.tribBuff ? `下一次渡劫成功率 +${detailItem.use.tribBuff}%` : "",
                    ].filter(Boolean).join("、") || "見說明",
                  ] as [string, string]]
                : []),
              ["目前持有", `${state?.items[detailItem.id] ?? 0}`],
            ]} />
          </DetailShell>
        )}
        {tab === "境界" &&
          REALMS.map((r, i) => (
            <div key={r.name} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-display font-bold">{r.name}{i < 9 ? "（一至九層）" : ""}</span>
                <span className="text-xs text-[var(--dim)]">壽元 {r.lifespan >= 999999 ? "無盡" : `${fmtInt(r.lifespan)} 歲`}</span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]">
                {i === 0 && "引氣入體，踏上仙途。九層圓滿後渡天劫築基。"}
                {i === 1 && "鑄就道基，壽元大增，可御器飛行。"}
                {i === 2 && "凝結金丹，一顆金丹吞入腹，我命由我不由天。"}
                {i === 3 && "破丹成嬰，元嬰出竅，神遊太虛。"}
                {i === 4 && "元神化形，感悟天地法則。"}
                {i === 5 && "煉虛合道，舉手投足皆是神通。"}
                {i === 6 && "肉身與元神合一，法力無邊。"}
                {i === 7 && "大乘圓滿，只待飛升。"}
                {i === 8 && "渡盡天劫，褪去凡胎。"}
                {i === 9 && "位列仙班，長生久視。"}
              </p>
            </div>
          ))}
        {tab === "靈根" && (
          <>
            <div className="rounded-xl bg-emerald-950/50 p-3 text-sm leading-6">
              <div className="font-display font-bold text-[var(--gold)]">洗髓改靈根（有上限，洗不到最好）</div>
              <p className="mt-1 text-[var(--dim)]">
                洗髓丹：丹房以龍涎草＋雪蓮＋火靈芝＋妖丹×2煉製（成功率約42%起、看悟性）、坊市金丹以上險地珍稀上架（約1.2%、價格近萬靈石、需聲望120或貢獻600）、古修洗髓傳承可得。服用二次確認攤開成功率：雜62%／四52%／三40%起（資質越高、洗過越多越低），成功升一階、最高雙靈根，一生丹藥成功至多2次；失敗重傷、心魔+10、修為折損18%，身死約0.8%起。
                改資質機緣（洗髓靈泉、天雷淬體、龍血洗禮、古修傳承，歷練深入險地稀有觸發）最高天靈根；變異、混沌靈根只能出生。本世靈根合計至多改善3階，轉世重骰不保留。
              </p>
            </div>
            {Object.entries(ROOTS).map(([name, r]) => (
            <div key={name} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-display font-bold" style={{ color: r.color }}>{name}</span>
                <span className="text-xs text-[var(--dim)]">修煉速度 ×{fmt(r.cult)}</span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]">{r.desc}</p>
            </div>
            ))}
          </>
        )}
        {tab === "體質" && (
          <>
            <div className="rounded-xl bg-emerald-950/50 p-3 text-sm leading-6">
              <div className="font-display font-bold text-[var(--gold)]">洗髓改體質・凡體覺醒（有上限）</div>
              <p className="mt-1 text-[var(--dim)]">
                洗髓丹成功可讓凡體覺醒（依最強屬性：根骨劍骨、悟性靈秀、氣運通靈、心性玄龜），或中階體質升至純陽之體，最高純陽、一生丹藥體質成功至多1次；成功率凡體58%／中階42%起，失敗重傷、心魔+10、修為折損18%，極低機率身死。
                改資質機緣最高先天道體；荒古聖體、混沌體只能出生。本世體質合計至多改善2階，排行榜靈根體質戰力即時同步，轉世重骰不保留。
              </p>
            </div>
            {Object.entries(PHYSIQUES).map(([name, p]) => (
            <div key={name} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-display font-bold">{name}</span>
                <span className="text-xs text-[var(--dim)]">修煉×{fmt(p.cult)} 攻×{fmt(p.atk)} 血×{fmt(p.hp)} 運×{fmt(p.luck)}</span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]">{p.desc}</p>
            </div>
            ))}
          </>
        )}
        {tab === "出生" &&
          Object.values(BIRTHPLACES).map((b) => (
            <div key={b.id} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-display font-bold">{b.name}</span>
                <span className="text-xs text-[var(--dim)]">修煉×{fmt(b.cult)} 機緣×{fmt(b.luck)}</span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]">{b.desc}</p>
            </div>
          ))}
        {tab === "宗門" && (
          <>
            <CodexProgress label="宗門" done={Object.values(SECTS).filter((s) => codex.sects.includes(s.id)).length} total={Object.values(SECTS).length} />
            {Object.values(SECTS).map((s) => {
              const seen = codex.sects.includes(s.id);
              if (!seen) {
                return (
                  <div key={s.id} className="min-h-[88px] rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface2)]/60 p-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-display font-bold text-[var(--dim)]">？？？</span>
                      <span className="text-xs text-[var(--dim)]">尚未遇見</span>
                    </div>
                    <p className="mt-1 text-sm text-[var(--dim)]">拜入、出生於該宗，或親手開宗後，這裡才會記下它的特色與設施。離宗與轉世都保留。</p>
                  </div>
                );
              }
              const pool = sectFacilityPool(s);
              const nameOf = (f: string) => f === "secret" && s.secretName ? s.secretName : FACILITIES[f]?.name ?? f;
              const missing = ["library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret"].filter((f) => !pool.includes(f));
              return (
                <div key={s.id} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-display font-bold">{s.id === "founded" ? "自建宗門（玩家開宗立派）" : s.id === "alliance" ? "散修聯盟（低門檻保底）" : s.name}</span>
                    <span className="text-xs text-[var(--dim)]">{s.style}・修煉×{fmt(s.cult)}</span>
                  </div>
                  <p className="mt-1 text-sm text-[var(--dim)]">{s.desc}</p>
                  <p className="mt-1 text-sm text-[var(--dim)]"><span className="font-bold text-[var(--gold)]">{s.trait}</span>：{s.traitDesc}</p>
                  <p className="mt-1 text-sm text-[var(--dim)]"><span className="font-bold text-amber-200">代價：</span>{s.tradeoff}</p>
                  {s.id === "founded" ? (
                    <p className="mt-1 text-sm text-[var(--dim)]">初期有任務堂、弟子堂，其餘設施由宗主花靈石興建。</p>
                  ) : (
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      原有設施（內外門皆可直接使用）：{pool.map(nameOf).join("、") || "無"}
                      {missing.length > 0 && <>。沒有 {missing.map((f) => FACILITIES[f]?.name ?? f).join("、")}</>}。
                    </p>
                  )}
                  {s.secretName && <p className="mt-1 text-sm text-emerald-300/90">秘境：{s.secretName}——{s.secretDesc}</p>}
                </div>
              );
            })}
          </>
        )}
        {tab === "地圖" && (
          <>
            <CodexProgress label="地圖" done={state ? LOCATIONS.filter((l) => state.explored.includes(l.id)).length : 0} total={LOCATIONS.length} />
            {LOCATIONS.map((l) => {
            const known = !state || state.explored.includes(l.id);
            const stale = !!state?.intelStale?.includes(l.id);
            return (
              <div key={l.id} className="min-h-[88px] rounded-xl bg-[var(--surface2)] p-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-display font-bold">{known ? `${l.name}${stale ? "（舊情報・待核實）" : ""}` : "？？？"}</span>
                  <span className="text-xs text-[var(--dim)]">兇險 {"◆".repeat(l.danger)}</span>
                </div>
                <p className="mt-1 text-sm leading-6 text-[var(--dim)]">{known ? (stale ? `舊情報可能不準：${l.desc}` : l.desc) : "尚未探索此地。可親自前往探索，或購買情報。"}</p>
              </div>
            );
                      })}
          </>
        )}
      </div>
    </div>
  );
}

export function HelpText() {
  return (
    <div className="space-y-3 text-sm leading-6 text-[var(--dim)]">
      <p><b className="text-[var(--gold)]">《太虛問道錄》</b>——太虛問道，一世修行錄。骰命格投胎、放置修煉、歷練尋機緣、拜入或自創宗門；肉身殞落靈魂尚可轉世，魂飛魄散則最高一世入英靈榜。</p>
      <p><b className="text-[var(--text)]">修煉：</b>放置自動累積修為（離線也算，以目前修煉速度的七成結算、上限 12 小時），短按打坐單次加速（前期點擊收益較低、隨境界成長，放置速率不變），長按打坐（或按「自動修煉」）開啟自動修煉，每 0.4 秒一次點擊收益、按鈕與狀態列明顯標示，再按一次或按「停止」即停；切換分頁、離開視窗或切到背景自動停止，回來不自動續修、需重新長按，自動收益不與離線收益重複計算，速率不快於手動連點且受伺服器時間封頂。年齡：在遊戲中 30 秒一歲，不在遊戲頁面 1 分鐘一歲（離線回來由伺服器時間一次結算、不看手機時鐘，線上／離線切換不重複不遺漏，途中年齡事件排隊呈現；顯示整歲、內部小數保留；離線老化停在壽元前 5 年，不會離線老死，回來壽元將盡會預警）。修煉頁「自身資訊」一處看齊：攻擊力、戰力、氣血靈力、普攻與技能傷害、暴擊率、修煉速度、機緣倍率、突破成功率、年齡壽元、靈根體質、出生宗門心法、心魔業障聲望與魂魄前世，每項只寫一次，換裝備學心法即時更新（排行榜仍只露名稱境界）。修為圓滿按「突破境界」；成功率看修為盈餘、靈根、心魔、業障與丹藥。修煉頁顯示當前修為實際值（一位小數，不縮寫）、圓滿需求、還差多少與進度百分比，進度條與數字即時對上，自動修煉、放置與離線收益累積當下更新。圓滿後放置與打坐仍可繼續累積盈餘（進度條金色段），介面顯示盈餘量、是需求的幾倍與突破機率加成（最高 +8%）；突破成功只扣圓滿需求，盈餘全數保留至下一層／境界，不會被吃掉，失敗則折損需求的 28%（渡劫 42%）。</p>
      <p><b className="text-[var(--text)]">小境界（一至八層）：</b>基礎機率 75%，再加修為盈餘、靈根、心性根骨、出身、破境丹、道侶，扣心魔、業障與功法殘頁（夾限 5%～97%）；按鈕顯示成功率，按下直接判定。成功晉層、氣血靈力盡復、心魔 -5；失敗修為折損約 28%、心魔約 +6（皇族 +8）、休養 3 分鐘。氣血回九成可提前再試。</p>
      <p><b className="text-[var(--text)]">渡劫（九層跨大境界，共九關）：</b>預警條縮盡、落雷前一瞬按「運功護體」，判定嚴苛：太早按真氣消散、稍偏只算勉強護住，紫雷窗口更窄，亂按扣表現；護體表現 ±20%。未擋雷當下扣氣血（普通雷 -{damagePercent(tribulationFormula().damageFraction.missed.normal)}% 上限、紫雷 -{damagePercent(tribulationFormula().damageFraction.missed.purple)}%，勉強護住約減半，普通護體成功仍受微傷、只有完美護體才無傷），準備頁攤開每道實際扣血與總傷害預估。失敗輕則重傷（修為折損、心魔 +12、休養 8 分鐘），重則身死道消——機率開始前顯示，境界越高、心魔業障越重、未擋雷越多、氣血越低越高（低境界不一兩道必死，身死只在失敗結算判定）；護劫丹、護身法寶、道侶護法陣可降低。身死領靈玉轉世。</p>
      <p><b className="text-[var(--text)]">心魔：</b>上限 100，對突破成功率影響封頂（100 約 -17%、皇族約 -22%），主畫面顯示。靜修慢慢消退，凝神丹 -15、論道 -2、宗門療傷 -5。</p>
      <p><b className="text-[var(--text)]">出生與靈玉：</b>每一世開局先給初始隨機命格（免費、不扣次數），之後有 3 次免費重骰（第一世、每次轉世、魂飛魄散後的新人生與直接新人生都重置，伺服器計數、畫面顯示剩餘免費重骰次數），第四次重骰起花靈玉且逐次漲價。永遠不會無法重生：免費重骰還在時先用免費的；尚無命格又靈玉不足時初始命格保底免費；已有命格時可直接確認出生。重置存檔不補免費重骰（防刷），但保底初始命格照樣不會卡死。出生揭曉前隱藏，確認鎖定後揭曉且不能再重骰。出生確認命格後揭曉，各有優劣（圖鑑「出生」）。靈玉右上角、跨世保留，用於重骰；殞落結算可得。靈石是主要貨幣，與靈玉不互換。</p>
      <p><b className="text-[var(--text)]">歷練：</b>大地圖選去處，每區標適合境界、妖獸實力與靈石收益。靈石依區域不隨境界增加：低階區少、高階區多，境界遠高於區域時收益衰減，要依境界換地方；越級去高階區收益照給，但妖獸是該區的絕對實力，先看警告、備丹藥。妖獸氣血與傷害對齊標示境界：同境打得過但有消耗，跨一個大境界一擊約三成氣血、宜繞道（不會一擊秒殺滿血），頂尖敵人明顯高於同境妖獸。遇到妖獸先在額外視窗詢問應戰或逃避（顯示境界、氣血、攻擊、戰力、威脅、弱點與逃避成功率，伺服器判定；敵方戰力與你的戰力同一公式，顯示攻擊就是實際平均傷害；逃避失敗妖獸先手攻擊並進入戰鬥，不會直接死亡），戰鬥中也可逃跑。文字推進、機緣抉擇在額外視窗呈現（完整事件、狀態、選項代價與風險線索，選完回歷練原位）、回合戰鬥（敵人顯示境界、氣血、攻擊、戰力、弱點；進攻／技能四格／背包／逃跑；普攻回靈力續航、技能耗靈力速戰，法寶分普攻類／技能類要取捨）。發現與戰勝所得當下即入背包；靈石返回結算（宗門抽成）。日常、歷練與歲末事件結果都會列出實際取得／失去明細（名稱數量與背包一致），敘述說給的物品必入背包，付出代價也會寫明失去什麼。終止歷練按鈕固定在底欄上方。未知地點自行探索或買情報，舊情報待核實。歷練進行中（含機緣抉擇、妖獸詢問、戰鬥）底部分頁鎖定：其他分頁變灰加鎖，點了會提示先終止歷練或完成抉擇／戰鬥，不能切走打坐、療傷或購物；終止歷練返回後解鎖。離開視窗或重新登入，歷練與鎖定會恢復（抉擇／戰鬥回到安全狀態），終止按鈕照常可用，不會卡死。戰鬥中等待不恢復氣血靈力：每回合結束固定恢復氣血上限0.5%、靈力上限1.5%，普攻另回靈力6，技能耗靈、丹藥恢復，卡在戰鬥畫面等不到回滿；戰後保留當下氣血靈力，不自動回滿，戰鬥外放置恢復照舊。裝備掉落依地圖適合境界與你的境界分層：主要出地圖境界前後、跨一個大境界稀有，再高每多跨一境機率大幅降低（不是完全禁止，初始地圖出元嬰裝備極罕見）；寶箱、機緣、敵人掉落與坊市同一分層，地圖說明標掉落範圍。頂尖敵人固定掉落可跨境，詳情標需求與還差幾境，強穿部分威力＋反噬警告，出售跨境界壓價。終止歷練返回後調息約 25 秒起、深入每層 +10 秒（宗門門規較久、散修較短，上限 5 分鐘），倒數可見，冷卻中不能再進歷練。</p>
      <p><b className="text-[var(--text)]">洗髓丹與改資質機緣：</b>靈根體質出生骰定，但本世可有限改善。洗髓丹珍稀昂貴：丹房稀有材料煉製、坊市金丹以上險地約1.2%上架（近萬靈石、聲望120或貢獻600）、古修洗髓傳承可得；服用二次確認攤開目前資質、可升至哪階、成功率、身死率、失敗後果與本世剩次，成功靈根升一階（最高雙靈根）或體質改善／凡體覺醒（最高純陽之體），一生丹藥成功至多2次，失敗重傷、心魔大增、修為折損，極低機率身死，伺服器結算只算一次。歷練深入險地稀有觸發洗髓靈泉、天雷淬體、龍血洗禮、古修洗髓傳承，選項攤開風險與保命退路，成功最高天靈根／先天道體，失敗重傷甚至身死；變異與混沌靈根、荒古聖體與混沌體只能出生，買不到滿資質。本世靈根至多改善3階、體質至多2階，改善後修煉速度、突破成功率、戰力與排行榜即時更新，轉世重骰不保留。</p>
      <p><b className="text-[var(--text)]">裝備與法寶：</b>統稱裝備，分武器／防具／飾品／法寶與凡器／靈器／寶器／仙器，每件標境界需求與稀有度。法寶再分普通攻擊類（普攻 +18%～65%，普攻另回靈力 6）與技能傷害類（技能 +18%～65%），只加成對應那一類。鐵匠鋪固定配方鍛造基礎裝備：成品名稱、境界、數值、類別、材料、成功率與失敗損耗全寫明，不隨機；其他裝備由歷練掉落、機緣寶箱、頂尖敵人與坊市輪換獲得。圖鑑「裝備」可查全部。</p>
      <p><b className="text-[var(--text)]">跨境界強穿：</b>同境界或以下正常穿戴。跨境界強行穿戴只發揮部分威力（跨一境 55%、跨二境 35%、跨三境以上 20%），並有反噬機率：扣氣血、心魔增加、負傷休養，嚴重可能身死道消。背包詳細攤開反噬與身死機率，須二次確認才穿，判定由伺服器結算，不會誤點暴斃。</p>
      <p><b className="text-[var(--text)]">死亡與轉世：</b>一般死亡是肉身殞落、靈魂尚存、尚可轉世；身死道消指渡劫、不敵頂尖敵人、選錯危險機緣等兇險死亡，靈魂仍可轉世。一次死亡只結算一次，回主畫面後結算彈窗確實關閉，主畫面顯示殘魂待轉世。靈玉自金丹起結算（金丹以下死亡不給靈玉，避免重複兵解刷取），主動兵解七成，自然／戰死／渡劫身死全額。</p>
      <p><b className="text-[var(--text)]">前世積累與魂魄：</b>每世結算累積前世積累，增強後續人生的修煉（最高 +20%）與機緣（最高 +30%），有上限不滾雪球；機緣事件可能遇到前世法寶、回憶起前世功法，機率隨積累與前世境界上升。同一輪人生轉世太多次魂魄會變薄弱（修煉頁與主畫面顯示完整度與約還可轉世幾世；金丹以上殞落損耗較小，低境界兵解損耗最大）。魂魄薄弱後死亡可能魂飛魄散——無法轉世，須開啟新的人生（二次確認），該輪最高一世納入排行榜英靈榜（只顯示名稱、玩家、境界，玩家名稱在個人設置設定）；開啟後是新一輪的第1世（世數重置，不接續舊世數），魂魄重新凝實、約還可轉世世數重新計算，前世積累清零，靈玉保留，免費重骰重置 3 次（初始不扣次數），結算只執行一次。</p>
      <p><b className="text-[var(--text)]">直接開啟新人生：</b>主畫面可直接放棄目前整輪人生重新投胎，不必等此世結束或轉世（二次確認，代價寫清）。直接新人生同樣從新一輪的<b>第1世</b>開始，差別在<b>不會記入英靈榜</b>，目前進度與前世積累清零、魂魄重新凝實，此世不結算靈玉（未領結算一併放棄）；已有靈玉保留，免費重骰照每世規則重置 3 次（初始不扣次數）（須放棄整輪人生、出生前不能連續開啟刷次數）。</p>
      <p><b className="text-[var(--text)]">頂尖敵人與危險機緣：</b>高境界區域有具名頂尖敵人，遭遇前先警告名稱、境界、弱點與掉落裝備線索，可迎戰、觀察弱點、繞道或丟靈石引開（有代價但保命）。危險機緣的風險線索寫在文字裡，選錯可能重傷或引來強敵；不敵時身死道消機率依境界差距、氣血、準備與逃跑次數判定（伺服器結算），不是必死，逃跑成功率也攤開顯示。低境界誤入高區會先警告並給退路。</p>
      <p><b className="text-[var(--text)]">背包：</b>多格預覽（AI 圖案、名稱、數量、稀有框、新物品標記），可依稀有度高→低／低→高／預設排序（同稀有保持原順序）；點格看全名、效果、用途、來源與賣價，可直接服用／出售／裝備。丹房煉丹與鐵匠鋪鍛造同樣方格預覽，格上標材料齊全或缺什麼（紅字），點開看配方、效果、成功率與缺口。數字顯示到小數點後一位（物品個數與靈石靈玉維持整數）。</p>
      <p><b className="text-[var(--text)]">宗門：</b>入宗靠機緣（收徒大典、長老看重、散修聯盟引薦），邀請信到時底部「市」變「宗」，信上先寫明該宗特色、代價與原有設施，再決定拜不拜；婉拒後各宗門共用 30 分鐘冷卻（防刷邀請挑宗門，倒數可見），散修聯盟保底引薦不受冷卻卡死。設施是宗門自己的：每宗原有設施不同、沒有一宗全有（青雲無丹房／藥園、丹霞無鐵匠鋪／演武場、玄天無演武場／藥園、萬獸無丹房／藥園、天機無鐵匠鋪／藥園／演武場、聯盟無秘境），弟子不必、也不能花靈石開啟，沒有的也不能出資增建。宗門頁上方只留一行預覽（宗名・身分・貢獻・聲望），按「展開」在框內捲動看身分晉升、特色代價、原有設施與聲望里程碑，重登預設收合。宗門有的設施內外門弟子皆可直接使用，不分身分、不用等晉升；晉升（內門貢獻 500、核心 1500）是學本宗限定功法心法與鎮派絕學的資格。藏經閣只列本宗可學（通用、宗門傳授、本宗限定），他宗限定與機緣秘籍不顯示，已學心法在背包切換。各宗特色是玩法取捨：青雲試劍台（演武場冷卻 3 分鐘、損血減半）、丹霞藥園丹房（煉丹 +8%、藥園 6 分鐘）、玄天道藏（藏經閣九折、修煉最快、上繳二成）、萬獸鍛器（鍛造 +8%、上繳一成）、天機情報（情報七折）、散修聯盟（坊市不加價、上繳半成）。圖鑑「宗門」遇過才顯示、未遇？？？，離宗轉世保留。未入宗時坊市分頁下方隨時可看「開宗立派」條件面板，四擇三：境界金丹期／聲望 40／靈石儲備 2000／弟子意願 3 人（聲望÷10＋擊殺÷8 取整）任三項達成即可，沒有暗藏的第四必備；每項顯示目前值、門檻、還差多少、未達成影響與已達成幾項，滿三項即可取名開宗，開宗耗費至多 1500 靈石、不足部分追隨者出資補足。自建宗門你是宗主：初期有任務堂、弟子堂，其餘設施花靈石興建（藥園 1200、演武場 1800、丹房／鐵匠鋪 2400、藏經閣 3000、秘境 4500）。聲望可由任務、事件、切磋下棋多路累積。開宗後收弟子：花錢招募、開收徒大典（12 小時一次，聲望與山門等級愈高收愈多）、慕名來投／災民收留／散修帶藝投師／世家送子弟等事件、歷練救人拜師；弟子上限 500，事件來投有伺服器慢速額度防刷。</p>
      <p><b className="text-[var(--text)]">坊市與價格：</b>每 15 分鐘換一批、限量售罄，只顯示上架貨；回春丹與乾糧常駐。商品方格預覽，點開看完整名稱、效果用途、來源、庫存、價格、持有量與換貨倒數，購買在詳細內再按一次確認金額。可加願望清單，上架提醒。靈石購買價格分級調漲，藏經閣功法心法再漲（入門功法約 240 靈石、高階數千至上萬，長期目標）；歷練靈石改依區域，賣價不變。所有購買（坊市、藏經閣、情報）都會先跳確認，寫清價格、現有靈石與購買後剩餘。</p>
      <p><b className="text-[var(--text)]">歲末平安夜限定（12/24 18:00–12/26 23:59 台灣時間）：</b>12 個限定事件（雪夜敲門聲、紅衣老者鹿車、平安果樹、宗門歲末宴、雪地腳印、坊市燈會、凡人村寒妖、心魔送禮、寒潭冰下劍光、同門交換禮物、歲末拍賣殘頁、子時鐘聲），同一世每事件最多一次、每日最多 3 個，由伺服器時間與記錄判定，改手機時鐘、重生重登都不能刷；期間會優先遇到。獎勵以丹藥素材、心境、聲望為主，靈石少量、不給靈玉，每個選項都寫明代價。活動結束後事件下架，已得的平安結與平安靈果保留作紀念；結束前已出現未處理的事件有 24 小時寬限可結算。</p>
      <p><b className="text-[var(--text)]">排行榜與互動：</b>江湖榜平時只顯示名稱與境界；互動累積熟悉度，逐步揭曉宗門（3）、靈根（6）、體質與戰力（10）。英靈榜記錄魂飛魄散者該輪最高一世，只顯示名稱、玩家、境界。點道友可問道、討教（非同步，冷卻 10 分鐘）、邀請即時切磋或五子棋：對方接受後進入對局房，端對端直連同步，失敗自動退伺服器同步不卡房；邀請保留信箱 10 分鐘，離線也收得到。切磋比照妖獸戰鬥（普攻回靈力、四格技能、背包丹藥、棄權取代逃跑），雙方同時選招一起結算，30 秒未選招自動普攻、連續兩回合逾時視同棄權，斷線重連可回對局；點到為止不致死、不掉裝備，丹藥不實際消耗。五子棋 15×15 輪流落子先連五勝，每步 60 秒、逾時寬限 30 秒一次，落子無悔。對局中分頁鎖定。切磋勝者察看對方靈根與體質，五子棋勝者 40% 機率察看（伺服器判定，只給勝者，排行榜同步解鎖）；同對手 15 分鐘內獎勵與熟識度冷卻防刷。博弈已移除，舊戰帖僅供結清。</p>
      <p><b className="text-[var(--text)]">聲望與事件：</b>救人、護村、任務累積聲望，影響長老看重與開宗。日常事件 {LIFE_EVENT_COUNT} 個、歷練事件 {EXPLORE_EVENT_COUNT} 個，依出生、年齡、境界、地區與因果觸發；文字裡的線索就是風險提示。事件不全是好事：劫修、假丹、獸群、毒瘴、陷阱、仇家與走火入魔等負面事件會找上門，同一選項依境界、屬性、聲望、心魔、出生與機率分出成敗，選錯會負傷、滋生心魔、折修為或失靈石（代價有上限、不無預警必死，低境界遇高敵先警告）；逃避、賠付與退讓都是保命退路。歷練中的敵人走正式戰鬥，遭遇窗攤開敵境界、戰力與逃避成功率。</p>
      <p><b className="text-[var(--text)]">圖鑑：</b>事件（日常／歷練／歲末限定／改資質機緣／機緣秘籍／頂尖敵人）、功法、心法、裝備（含法寶）與物品都有收集圖鑑：遇到／學過／取得過才顯示類別、內容與詳細，沒遇到的只顯示？？？不劇透，各分類有收集進度（目前／總數）。事件點開揭露全部選項的可能結果與影響試算（已選過會標記，隨機分支不保證相同）；功法、心法、裝備與物品是方格預覽，點格看來源、需求、威力、消耗、冷卻與法寶實際加成；事件、功法、心法、裝備（含法寶）與物品都可篩選已遇／未遇（未遇只顯示？？？），並可疊加來源、稀有度、境界與分類篩選；篩選列固定在圖鑑頂部，點格看詳細、返回回到原來位置，各分類顯示收集進度（目前／總數）。圖鑑紀錄由伺服器保存、跨世保留，轉世、魂飛魄散、直接新人生與重置存檔都不清除。收集總數達里程碑（30/75/140/220/320）得稱號與小加成（修煉最高+4%、機緣最高+5%）。因果事件：救人、人情、結仇都有後續（來投報恩、人情來討、仇家尋仇），選錯或重傷會留負面後遺拖慢修煉，靜養、丹藥、宗門療傷可恢復；同選項依機率與數值分好壞，提示寫成功率。自建宗門核心弟子有名冊（資質/性格/忠誠/成長），輔導養成長忠誠，忠誠太低生去意、資質太好被挖角。聲望里程碑（20/50/100/200/400/800）得稱號，機緣、收徒大典與供奉有加成。</p>
      <p><b className="text-[var(--text)]">邀請朋友：</b>公開連結是副本、存檔不同步；朋友以協作者「可使用」加入同一空間才同榜聯機。</p>
      <p className="flex items-center gap-1.5 text-[var(--gold)]"><BookOpen size={15} /> 更新：修煉頁數值與資訊合併為「自身資訊」一處；功法、心法、裝備法寶、丹藥物品、煉丹鍛造、坊市與圖鑑方格統一只顯示圖片、名稱與價格／持有狀態，點開詳細才看來源、需求、威力與效果，頁面不再冗長。</p>
    </div>
  );
}

/** Purchase confirmation: price, balance and remainder are explicit
 *  before any spirit stones are spent. */
export function PurchaseConfirm({ title, price, stones, confirmLabel, onConfirm, onCancel }: {
  title: string; price: number; stones: number; confirmLabel: string;
  onConfirm: () => void; onCancel: () => void;
}) {
  const afford = stones >= price;
  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/70 p-4 pb-safe-offset-4 sm:items-center" role="dialog" aria-label={`確認購買${title}`}>
      <div className="rise-in w-full max-w-sm rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="font-display text-lg font-bold leading-7 text-[var(--gold)]">{title}</h2>
        <div className="mt-2 space-y-1 text-sm leading-6">
          <p className="flex justify-between"><span className="text-[var(--dim)]">價格</span><b className="tabular-nums">{fmtInt(price)} 靈石</b></p>
          <p className="flex justify-between"><span className="text-[var(--dim)]">現有靈石</span><span className="tabular-nums">{fmtInt(stones)}</span></p>
          <p className="flex justify-between"><span className="text-[var(--dim)]">購買後剩餘</span><span className={`tabular-nums ${afford ? "" : "font-bold text-red-300"}`}>{afford ? fmtInt(stones - price) : "靈石不足"}</span></p>
        </div>
        <div className="mt-4 flex gap-2">
          <button type="button" aria-label="取消購買" onClick={onCancel} className="min-h-12 flex-1 rounded-xl bg-[var(--surface2)] px-3 py-2 font-bold leading-6">取消</button>
          <button type="button" aria-label={confirmLabel} disabled={!afford} onClick={onConfirm} className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40">
            <span className="phrase">{confirmLabel}</span> <span className="phrase tabular-nums">{fmtInt(price)}靈石</span>
          </button>
        </div>
      </div>
    </div>
  );
}
