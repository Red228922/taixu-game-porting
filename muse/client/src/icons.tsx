import { useState, type ReactNode } from "react";
import { BookOpen, Gem, Leaf, Package, Pill, Shield, Sparkles, Sword, Zap } from "lucide-react";
import { EQUIP_DEFS, ITEMS, TECHNIQUES, XINFAS, type EquipInstance } from "./game";
import itemsSheet from "./assets/icons-items.webp";
import skillsSheet from "./assets/icons-skills.webp";
import skillsSheetV2 from "./assets/icons-skills-v2.webp";
import equipmentSheet from "./assets/icons-equipment-v2.webp";
import xisuiPillImg from "./assets/xisui-pill.webp";
import spiritStoneImg from "./assets/spirit-stone.webp";
import pinganKnotImg from "./assets/pingan-knot.webp";

// AI-generated icon atlases (one unified style, fixed cell size):
//  - icons-items.webp:     5x4, the 20 items in ITEMS order
//  - icons-skills.webp:    7x3, 14 techniques then 7 xinfa
//  - icons-skills-v2.webp: 8x4, the 20 newer techniques then 10 xinfa
//                          (catalog order after the original 14/7)
//  - icons-equipment-v2.webp: 8x4, two variants per slot
//                          (weapon/armor/accessory/artifact),
//                          rows 凡器/靈器/寶器/仙器
// Sheets are preloaded at module load so grids never flash empty; if a
// sheet fails to load, every icon falls back to a Lucide glyph instead
// of a blank cell.
for (const src of [itemsSheet, skillsSheet, skillsSheetV2, equipmentSheet, xisuiPillImg, spiritStoneImg, pinganKnotImg]) {
  const img = new Image();
  img.src = src;
}

const ITEM_ORDER = [
  "herb_lingcao", "herb_zhuguo", "herb_xuelian", "herb_huolingzhi", "herb_longxian",
  "pill_juqi", "pill_huichun", "pill_ningshen", "pill_pojing", "pill_hujie",
  "pill_jiuzhuan", "mat_yaodan", "mat_shougu", "mat_xuantie", "mat_hanyu",
  "mat_longlin", "loot_pimao", "loot_lingkuang", "loot_gudong", "food_ganliang",
];

function AtlasIcon({ src, cols, rows, index, size, alt, fallback }: {
  src: string; cols: number; rows: number; index: number;
  size: number; alt: string; fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  if (failed || index < 0) {
    return (
      <span
        className="flex shrink-0 items-center justify-center rounded-lg bg-black/35 text-[var(--gold)]"
        style={{ width: size, height: size }}
        role="img" aria-label={alt}
      >
        {fallback}
      </span>
    );
  }
  const col = index % cols;
  const row = Math.floor(index / cols);
  return (
    <span
      className="relative block shrink-0 overflow-hidden rounded-lg bg-[#07120f]"
      style={{ width: size, height: size }}
      role="img" aria-label={alt}
    >
      <img
        src={src}
        alt=""
        draggable={false}
        onError={() => setFailed(true)}
        className="absolute left-0 top-0 max-w-none"
        style={{
          width: size * cols,
          height: size * rows,
          transform: `translate(${-col * size}px, ${-row * size}px)`,
        }}
      />
    </span>
  );
}

/** Single AI icon in the same dark-jade/gold style and fixed box as
 *  the atlases (items added after the 20-cell sheet, and 靈石）.
 *  A load failure swaps in a Lucide glyph — never a blank cell. */
function SingleIcon({ src, size, alt, fallback }: {
  src: string; size: number; alt: string; fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        className="flex shrink-0 items-center justify-center rounded-lg bg-black/35 text-[var(--gold)]"
        style={{ width: size, height: size }}
        role="img" aria-label={alt}
      >
        {fallback}
      </span>
    );
  }
  return (
    <span
      className="relative block shrink-0 overflow-hidden rounded-lg bg-[#07120f]"
      style={{ width: size, height: size }}
      role="img" aria-label={alt}
    >
      <img
        src={src} alt="" draggable={false}
        onError={() => setFailed(true)}
        className="h-full w-full object-cover"
      />
    </span>
  );
}

/** 靈石： its own crystal icon everywhere stones are shown as a
 *  reward/price, instead of a generic gem emoji. */
export function StoneIcon({ size = 24 }: { size?: number }) {
  return (
    <SingleIcon
      src={spiritStoneImg} size={size} alt="靈石"
      fallback={<Gem size={Math.round(size * 0.55)} />}
    />
  );
}

export function ItemIcon({ id, size = 40 }: { id: string; size?: number }) {
  const def = ITEMS[id];
  // 洗髓丹 / 平安結 have their own AI-generated icons in the same
  // style (the 20-cell atlas predates them); fixed size like the rest.
  if (id === "pill_xisui") {
    return (
      <SingleIcon
        src={xisuiPillImg} size={size} alt="洗髓丹"
        fallback={<Pill size={Math.round(size * 0.55)} />}
      />
    );
  }
  if (id === "item_pingan_jie") {
    return (
      <SingleIcon
        src={pinganKnotImg} size={size} alt="平安結"
        fallback={<Sparkles size={Math.round(size * 0.55)} />}
      />
    );
  }
  const fallback = def?.kind === "pill" ? <Pill size={Math.round(size * 0.55)} />
    : def?.kind === "herb" ? <Leaf size={Math.round(size * 0.55)} />
    : def?.kind === "material" ? <Gem size={Math.round(size * 0.55)} />
    : <Package size={Math.round(size * 0.55)} />;
  return (
    <AtlasIcon
      src={itemsSheet} cols={5} rows={4}
      index={id === "item_pingan_guo" ? 1 : ITEM_ORDER.indexOf(id)} size={size}
      alt={def?.name ?? id} fallback={fallback}
    />
  );
}

export function TechniqueIcon({ id, size = 40 }: { id: string; size?: number }) {
  const t = TECHNIQUES.find((x) => x.id === id);
  const idx = TECHNIQUES.findIndex((x) => x.id === id);
  if (idx >= 14) {
    return (
      <AtlasIcon
        src={skillsSheetV2} cols={8} rows={4}
        index={idx - 14} size={size}
        alt={t?.name ?? id} fallback={<Zap size={Math.round(size * 0.55)} />}
      />
    );
  }
  return (
    <AtlasIcon
      src={skillsSheet} cols={7} rows={3}
      index={idx} size={size}
      alt={t?.name ?? id} fallback={<Zap size={Math.round(size * 0.55)} />}
    />
  );
}

export function XinfaIcon({ id, size = 40 }: { id: string; size?: number }) {
  const x = XINFAS.find((v) => v.id === id);
  const idx = XINFAS.findIndex((v) => v.id === id);
  if (idx >= 7) {
    return (
      <AtlasIcon
        src={skillsSheetV2} cols={8} rows={4}
        index={20 + (idx - 7)} size={size}
        alt={x?.name ?? id} fallback={<BookOpen size={Math.round(size * 0.55)} />}
      />
    );
  }
  return (
    <AtlasIcon
      src={skillsSheet} cols={7} rows={3}
      index={idx < 0 ? -1 : 14 + idx} size={size}
      alt={x?.name ?? id} fallback={<BookOpen size={Math.round(size * 0.55)} />}
    />
  );
}

const SLOT_COL: Record<EquipInstance["slot"], number> = {
  weapon: 0, armor: 2, accessory: 4, artifact: 6,
};
const GRADE_ROW: Record<string, number> = { "凡器": 0, "靈器": 1, "寶器": 2, "仙器": 3 };

export function EquipIcon({ slot, grade, size = 40, name, variant }: {
  slot: EquipInstance["slot"]; grade: string; size?: number; name?: string;
  variant?: number;
}) {
  const fallback = slot === "weapon" ? <Sword size={Math.round(size * 0.55)} />
    : slot === "armor" ? <Shield size={Math.round(size * 0.55)} />
    : <Sparkles size={Math.round(size * 0.55)} />;
  // Variant from the catalog when known; otherwise a stable name hash
  // so the same piece always shows the same icon.
  let v = variant;
  if (v === undefined) {
    let h = 0;
    for (const ch of name ?? slot) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v = h % 2;
  }
  return (
    <AtlasIcon
      src={equipmentSheet} cols={8} rows={4}
      index={(GRADE_ROW[grade] ?? 0) * 8 + (SLOT_COL[slot] ?? 0) + (v ? 1 : 0)}
      size={size} alt={name ?? `${grade}裝備`} fallback={fallback}
    />
  );
}

/**
 * Icons for every item / stone / equipment / technique named in a
 * piece of log or reward text, in the order they are mentioned.
 * Log lines are stored as plain text (and old saves restore them),
 * so the icon is derived from the name itself: 發現妖丹 shows the
 * 妖丹 bead, 妖獸皮毛 the pelt, 靈石 the crystal — the same atlas
 * art as the bag, never a generic leaf emoji. Capped so a long
 * outcome cannot push the text around; fixed-size boxes mean no
 * layout shift while the sheets load.
 */
export function MentionIcons({ text, size = 26 }: { text: string; size?: number }) {
  const found: { at: number; key: string; node: ReactNode }[] = [];
  const seen = new Set<string>();
  const add = (at: number, key: string, node: ReactNode) => {
    if (at < 0 || seen.has(key)) return;
    seen.add(key);
    found.push({ at, key, node });
  };
  add(text.indexOf("靈石"), "stone", <StoneIcon size={size} />);
  for (const def of Object.values(ITEMS)) {
    add(text.indexOf(def.name), `item-${def.id}`, <ItemIcon id={def.id} size={size} />);
  }
  for (const t of TECHNIQUES) {
    add(text.indexOf(t.name), `tech-${t.id}`, <TechniqueIcon id={t.id} size={size} />);
  }
  for (const x of XINFAS) {
    add(text.indexOf(x.name), `xinfa-${x.id}`, <XinfaIcon id={x.id} size={size} />);
  }
  // Equipment is named as 品階《名稱》in loot lines; the catalog
  // gives its slot/grade/variant so it matches the bag icon.
  for (const m of text.matchAll(/《([^》]+)》/g)) {
    const def = EQUIP_DEFS.find((d) => d.name === m[1]);
    if (def) {
      add(m.index ?? 0, `equip-${def.id}`, (
        <EquipIcon slot={def.slot} grade={def.grade} size={size} name={def.name} variant={def.iconVariant} />
      ));
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.at - b.at);
  return (
    <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
      {found.slice(0, 6).map((f) => (
        <span key={f.key} className="shrink-0">{f.node}</span>
      ))}
    </span>
  );
}
