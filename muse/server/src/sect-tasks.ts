// Sect task hall （任務堂） rotation: shared pure module. Like the
// market, tasks rotate on server time in 15-minute buckets and are
// generated deterministically from the bucket, so refreshing never
// rerolls them and every disciple sees the same board. Completion
// is settled on the server (claimSectTask) with a per-player claim
// record, so contribution — which gates rank and exclusive arts —
// cannot be farmed by replaying a save. Accepted hunt tasks lock
// their kill baseline server-side and stay claimable for a grace
// window after the bucket turns; everything else expires with the
// bucket.

export const SECT_TASK_BUCKET_MS = 15 * 60 * 1000;
export const SECT_TASK_HUNT_GRACE_MS = 30 * 60 * 1000;

export type SectTaskKind =
  | "submit_material" | "submit_pill" | "hunt" | "mentor" | "patrol";

export interface SectTask {
  /** `${bucket}:${slot}` — regeneration from the key is exact. */
  key: string;
  bucket: number;
  kind: SectTaskKind;
  title: string;
  desc: string;
  itemId: string;
  itemName: string;
  need: number;
  /** hunt: kills required after accepting. */
  kills: number;
  contrib: number;
  stones: number;
  reputation: number;
  expiresAt: number;
}

const MATERIALS: { id: string; name: string; n: [number, number]; value: number }[] = [
  { id: "herb_lingcao", name: "靈草", n: [4, 8], value: 6 },
  { id: "mat_shougu", name: "獸骨", n: [3, 5], value: 12 },
  { id: "loot_pimao", name: "妖獸皮毛", n: [3, 5], value: 18 },
  { id: "herb_zhuguo", name: "朱果", n: [2, 3], value: 25 },
  { id: "loot_lingkuang", name: "靈礦碎片", n: [2, 4], value: 35 },
  { id: "mat_yaodan", name: "妖丹", n: [2, 3], value: 40 },
  { id: "mat_xuantie", name: "玄鐵", n: [2, 3], value: 45 },
  { id: "herb_huolingzhi", name: "火靈芝", n: [1, 2], value: 140 },
  { id: "herb_xuelian", name: "雪蓮", n: [1, 2], value: 160 },
  { id: "mat_hanyu", name: "寒玉", n: [1, 2], value: 220 },
];

const PILLS: { id: string; name: string; n: [number, number]; value: number }[] = [
  { id: "pill_juqi", name: "聚氣丹", n: [2, 4], value: 30 },
  { id: "pill_huichun", name: "回春丹", n: [2, 3], value: 35 },
  { id: "pill_ningshen", name: "凝神丹", n: [1, 3], value: 60 },
  { id: "pill_pojing", name: "破境丹", n: [1, 1], value: 320 },
];

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seedText: string): () => number {
  let h = hashSeed(seedText);
  return () => {
    h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
}

const KINDS: SectTaskKind[] = ["submit_material", "submit_pill", "hunt", "mentor", "patrol"];

/** The four tasks on the board for a bucket. Deterministic. */
export function sectTasksForBucket(bucket: number): SectTask[] {
  const rand = rng(`sect-tasks:${bucket}`);
  const kinds = [...KINDS];
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!];
  }
  const expiresAt = (bucket + 1) * SECT_TASK_BUCKET_MS;
  return kinds.slice(0, 4).map((kind, slot) => {
    const key = `${bucket}:${slot}`;
    const base: SectTask = {
      key, bucket, kind, title: "", desc: "",
      itemId: "", itemName: "", need: 0, kills: 0,
      contrib: 14, stones: 120, reputation: 2, expiresAt,
    };
    if (kind === "submit_material" || kind === "submit_pill") {
      const pool = kind === "submit_material" ? MATERIALS : PILLS;
      const item = pool[Math.floor(rand() * pool.length)]!;
      const need = item.n[0] + Math.floor(rand() * (item.n[1] - item.n[0] + 1));
      const worth = item.value * need;
      return {
        ...base,
        title: kind === "submit_material" ? `上繳素材：${item.name}×${need}` : `上繳丹藥：${item.name}×${need}`,
        desc: kind === "submit_material"
          ? "宗門庫房急需此物，上繳後即結算獎勵。"
          : "丹房人手不足，徵集成品丹藥充實庫存。",
        itemId: item.id, itemName: item.name, need,
        contrib: Math.max(10, Math.min(34, Math.round(8 + worth / 14))),
        stones: Math.round(worth * 1.6) + 40,
        reputation: 2,
      };
    }
    if (kind === "hunt") {
      const kills = 2 + Math.floor(rand() * 3);
      return {
        ...base,
        title: `懸賞討伐：擊敗妖獸×${kills}`,
        desc: "接取後前往歷練擊敗妖獸，回任務堂結算。量力而為，敵不過就繞道。",
        kills,
        contrib: 20 + kills * 3,
        stones: 160 + kills * 60,
        reputation: 4,
      };
    }
    if (kind === "mentor") {
      return {
        ...base,
        title: "輔導弟子：指點同門修行",
        desc: "耗靈力指點弟子堂中的同門，教學相長，心境亦有所得。",
        contrib: 14,
        stones: 80,
        reputation: 3,
      };
    }
    return {
      ...base,
      title: "巡山護陣：巡查山門大陣",
      desc: "巡查山門與護陣節點，耗氣血，可能撞見闖山妖獸另有收穫。",
      contrib: 16,
      stones: 110,
      reputation: 2,
    };
  });
}

export function sectTaskBucket(now: number): number {
  return Math.floor(now / SECT_TASK_BUCKET_MS);
}

/** Regenerate the exact task a key refers to (null when malformed). */
export function sectTaskByKey(key: string): SectTask | null {
  const m = /^(\d+):([0-3])$/.exec(key);
  if (!m) return null;
  const bucket = Number(m[1]);
  return sectTasksForBucket(bucket)[Number(m[2])] ?? null;
}

/** Reward scaling by the claimant's realm: stones grow with the
 *  economy, contribution only gently (rank pace stays earned). */
export function scaledTaskReward(task: SectTask, realmIdx: number) {
  return {
    contrib: task.contrib + realmIdx * 2,
    stones: Math.round(task.stones * (1 + realmIdx * 0.9)),
    reputation: task.reputation,
  };
}
