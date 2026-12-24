// 圖鑑 (codex) collection record: what this player has ever
// encountered across all lives — events met (with the choices they
// picked), techniques / xinfas learned, equipment and items owned.
// Pure module shared by the client (recording + display) and the
// server (sanitizing, merging, persisting in players.codex_json so
// reincarnation, soul-scatter new cycles, direct new lives and even
// a save reset never erase the collection). The record is cosmetic:
// it unlocks codex entries only and grants no gameplay advantage,
// so merges are plain unions and can never lose an entry.

export interface CodexEventRecord {
  /** Times encountered (at least 1 once recorded). */
  n: number;
  /** Choice labels the player has picked for this event. */
  picks: string[];
}

export interface CodexRecord {
  events: Record<string, CodexEventRecord>;
  techniques: string[];
  xinfas: string[];
  /** Equipment catalog def ids ever owned. */
  equip: string[];
  items: string[];
  /** Sect ids ever joined / born into / founded. Kept after leaving
   *  and across reincarnation; unmet sects stay ？？？ in the codex. */
  sects: string[];
}

export function emptyCodex(): CodexRecord {
  return { events: {}, techniques: [], xinfas: [], equip: [], items: [], sects: [] };
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function idList(v: unknown, cap: number): string[] {
  if (!Array.isArray(v)) return [];
  return [
    ...new Set(
      v
        .filter((x): x is string => typeof x === "string" && x.length > 0)
        .map((x) => x.slice(0, 64)),
    ),
  ].slice(0, cap);
}

/** Bound an untrusted codex document (client save / stored JSON). */
export function sanitizedCodex(raw: unknown): CodexRecord {
  const r = obj(raw);
  const events: Record<string, CodexEventRecord> = {};
  for (const [id, v] of Object.entries(obj(r.events)).slice(0, 500)) {
    const rec = obj(v);
    const n = typeof rec.n === "number" && Number.isFinite(rec.n)
      ? Math.max(1, Math.min(99999, Math.floor(rec.n)))
      : 1;
    const picks = Array.isArray(rec.picks)
      ? [
          ...new Set(
            rec.picks
              .filter((p): p is string => typeof p === "string" && p.length > 0)
              .map((p) => p.slice(0, 90)),
          ),
        ].slice(0, 10)
      : [];
    events[id.slice(0, 64)] = { n, picks };
  }
  return {
    events,
    techniques: idList(r.techniques, 200),
    xinfas: idList(r.xinfas, 200),
    equip: idList(r.equip, 300),
    items: idList(r.items, 200),
    sects: idList(r.sects, 20),
  };
}

/** Union of two records; an entry once seen is never un-seen. */
export function mergeCodex(a: CodexRecord, b: CodexRecord): CodexRecord {
  const out = sanitizedCodex(a);
  const other = sanitizedCodex(b);
  for (const [id, rec] of Object.entries(other.events)) {
    const cur = out.events[id];
    if (!cur) out.events[id] = rec;
    else {
      cur.n = Math.max(cur.n, rec.n);
      cur.picks = [...new Set([...cur.picks, ...rec.picks])].slice(0, 10);
    }
  }
  out.techniques = [...new Set([...out.techniques, ...other.techniques])];
  out.xinfas = [...new Set([...out.xinfas, ...other.xinfas])];
  out.equip = [...new Set([...out.equip, ...other.equip])];
  out.items = [...new Set([...out.items, ...other.items])];
  out.sects = [...new Set([...out.sects, ...other.sects])];
  return out;
}

/** Record one encounter (and optionally the choice picked) in place. */
export function recordCodexEvent(
  codex: CodexRecord,
  eventId: string,
  pickLabel?: string,
): void {
  const cur = codex.events[eventId] ?? { n: 0, picks: [] };
  cur.n = Math.min(99999, cur.n + 1);
  if (pickLabel && !cur.picks.includes(pickLabel)) {
    cur.picks = [...cur.picks, pickLabel.slice(0, 90)].slice(0, 10);
  }
  codex.events[eventId] = cur;
}
