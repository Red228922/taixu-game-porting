import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Heart, Store } from "lucide-react";
import { api } from "./api";
import { EQUIP_DEF_BY_ID, ITEMS, REALMS, RECIPES, TECHNIQUES, effectivePower, fmt, fmtInt, uid } from "./game";
import { Modal, PurchaseConfirm, type GameCtx } from "./ui";
import { EquipIcon, ItemIcon, TechniqueIcon } from "./icons";
import { playSfx } from "./audio";

function countdownText(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** One market good, staple or rotating listing, for grid + detail. */
interface MarketGood {
  id: string;
  kind: string;
  refId: string;
  name: string;
  desc: string;
  price: number;
  owned: number;
  /** null = staple corner, never sells out. */
  stock: number | null;
  regionName: string;
  rarity: string;
  gate: string | null;
  wished: boolean;
}

const RARITY_CLASS: Record<string, string> = {
  "珍稀": "bg-amber-500/30 text-amber-200",
  "稀有": "bg-purple-500/30 text-purple-200",
  "少見": "bg-sky-500/25 text-sky-200",
  "常見": "bg-white/10 text-white/60",
};

/** Effect/use text for the detail sheet, from the local game data. */
function effectText(g: MarketGood, realmIdx: number): string {
  if (g.kind === "item") {
    const def = ITEMS[g.refId];
    if (!def) return g.desc;
    if (def.aptitudePill) {
      return "珍稀丹藥，價格昂貴。服用前在背包攤開成功率與風險並二次確認：靈根升一階（最高雙靈根）或體質改善／凡體覺醒（最高純陽之體），一生成功次數有限，洗不到天靈根與先天道體以上；失敗重傷、心魔大增、修為折損，極低機率身死";
    }
    const parts: string[] = [];
    const u = def.use;
    if (u?.hp) parts.push(u.hp >= 999999 ? "服用後氣血全復" : `服用後氣血 +${fmt(u.hp)}`);
    if (u?.mp) parts.push(`靈力 +${fmt(u.mp)}`);
    if (u?.cultivation) parts.push(`修為 +${fmt(u.cultivation)}（隨境界放大）`);
    if (u?.heartDemon) parts.push(`心魔 ${fmt(u.heartDemon)}`);
    if (u?.breakBuff) parts.push(`下一次小境界突破成功率 +${fmt(u.breakBuff)}%`);
    if (u?.tribBuff) parts.push(`下一次渡劫成功率 +${fmt(u.tribBuff)}%`);
    const asInput = RECIPES.filter((r) => (r.inputs[g.refId] ?? 0) > 0)
      .map((r) => r.name.replace("煉製", "").replace("鍛造", ""))
      .join("、");
    if (asInput) parts.push(`煉丹鍛造材料（${asInput}）`);
    if (parts.length === 0) parts.push("可出售換靈石，或留待任務繳交");
    return parts.join("；");
  }
  if (g.kind === "technique") {
    const t = TECHNIQUES.find((x) => x.id === g.refId);
    if (!t) return g.desc;
    return `${t.element}系功法・基礎威力×${fmt(t.power)}・目前威力×${fmt(effectivePower(t, realmIdx))}・耗靈力 ${fmt(t.mp)}${t.cd > 0 ? `・冷卻 ${t.cd} 回合` : "・無冷卻"}。學會後可在修煉頁配置到四式技能格，戰鬥中點放。`;
  }
  if (g.kind === "artifact") {
    const def = EQUIP_DEF_BY_ID[g.refId];
    if (def) {
      return `${REALMS[def.realmReq]?.name}期・${def.grade}${def.kind ? `・${def.kind === "normal" ? "普通攻擊類" : "技能傷害類"}` : ""}：攻擊 +${def.atk}、氣血 +${def.hp}${def.cultMul > 1 ? `、修煉 +${Math.round((def.cultMul - 1) * 100)}%` : ""}。買下即入背包；境界不足強穿只發揮部分威力且有反噬風險。`;
    }
    return "買下即入背包，在背包點開可裝備；護身法寶另可降低渡劫身死機率。";
  }
  if (g.kind === "intel") {
    return "買下後揭曉鄰近險地名稱，兇險與產出以舊記載為準，可能已過時；親自歷練前往可核實修正。";
  }
  return g.desc;
}

/**
 * Rotating market: a fresh batch every 15 minutes of server time, the
 * same batch and global stock for every player. Only listed goods are
 * shown — unlisted goods reveal neither name nor price. 回春丹/乾糧
 * stay in a permanent staple corner so injury never soft-locks.
 * Goods render as a four-column grid of icon + name + price only
 * (stock/owned as a corner badge, no nested scroll box, so no card
 * is ever cut in half); tapping a card opens the full detail sheet
 * (region, rarity, effect, source, stock), and buying needs a
 * second explicit confirmation there.
 */
export function MarketPanel({ ctx }: { ctx: GameCtx }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState("");
  const [pendingBuy, setPendingBuy] = useState<{ id: string; name: string; price: number } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const toastedBucketRef = useRef(0);
  const market = useQuery({
    queryKey: ["market"],
    queryFn: () => api.getMarket({}),
    refetchInterval: 15000,
    staleTime: 5000,
  });
  const data = market.data;

  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const msLeft = data ? data.bucketEndsAt - Date.now() : 0;
  useEffect(() => {
    if (data && msLeft <= 0) void queryClient.invalidateQueries({ queryKey: ["market"] });
  }, [data, msLeft, queryClient]);

  useEffect(() => {
    if (!data || data.wishlistHits <= 0) return;
    if (toastedBucketRef.current === data.bucketEndsAt) return;
    toastedBucketRef.current = data.bucketEndsAt;
    const key = `market-wish-toast-${data.bucketEndsAt}`;
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "1");
    } catch { /* storage unavailable */ }
    ctx.toast(`願望清單上架提醒：本批有 ${data.wishlistHits} 件你關注的貨品！`);
    playSfx("item");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.bucketEndsAt, data?.wishlistHits]);

  const buy = async (listingId: string) => {
    if (busy) return;
    setBusy(listingId);
    try {
      await ctx.saveNow();
      const res = await api.buyMarket({ opId: uid(), listingId });
      if (!res.ok) {
        ctx.toast(res.error ?? "購買失敗。");
      } else {
        if (res.stateJson) ctx.replaceState(res.stateJson);
        playSfx("item");
        ctx.toast(res.message);
      }
      // Refetch so stock/owned in the open detail sheet update at once;
      // the sheet stays open and the countdown keeps running.
      await queryClient.invalidateQueries({ queryKey: ["market"] });
    } catch {
      ctx.toast("購買連線中斷，請確認庫存後再試。");
      await queryClient.invalidateQueries({ queryKey: ["market"] });
    } finally {
      setBusy("");
    }
  };

  const toggleWish = async (wishKey: string, label: string) => {
    try {
      const res = await api.toggleMarketWish({ wishKey });
      if (!res.ok) ctx.toast(res.error ?? "願望清單操作失敗。");
      else ctx.toast(res.wished ? `已關注${label}，上架時提醒你。` : `已取消關注${label}。`);
      await queryClient.invalidateQueries({ queryKey: ["market"] });
    } catch {
      ctx.toast("願望清單操作失敗，請稍後再試。");
    }
  };

  if (!data) {
    return <p className="flex min-h-40 items-center justify-center px-4 text-center text-sm leading-6 text-[var(--dim)]">坊市開市中，攤主們正在上架……</p>;
  }

  const s = ctx.state;
  const staples: MarketGood[] = data.staples.map((g) => ({
    id: g.id, kind: "item", refId: g.refId, name: g.name, desc: g.desc,
    price: g.price, owned: g.owned, stock: null, regionName: "常駐貨架",
    rarity: "", gate: null, wished: false,
  }));
  const listings: MarketGood[] = data.listings.map((g) => ({
    id: g.id, kind: g.kind, refId: g.refId, name: g.name, desc: g.desc,
    price: g.price, owned: g.owned, stock: g.stock, regionName: g.regionName,
    rarity: g.rarity, gate: g.gate, wished: g.wished,
  }));
  // Detail derives from the latest fetch by id, so stock, owned count
  // and price stay live while the sheet is open.
  const selected = [...staples, ...listings].find((g) => g.id === selectedId) ?? null;

  const goodIcon = (g: MarketGood, size: number) => {
    if (g.kind === "item") return <ItemIcon id={g.refId} size={size} />;
    if (g.kind === "technique") return <TechniqueIcon id={g.refId} size={size} />;
    if (g.kind === "artifact") {
      const def = EQUIP_DEF_BY_ID[g.refId];
      if (def) return <EquipIcon slot={def.slot} grade={def.grade} size={size} name={g.name} variant={def.iconVariant} />;
      return <EquipIcon slot="artifact" grade="凡器" size={size} name={g.name} />;
    }
    return (
      <span
        className="flex shrink-0 items-center justify-center rounded-lg bg-black/35 text-[var(--gold)]"
        style={{ width: size, height: size }}
        role="img"
        aria-label={g.name}
      >
        <Store size={Math.round(size / 2)} />
      </span>
    );
  };

  const tag = (text: string, cls: string) => (
    <span className={`tag-nowrap rounded-full px-1.5 py-0.5 text-[11px] font-normal leading-4 ${cls}`}>{text}</span>
  );

  const card = (g: MarketGood) => {
    const soldOut = g.stock !== null && g.stock <= 0;
    return (
      <button
        key={g.id}
        type="button"
        aria-label={`查看${g.name}詳細，${fmtInt(g.price)}靈石${soldOut ? "，已售罄" : g.stock !== null ? `，庫存${g.stock}` : `，持有${g.owned}`}`}
        onClick={() => setSelectedId(g.id)}
        className={`relative flex h-[112px] flex-col items-center justify-center gap-1 rounded-xl bg-[var(--surface2)] px-1 py-1.5 text-center ${soldOut ? "opacity-60" : ""}`}
      >
        {g.wished && (
          <span className="absolute left-1 top-1 z-20 flex h-5 w-5 items-center justify-center rounded-full bg-rose-900/80 text-rose-200">
            <Heart size={12} fill="currentColor" aria-label="願望已上架" />
          </span>
        )}
        <span className={`absolute right-1 top-1 z-20 min-w-7 rounded-full border border-white/25 px-1.5 py-px text-center text-[11px] font-black leading-4 shadow tabular-nums ${soldOut ? "bg-red-950/90 text-red-200" : "bg-black/75 text-white"}`}>
          {g.stock === null ? `×${g.owned}` : soldOut ? "售罄" : `×${g.stock}`}
        </span>
        {goodIcon(g, 40)}
        <span className="flex min-h-8 w-full shrink-0 items-center justify-center break-words text-[13px] font-bold leading-4 line-clamp-2" title={g.name}>{g.name}</span>
        <span className="tag-nowrap rounded-full bg-teal-900/70 px-2 py-0.5 text-[11px] font-bold leading-4 tabular-nums text-teal-100">
          {fmtInt(g.price)} 靈石
        </span>
      </button>
    );
  };

  const selectedSoldOut = selected !== null && selected.stock !== null && selected.stock <= 0;
  const canBuy = selected !== null && !selectedSoldOut && !selected.gate && s.stones >= selected.price && busy === "";

  return (
    <div className="space-y-3">
      {pendingBuy && (
        <PurchaseConfirm
          title={`購買${pendingBuy.name}`}
          price={pendingBuy.price}
          stones={s.stones}
          confirmLabel="確認購買"
          onCancel={() => setPendingBuy(null)}
          onConfirm={() => {
            const p = pendingBuy;
            setPendingBuy(null);
            void buy(p.id);
          }}
        />
      )}
      {selected && (
        <Modal title={selected.name} onClose={() => setSelectedId(null)}>
          <div className="space-y-2.5 text-sm leading-6">
            <div className="flex items-center gap-3">
              {goodIcon(selected, 56)}
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {tag(selected.regionName, "bg-black/35 text-emerald-200")}
                {selected.rarity && tag(selected.rarity, RARITY_CLASS[selected.rarity] ?? "bg-white/10 text-white/60")}
                {selected.wished && tag("願望已上架", "bg-rose-900/70 text-rose-200")}
              </div>
              <span className="tag-nowrap ml-auto rounded-full bg-[var(--surface2)] px-2.5 py-0.5 font-bold tabular-nums">
                持有 ×{selected.owned}
              </span>
            </div>
            {/* Full description in its own scroll box: never truncated. */}
            <p className="fixed-scroll scroll-fade max-h-32 rounded-xl bg-black/25 px-3 py-2">{selected.desc}</p>
            <p><b className="text-[var(--gold)]">效果・用途：</b>{effectText(selected, s.realmIdx)}</p>
            <p className="text-[var(--dim)]">
              <b className="text-[var(--text)]">來源：</b>
              {selected.stock === null
                ? "坊市常駐貨架，療傷不斷貨。"
                : `${selected.regionName}貨源，本批限量上架，售完等下一批。`}
            </p>
            {selected.gate && <p className="font-bold text-red-300">購買資格：{selected.gate}。</p>}
            <div className="grid grid-cols-2 gap-2 text-center">
              <div className="rounded-xl bg-[var(--surface2)] px-2 py-2">
                <div className="text-[11px] leading-4 text-[var(--dim)]">價格</div>
                <div className="tag-nowrap font-black tabular-nums text-[var(--accent)]">{fmtInt(selected.price)} 靈石</div>
              </div>
              <div className="rounded-xl bg-[var(--surface2)] px-2 py-2">
                <div className="text-[11px] leading-4 text-[var(--dim)]">剩餘庫存</div>
                <div className={`tag-nowrap font-black tabular-nums ${selectedSoldOut ? "text-red-300" : "text-amber-200"}`}>
                  {selected.stock === null ? "常駐不斷貨" : selectedSoldOut ? "已售罄" : `${selected.stock} 件`}
                </div>
              </div>
              <div className="rounded-xl bg-[var(--surface2)] px-2 py-2">
                <div className="text-[11px] leading-4 text-[var(--dim)]">現有靈石</div>
                <div className="tag-nowrap font-black tabular-nums">{fmtInt(s.stones)}</div>
              </div>
              <div className="rounded-xl bg-[var(--surface2)] px-2 py-2">
                <div className="text-[11px] leading-4 text-[var(--dim)]">本批換貨倒數</div>
                <div className="tag-nowrap font-black tabular-nums">{countdownText(msLeft)}</div>
              </div>
            </div>
            <div className="flex gap-2 pt-1">
              {selected.stock !== null && (
                <button
                  type="button"
                  aria-label={selected.wished ? `取消關注${selected.name}` : `加入願望清單${selected.name}`}
                  aria-pressed={selected.wished}
                  onClick={() => void toggleWish(`${selected.kind}:${selected.refId}`, selected.name)}
                  className={`flex min-h-12 w-12 shrink-0 items-center justify-center rounded-xl ${selected.wished ? "bg-rose-900/70 text-rose-200" : "bg-[var(--surface2)] text-[var(--dim)]"}`}
                >
                  <Heart size={19} fill={selected.wished ? "currentColor" : "none"} />
                </button>
              )}
              <button
                type="button"
                aria-label={`購買${selected.name}`}
                disabled={!canBuy}
                onClick={() => setPendingBuy({ id: selected.id, name: selected.name, price: selected.price })}
                className="min-h-12 flex-1 rounded-xl bg-[var(--accent)] px-3 py-2 font-bold leading-6 text-[var(--on-accent)] disabled:opacity-40"
              >
                {busy === selected.id
                  ? "購買中…"
                  : selectedSoldOut
                    ? "已售罄"
                    : selected.gate
                      ? "資格不足"
                      : s.stones < selected.price
                        ? `靈石不足（需 ${fmtInt(selected.price)}）`
                        : `購買・${fmtInt(selected.price)} 靈石`}
              </button>
            </div>
          </div>
        </Modal>
      )}
      <div className="flex min-h-11 items-center gap-2 rounded-xl bg-[var(--surface2)] px-3 py-2 text-sm leading-6">
        <Store size={17} className="shrink-0 text-[var(--gold)]" />
        <span className="min-w-0 flex-1 break-words" title={data.regionNames.join("、")}>
          本地貨源：{data.regionNames.join("、") || "鄰近地區"}
        </span>
        <span className="tag-nowrap font-bold tabular-nums text-amber-200">
          換貨 {countdownText(msLeft)}
        </span>
      </div>
      <p className="fixed-scroll scroll-fade max-h-16 rounded-xl bg-black/25 px-3 py-2 text-xs leading-5 text-[var(--dim)]">
        {data.ceremonyText}
      </p>

      <div>
        <div className="mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-2 text-sm font-bold leading-6">
          <span>常駐小區（療傷不斷貨）</span>
          <span className="tag-nowrap text-xs font-normal tabular-nums text-[var(--dim)]">靈石 {fmtInt(s.stones)}</span>
        </div>
        <div className="grid grid-cols-4 gap-2">{staples.map(card)}</div>
      </div>

      <div>
        <div className="mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-2 text-sm font-bold leading-6">
          <span>本批上架（少而精・限量）</span>
          <span className="tag-nowrap text-xs font-normal leading-5 text-[var(--dim)]">每 15 分鐘換一批</span>
        </div>
        {listings.length === 0 ? (
          <div className="flex min-h-32 items-center justify-center rounded-lg bg-[var(--surface2)] px-4 py-3 text-center text-sm leading-6 text-[var(--dim)]">
            本批已售罄或暫無上架，{countdownText(msLeft)} 後換新一批。
          </div>
        ) : (
          /* Plain page-flow grid: cards are never cut by a nested
             scroll box, and the page scrolls as one surface. */
          <div className="grid grid-cols-4 gap-2">{listings.map(card)}</div>
        )}
      </div>

      <div className="rounded-xl bg-[var(--surface2)] p-3">
        <div className="mb-1.5 text-sm font-bold">願望清單・上架提醒</div>
        <div className="flex flex-wrap gap-1.5">
          {data.wishCategories.map((c) => (
            <button
              key={c.key}
              type="button"
              aria-label={c.wished ? `取消關注${c.label}` : `關注${c.label}上架`}
              aria-pressed={c.wished}
              onClick={() => void toggleWish(c.key, c.label)}
              className={`tag-nowrap min-h-10 rounded-full px-3 py-2 text-xs font-bold leading-5 ${c.wished ? "bg-rose-800 text-rose-100" : "bg-black/30 text-[var(--dim)]"}`}
            >
              {c.wished ? "♥ " : ""}{c.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
          點商品看詳細，點心形關注單件貨，上架提醒。
          {s.birthplace === "royal" ? "皇族購物八折。" : s.sectId ? "宗門弟子價格稍優。" : "散修價格較貴。"}
        </p>
      </div>
    </div>
  );
}
