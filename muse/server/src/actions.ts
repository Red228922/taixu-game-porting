// Server-authoritative pieces: identity-keyed saves, fate rolling with
// server-counted per-life free rolls (3 every life) and jade, leaderboard field filtering by
// familiarity, and the challenge mailbox (切磋/博弈/下棋) with escrowed
// wagers. Moment-to-moment gameplay state is saved as a versioned JSON
// document; the server recomputes the public summary (realm score etc.)
// from it and bounds-checks the numbers it ranks by.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, gt, gte, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
  BIRTH_DEMON_PER_YEAR, LIFESPAN_BY_REALM, SECT_NAMES, START_PACKAGES, birthState,
  deathJadeReward, derivedServer, lootCompensation, num, readSrvMeta,
  recordSettlementMeta, sanitizeAbsolute, sanitizeTransition, str, summaryFromState,
  writeSrvMeta, type Doc,
} from "./validate";
import { advanceAge, offlineAgeCap, OFFLINE_PROGRESS_PER_SEC } from "./aging";
import {
  applySettlement, breakthroughBase, progressOf, rollSchedule, type Bolt,
} from "./breakthrough";
import { boltRawDamage, TRIBULATION_FORMULA_VERSION } from "./tribulation";
import {
  ITEM_INFO, MARKET_BUCKET_MS, REGION_NAMES, STAPLES, WISH_CATEGORIES,
  gateFor, generateBucketListings, listingCategory, listingVisible,
  localRegions, marketBucket, playerMarkup, validWishKey,
} from "./market";
import {
  EQUIP_DEF_BY_ID, REALM_NAMES, backlashRisk,
  equipRealmReq, forgeSuccessRate,
} from "./equipment";
import {
  EMPTY_LEGACY, TOP_ENEMIES, battleDefeatDeathChance, isVoluntaryDeath,
  legacyFromPoints, legacyPointsForLife, scatterChanceAt, soulStatus,
  soulWearForDeath, type LegacySnapshot,
} from "./reincarnation";
import { enemyStatsFor, fleeChanceFor } from "./cultivation";
import {
  APTITUDE_EVENTS, XISUI_PILL_ID, XISUI_RECIPE, aptitudeEventBonus,
  aptitudeOutlook, elementsForRoot, sanitizedAptitude, xisuiCraftRate,
  type AptitudeOutlook, type AptitudeSource, type AptitudeStateLike,
  type AptitudeTarget,
} from "./aptitude";
import { sanitizedLegacy } from "./validate";
import { mergeCodex, sanitizedCodex } from "./codex";
import {
  DUEL_INVITE_TTL_MS, DUEL_READY_TTL_MS, DUEL_ROUND_MS, GOMOKU_GRACE_MS,
  GOMOKU_MOVE_MS, GOMOKU_REVEAL_CHANCE, GOMOKU_SIZE, PAIR_REWARD_COOLDOWN_MS,
  fighterFromState, gomokuWins, newGomokuState, resolveDuelRound,
  validateDuelMove, type DuelMove, type DuelState, type Fighter,
  type GomokuState,
} from "./duel";
import {
  FATE_TECHNIQUES, FATE_XINFAS, sectRankFor,
} from "./manuals";
import {
  DISCIPLE_POOLS, DISCIPLE_TALK_COOLDOWN_MS, affinityTier,
  discipleAptitudeLabel, rotatingDisciples,
} from "./sect-people";
import {
  SECT_TASK_HUNT_GRACE_MS, scaledTaskReward, sectTaskBucket, sectTaskByKey,
  sectTasksForBucket,
} from "./sect-tasks";
import {
  FACILITY_NAMES, FACILITY_UNLOCK_COST, FOUNDED_INITIAL_FACILITIES,
  SECT_FACILITIES, facilityUnlocked,
} from "./facilities";
import {
  taipeiDay, XMAS_BELL_END_MS, XMAS_BELL_START_MS, XMAS_CLAIM_GRACE_MS,
  XMAS_DAILY_CAP, XMAS_END_MS, XMAS_EVENT_IDS, XMAS_START_MS, xmasWindowOpen,
} from "./limited-events";

/** Free fate REROLLS every life: the initial fate is rolled free
 *  and does not consume one; then 3 free rerolls, and the 4th
 *  reroll onward costs jade (escalating). freeRolls counts the
 *  free rerolls remaining. */
const FREE_ROLLS_PER_LIFE = 3;
/** Marker offset distinguishing allowances granted under the
 *  free-reroll rule from the old initial+rereolls-combined rule,
 *  so a mid-roll legacy player is topped up exactly once. */
const FREE_ROLL_MARKER_OFFSET = 1_000_000;
const freeRollMarker = (life: number) => life + FREE_ROLL_MARKER_OFFSET;
const BIRTH_GRANT_COOLDOWN_MS = 24 * 3600 * 1000;
const OFFLINE_CAP_SEC = 12 * 3600;
const INTERACT_COOLDOWN_MS = 10 * 60 * 1000;
/** 婉拒宗門邀請後的共用冷卻（各宗門共用，防刷邀請挑宗門）。 */
const SECT_DECLINE_COOLDOWN_MS = 30 * 60 * 1000;

/** Why a facility cannot be used, in the player's terms: facilities
 *  are the sect's own — a disciple never pays stones to open one,
 *  and rank never gates them. Either this sect simply does not
 *  have it, or (founded sect) the master has not built it yet. */
function facilityGateMessage(
  state: Record<string, unknown>,
  facility: string,
): string {
  const name = FACILITY_NAMES[facility] ?? facility;
  const sectId = typeof state.sectId === "string" ? state.sectId : "";
  if (sectId === "founded") {
    return `${name}尚未興建：你是宗主，可在宗門分頁花靈石興建自家設施。`;
  }
  if (!(SECT_FACILITIES[sectId] ?? []).includes(facility)) {
    return `本宗原有設施中沒有${name}，弟子也無權出資增建；想用只能靠坊市買成品或改投他宗。`;
  }
  return `${name}是宗門原有設施，內外門弟子皆可直接使用，不必花靈石開啟。`;
}

type PlayerRow = typeof schema.players.$inferSelect;

function identity(ctx: Ctx): { id: string; canWrite: boolean } {
  const v = ctx.viewer;
  // No verified viewer: never a writable shared row.
  if (!v) return { id: "readonly:no-viewer", canWrite: false };
  if (v.source === "peer") return { id: `peer:${v.museId}`, canWrite: v.role !== "view" };
  if (v.source === "cloudflare") {
    // Public-link guests: shareId identifies the share, and its
    // per-guest uniqueness is not guaranteed by the platform
    // contract, so a writable guest row keyed by it could be shared
    // (and overwritten) by every guest on the link. Guests are
    // read-only; the owner arriving via the link keeps a writable
    // row only their owner token can reach. Real players use their
    // peer/owner identities above.
    return v.isOwner === true
      ? { id: `guest:${v.shareId}`, canWrite: true }
      : { id: `readonly:guest:${v.shareId}`, canWrite: false };
  }
  if (v.onBehalfOf) return { id: `peer:${v.onBehalfOf.museId}`, canWrite: v.onBehalfOf.role !== "view" };
  // Only the verified owner maps to the owner row. A delegate context
  // without onBehalfOf (group chat / circle work started by no single
  // member) carries the owner's userId but is not the owner: it gets a
  // separate read-only identity, never the owner's save.
  if (v.isOwner === true) return { id: `owner:${v.userId}`, canWrite: true };
  return { id: `readonly:delegate:${v.userId}`, canWrite: false };
}

/** Opaque per-Space player handle: random, unrelated to the raw
 *  owner:/peer: platform id, and the only identifier other players
 *  ever receive. interact/inviteDuel resolve it back server-side. */
function newHandle(): string {
  const chunk = () => Math.random().toString(36).slice(2, 10);
  return `dao-${chunk()}${chunk()}`;
}

/** Assign a handle to a stored row that predates the column (CAS on
 *  the empty handle, so concurrent assigners converge on one). */
async function ensureHandle(ctx: Ctx, row: PlayerRow): Promise<string> {
  if (row.handle) return row.handle;
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 3; attempt++) {
    const handle = newHandle();
    try {
      const claimed = await db.update(schema.players)
        .set({ handle })
        .where(and(eq(schema.players.id, row.id), eq(schema.players.handle, "")))
        .returning({ handle: schema.players.handle });
      if (claimed.length > 0) return handle;
    } catch {
      // Unique-index collision on the random handle: retry fresh.
      continue;
    }
    const fresh = await db.select().from(schema.players)
      .where(eq(schema.players.id, row.id)).get();
    if (fresh?.handle) return fresh.handle;
    if (!fresh) break;
  }
  return "";
}

/** Resolve a client-presented handle to the internal player id.
 *  Raw owner:/peer: ids are never accepted as handles. */
async function resolveHandle(ctx: Ctx, handle: string): Promise<string | null> {
  if (!handle.startsWith("dao-")) return null;
  const row = await ctx.db<typeof schema>().select()
    .from(schema.players)
    .where(eq(schema.players.handle, handle))
    .get();
  return row?.id ?? null;
}

/** Alias for legacy inbox ids that embed a raw player id
 *  (msg-owner:…-op): clients only ever see this hash, and
 *  claim/respond resolve it by scanning the recipient's own rows. */
function inboxAlias(rawId: string): string {
  if (!rawId.includes(":")) return rawId;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < rawId.length; i++) {
    const c = rawId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `inbox-${h1.toString(36)}${h2.toString(36)}`;
}

async function resolveInboxChallenge(ctx: Ctx, presented: string, toId: string) {
  const db = ctx.db<typeof schema>();
  if (!presented.startsWith("inbox-")) {
    return db.select().from(schema.challenges)
      .where(eq(schema.challenges.id, presented)).get();
  }
  const rows = await db.select().from(schema.challenges)
    .where(eq(schema.challenges.toId, toId)).limit(100);
  return rows.find((r) => inboxAlias(r.id) === presented);
}

async function resolveInboxMessage(ctx: Ctx, presented: string, toId: string) {
  const db = ctx.db<typeof schema>();
  if (!presented.startsWith("inbox-")) {
    return db.select().from(schema.messages)
      .where(eq(schema.messages.id, presented)).get();
  }
  const rows = await db.select().from(schema.messages)
    .where(eq(schema.messages.toId, toId)).limit(100);
  return rows.find((r) => inboxAlias(r.id) === presented);
}

async function ensurePlayer(ctx: Ctx, id: string, canWrite: boolean): Promise<PlayerRow> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.players).where(eq(schema.players.id, id)).get();
  if (existing) {
    if (!existing.handle && canWrite) {
      const handle = await ensureHandle(ctx, existing);
      if (handle) return { ...existing, handle };
    }
    return existing;
  }
  const now = Date.now();
  const row = {
    id,
    handle: newHandle(),
    displayName: "",
    stateJson: null,
    codexJson: "{}",
    pendingFateJson: null,
    freeRolls: FREE_ROLLS_PER_LIFE,
    freeRollsForLife: freeRollMarker(1),
    jade: 30,
    lives: 0,
    realmScore: 0,
    realmLabel: "",
    sectName: "",
    rootGrade: "",
    physiqueName: "",
    power: 0,
    lastSeenAt: now,
    updatedAt: now,
  };
  if (canWrite) {
    await db.insert(schema.players).values(row).onConflictDoNothing();
    const inserted = await db.select().from(schema.players).where(eq(schema.players.id, id)).get();
    if (inserted) return inserted;
  }
  return row as PlayerRow;
}

function objCooldown(state: Record<string, unknown>, key: string): unknown {
  const cd = state.cooldowns;
  return cd && typeof cd === "object" ? (cd as Record<string, unknown>)[key] : undefined;
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The free-reroll allowance for the life currently being rolled
 * (upcoming life = lives + 1). Granted exactly once per life, keyed
 * by freeRollsForLife: first life, every reincarnation, scattered
 * new cycle and direct new life all reset to 3 free rerolls (the
 * initial fate itself is always free and consumes none), while a
 * refresh, re-entering the birth screen or resetSave can never
 * refill it (resetSave pins the marker to the upcoming life).
 *
 * Legacy allowances (marker without the offset, from when the
 * initial roll consumed one of the 3) are topped up once: a player
 * mid-roll keeps any leftover and gains the reroll the old rule
 * charged for the initial fate (3 minus rerolls already made).
 */
function freeRollAllowance(me: PlayerRow): {
  freeRolls: number;
  forLife: number;
  changed: boolean;
} {
  const forLife = me.lives + 1;
  const marker = freeRollMarker(forLife);
  if (me.freeRollsForLife === marker) {
    return { freeRolls: me.freeRolls, forLife: marker, changed: false };
  }
  const fate = parseJson(me.pendingFateJson);
  let freeRolls = FREE_ROLLS_PER_LIFE;
  if (fate && fate.locked !== true) {
    const rerollsMade = Math.floor(num(fate.rerolls));
    freeRolls = Math.min(
      FREE_ROLLS_PER_LIFE,
      Math.max(me.freeRolls, Math.max(0, FREE_ROLLS_PER_LIFE - rerollsMade)),
    );
  } else if (fate) {
    // Fate already locked: no reroll is possible, keep the count as
    // is; confirmBirth ends the allowance and the next life grants.
    freeRolls = me.freeRolls;
  }
  return { freeRolls, forLife: marker, changed: true };
}

/** Persist a pending per-life allowance grant (CAS on the exact
 *  previous allowance/fate, so concurrent grants/rolls cannot
 *  double-grant). Returns the allowance now in force. Callers only
 *  invoke this in a rolling phase (unborn or dead), never mid-life. */
async function ensureFreeRollAllowance(
  ctx: Ctx,
  me: PlayerRow,
  canWrite: boolean,
): Promise<{ freeRolls: number; forLife: number }> {
  const allowance = freeRollAllowance(me);
  if (!allowance.changed || !canWrite) return allowance;
  const claimed = await ctx
    .db<typeof schema>()
    .update(schema.players)
    .set({
      freeRolls: allowance.freeRolls,
      freeRollsForLife: allowance.forLife,
      updatedAt: Date.now(),
    })
    .where(and(
      eq(schema.players.id, me.id),
      eq(schema.players.freeRolls, me.freeRolls),
      eq(schema.players.freeRollsForLife, me.freeRollsForLife),
      me.pendingFateJson === null
        ? sql`${schema.players.pendingFateJson} IS NULL`
        : eq(schema.players.pendingFateJson, me.pendingFateJson),
    ))
    .returning({ freeRolls: schema.players.freeRolls });
  if (claimed.length > 0) return allowance;
  // Lost a race: report whatever allowance is actually stored now.
  const fresh = await ctx.db<typeof schema>().select().from(schema.players)
    .where(eq(schema.players.id, me.id)).get();
  return fresh
    ? { freeRolls: fresh.freeRolls, forLife: fresh.freeRollsForLife }
    : allowance;
}

/** Idempotency, scoped to the player: a replayed op id returns its
 *  recorded result only for the player who first used it. */
async function replayed(
  ctx: Ctx,
  opId: string,
  playerId: string,
): Promise<Record<string, unknown> | null> {
  const db = ctx.db<typeof schema>();
  const scoped = await db
    .select()
    .from(schema.ops)
    .where(eq(schema.ops.opId, `${playerId}:${opId}`))
    .get();
  if (scoped) return parseJson(scoped.resultJson);
  // Legacy unscoped rows: honour only for their original player.
  const legacy = await db
    .select()
    .from(schema.ops)
    .where(eq(schema.ops.opId, opId))
    .get();
  return legacy && legacy.playerId === playerId ? parseJson(legacy.resultJson) : null;
}

async function recordOp(ctx: Ctx, opId: string, playerId: string, result: Record<string, unknown>) {
  await ctx
    .db<typeof schema>()
    .insert(schema.ops)
    .values({
      opId: `${playerId}:${opId}`,
      playerId,
      resultJson: JSON.stringify(result),
      createdAt: Date.now(),
    })
    .onConflictDoNothing();
}

/** Append to the jade ledger; every server-side jade change is recorded. */
async function recordJade(
  ctx: Ctx,
  playerId: string,
  delta: number,
  balance: number,
  reason: string,
  opId: string,
) {
  if (delta === 0) return;
  await ctx
    .db<typeof schema>()
    .insert(schema.jadeLedger)
    .values({
      id: `${playerId}:${reason}:${opId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      playerId,
      delta,
      balance,
      reason,
      opId,
      createdAt: Date.now(),
    })
    .onConflictDoNothing();
}

async function lastJadeAt(ctx: Ctx, playerId: string, reason: string): Promise<number> {
  const row = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.jadeLedger)
    .where(and(eq(schema.jadeLedger.playerId, playerId), eq(schema.jadeLedger.reason, reason)))
    .orderBy(desc(schema.jadeLedger.createdAt))
    .get();
  return row?.createdAt ?? 0;
}

/** Atomic conditional jade debit: returns the new balance, or null if
 *  the balance was insufficient at write time (concurrent calls cannot
 *  double-spend the same jade). */
async function debitJade(ctx: Ctx, playerId: string, amount: number): Promise<number | null> {
  if (amount <= 0) {
    const row = await ctx.db<typeof schema>().select().from(schema.players)
      .where(eq(schema.players.id, playerId)).get();
    return row?.jade ?? null;
  }
  const rows = await ctx
    .db<typeof schema>()
    .update(schema.players)
    .set({ jade: sql`${schema.players.jade} - ${amount}`, updatedAt: Date.now() })
    .where(and(eq(schema.players.id, playerId), gte(schema.players.jade, amount)))
    .returning({ jade: schema.players.jade });
  return rows[0]?.jade ?? null;
}

async function creditJade(ctx: Ctx, playerId: string, amount: number): Promise<number> {
  const rows = await ctx
    .db<typeof schema>()
    .update(schema.players)
    .set({ jade: sql`${schema.players.jade} + ${amount}`, updatedAt: Date.now() })
    .where(eq(schema.players.id, playerId))
    .returning({ jade: schema.players.jade });
  return rows[0]?.jade ?? 0;
}

async function bumpFamiliarity(ctx: Ctx, fromId: string, toId: string) {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  await db
    .insert(schema.familiarity)
    .values({ fromId, toId, count: 1, lastAt: now })
    .onConflictDoUpdate({
      target: [schema.familiarity.fromId, schema.familiarity.toId],
      set: { count: sql`${schema.familiarity.count} + 1`, lastAt: now },
    });
}

/** Credit stones/cultivation directly into a stored save document.
 *  Conditional on the exact stored document with retries, so a
 *  concurrent save cannot be overwritten or a reward lost/duplicated. */
async function creditState(ctx: Ctx, playerId: string, stones: number, cultivation: number) {
  if (stones === 0 && cultivation === 0) return;
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await db.select().from(schema.players).where(eq(schema.players.id, playerId)).get();
    const state = parseJson(row?.stateJson ?? null);
    if (!row || !state) return;
    state.stones = Math.max(0, num(state.stones) + stones);
    state.cultivation = Math.max(0, num(state.cultivation) + cultivation);
    const claimed = await db
      .update(schema.players)
      .set({ stateJson: JSON.stringify(state), updatedAt: Date.now() })
      .where(and(eq(schema.players.id, playerId), eq(schema.players.stateJson, row.stateJson ?? "")))
      .returning({ id: schema.players.id });
    if (claimed.length > 0) return;
  }
}


// ---- Reincarnation state machine (soul / legacy / death settlement) ----

type ReincRow = typeof schema.playerReincarnation.$inferSelect;

function legacySnapshot(row: ReincRow): LegacySnapshot {
  const stored = parseJson(row.legacyJson) ?? {};
  return sanitizedLegacy({ ...stored, points: row.legacyPoints });
}

function reincSummary(row: ReincRow) {
  const legacy = legacySnapshot(row);
  const status = soulStatus(row.soulIntegrity);
  return {
    playerName: row.playerName,
    cycle: row.cycle,
    cycleLives: row.cycleLives,
    soulIntegrity: row.soulIntegrity,
    soulLabel: status.label,
    soulDesc: status.desc,
    estLivesLeft: status.estLivesLeft,
    scatterChance: status.scatterChance,
    legacyPoints: legacy.points,
    legacyLevel: legacy.level,
    legacyCultMul: legacy.cultMul,
    legacyLuckMul: legacy.luckMul,
    bestName: row.bestName,
    bestRealmLabel: row.bestRealmLabel,
    deathStatus: row.deathStatus,
    deathOutcome: row.deathOutcome,
    deathReward: row.deathReward,
  };
}

const reincSchema = z.object({
  playerName: z.string(),
  cycle: z.number(),
  cycleLives: z.number(),
  soulIntegrity: z.number(),
  soulLabel: z.string(),
  soulDesc: z.string(),
  estLivesLeft: z.number(),
  scatterChance: z.number(),
  legacyPoints: z.number(),
  legacyLevel: z.number(),
  legacyCultMul: z.number(),
  legacyLuckMul: z.number(),
  bestName: z.string(),
  bestRealmLabel: z.string(),
  deathStatus: z.string(),
  deathOutcome: z.string(),
  deathReward: z.number(),
});

/** Create the reincarnation record on first use. Existing players are
 *  seeded from their current life without retroactive punishment:
 *  soul wear is estimated gently and never starts in the scatter band. */
async function ensureReincarnation(
  ctx: Ctx, id: string, me: PlayerRow, canWrite: boolean,
): Promise<ReincRow> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.playerReincarnation)
    .where(eq(schema.playerReincarnation.playerId, id)).get();
  if (existing) return existing;
  const stored = parseJson(me.stateJson);
  const clean = stored ? sanitizeAbsolute(stored) : null;
  const summary = clean ? summaryFromState(clean) : null;
  const completedDeaths = Math.max(0, me.lives - (clean && clean.dead !== true ? 1 : 0));
  const realmIdx = clean ? Math.floor(num(clean.realmIdx)) : 0;
  const stats = (clean?.stats ?? {}) as Record<string, unknown>;
  const legacyPoints = clean
    ? legacyPointsForLife({
        realmIdx, layer: Math.floor(num(clean.layer, 1)),
        kills: Math.floor(num(stats.kills)),
        explorations: Math.floor(num(stats.explorations)),
        breakthroughs: Math.floor(num(stats.breakthroughs)),
      })
    : 0;
  const equipment = Array.isArray(clean?.equipment) ? clean.equipment as Record<string, unknown>[] : [];
  const row: ReincRow = {
    playerId: id,
    playerName: clean ? str(clean.playerName, "", 16) : "",
    cycle: 1,
    cycleLives: Math.max(clean ? 1 : 0, me.lives),
    soulIntegrity: Math.max(40, 100 - completedDeaths * 8),
    bestName: summary?.displayName ?? "",
    bestRealmLabel: summary?.realmLabel ?? "",
    bestRealmScore: summary?.realmScore ?? 0,
    bestLife: clean ? Math.floor(num(clean.life, me.lives)) : 0,
    legacyPoints,
    legacyJson: JSON.stringify({
      points: legacyPoints,
      bestRealmIdx: realmIdx,
      pastEquipDefIds: equipment.map((e) => str(e.defId)).filter(Boolean).slice(0, 24),
      pastEquipNames: equipment.map((e) => str(e.name)).filter(Boolean).slice(0, 24),
      pastTechniques: Array.isArray(clean?.techniques) ? clean.techniques : [],
      pastXinfa: Array.isArray(clean?.learnedXinfas) ? clean.learnedXinfas.map((x) => str(x)) : clean?.xinfa ? [str(clean.xinfa)] : [],
    }),
    deathId: "",
    deathStatus: clean?.dead === true ? "dead_unsettled" : "alive",
    deathReward: 0,
    deathOutcome: "",
    updatedAt: Date.now(),
  };
  if (canWrite) {
    await db.insert(schema.playerReincarnation).values(row).onConflictDoNothing();
    const inserted = await db.select().from(schema.playerReincarnation)
      .where(eq(schema.playerReincarnation.playerId, id)).get();
    if (inserted) return inserted;
  }
  return row;
}

// ---- Fate rolling (server-side so per-life free rolls / jade cannot be faked) ----

const ROOTS: { name: string; weight: number; elements: string[] }[] = [
  { name: "雜靈根", weight: 30, elements: ["金", "木", "水", "火", "土"] },
  { name: "四靈根", weight: 26, elements: ["木", "水", "火", "土"] },
  { name: "三靈根", weight: 22, elements: ["金", "水", "木"] },
  { name: "雙靈根", weight: 13, elements: ["水", "木"] },
  { name: "天靈根", weight: 5.5, elements: ["火"] },
  { name: "變異靈根", weight: 2.8, elements: ["雷"] },
  { name: "混沌靈根", weight: 0.7, elements: ["混沌"] },
];
const PHYSIQUES: { name: string; weight: number }[] = [
  { name: "凡體", weight: 42 },
  { name: "靈秀之體", weight: 18 },
  { name: "劍骨之體", weight: 10 },
  { name: "玄龜之體", weight: 10 },
  { name: "通靈之體", weight: 8 },
  { name: "純陽之體", weight: 5 },
  { name: "先天道體", weight: 4 },
  { name: "荒古聖體", weight: 2 },
  { name: "混沌體", weight: 1 },
];
const BIRTHPLACES: { id: string; weight: number }[] = [
  { id: "sect", weight: 30 },
  { id: "rogue", weight: 30 },
  { id: "family", weight: 17 },
  { id: "village", weight: 15 },
  { id: "royal", weight: 8 },
];
const SECT_IDS = ["qingyun", "danxia", "xuantian", "wanshou", "tianji"];

function pickWeighted<T extends { weight: number }>(items: T[]): T {
  const total = items.reduce((s, i) => s + i.weight, 0);
  let r = Math.random() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item;
  }
  return items[items.length - 1] as T;
}

function rollAttr(): number {
  // Bell-ish 5..95
  const v = (Math.random() + Math.random() + Math.random()) / 3;
  return Math.round(5 + v * 90);
}

function rollFate(rerolls: number) {
  const root = pickWeighted(ROOTS);
  const elements =
    root.name === "變異靈根"
      ? [["雷"], ["冰"], ["風"], ["暗"]][Math.floor(Math.random() * 4)] ?? ["雷"]
      : root.name === "天靈根"
        ? [["金"], ["木"], ["水"], ["火"], ["土"]][Math.floor(Math.random() * 5)] ?? ["火"]
        : root.elements;
  const physique = pickWeighted(PHYSIQUES);
  const birthplace = pickWeighted(BIRTHPLACES).id;
  return {
    gender: Math.random() < 0.5 ? "男" : "女",
    startAge: 12 + Math.floor(Math.random() * 7),
    birthplace,
    sectId: birthplace === "sect" ? (SECT_IDS[Math.floor(Math.random() * SECT_IDS.length)] ?? "qingyun") : null,
    root: { name: root.name, elements },
    physique: { name: physique.name },
    attrs: { gen: rollAttr(), wu: rollAttr(), yun: rollAttr(), xin: rollAttr() },
    rerolls,
  };
}

type FateDoc = ReturnType<typeof rollFate> & { locked?: boolean };

/** Birthplace stays hidden until the player locks their fate (revealBirth),
 *  so nobody rerolls stats hunting for a specific birth. */
function publicFate(fate: FateDoc | null) {
  if (!fate) return null;
  if (fate.locked) return { ...fate, locked: true };
  return { ...fate, birthplace: null, sectId: null, locked: false };
}

const fateSchema = z.object({
  gender: z.string(),
  startAge: z.number(),
  birthplace: z.string().nullable(),
  sectId: z.string().nullable(),
  locked: z.boolean().default(false),
  root: z.object({ name: z.string(), elements: z.array(z.string()) }),
  physique: z.object({ name: z.string() }),
  attrs: z.object({ gen: z.number(), wu: z.number(), yun: z.number(), xin: z.number() }),
  rerolls: z.number(),
});

// ---- Aptitude improvement （洗髓丹 / 改資質機緣） ----
// Root/physique only ever change here, in a server settlement that
// writes the stored document directly (CAS on the exact document, op
// id recorded after the claim so a lost response replays the same
// result instead of rerolling). sanitizeTransition pins root,
// physique and the aptitude record to the previous document, so a
// client save can neither forge an improvement nor reset the caps.

const REGION_DANGER: Record<string, number> = {
  qingming: 1, bibo: 2, tianjing: 1, wanshoulin: 3, yanhuo: 4,
  heifeng: 4, xueyu: 5, yunmeng: 5, youming: 6, longyuan: 8,
};
/** Region suitable realm (mirrors client LOCATIONS tier). */
const REGION_TIER: Record<string, number> = {
  qingming: 0, tianjing: 0, bibo: 1, wanshoulin: 1, yanhuo: 2,
  heifeng: 2, xueyu: 3, yunmeng: 3, youming: 4, longyuan: 6,
};

// ---- Server-issued exploration / battle sessions ----
// Moment-to-moment exploration runs on the client, but two settlements
// need proof the player was actually there: 改資質機緣 (location +
// depth gated rewards) and full-value battle death. Both require a
// session this server issued (beginExploration / beginBattle):
// location and life are fixed at issuance, depth is bounded by server
// elapsed time (client ticker advances one depth per 2.6s; the bound
// allows 2s/depth plus a small choice-delta slack), each aptitude
// kind is claimable once per session, and a battle session is
// single-use. Without a valid battle session a lethal-defeat claim
// is classified as voluntary 兵解 (70% jade), exactly like a
// client-claimed death in sanitizeTransition.
const EXPLORE_SESSION_TTL_MS = 12 * 3600 * 1000;
const BATTLE_SESSION_TTL_MS = 30 * 60 * 1000;
// 改資質機緣 rarity is rolled by the server, never presented by the
// client pool: at most one roll per exploration session per interval,
// each roll issuing a single-use opportunity token with the chance
// below (scaled by luck). This matches the old client presentation
// rate (weight ~0.3 in a ~30-weight choice pool, a choice roughly
// every 15s of exploration) while making the encounter unforgeable:
// a direct caller gets the same rate-limited roll as honest play,
// then the per-kind cooldown and per-life caps still apply.
const APTITUDE_ROLL_INTERVAL_MS = 10 * 1000;
const APTITUDE_ROLL_CHANCE = 0.012;
const APTITUDE_OPPORTUNITY_TTL_MS = 10 * 60 * 1000;

function newSessionId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Deepest depth a session of this age can honestly have reached. */
function maxDepthForSessionAge(ageMs: number): number {
  return 2 + Math.floor(Math.max(0, ageMs) / 2000);
}

type SessionRow = typeof schema.explorationSessions.$inferSelect;

async function loadSession(
  ctx: Ctx, sessionId: string, playerId: string, kind: string,
): Promise<SessionRow | null> {
  if (!sessionId) return null;
  const row = await ctx.db<typeof schema>().select()
    .from(schema.explorationSessions)
    .where(eq(schema.explorationSessions.id, sessionId))
    .get();
  if (!row || row.playerId !== playerId || row.kind !== kind) return null;
  return row;
}

function aptitudeLike(clean: Doc, now: number): AptitudeStateLike {
  const attrs = (clean.attrs ?? {}) as Record<string, unknown>;
  const derived = derivedServer(clean, now);
  return {
    rootName: str(((clean.root ?? {}) as Doc).name, "三靈根"),
    physiqueName: str(((clean.physique ?? {}) as Doc).name, "凡體"),
    attrs: {
      gen: num(attrs.gen), wu: num(attrs.wu),
      yun: num(attrs.yun), xin: num(attrs.xin),
    },
    realmIdx: Math.floor(num(clean.realmIdx)),
    heartDemon: num(clean.heartDemon),
    karma: num(clean.karma),
    hpFrac: derived.maxHp > 0 ? num(clean.hp) / derived.maxHp : 1,
    record: sanitizedAptitude(clean.aptitude),
  };
}

interface AptitudeSettlement {
  outlook: AptitudeOutlook;
  success: boolean;
  died: boolean;
  message: string;
}

/** Roll and apply one improvement attempt to the (already sanitized)
 *  document. Caller checks eligibility/consumption/cooldown first and
 *  persists with CAS + summaryFromState so rankings sync at once. */
function settleAptitudeAttempt(
  clean: Doc,
  target: AptitudeTarget,
  source: AptitudeSource,
  bonus: number,
  label: string,
  now: number,
): AptitudeSettlement {
  const like = aptitudeLike(clean, now);
  const outlook = aptitudeOutlook(like, target, source, bonus);
  const record = { ...like.record };
  if (source === "pill") record.pillAttempts += 1;
  else record.eventAttempts += 1;
  const derived = derivedServer(clean, now);
  const success = Math.random() * 100 < outlook.successChance;
  let died = false;
  let message: string;
  if (success && outlook.nextName) {
    if (target === "root") {
      const root = (clean.root ?? {}) as Doc;
      const elements = Array.isArray(root.elements)
        ? root.elements.filter((e): e is string => typeof e === "string")
        : [];
      clean.root = {
        name: outlook.nextName,
        elements: elementsForRoot(outlook.nextName, elements),
      };
      if (source === "pill") record.pillRootUps += 1;
      else record.eventRootUps += 1;
    } else {
      clean.physique = { name: outlook.nextName };
      if (source === "pill") record.pillPhysUps += 1;
      else record.eventPhysUps += 1;
    }
    const after = derivedServer(clean, now);
    clean.hp = Math.min(after.maxHp, num(clean.hp) + after.maxHp * 0.5);
    clean.mp = after.maxMp;
    clean.heartDemon = Math.max(0, num(clean.heartDemon) - 5);
    const attrs = { ...((clean.attrs ?? {}) as Record<string, number>) };
    attrs.gen = Math.min(100, num(attrs.gen) + 2);
    clean.attrs = attrs;
    message = target === "root"
      ? `${label}成功！靈根由${outlook.currentName}提升為${outlook.nextName}，經脈通透，修煉速度與突破把握即時提升。`
      : like.physiqueName === "凡體"
        ? `${label}成功！凡體覺醒為${outlook.nextName}，脫胎換骨，氣血靈力大漲。`
        : `${label}成功！體質由${outlook.currentName}改善為${outlook.nextName}，脫胎換骨。`;
  } else {
    died = Math.random() * 100 < outlook.deathChance;
    const cultLoss = Math.round(num(clean.cultivation) * outlook.failCultLossPct / 100);
    clean.cultivation = Math.max(0, num(clean.cultivation) - cultLoss);
    clean.heartDemon = Math.min(100, num(clean.heartDemon) + outlook.failHeartDemon);
    if (died) {
      clean.dead = true;
      clean.hp = 0;
      clean.deathCause = `${label}失敗，經脈逆亂身死道消`;
      message = `${label}失敗，藥力／靈力逆衝經脈，你身死道消。肉身殞落，靈魂尚存，可轉世。`;
    } else {
      const hpLoss = Math.max(1, Math.round(derived.maxHp * outlook.failHpLossPct / 100));
      clean.hp = Math.max(1, num(clean.hp) - hpLoss);
      const cooldowns = { ...((clean.cooldowns ?? {}) as Record<string, number>) };
      cooldowns.injury = now + (source === "pill" ? 5 : 8) * 60 * 1000;
      clean.cooldowns = cooldowns;
      message = `${label}失敗：資質未改，氣血損失 ${hpLoss}，修為折損 ${cultLoss}，心魔 +${outlook.failHeartDemon}，負傷休養 ${source === "pill" ? 5 : 8} 分鐘。`;
    }
  }
  clean.aptitude = record;
  const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
  log.unshift(message);
  clean.log = log.slice(0, 30);
  // Power/HP caps follow the new aptitude immediately.
  const after = derivedServer(clean, now);
  if (!died) clean.hp = Math.min(after.maxHp, Math.max(1, num(clean.hp)));
  clean.mp = Math.min(after.maxMp, num(clean.mp));
  clean.power = after.power;
  return { outlook, success, died, message };
}

const aptitudeResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  success: z.boolean(),
  died: z.boolean(),
  successChance: z.number(),
  deathChance: z.number(),
  currentName: z.string(),
  nextName: z.string(),
  remaining: z.number(),
  message: z.string(),
  stateJson: z.string().nullable(),
});


// ---- 切磋 / 五子棋 realtime duels (server-authoritative lockstep) ----

type DuelRow = typeof schema.duels.$inferSelect;

const fighterSchema = z.object({
  playerId: z.string(), name: z.string(), realmLabel: z.string(),
  realmIdx: z.number().default(0),
  maxHp: z.number(), maxMp: z.number(), hp: z.number(), mp: z.number(),
  atk: z.number(), normalMul: z.number(), skillMul: z.number(),
  artifactName: z.string(), skills: z.array(z.string().nullable()),
  cds: z.record(z.string(), z.number()), shield: z.number(),
  dot: z.number(), dotRounds: z.number(),
  items: z.record(z.string(), z.number()), itemUses: z.number(),
});
const duelPayloadSchema = z.object({
  id: z.string(), kind: z.string(), status: z.string(),
  role: z.string(), opponentName: z.string(), opponentRealm: z.string(),
  opponentOnline: z.boolean(),
  expiresAt: z.number(), readyDeadline: z.number(),
  round: z.number(), roundDeadline: z.number(), serverNow: z.number(),
  myMoveKind: z.string(), oppMoveSubmitted: z.boolean(),
  duelState: z.object({ a: fighterSchema, b: fighterSchema, log: z.array(z.string()) }).nullable(),
  gomokuState: z.object({
    board: z.array(z.number()), turn: z.string(), moves: z.number(),
    lastMove: z.number(), aName: z.string(), bName: z.string(),
    aRealm: z.string(), bRealm: z.string(), log: z.array(z.string()),
    graceUsedA: z.boolean(), graceUsedB: z.boolean(),
  }).nullable(),
  winnerId: z.string(), isWinner: z.boolean(), isDraw: z.boolean(),
  resultText: z.string(), finishedAt: z.number(), rewarded: z.boolean(),
  reveal: z.object({ rootGrade: z.string(), physiqueName: z.string() }).nullable(),
  signalOffer: z.string(), signalAnswer: z.string(),
});
type DuelPayload = z.infer<typeof duelPayloadSchema>;

function duelKindLabel(kind: string): string {
  return kind === "gomoku" ? "五子棋" : "切磋";
}

async function playerCleanState(ctx: Ctx, playerId: string): Promise<Doc | null> {
  const row = await ctx.db<typeof schema>().select().from(schema.players)
    .where(eq(schema.players.id, playerId)).get();
  const state = parseJson(row?.stateJson ?? null);
  if (!state) return null;
  const clean = sanitizeAbsolute(state);
  return clean.dead === true ? null : clean;
}

async function setReveal(ctx: Ctx, fromId: string, toId: string) {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.familiarity)
    .values({ fromId, toId, count: 0, lastAt: Date.now(), revealRootPhysique: 1 })
    .onConflictDoUpdate({
      target: [schema.familiarity.fromId, schema.familiarity.toId],
      set: { revealRootPhysique: 1 },
    });
}

/** Finish a duel exactly once (atomic status claim by the caller that
 *  wins the update); only that caller pays rewards, bumps familiarity
 *  and rolls the 五子棋 reveal. Same-opponent reward cooldown prevents
 *  farming: a rematch inside the window still plays, but pays nothing. */
async function finishDuel(
  ctx: Ctx,
  row: DuelRow,
  winnerId: string,
  resultText: string,
  stateJson: string | null,
): Promise<DuelRow | null> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const claimed = await db.update(schema.duels)
    .set({
      status: "finished", winnerId, finishedAt: now, updatedAt: now,
      moveAJson: null, moveBJson: null,
      ...(stateJson ? { stateJson } : {}),
    })
    .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "active")))
    .returning({ id: schema.duels.id });
  if (claimed.length === 0) return null;

  const loserId = winnerId === row.challengerId ? row.accepterId
    : winnerId === row.accepterId ? row.challengerId : "";
  // Anti-farm: last rewarded finish between this pair in this kind.
  const recent = await db.select().from(schema.duels).where(and(
    eq(schema.duels.kind, row.kind),
    eq(schema.duels.status, "finished"),
    eq(schema.duels.rewarded, 1),
    gt(schema.duels.finishedAt, now - PAIR_REWARD_COOLDOWN_MS),
  )).limit(50);
  const pairRecent = recent.some((r) => r.id !== row.id &&
    ((r.challengerId === row.challengerId && r.accepterId === row.accepterId) ||
     (r.challengerId === row.accepterId && r.accepterId === row.challengerId)));
  const rewarded = !pairRecent;

  let text = resultText;
  if (rewarded) {
    const st = parseJson(stateJson ?? row.stateJson);
    const scoreOf = (side: "a" | "b"): number => {
      if (!st) return 0;
      if (row.kind === "gomoku") return num(st[side === "a" ? "aScore" : "bScore"]);
      const f = (st[side] ?? {}) as Doc;
      return num(f.realmScore);
    };
    const maxScore = Math.max(scoreOf("a"), scoreOf("b"));
    const scale = row.kind === "gomoku" ? 0.6 : 1;
    const winStones = Math.round((30 + maxScore * 8) * scale);
    const winCult = Math.round((60 + maxScore * 30) * scale);
    if (winnerId && loserId) {
      await creditState(ctx, winnerId, winStones, winCult);
      await creditState(ctx, loserId, 0, Math.round(winCult * 0.3));
      text += ` 勝者得靈石 ${winStones}、修為 ${winCult}，敗者修為 ${Math.round(winCult * 0.3)}。`;
    } else {
      await creditState(ctx, row.challengerId, 0, Math.round(winCult * 0.3));
      await creditState(ctx, row.accepterId, 0, Math.round(winCult * 0.3));
      text += ` 雙方各得修為 ${Math.round(winCult * 0.3)}。`;
    }
    await bumpFamiliarity(ctx, row.challengerId, row.accepterId);
    await bumpFamiliarity(ctx, row.accepterId, row.challengerId);
    // Winner reveal: 切磋 always unlocks the opponent's 靈根/體質;
    // 五子棋 rolls the stated chance on the server.
    if (winnerId && loserId) {
      if (row.kind === "duel") {
        await setReveal(ctx, winnerId, loserId);
        text += " 勝者已察看對方靈根與體質（排行榜同步解鎖）。";
      } else if (Math.random() < GOMOKU_REVEAL_CHANCE) {
        await setReveal(ctx, winnerId, loserId);
        text += ` 勝者察看成功（機率 ${Math.round(GOMOKU_REVEAL_CHANCE * 100)}%），已看清對方靈根與體質。`;
      } else {
        text += ` 勝者未能察看對方靈根體質（機率 ${Math.round(GOMOKU_REVEAL_CHANCE * 100)}%）。`;
      }
    }
  } else {
    text += " 同對手獎勵冷卻中（15 分鐘），本場不計獎勵、熟識度與察看判定。";
  }
  await db.update(schema.duels)
    .set({ resultText: text, rewarded: rewarded ? 1 : 0, updatedAt: Date.now() })
    .where(eq(schema.duels.id, row.id));
  ctx.invalidateQueries();
  const fresh = await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get();
  return fresh ?? null;
}

async function resolveDuelRoundClaim(
  ctx: Ctx,
  row: DuelRow,
  moveA: DuelMove,
  moveB: DuelMove,
  timeoutsA: number,
  timeoutsB: number,
): Promise<DuelRow | null> {
  const db = ctx.db<typeof schema>();
  const state = parseJson(row.stateJson) as unknown as DuelState | null;
  if (!state || !state.a || !state.b) return null;
  const { winner } = resolveDuelRound(state, moveA, moveB, row.round);
  const stateJson = JSON.stringify(state);
  if (winner) {
    const winnerId = winner === "draw" ? "" : winner === "a" ? row.challengerId : row.accepterId;
    const text = winner === "draw"
      ? `第 ${row.round} 回合雙方同時倒下，切磋平手。`
      : `${winner === "a" ? state.a.name : state.b.name}在第 ${row.round} 回合勝出，切磋點到為止，不致死、不掉裝備。`;
    // Claim the round first so a concurrent resolver cannot also finish.
    const claimed = await db.update(schema.duels)
      .set({ stateJson, timeoutsA, timeoutsB, updatedAt: Date.now() })
      .where(and(
        eq(schema.duels.id, row.id), eq(schema.duels.status, "active"),
        eq(schema.duels.round, row.round),
      ))
      .returning({ id: schema.duels.id });
    if (claimed.length === 0) return null;
    return finishDuel(ctx, { ...row, stateJson }, winnerId, text, stateJson);
  }
  const claimed = await db.update(schema.duels)
    .set({
      stateJson, round: row.round + 1,
      roundDeadline: Date.now() + DUEL_ROUND_MS,
      moveAJson: null, moveBJson: null, timeoutsA, timeoutsB,
      updatedAt: Date.now(),
    })
    .where(and(
      eq(schema.duels.id, row.id), eq(schema.duels.status, "active"),
      eq(schema.duels.round, row.round),
    ))
    .returning({ id: schema.duels.id });
  if (claimed.length === 0) return null;
  ctx.invalidateQueries();
  return (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? null;
}

/** Lazy time advancement: invite/ready expiry, duel round timeouts
 *  (auto normal attack; two consecutive timeouts = forfeit), gomoku
 *  move timeout (one 30s grace, then forfeit). Any participant poll
 *  can drive this; claims make it exactly-once. */
async function advanceDuel(ctx: Ctx, row: DuelRow): Promise<DuelRow> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  if (row.status === "invited" && row.expiresAt <= now) {
    await db.update(schema.duels)
      .set({ status: "expired", resultText: "邀請已過期。", updatedAt: now })
      .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "invited")));
    return { ...row, status: "expired", resultText: "邀請已過期。" };
  }
  if (row.status === "ready" && row.readyDeadline <= now) {
    await db.update(schema.duels)
      .set({ status: "cancelled", resultText: "對方未進入對局，房間已解散。", updatedAt: now })
      .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "ready")));
    ctx.invalidateQueries();
    return { ...row, status: "cancelled", resultText: "對方未進入對局，房間已解散。" };
  }
  if (row.status !== "active" || row.roundDeadline > now) return row;

  if (row.kind === "gomoku") {
    const st = parseJson(row.stateJson) as unknown as GomokuState | null;
    if (!st) return row;
    const turnIsA = st.turn === "a";
    const graceUsed = turnIsA ? st.graceUsedA : st.graceUsedB;
    if (!graceUsed) {
      if (turnIsA) st.graceUsedA = true; else st.graceUsedB = true;
      st.log = [`${turnIsA ? st.aName : st.bName}逾時未落子，寬限 ${GOMOKU_GRACE_MS / 1000} 秒（每局一次）。`, ...st.log].slice(0, 40);
      const claimed = await db.update(schema.duels)
        .set({ stateJson: JSON.stringify(st), roundDeadline: now + GOMOKU_GRACE_MS, updatedAt: now })
        .where(and(
          eq(schema.duels.id, row.id), eq(schema.duels.status, "active"),
          eq(schema.duels.round, row.round), eq(schema.duels.roundDeadline, row.roundDeadline),
        ))
        .returning({ id: schema.duels.id });
      if (claimed.length > 0) {
        ctx.invalidateQueries();
        return { ...row, stateJson: JSON.stringify(st), roundDeadline: now + GOMOKU_GRACE_MS };
      }
      return (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
    }
    const winnerId = turnIsA ? row.accepterId : row.challengerId;
    const finished = await finishDuel(
      ctx, row, winnerId,
      `${turnIsA ? st.aName : st.bName}逾時未落子（寬限已用），判負。`,
      row.stateJson,
    );
    return finished ?? (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
  }

  // Duel round timeout.
  const moveA = parseJson(row.moveAJson) as unknown as DuelMove | null;
  const moveB = parseJson(row.moveBJson) as unknown as DuelMove | null;
  const timeoutsA = moveA ? 0 : row.timeoutsA + 1;
  const timeoutsB = moveB ? 0 : row.timeoutsB + 1;
  const state = parseJson(row.stateJson) as unknown as DuelState | null;
  if (!state) return row;
  if (timeoutsA >= 2 || timeoutsB >= 2) {
    const winnerId = timeoutsA >= 2 && timeoutsB >= 2 ? ""
      : timeoutsA >= 2 ? row.accepterId : row.challengerId;
    const text = winnerId === ""
      ? "雙方連續兩回合逾時未選招，切磋平手。"
      : `${timeoutsA >= 2 ? state.a.name : state.b.name}連續兩回合逾時未選招，視同棄權。`;
    const finished = await finishDuel(ctx, row, winnerId, text, row.stateJson);
    return finished ?? (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
  }
  const resolved = await resolveDuelRoundClaim(
    ctx, row,
    moveA ?? { kind: "attack" }, moveB ?? { kind: "attack" },
    timeoutsA, timeoutsB,
  );
  return resolved ?? (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
}

async function startDuelIfReady(ctx: Ctx, row: DuelRow): Promise<DuelRow> {
  if (row.status !== "ready" || !row.challengerReady || !row.accepterReady) return row;
  const db = ctx.db<typeof schema>();
  const [cleanA, cleanB] = await Promise.all([
    playerCleanState(ctx, row.challengerId),
    playerCleanState(ctx, row.accepterId),
  ]);
  if (!cleanA || !cleanB) {
    await db.update(schema.duels)
      .set({ status: "cancelled", resultText: "一方角色已殞落或未踏上仙途，對局取消。", updatedAt: Date.now() })
      .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "ready")));
    ctx.invalidateQueries();
    return { ...row, status: "cancelled", resultText: "一方角色已殞落或未踏上仙途，對局取消。" };
  }
  const fa = fighterFromState(row.challengerId, cleanA);
  const fb = fighterFromState(row.accepterId, cleanB);
  const now = Date.now();
  const stateJson = row.kind === "gomoku"
    ? JSON.stringify(newGomokuState(fa, fb))
    : JSON.stringify({
        a: fa, b: fb,
        log: [`${fa.name}（${fa.realmLabel}）與${fb.name}（${fb.realmLabel}）切磋開始，點到為止。雙方同時選招，${DUEL_ROUND_MS / 1000} 秒未選招自動普攻，連續兩回合逾時視同棄權。`],
      } satisfies DuelState);
  const claimed = await db.update(schema.duels)
    .set({
      status: "active", stateJson, round: row.kind === "gomoku" ? 0 : 1,
      roundDeadline: now + (row.kind === "gomoku" ? GOMOKU_MOVE_MS : DUEL_ROUND_MS),
      moveAJson: null, moveBJson: null, timeoutsA: 0, timeoutsB: 0,
      lastSeenA: now, lastSeenB: now, updatedAt: now,
    })
    .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "ready")))
    .returning({ id: schema.duels.id });
  if (claimed.length === 0) {
    return (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
  }
  ctx.invalidateQueries();
  return (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
}

function publicFighter(f: Fighter, handle: string): z.infer<typeof fighterSchema> {
  return {
    // Opaque handle only: the snapshot's raw playerId stays server-side.
    playerId: handle, name: f.name, realmLabel: f.realmLabel, realmIdx: f.realmIdx ?? 0,
    maxHp: f.maxHp, maxMp: f.maxMp, hp: Math.max(0, Math.round(f.hp)),
    mp: Math.max(0, Math.round(f.mp)), atk: f.atk,
    normalMul: f.normalMul, skillMul: f.skillMul,
    artifactName: f.artifactName, skills: f.skills, cds: f.cds,
    shield: Math.round(f.shield), dot: f.dot, dotRounds: f.dotRounds,
    items: f.items, itemUses: f.itemUses,
  };
}

async function duelPayload(ctx: Ctx, row: DuelRow, myId: string): Promise<DuelPayload> {
  const db = ctx.db<typeof schema>();
  const isChallenger = row.challengerId === myId;
  const opponentId = isChallenger ? row.accepterId : row.challengerId;
  const oppRow = await db.select().from(schema.players)
    .where(eq(schema.players.id, opponentId)).get();
  const oppState = parseJson(oppRow?.stateJson ?? null);
  const oppSummary = oppState ? summaryFromState(sanitizeAbsolute(oppState)) : null;
  const myRow = await db.select().from(schema.players)
    .where(eq(schema.players.id, myId)).get();
  // Handles for both fighters + winner; raw ids never leave the server.
  const handleOf = async (pid: string): Promise<string> => {
    const r = pid === myId ? myRow : pid === opponentId ? oppRow : undefined;
    return r ? ensureHandle(ctx, r) : "";
  };
  const challengerHandle = await handleOf(row.challengerId);
  const accepterHandle = await handleOf(row.accepterId);
  const winnerHandle = row.winnerId ? await handleOf(row.winnerId) : "";
  const now = Date.now();
  const oppLastSeen = isChallenger ? row.lastSeenB : row.lastSeenA;

  let duelState: DuelPayload["duelState"] = null;
  let gomokuState: DuelPayload["gomokuState"] = null;
  let reveal: DuelPayload["reveal"] = null;
  if (row.kind === "gomoku") {
    const st = parseJson(row.stateJson) as unknown as GomokuState | null;
    if (st) {
      gomokuState = {
        board: st.board, turn: st.turn, moves: st.moves, lastMove: st.lastMove,
        aName: st.aName, bName: st.bName, aRealm: st.aRealm, bRealm: st.bRealm,
        log: st.log, graceUsedA: st.graceUsedA, graceUsedB: st.graceUsedB,
      };
    }
  } else {
    const st = parseJson(row.stateJson) as unknown as DuelState | null;
    if (st && st.a && st.b) {
      duelState = {
        a: publicFighter(st.a, challengerHandle),
        b: publicFighter(st.b, accepterHandle),
        log: st.log,
      };
    }
  }
  // Reveal only when this viewer has unlocked it (win / chance roll);
  // the snapshot's root/physique never leave the server otherwise.
  const fam = await db.select().from(schema.familiarity).where(and(
    eq(schema.familiarity.fromId, myId), eq(schema.familiarity.toId, opponentId),
  )).get();
  if (fam?.revealRootPhysique === 1 && oppSummary) {
    reveal = { rootGrade: oppSummary.rootGrade, physiqueName: oppSummary.physiqueName };
  }
  const signal = parseJson(row.signalJson) ?? {};
  const myMove = parseJson(isChallenger ? row.moveAJson : row.moveBJson) as unknown as DuelMove | null;
  return {
    id: row.id, kind: row.kind, status: row.status,
    role: isChallenger ? "challenger" : "accepter",
    opponentName: oppSummary?.displayName ?? oppRow?.displayName ?? "無名道友",
    opponentRealm: oppSummary?.realmLabel ?? "",
    opponentOnline: now - Math.max(oppRow?.lastSeenAt ?? 0, oppLastSeen) < 60 * 1000,
    expiresAt: row.expiresAt, readyDeadline: row.readyDeadline,
    round: row.round, roundDeadline: row.roundDeadline, serverNow: now,
    myMoveKind: myMove?.kind ?? "",
    oppMoveSubmitted: !!(isChallenger ? row.moveBJson : row.moveAJson),
    duelState, gomokuState,
    winnerId: winnerHandle,
    isWinner: row.status === "finished" && row.winnerId === myId,
    isDraw: row.status === "finished" && row.winnerId === "",
    resultText: row.resultText, finishedAt: row.finishedAt,
    rewarded: row.rewarded === 1,
    reveal,
    signalOffer: str(signal.offer, "", 30000),
    signalAnswer: str(signal.answer, "", 30000),
  };
}

/** My current duel (active/ready/outgoing invite/latest finished),
 *  after lazy time advancement. Incoming invites are listed separately. */
async function myDuels(ctx: Ctx, myId: string): Promise<{ primary: DuelRow | null; incoming: DuelRow[] }> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.duels)
    .where(sql`${schema.duels.challengerId} = ${myId} OR ${schema.duels.accepterId} = ${myId}`)
    .orderBy(desc(schema.duels.createdAt))
    .limit(30);
  const advanced: DuelRow[] = [];
  for (const r of rows) {
    advanced.push(
      r.status === "invited" || r.status === "ready" || r.status === "active"
        ? await advanceDuel(ctx, r)
        : r,
    );
  }
  const incoming = advanced.filter((r) => r.status === "invited" && r.accepterId === myId);
  const primary =
    advanced.find((r) => r.status === "active") ??
    advanced.find((r) => r.status === "ready") ??
    advanced.find((r) => r.status === "invited" && r.challengerId === myId) ??
    advanced.find((r) => r.status === "finished" && Date.now() - r.finishedAt < 30 * 60 * 1000) ??
    advanced.find((r) => (r.status === "cancelled" || r.status === "declined" || r.status === "expired") &&
      r.challengerId === myId && Date.now() - r.updatedAt < 5 * 60 * 1000) ??
    null;
  return { primary, incoming };
}

async function touchDuelPresence(ctx: Ctx, row: DuelRow, myId: string) {
  if (row.status !== "active" && row.status !== "ready") return;
  const now = Date.now();
  const isChallenger = row.challengerId === myId;
  const last = isChallenger ? row.lastSeenA : row.lastSeenB;
  if (now - last < 4000) return;
  await ctx.db<typeof schema>().update(schema.duels)
    .set(isChallenger ? { lastSeenA: now } : { lastSeenB: now })
    .where(eq(schema.duels.id, row.id));
}

export const Actions = {
  getMe: defineAction({
    description: "Returns the viewer's own save, server-counted jade and this life's remaining free fate rolls (3 per life, reset each reincarnation/new life), fate stage, and capped offline seconds.",
    request: z.object({}),
    response: z.object({
      playerId: z.string(),
      jade: z.number(),
      freeRolls: z.number(),
      lives: z.number(),
      canWrite: z.boolean(),
      stateJson: z.string().nullable(),
      // 圖鑑 collection record (player-level, survives every life).
      codexJson: z.string(),
      pendingFate: fateSchema.nullable(),
      fateStage: z.enum(["unborn", "rolling", "revealed", "playing", "dead"]),
      offlineSeconds: z.number(),
      // Offline aging settled on the server from lastSeenAt (1 year /
      // 1 min away): years gained and the age before settlement, so
      // the client can queue the age events crossed while away.
      offlineYears: z.number(),
      offlineAgeFrom: z.number(),
      // One-time lost-loot compensation items granted into the bag.
      lootCompensation: z.record(z.string(), z.number()).nullable(),
      reincarnation: reincSchema,
      serverNow: z.number(),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const now = Date.now();
      const offlineSeconds =
        me.stateJson && me.lastSeenAt > 0
          ? Math.min(OFFLINE_CAP_SEC, Math.max(0, Math.floor((now - me.lastSeenAt) / 1000)))
          : 0;
      // Validate/clamp the stored document on load (version migration):
      // existing saves are preserved, fabricated fields are bounded and
      // the public summary is recomputed server-side.
      let stateJson = me.stateJson;
      let codexJson = me.codexJson || "{}";
      let offlineYears = 0;
      let offlineAgeFrom = 0;
      let lootComp: Record<string, number> | null = null;
      const stored = parseJson(me.stateJson);
      if (stored) {
        const clean = sanitizeAbsolute(stored, now);
        // Preserve server metadata (sanitizeAbsolute may have stamped
        // the ageSec scale conversion into it).
        const meta = readSrvMeta(stored, now);
        meta.ageV2 = 1;
        meta.ageV3 = 1;
        if (canWrite && clean.dead !== true) {
          // Offline aging, settled once from the server's lastSeenAt
          // at 1 year / 1 min away (capped like offline cultivation).
          // lastSeenAt moves to now below, so a re-read cannot settle
          // the same absence twice; the partial year rides in ageSec.
          // Lifespan guard: offline aging stops 5 years short of the
          // lifespan (offlineAgeCap) so nobody dies of old age while
          // away — they return to a 壽元將盡 warning instead. The cap
          // never moves age backwards for a save already past it.
          if (offlineSeconds >= 30) {
            const lifespan =
              LIFESPAN_BY_REALM[Math.floor(num(clean.realmIdx))] ?? 120;
            const advanced = advanceAge(
              num(clean.age),
              num(clean.ageSec),
              offlineSeconds * OFFLINE_PROGRESS_PER_SEC,
              Math.max(num(clean.age), offlineAgeCap(lifespan)),
            );
            offlineAgeFrom = num(clean.age);
            offlineYears = advanced.yearsGained;
            clean.age = advanced.age;
            clean.ageSec = advanced.ageSec;
            if (offlineYears > 0) {
              const drift = BIRTH_DEMON_PER_YEAR[str(clean.birthplace)] ?? 0;
              clean.heartDemon = Math.max(
                0,
                Math.min(100, num(clean.heartDemon) + drift * offlineYears),
              );
            }
          }
          // One-time compensation for exploration loot lost before
          // the bag fix, estimated from recorded explorations/kills
          // and deposited straight into the bag in this same write.
          if (meta.lootCompV1 !== 1) {
            meta.lootCompV1 = 1;
            lootComp = lootCompensation(clean);
            if (lootComp) {
              const items = { ...((clean.items ?? {}) as Record<string, number>) };
              for (const [itemId, n] of Object.entries(lootComp)) {
                items[itemId] = (items[itemId] ?? 0) + n;
              }
              clean.items = items;
              const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
              log.unshift("歷練戰利品補發：先前未入背包的丹藥素材已依歷練與斬妖紀錄估算補回儲物袋。");
              clean.log = log.slice(0, 30);
            }
          }
        }
        // 圖鑑： the player-level record and the save document mirror
        // each other; union both ways so neither a stale document
        // nor a lagging column can lose an encountered entry.
        clean.codex = mergeCodex(
          sanitizedCodex(clean.codex),
          sanitizedCodex(parseJson(me.codexJson)),
        );
        codexJson = JSON.stringify(clean.codex);
        writeSrvMeta(clean, meta);
        stateJson = JSON.stringify(clean);
        if (canWrite && (stateJson !== me.stateJson || codexJson !== me.codexJson)) {
          await ctx
            .db<typeof schema>()
            .update(schema.players)
            .set({ stateJson, codexJson, ...summaryFromState(clean) })
            .where(eq(schema.players.id, id));
        }
      }
      if (canWrite) {
        await ctx
          .db<typeof schema>()
          .update(schema.players)
          .set({ lastSeenAt: now })
          .where(eq(schema.players.id, id));
      }
      const fate = parseJson(me.pendingFateJson);
      // Rolling phase (unborn or dead): grant this life's 3 free
      // rolls exactly once. This also auto-unlocks legacy saves
      // stuck with no fate, no free rolls and too little jade.
      const rollingPhase = !stored || stored.dead === true;
      const freeRolls = rollingPhase
        ? (await ensureFreeRollAllowance(ctx, me, canWrite)).freeRolls
        : me.freeRolls;
      const fateStage = stored
        ? stored.dead === true
          ? fate
            ? fate.locked === true
              ? "revealed"
              : "rolling"
            : "dead"
          : "playing"
        : fate
          ? fate.locked === true
            ? "revealed"
            : "rolling"
          : "unborn";
      const reinc = await ensureReincarnation(ctx, id, me, canWrite);
      return {
        // Opaque handle, never the raw owner:/peer: platform id.
        playerId: me.handle || "me",
        jade: me.jade,
        freeRolls,
        lives: me.lives,
        canWrite,
        stateJson,
        codexJson,
        pendingFate: publicFate(fate as FateDoc | null),
        fateStage: fateStage as "unborn" | "rolling" | "revealed" | "playing" | "dead",
        offlineSeconds,
        offlineYears,
        offlineAgeFrom,
        lootCompensation: lootComp,
        reincarnation: reincSummary(reinc),
        serverNow: now,
      };
    },
  }),

  rollFate: defineAction({
    description: "Rolls the pending birth fate: the initial fate is free and consumes nothing, then 3 free rerolls every life (server-counted, reset each reincarnation/new life), jade from the 4th reroll, all in one atomic write; confirming a fate is always free so rebirth can never be blocked.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      fate: fateSchema.nullable(),
      freeRolls: z.number(),
      jade: z.number(),
      nextCost: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false,
        error,
        fate: publicFate(parseJson(me.pendingFateJson) as FateDoc | null),
        freeRolls: me.freeRolls,
        jade: me.jade,
        nextCost: 0,
      });
      if (!canWrite) return fail("你目前是觀看權限，無法擲骰。");
      if (me.stateJson) {
        const st = parseJson(me.stateJson);
        if (st && st.dead !== true) return fail("此世尚在修行，不能重新投胎。");
      }
      const existing = parseJson(me.pendingFateJson);
      if (existing?.locked === true) return fail("命格已定，出生已揭曉，不能再擲骰。");
      // The initial fate is free and consumes nothing; after it,
      // every life has 3 free rerolls (granted once per upcoming
      // life, grant folded into this same write) and the 4th
      // reroll onward costs jade, escalating.
      const allowance = freeRollAllowance(me);
      let freeRolls = allowance.freeRolls;
      const rerolls = existing ? Math.floor(num(existing.rerolls)) + 1 : 0;
      let jadeCost = 0;
      if (!existing && freeRolls > 0) {
        // Initial fate: free, free rerolls stay at 3.
        jadeCost = 0;
      } else if (existing && freeRolls > 0) {
        freeRolls -= 1;
      } else if (!existing && me.jade < 10) {
        // No fate and no free rerolls left (e.g. after a save
        // reset, which does not refill them) and too little jade:
        // the initial roll is still free so the player can always
        // obtain a fate and be born — rebirth is never blocked.
        // With jade available it costs 10, so reset+initial cannot
        // farm free rerolls. Once a fate exists, confirming it is
        // always free.
        jadeCost = 0;
      } else {
        jadeCost = existing ? 10 + Math.max(0, rerolls - 4) * 5 : 10;
        if (me.jade < jadeCost) {
          return fail(`靈玉不足重骰，需 ${jadeCost} 靈玉；本世免費重骰已用完，可直接確認目前命格出生，不會無法繼續重生。`);
        }
      }
      const fate = rollFate(rerolls);
      // One atomic write: new fate + free-roll consumption +
      // allowance marker + jade debit land together or not at all.
      // CAS on the exact previous fate/allowance (and a jade floor)
      // means concurrent rolls cannot both spend one free roll,
      // double-debit, or overwrite each other; a lost race debits
      // nothing and needs no refund.
      const claimedRoll = await ctx
        .db<typeof schema>()
        .update(schema.players)
        .set({
          pendingFateJson: JSON.stringify(fate),
          freeRolls,
          freeRollsForLife: allowance.forLife,
          jade: sql`${schema.players.jade} - ${jadeCost}`,
          updatedAt: Date.now(),
        })
        .where(and(
          eq(schema.players.id, id),
          eq(schema.players.freeRolls, me.freeRolls),
          eq(schema.players.freeRollsForLife, me.freeRollsForLife),
          me.pendingFateJson === null
            ? sql`${schema.players.pendingFateJson} IS NULL`
            : eq(schema.players.pendingFateJson, me.pendingFateJson),
          ...(jadeCost > 0 ? [gte(schema.players.jade, jadeCost)] : []),
        ))
        .returning({ jade: schema.players.jade });
      if (claimedRoll.length === 0) {
        return fail("命格狀態已變更，請重新整理後再擲骰。");
      }
      const jade = claimedRoll[0]!.jade;
      if (jadeCost > 0) await recordJade(ctx, id, -jadeCost, jade, "reroll", args.opId);
      const result = {
        ok: true,
        error: null,
        fate: publicFate(fate),
        freeRolls,
        jade,
        nextCost: freeRolls > 0 ? 0 : 10 + Math.max(0, rerolls - 3) * 5,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  revealBirth: defineAction({
    description: "Locks the rolled fate (no more rerolls) and reveals the hidden birthplace.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      fate: fateSchema.nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法確認命格。", fate: null };
      const fate = parseJson(me.pendingFateJson) as FateDoc | null;
      if (!fate) return { ok: false, error: "尚無命格，請先擲骰。", fate: null };
      const locked = { ...fate, locked: true };
      await ctx
        .db<typeof schema>()
        .update(schema.players)
        .set({ pendingFateJson: JSON.stringify(locked), updatedAt: Date.now() })
        .where(eq(schema.players.id, id));
      const result = { ok: true, error: null, fate: publicFate(locked) };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  confirmBirth: defineAction({
    description: "Confirms birth from the server-rolled fate; the starting document and any first-life jade grant are built on the server.",
    request: z.object({ opId: z.string().min(8).max(64), stateJson: z.string().max(200000) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      lives: z.number(),
      jade: z.number(),
      birthGrant: z.number(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, lives: me.lives, jade: me.jade, birthGrant: 0, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法建立角色。");
      const fate = parseJson(me.pendingFateJson);
      const submitted = parseJson(args.stateJson) ?? {};
      if (!fate) return fail("尚無命格，請先擲骰。");
      if (fate.locked !== true) return fail("請先確認命格、揭曉出生。");
      const existing = parseJson(me.stateJson);
      if (existing && existing.dead !== true) return fail("此世尚在修行，不能重新投胎。");
      const lives = me.lives + 1;
      const reinc = await ensureReincarnation(ctx, id, me, canWrite);
      // After 魂飛魄散 the cycle is over: this birth opens a new
      // cycle （新的人生） with a whole soul and no legacy carry-over.
      // Jade and the 英靈榜 record are preserved; the first-life birth
      // grant is not re-armed. Free rolls reset per life like every
      // other life (granted when its rolling phase begins).
      const scattered = reinc.deathOutcome === "scattered";
      const cycle = scattered ? reinc.cycle + 1 : reinc.cycle;
      const cycleLives = scattered ? 1 : reinc.cycleLives + 1;
      const legacy = scattered
        ? sanitizedLegacy({ points: 0 })
        : legacySnapshot(reinc);
      const soulIntegrity = scattered ? 100 : reinc.soulIntegrity;
      // The authoritative starting document is built server-side from
      // the rolled fate and the birth package; the client only supplies
      // the chosen name and display settings.
      const state = birthState(fate, submitted, existing, lives, Date.now(), {
        legacy,
        soul: { integrity: soulIntegrity, cycle, cycleLife: cycleLives },
        playerName: reinc.playerName,
        codex: sanitizedCodex(parseJson(me.codexJson)),
      });
      const summary = summaryFromState(state);
      // First-life birth jade grant (royal 100 / family 50 / sect 30 /
      // rogue & village 10), at most once per 24h per player so dying
      // or resetting cannot farm it.
      let birthGrant = 0;
      if (me.lives === 0) {
        const lastGrant = await lastJadeAt(ctx, id, "birth_grant");
        if (Date.now() - lastGrant >= BIRTH_GRANT_COOLDOWN_MS) {
          birthGrant = START_PACKAGES[str(fate.birthplace)]?.jadeGrant ?? 0;
        }
      }
      const stateJson = JSON.stringify(state);
      const claimed = await ctx
        .db<typeof schema>()
        .update(schema.players)
        .set({
          stateJson,
          codexJson: JSON.stringify(sanitizedCodex(state.codex)),
          pendingFateJson: null,
          lives,
          // This life's free-roll allowance ends at birth: unused
          // rerolls do not carry over (the next life grants its own
          // 3), and a save reset during this life cannot spend
          // leftovers on a fresh fate.
          freeRolls: 0,
          freeRollsForLife: freeRollMarker(lives),
          jade: sql`${schema.players.jade} + ${birthGrant}`,
          lastSeenAt: Date.now(),
          updatedAt: Date.now(),
          ...summary,
        })
        .where(
          and(
            eq(schema.players.id, id),
            eq(schema.players.pendingFateJson, me.pendingFateJson ?? ""),
          ),
        )
        .returning({ jade: schema.players.jade });
      if (claimed.length === 0) return fail("命格已被使用，請重新擲骰。");
      const finalJade = claimed[0]!.jade;
      await ctx.db<typeof schema>().update(schema.playerReincarnation).set({
        cycle,
        cycleLives,
        soulIntegrity,
        legacyPoints: legacy.points,
        legacyJson: JSON.stringify(legacy),
        ...(scattered
          ? {
              bestName: str(state.name, "", 12),
              bestRealmLabel: summary.realmLabel,
              bestRealmScore: summary.realmScore,
              bestLife: lives,
            }
          : {}),
        deathId: "",
        deathStatus: "alive",
        deathReward: 0,
        deathOutcome: "",
        updatedAt: Date.now(),
      }).where(eq(schema.playerReincarnation.playerId, id));
      if (birthGrant > 0) await recordJade(ctx, id, birthGrant, finalJade, "birth_grant", args.opId);
      const result = { ok: true, error: null, lives, jade: finalJade, birthGrant, stateJson };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  saveState: defineAction({
    description: "Saves the viewer's character document after server validation against the previous stored state and elapsed time.",
    request: z.object({ stateJson: z.string().max(200000) }),
    response: z.object({
      ok: z.boolean(),
      serverNow: z.number(),
      stateJson: z.string().nullable(),
      clamped: z.boolean(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const now = Date.now();
      if (!canWrite) return { ok: false, serverNow: now, stateJson: null, clamped: false };
      const me = await ensurePlayer(ctx, id, canWrite);
      const submitted = parseJson(args.stateJson);
      const previous = parseJson(me.stateJson);
      // A character can only be created through confirmBirth; a bare
      // save cannot conjure a high-realm document from nothing.
      if (!submitted || !previous) {
        return { ok: false, serverNow: now, stateJson: null, clamped: false };
      }
      // A delayed save from a previous life must never land on the new
      // life (that is how a fresh character could be "judged dead"
      // again): reject it and hand back the stored document.
      if (Math.floor(num(submitted.life)) !== Math.floor(num(previous.life))) {
        return { ok: false, serverNow: now, stateJson: me.stateJson, clamped: true };
      }
      const clean = sanitizeTransition(previous, submitted, now);
      // Mirror the 圖鑑 into the player-level record (union with what
      // is already there) so it survives the end of this life.
      clean.codex = mergeCodex(
        sanitizedCodex(clean.codex),
        sanitizedCodex(parseJson(me.codexJson)),
      );
      const stateJson = JSON.stringify(clean);
      const clamped = stateJson !== JSON.stringify(sanitizeAbsolute(submitted, now));
      await ctx
        .db<typeof schema>()
        .update(schema.players)
        .set({
          stateJson,
          codexJson: JSON.stringify(clean.codex),
          lastSeenAt: now,
          updatedAt: now,
          ...summaryFromState(clean),
        })
        .where(eq(schema.players.id, id));
      ctx.invalidateQueries();
      return { ok: true, serverNow: now, stateJson, clamped };
    },
  }),

  settleDeath: defineAction({
    description: "Settles one death exactly once: jade from 金丹 only (voluntary 兵解 pays 70%), soul wear, possible 魂飛魄散, legacy accumulation, 英靈榜 recording, and the next life's 3 free fate rerolls (initial fate free), all on the server.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      jade: z.number(),
      freeRolls: z.number(),
      reward: z.number(),
      alreadySettled: z.boolean(),
      // settled = soul remains, can reincarnate;
      // scattered = 魂飛魄散, must open a new cycle;
      // alive = no death to settle.
      outcome: z.enum(["settled", "scattered", "alive"]),
      soulIntegrity: z.number(),
      soulLabel: z.string(),
      estLivesLeft: z.number(),
      scatterChance: z.number(),
      legacyPoints: z.number(),
      legacyLevel: z.number(),
      legacyGained: z.number(),
      bestName: z.string(),
      bestRealmLabel: z.string(),
      cycle: z.number(),
      cycleLives: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) {
        // Settlements recorded before per-life free rolls have no
        // freeRolls field: fill in (and grant) the current life's
        // allowance so a stuck legacy save unlocks on re-entry.
        if (typeof prev.freeRolls !== "number") {
          const storedPrev = parseJson(me.stateJson);
          const freeRolls = !storedPrev || storedPrev.dead === true
            ? (await ensureFreeRollAllowance(ctx, me, canWrite)).freeRolls
            : me.freeRolls;
          return { ...prev, freeRolls } as never;
        }
        return prev as never;
      }
      const reinc = await ensureReincarnation(ctx, id, me, canWrite);
      const base = {
        jade: me.jade, freeRolls: me.freeRolls, reward: 0, alreadySettled: false,
        outcome: "alive" as const,
        soulIntegrity: reinc.soulIntegrity,
        soulLabel: soulStatus(reinc.soulIntegrity).label,
        estLivesLeft: soulStatus(reinc.soulIntegrity).estLivesLeft,
        scatterChance: soulStatus(reinc.soulIntegrity).scatterChance,
        legacyPoints: reinc.legacyPoints,
        legacyLevel: legacyFromPoints(reinc.legacyPoints).level,
        legacyGained: 0,
        bestName: reinc.bestName,
        bestRealmLabel: reinc.bestRealmLabel,
        cycle: reinc.cycle,
        cycleLives: reinc.cycleLives,
      };
      if (!canWrite) return { ok: false, error: "觀看權限無法結算。", ...base };
      const stored = parseJson(me.stateJson);
      if (!stored) return { ok: false, error: "尚無角色可結算。", ...base };
      const now = Date.now();
      const meta = readSrvMeta(stored, now);
      const life = Math.floor(num(stored.life, me.lives));
      const deathId = `cycle${reinc.cycle}:life${life}`;
      // Legacy pending reward from the old cooldown system: pay once.
      let legacyPending = Math.max(0, Math.floor(meta.pendingDeathReward));
      if (stored.dead !== true) {
        if (legacyPending <= 0) {
          const result = { ok: true, error: null, ...base, alreadySettled: true };
          await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
          return result;
        }
        const clean = sanitizeAbsolute(stored, now);
        meta.pendingDeathReward = 0;
        writeSrvMeta(clean, meta);
        const claimed = await ctx.db<typeof schema>().update(schema.players)
          .set({
            jade: sql`${schema.players.jade} + ${legacyPending}`,
            stateJson: JSON.stringify(clean), updatedAt: now,
          })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
          .returning({ jade: schema.players.jade });
        if (claimed.length === 0) return { ok: false, error: "結算狀態已變更，請重新整理。", ...base };
        await recordJade(ctx, id, legacyPending, claimed[0]!.jade, "death_settlement", args.opId);
        const result = {
          ok: true, error: null, ...base,
          jade: claimed[0]!.jade, reward: legacyPending, alreadySettled: true,
        };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      // This death was already settled (refresh / menu / re-entry /
      // duplicate taps all land here): report the recorded result,
      // never pay or wear the soul twice.
      if (reinc.deathId === deathId && reinc.deathStatus.startsWith("settled")) {
        // Never re-grant: ensureFreeRollAllowance is keyed to the
        // upcoming life, so this only unlocks a legacy save whose
        // allowance was never granted for this life.
        const freeRolls = (await ensureFreeRollAllowance(ctx, me, canWrite)).freeRolls;
        const result = {
          ok: true, error: null, ...base, freeRolls,
          reward: reinc.deathReward, alreadySettled: true,
          outcome: (reinc.deathOutcome === "scattered" ? "scattered" : "settled") as "settled" | "scattered",
        };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        return result;
      }
      const clean = sanitizeAbsolute(stored, now);
      const realmIdx = Math.floor(num(clean.realmIdx));
      const stats = (clean.stats ?? {}) as Record<string, unknown>;
      const voluntary = isVoluntaryDeath(str(clean.deathCause, "", 80));
      const reward = deathJadeReward(clean) + legacyPending;
      // Soul wear + scatter roll (only in the thin band).
      const wear = soulWearForDeath({ realmIdx, voluntary });
      const integrityAfter = Math.max(0, reinc.soulIntegrity - wear);
      const scatterChance = scatterChanceAt(integrityAfter);
      const scattered = scatterChance > 0 && Math.random() * 100 < scatterChance;
      // Legacy accumulation from this life (capped bonuses).
      const legacyGained = legacyPointsForLife({
        realmIdx, layer: Math.floor(num(clean.layer, 1)),
        kills: Math.floor(num(stats.kills)),
        explorations: Math.floor(num(stats.explorations)),
        breakthroughs: Math.floor(num(stats.breakthroughs)),
      });
      const prevLegacy = legacySnapshot(reinc);
      const equipment = Array.isArray(clean.equipment) ? clean.equipment as Record<string, unknown>[] : [];
      const mergeList = (a: string[], b: string[], max: number) =>
        [...new Set([...b, ...a])].slice(0, max);
      const legacy: LegacySnapshot = sanitizedLegacy({
        points: prevLegacy.points + legacyGained,
        bestRealmIdx: Math.max(prevLegacy.bestRealmIdx, realmIdx),
        pastEquipDefIds: mergeList(prevLegacy.pastEquipDefIds,
          equipment.map((e) => str(e.defId)).filter(Boolean), 24),
        pastEquipNames: mergeList(prevLegacy.pastEquipNames,
          equipment.map((e) => str(e.name)).filter(Boolean), 24),
        pastTechniques: mergeList(prevLegacy.pastTechniques,
          Array.isArray(clean.techniques) ? clean.techniques.map((t) => str(t)) : [], 20),
        pastXinfa: mergeList(prevLegacy.pastXinfa, Array.isArray(clean.learnedXinfas) ? clean.learnedXinfas.map((x) => str(x)) : clean.xinfa ? [str(clean.xinfa)] : [], 12),
      });
      // Best life of the cycle.
      const summary = summaryFromState(clean);
      const isBest = summary.realmScore >= reinc.bestRealmScore;
      const bestName = isBest ? summary.displayName : reinc.bestName;
      const bestRealmLabel = isBest ? summary.realmLabel : reinc.bestRealmLabel;
      const bestRealmScore = isBest ? summary.realmScore : reinc.bestRealmScore;
      const bestLife = isBest ? life : reinc.bestLife;
      // Claim the settlement on the reincarnation row first: only the
      // call that flips this deathId from unsettled may pay/wear.
      const claimedReinc = await ctx.db<typeof schema>()
        .update(schema.playerReincarnation)
        .set({
          soulIntegrity: integrityAfter,
          bestName, bestRealmLabel, bestRealmScore, bestLife,
          legacyPoints: legacy.points,
          legacyJson: JSON.stringify(legacy),
          deathId,
          deathStatus: scattered ? "settled_scattered" : "settled",
          deathReward: reward,
          deathOutcome: scattered ? "scattered" : "settled",
          updatedAt: now,
        })
        .where(and(
          eq(schema.playerReincarnation.playerId, id),
          sql`${schema.playerReincarnation.deathId} != ${deathId}`,
        ))
        .returning({ playerId: schema.playerReincarnation.playerId });
      if (claimedReinc.length === 0) {
        return { ok: false, error: "結算狀態已變更，請重新整理。", ...base, alreadySettled: true };
      }
      if (scattered) {
        await ctx.db<typeof schema>().insert(schema.heroSpirits).values({
          id: `${id}:cycle${reinc.cycle}`,
          playerId: id,
          characterName: bestName || summary.displayName,
          playerName: reinc.playerName,
          realmLabel: bestRealmLabel || summary.realmLabel,
          realmScore: bestRealmScore,
          cycle: reinc.cycle,
          createdAt: now,
        }).onConflictDoNothing();
      }
      meta.deathSettledLife = life;
      meta.pendingDeathReward = 0;
      meta.lastDeathSettledAt = now;
      writeSrvMeta(clean, meta);
      // The next life's 3 free rerolls are granted with settlement
      // (settled or scattered alike). If a fate was already rolled
      // before settling, the allowance formula preserves/top-ups
      // that phase instead of refilling it.
      const allowance = freeRollAllowance(me);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({
          jade: sql`${schema.players.jade} + ${reward}`,
          freeRolls: allowance.freeRolls,
          freeRollsForLife: allowance.forLife,
          stateJson: JSON.stringify(clean),
          updatedAt: now,
        })
        .where(and(
          eq(schema.players.id, id),
          eq(schema.players.stateJson, me.stateJson ?? ""),
          eq(schema.players.freeRolls, me.freeRolls),
          eq(schema.players.freeRollsForLife, me.freeRollsForLife),
        ))
        .returning({ jade: schema.players.jade });
      const jade = claimed[0]?.jade ?? me.jade + reward;
      let freeRolls = allowance.freeRolls;
      if (claimed.length === 0) {
        // Document/allowance changed under us (concurrent save or
        // roll of the same dead life): still credit exactly once
        // via the ledger claim above, then grant from fresh state.
        if (reward > 0) await creditJade(ctx, id, reward);
        const fresh = await ctx.db<typeof schema>().select().from(schema.players)
          .where(eq(schema.players.id, id)).get();
        if (fresh) {
          freeRolls = (await ensureFreeRollAllowance(ctx, fresh, canWrite)).freeRolls;
        }
      }
      await recordJade(ctx, id, reward, jade, "death_settlement", args.opId);
      const status = soulStatus(integrityAfter);
      const result = {
        ok: true, error: null,
        jade, freeRolls, reward, alreadySettled: false,
        outcome: (scattered ? "scattered" : "settled") as "settled" | "scattered",
        soulIntegrity: integrityAfter,
        soulLabel: status.label,
        estLivesLeft: status.estLivesLeft,
        scatterChance: status.scatterChance,
        legacyPoints: legacy.points,
        legacyLevel: legacy.level,
        legacyGained,
        bestName, bestRealmLabel,
        cycle: reinc.cycle,
        cycleLives: reinc.cycleLives,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  equipItem: defineAction({
    description: "Equips or unequips a piece on the server; force-wearing above your realm rolls backlash (injury, heart demon, possible death) on the server after explicit confirmation.",
    request: z.object({
      opId: z.string().min(8).max(64),
      equipId: z.string().max(64).nullable(),
      slot: z.enum(["weapon", "armor", "accessory", "artifact"]),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      needsConfirm: z.boolean(),
      backlashChance: z.number(),
      deathChance: z.number(),
      hpLossPct: z.number(),
      heartDemonGain: z.number(),
      factor: z.number(),
      diff: z.number(),
      outcome: z.enum(["equipped", "unequipped", "backlash", "died", "none"]),
      message: z.string(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, needsConfirm: false, backlashChance: 0, deathChance: 0,
        hpLossPct: 0, heartDemonGain: 0, factor: 1, diff: 0,
        outcome: "none" as const, message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法穿戴裝備。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，無法穿戴裝備。");
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const equipment = (clean.equipment ?? []) as Record<string, unknown>[];
      const equipped = { ...((clean.equipped ?? {}) as Record<string, string | null>) };
      if (args.equipId === null) {
        equipped[args.slot] = null;
        clean.equipped = equipped;
        writeSrvMeta(clean, meta);
        const stateJson = JSON.stringify(clean);
        await ctx.db<typeof schema>().update(schema.players)
          .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")));
        const result = {
          ok: true, error: null, needsConfirm: false, backlashChance: 0, deathChance: 0,
          hpLossPct: 0, heartDemonGain: 0, factor: 1, diff: 0,
          outcome: "unequipped" as const, message: "已卸下裝備。", stateJson,
        };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      const piece = equipment.find((e) => e.id === args.equipId && e.slot === args.slot);
      if (!piece) return fail("背包中找不到這件裝備。");
      const realmIdx = Math.floor(num(clean.realmIdx));
      const realmReq = equipRealmReq({
        slot: args.slot, grade: str(piece.grade), atk: num(piece.atk), hp: num(piece.hp),
        cultMul: num(piece.cultMul, 1),
        realmReq: typeof piece.realmReq === "number" ? piece.realmReq : undefined,
        defId: str(piece.defId), name: str(piece.name),
      });
      const derived = derivedServer(clean, now);
      const risk = backlashRisk({
        realmReq, realmIdx,
        heartDemon: num(clean.heartDemon), karma: num(clean.karma),
        hpFrac: derived.maxHp > 0 ? num(clean.hp) / derived.maxHp : 1,
      });
      if (risk.diff > 0 && !args.force) {
        // No state change: the client shows the full risk and asks
        // for a second confirmation, so nobody dies by a stray tap.
        return {
          ok: false, error: null, needsConfirm: true,
          backlashChance: risk.backlashChance, deathChance: risk.deathChance,
          hpLossPct: risk.hpLossPct, heartDemonGain: risk.heartDemonGain,
          factor: risk.factor, diff: risk.diff, outcome: "none" as const,
          message: `跨境界強穿${str(piece.name)}：只發揮 ${Math.round(risk.factor * 100)}% 威力，反噬機率 ${risk.backlashChance}%，其中身死機率 ${risk.deathChance}%。`,
          stateJson: null,
        };
      }
      equipped[args.slot] = args.equipId;
      clean.equipped = equipped;
      let outcome: "equipped" | "backlash" | "died" = "equipped";
      let message = `已裝備${str(piece.name)}（${REALM_NAMES[realmReq]}期）。`;
      if (risk.diff > 0) {
        const roll = Math.random() * 100;
        if (roll < risk.deathChance) {
          outcome = "died";
          clean.dead = true;
          clean.hp = 0;
          clean.deathCause = `強行穿戴${REALM_NAMES[realmReq]}期裝備「${str(piece.name)}」，遭裝備反噬身死道消`;
          message = `裝備反噬！${str(piece.name)}的靈力灌體，你身死道消。肉身殞落，靈魂尚存，可轉世。`;
        } else if (roll < risk.backlashChance) {
          outcome = "backlash";
          const after = derivedServer(clean, now);
          const loss = Math.max(1, Math.round(after.maxHp * risk.hpLossPct / 100));
          clean.hp = Math.max(1, num(clean.hp) - loss);
          clean.heartDemon = Math.min(100, num(clean.heartDemon) + risk.heartDemonGain);
          const cooldowns = { ...((clean.cooldowns ?? {}) as Record<string, number>) };
          cooldowns.injury = now + 3 * 60 * 1000;
          clean.cooldowns = cooldowns;
          message = `裝備反噬！氣血損失 ${loss}，心魔 +${risk.heartDemonGain}，負傷休養 3 分鐘。`;
        } else {
          message = `強行穿戴${str(piece.name)}成功，暫未反噬，但只發揮 ${Math.round(risk.factor * 100)}% 威力。`;
        }
      }
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理後再穿戴。");
      const result = {
        ok: true, error: null, needsConfirm: false,
        backlashChance: risk.backlashChance, deathChance: risk.deathChance,
        hpLossPct: risk.hpLossPct, heartDemonGain: risk.heartDemonGain,
        factor: risk.factor, diff: risk.diff, outcome, message, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  forgeEquip: defineAction({
    description: "Forges one fixed catalog equipment piece at the smithy: materials, success rate and failure loss are settled on the server; the product is never random.",
    request: z.object({ opId: z.string().min(8).max(64), defId: z.string().min(1).max(48) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      success: z.boolean(),
      successRate: z.number(),
      equipName: z.string(),
      message: z.string(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const def = EQUIP_DEF_BY_ID[args.defId];
      const fail = (error: string) => ({
        ok: false, error, success: false, successRate: 0,
        equipName: def?.name ?? "", message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法鍛造。");
      if (!def?.forge) return fail("鐵匠鋪沒有這件裝備的配方。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，無法鍛造。");
      if (!facilityUnlocked(stored, "smithy")) return fail(facilityGateMessage(stored, "smithy"));
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const items = { ...((clean.items ?? {}) as Record<string, number>) };
      for (const [itemId, n] of Object.entries(def.forge.inputs)) {
        if ((items[itemId] ?? 0) < n) return fail(`材料不足：${def.name}需要更多材料。`);
      }
      const attrs = (clean.attrs ?? {}) as Record<string, unknown>;
      // 萬獸山鍛體煉器： its smithy is the sect specialty (+8%).
      const rate = Math.min(0.97,
        forgeSuccessRate(num(attrs.wu), def.realmReq) +
        (str(clean.sectId) === "wanshou" ? 0.08 : 0));
      const success = Math.random() < rate;
      for (const [itemId, n] of Object.entries(def.forge.inputs)) {
        const used = success ? n : Math.ceil(n / 2);
        items[itemId] = Math.max(0, (items[itemId] ?? 0) - used);
        if (items[itemId] === 0) delete items[itemId];
      }
      clean.items = items;
      if (success) {
        const equipment = [...((clean.equipment ?? []) as Record<string, unknown>[])];
        equipment.push({
          id: `forge-${args.opId}`,
          defId: def.id, name: def.name, slot: def.slot, grade: def.grade,
          realmReq: def.realmReq, rarity: def.rarity, atk: def.atk, hp: def.hp,
          cultMul: def.cultMul, ...(def.kind ? { kind: def.kind } : {}),
          iconVariant: def.iconVariant, source: "鐵匠鋪固定配方鍛造", desc: def.desc,
        });
        clean.equipment = equipment;
      }
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(success
        ? `鐵匠鋪鍛造成功：${def.name}（${REALM_NAMES[def.realmReq]}期・${def.grade}）已入背包。`
        : `鐵匠鋪鍛造${def.name}失敗，材料損耗一半。`);
      clean.log = log.slice(0, 30);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理後再鍛造。");
      const result = {
        ok: true, error: null, success, successRate: rate, equipName: def.name,
        message: success
          ? `鍛造成功：${def.name}（${REALM_NAMES[def.realmReq]}期・${def.grade}）`
          : `鍛造失敗，材料損耗一半。`,
        stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  craftXisuiPill: defineAction({
    description: "Crafts one 洗髓丹 at a sect alchemy room: rare materials, success rate and failure loss settled on the server.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(), success: z.boolean(),
      successRate: z.number(), message: z.string(), stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, success: false, successRate: 0, message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法煉丹。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，無法煉丹。");
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const alchemySects = ["danxia", "xuantian", "tianji", "founded"];
      if (!alchemySects.includes(str(clean.sectId))) {
        return fail("洗髓丹需在宗門丹房煉製（有丹房的宗門或自建宗門）。");
      }
      if (!facilityUnlocked(clean, "alchemy")) return fail(facilityGateMessage(clean, "alchemy"));
      const items = { ...((clean.items ?? {}) as Record<string, number>) };
      for (const [itemId, n] of Object.entries(XISUI_RECIPE)) {
        if ((items[itemId] ?? 0) < n) {
          return fail(`材料不足：洗髓丹需${ITEM_INFO[itemId]?.name ?? itemId}×${n}。`);
        }
      }
      const attrs = (clean.attrs ?? {}) as Record<string, unknown>;
      // 丹霞谷丹道： its alchemy room is the sect specialty (+8%).
      const rate = Math.min(0.75,
        xisuiCraftRate(num(attrs.wu)) +
        (str(clean.sectId) === "danxia" ? 0.08 : 0));
      const success = Math.random() < rate;
      for (const [itemId, n] of Object.entries(XISUI_RECIPE)) {
        const used = success ? n : Math.ceil(n / 2);
        items[itemId] = Math.max(0, (items[itemId] ?? 0) - used);
        if (items[itemId] === 0) delete items[itemId];
      }
      if (success) items[XISUI_PILL_ID] = (items[XISUI_PILL_ID] ?? 0) + 1;
      clean.items = items;
      const message = success
        ? "開爐成功！珍稀洗髓丹已入背包，服用前請看清上限與風險。"
        : "煉製洗髓丹失敗，稀有材料損耗一半。";
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(message);
      clean.log = log.slice(0, 30);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理後再煉製。");
      const result = { ok: true, error: null, success, successRate: rate, message, stateJson };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  useXisuiPill: defineAction({
    description: "Uses one 洗髓丹 on the server: pill consumption, success/death roll, aptitude caps and consequences settle in one transaction; root caps at 雙靈根 and physique at 純陽之體.",
    request: z.object({
      opId: z.string().min(8).max(64),
      target: z.enum(["root", "physique"]),
    }),
    response: aptitudeResultSchema,
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, success: false, died: false, successChance: 0,
        deathChance: 0, currentName: "", nextName: "", remaining: 0,
        message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法服用洗髓丹。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，無法服用洗髓丹。");
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const items = { ...((clean.items ?? {}) as Record<string, number>) };
      if ((items[XISUI_PILL_ID] ?? 0) < 1) return fail("背包中沒有洗髓丹。");
      const outlook = aptitudeOutlook(aptitudeLike(clean, now), args.target, "pill");
      if (!outlook.eligible) return fail(outlook.reason);
      // Consumption and result land in the same CAS write below: the
      // pill can never be spent without its roll, nor rolled twice.
      items[XISUI_PILL_ID] = (items[XISUI_PILL_ID] ?? 0) - 1;
      if (items[XISUI_PILL_ID] === 0) delete items[XISUI_PILL_ID];
      clean.items = items;
      const settled = settleAptitudeAttempt(clean, args.target, "pill", 0, "服用洗髓丹", now);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，洗髓丹未消耗，請重新整理後再服用。");
      const result = {
        ok: true, error: null,
        success: settled.success, died: settled.died,
        successChance: settled.outlook.successChance,
        deathChance: settled.outlook.deathChance,
        currentName: settled.outlook.currentName,
        nextName: settled.outlook.nextName ?? "",
        remaining: Math.max(0, settled.outlook.remaining - (settled.success ? 1 : 0)),
        message: settled.message, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  beginExploration: defineAction({
    description: "Issues a server exploration session for a location (or returns the still-active one for the same location and life, e.g. after a reload): 改資質機緣 and battle sessions must present it, so location and depth are proven by server issuance and elapsed time, not caller claims.",
    request: z.object({
      opId: z.string().min(8).max(64),
      locationId: z.string().min(1).max(32),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      sessionId: z.string().nullable(), expiresAt: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, sessionId: null, expiresAt: 0 });
      if (!canWrite) return fail("觀看權限無法歷練。");
      if (REGION_TIER[args.locationId] === undefined) return fail("沒有這個歷練地點。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，無法歷練。");
      const life = Math.floor(num(stored.life, me.lives));
      const now = Date.now();
      const db = ctx.db<typeof schema>();
      // A restored run (reload / re-entry) re-presents the same
      // session so its elapsed-time depth proof is preserved; a run
      // in a different location ends the old session.
      const active = await db.select().from(schema.explorationSessions)
        .where(and(
          eq(schema.explorationSessions.playerId, id),
          eq(schema.explorationSessions.kind, "explore"),
          eq(schema.explorationSessions.status, "active"),
        ))
        .orderBy(desc(schema.explorationSessions.createdAt))
        .limit(1)
        .get();
      if (active && active.life === life && active.locationId === args.locationId
        && active.expiresAt > now) {
        return { ok: true, error: null, sessionId: active.id, expiresAt: active.expiresAt };
      }
      if (active) {
        await db.update(schema.explorationSessions)
          .set({ status: "ended", consumedAt: now })
          .where(eq(schema.explorationSessions.id, active.id));
      }
      const sessionId = newSessionId("explore");
      const expiresAt = now + EXPLORE_SESSION_TTL_MS;
      await db.insert(schema.explorationSessions).values({
        id: sessionId, playerId: id, life, locationId: args.locationId,
        kind: "explore", status: "active", createdAt: now, expiresAt,
      });
      return { ok: true, error: null, sessionId, expiresAt };
    },
  }),

  beginBattle: defineAction({
    description: "Issues a single-use server battle session inside an active exploration session: enemy tier must match the location (or the named top-enemy roster for that location), and resolving a lethal defeat consumes it — without one, battle death settles as voluntary 兵解.",
    request: z.object({
      opId: z.string().min(8).max(64),
      exploreSessionId: z.string().max(80).default(""),
      enemyName: z.string().min(1).max(24),
      enemyTier: z.number().int().min(0).max(9),
      top: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      sessionId: z.string().nullable(), expiresAt: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, sessionId: null, expiresAt: 0 });
      if (!canWrite) return fail("觀看權限無法戰鬥。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落。");
      const now = Date.now();
      const explore = await loadSession(ctx, args.exploreSessionId, id, "explore");
      const life = Math.floor(num(stored.life, me.lives));
      if (!explore || explore.status !== "active" || explore.expiresAt <= now
        || explore.life !== life) {
        return fail("歷練憑證已失效，請終止歷練後重新進入。");
      }
      // Enemy strength is the location's absolute tier; top enemies
      // must be the named roster entry for this location. A caller
      // cannot invent a higher-tier foe to raise the death roll.
      const locTier = REGION_TIER[explore.locationId] ?? 0;
      if (args.top) {
        const top = TOP_ENEMIES.find(
          (t) => t.name === args.enemyName && t.locIds.includes(explore.locationId),
        );
        if (!top || top.tier !== args.enemyTier) return fail("此地沒有這位頂尖敵人。");
      } else if (args.enemyTier !== locTier) {
        return fail("敵人實力與此地不符。");
      }
      const db = ctx.db<typeof schema>();
      // One live battle at a time: issuing a new session ends any
      // previous unconsumed one, so lethal-defeat rolls cannot be
      // stockpiled and resolved in parallel.
      await db.update(schema.explorationSessions)
        .set({ status: "ended", consumedAt: now })
        .where(and(
          eq(schema.explorationSessions.playerId, id),
          eq(schema.explorationSessions.kind, "battle"),
          eq(schema.explorationSessions.status, "active"),
        ));
      const clean = sanitizeAbsolute(stored, now);
      const derived = derivedServer(clean, now);
      const sessionId = newSessionId("battle");
      const expiresAt = now + BATTLE_SESSION_TTL_MS;
      await db.insert(schema.explorationSessions).values({
        id: sessionId, playerId: id, life, locationId: explore.locationId,
        kind: "battle", enemyName: args.enemyName, enemyTier: args.enemyTier,
        top: args.top ? 1 : 0,
        hpAtStart: Math.round(num(clean.hp)), maxHpAtStart: Math.round(derived.maxHp),
        status: "active", createdAt: now, expiresAt,
      });
      return { ok: true, error: null, sessionId, expiresAt };
    },
  }),

  rollAptitudeOpportunity: defineAction({
    description: "Server rarity roll for a rare 改資質機緣 during exploration: at most one roll per exploration session per 10 seconds, and only a hit issues a single-use expiring opportunity token (bound to player, kind, location, life, session and proven depth) that attemptAptitudeEvent will settle against.",
    request: z.object({
      sessionId: z.string().max(80).default(""),
      depth: z.number().int().min(0).max(200),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      opportunityId: z.string().nullable(),
      eventKind: z.string().nullable(),
      locationId: z.string().nullable(),
      depth: z.number(), expiresAt: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const none = { ok: true, error: null, opportunityId: null, eventKind: null, locationId: null, depth: 0, expiresAt: 0 };
      if (!canWrite) return { ...none, ok: false, error: "觀看權限無法歷練。" };
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return none;
      const now = Date.now();
      const session = await loadSession(ctx, args.sessionId, id, "explore");
      const life = Math.floor(num(stored.life, me.lives));
      if (!session || session.status !== "active" || session.expiresAt <= now
        || session.life !== life) {
        return none;
      }
      const db = ctx.db<typeof schema>();
      // An issued, unexpired token for this session is re-presented
      // (e.g. after a reload) instead of rolling a second one.
      const existing = await db.select().from(schema.aptitudeOpportunities)
        .where(and(
          eq(schema.aptitudeOpportunities.playerId, id),
          eq(schema.aptitudeOpportunities.sessionId, session.id),
          eq(schema.aptitudeOpportunities.status, "issued"),
          gt(schema.aptitudeOpportunities.expiresAt, now),
        ))
        .orderBy(desc(schema.aptitudeOpportunities.createdAt))
        .limit(1)
        .get();
      if (existing) {
        return {
          ok: true, error: null, opportunityId: existing.id,
          eventKind: existing.kind, locationId: existing.locationId,
          depth: existing.depth, expiresAt: existing.expiresAt,
        };
      }
      const provenDepth = Math.min(
        args.depth, maxDepthForSessionAge(now - session.createdAt),
      );
      const claimedKinds = (parseJson(session.claimedJson) as unknown as string[] | null) ?? [];
      const clean = sanitizeAbsolute(stored, now);
      const cooldowns = (clean.cooldowns ?? {}) as Record<string, number>;
      const danger = REGION_DANGER[session.locationId] ?? 1;
      const like = aptitudeLike(clean, now);
      const eligibleKinds = Object.values(APTITUDE_EVENTS).filter((def) => {
        if (!def.locations.includes(session.locationId)) return false;
        if (provenDepth < def.minDepth) return false;
        if (Array.isArray(claimedKinds) && claimedKinds.includes(def.id)) return false;
        if (num(cooldowns[`aptitude-${def.id}`]) > now) return false;
        // 古修傳承 also offers the 洗髓丹 path, so it can present even
        // when neither root nor physique can still improve.
        if (def.id === "ancient_legacy") return true;
        const bonus = aptitudeEventBonus(def.id, provenDepth, danger);
        return aptitudeOutlook(like, "root", "event", bonus).eligible
          || aptitudeOutlook(like, "physique", "event", bonus).eligible;
      });
      if (eligibleKinds.length === 0) return none;
      // Claim this session's roll slot exactly once per interval:
      // direct callers cannot farm the rarity roll any faster than
      // honest exploration ticks present it.
      const claimedRoll = await db.update(schema.explorationSessions)
        .set({ aptitudeRollAt: now })
        .where(and(
          eq(schema.explorationSessions.id, session.id),
          eq(schema.explorationSessions.status, "active"),
          sql`${schema.explorationSessions.aptitudeRollAt} <= ${now - APTITUDE_ROLL_INTERVAL_MS}`,
        ))
        .returning({ id: schema.explorationSessions.id });
      if (claimedRoll.length === 0) return none;
      const luck = Math.min(1.2, Math.max(0.7, 0.7 + like.attrs.yun / 200))
        * sanitizedLegacy(clean.legacy).luckMul;
      if (Math.random() >= APTITUDE_ROLL_CHANCE * luck) return none;
      const def = eligibleKinds[Math.floor(Math.random() * eligibleKinds.length)]!;
      const opportunityId = newSessionId("aptitude");
      const expiresAt = now + APTITUDE_OPPORTUNITY_TTL_MS;
      await db.insert(schema.aptitudeOpportunities).values({
        id: opportunityId, playerId: id, sessionId: session.id,
        kind: def.id, locationId: session.locationId, life,
        depth: provenDepth, status: "issued",
        createdAt: now, expiresAt, consumedAt: 0,
      });
      return {
        ok: true, error: null, opportunityId, eventKind: def.id,
        locationId: session.locationId, depth: provenDepth, expiresAt,
      };
    },
  }),

  declineAptitudeOpportunity: defineAction({
    description: "Declines a presented 改資質機緣 opportunity token (the safe choice): the token is spent without settlement and cannot be re-presented.",
    request: z.object({ opportunityId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, error: "觀看權限無法操作。" };
      await ctx.db<typeof schema>().update(schema.aptitudeOpportunities)
        .set({ status: "declined", consumedAt: Date.now() })
        .where(and(
          eq(schema.aptitudeOpportunities.id, args.opportunityId),
          eq(schema.aptitudeOpportunities.playerId, id),
          eq(schema.aptitudeOpportunities.status, "issued"),
        ));
      return { ok: true, error: null };
    },
  }),

  attemptAptitudeEvent: defineAction({
    description: "Settles a rare aptitude opportunity （洗髓靈泉/天雷淬體/龍血洗禮/古修洗髓傳承） on the server: requires the single-use opportunity token rollAptitudeOpportunity issued for this player/kind/location/life/session plus the server exploration session proving location and depth; cooldown, caps, success and death rolls are server-checked; root caps at 天靈根 and physique at 先天道體.",
    request: z.object({
      opId: z.string().min(8).max(64),
      eventKind: z.enum(["spirit_spring", "thunder_temper", "dragon_blood", "ancient_legacy"]),
      locationId: z.string().min(1).max(32),
      depth: z.number().int().min(0).max(200),
      target: z.enum(["root", "physique", "pill"]),
      sessionId: z.string().max(80).default(""),
      opportunityId: z.string().max(80).default(""),
    }),
    response: aptitudeResultSchema,
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, success: false, died: false, successChance: 0,
        deathChance: 0, currentName: "", nextName: "", remaining: 0,
        message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法把握機緣。");
      const def = APTITUDE_EVENTS[args.eventKind];
      if (!def) return fail("沒有這樁機緣。");
      if (!def.locations.includes(args.locationId)) {
        return fail(`${def.title}不會出現在此地。`);
      }
      if (args.depth < def.minDepth) {
        return fail(`${def.title}只在深入 ${def.minDepth} 層後出現。`);
      }
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，機緣已散。");
      const now = Date.now();
      // Proof of place and depth: a server-issued exploration
      // session for this location and life, old enough that the
      // claimed depth is reachable at the exploration ticker rate.
      // Each kind is claimable once per session (consumed below,
      // before settlement; released again if the save CAS fails).
      const session = await loadSession(ctx, args.sessionId, id, "explore");
      const life = Math.floor(num(stored.life, me.lives));
      if (!session || session.status !== "active" || session.expiresAt <= now
        || session.life !== life || session.locationId !== args.locationId) {
        return fail("歷練憑證已失效，這樁機緣無法結算；請終止歷練後重新進入再深入。");
      }
      // The encounter itself must be server-issued: a single-use,
      // unexpired opportunity token bound to this player, kind,
      // location, life and session. A caller-chosen kind without a
      // token (the old guaranteed-attempt path) settles nothing.
      const opportunity = args.opportunityId
        ? await ctx.db<typeof schema>().select()
          .from(schema.aptitudeOpportunities)
          .where(eq(schema.aptitudeOpportunities.id, args.opportunityId))
          .get()
        : undefined;
      if (!opportunity || opportunity.playerId !== id
        || opportunity.sessionId !== session.id
        || opportunity.kind !== args.eventKind
        || opportunity.locationId !== args.locationId
        || opportunity.life !== life
        || opportunity.status !== "issued"
        || opportunity.expiresAt <= now) {
        return fail("這樁機緣未經伺服器記錄或已消散，無法結算；繼續深入歷練，機緣自會再現。");
      }
      const provenDepth = Math.min(
        args.depth, maxDepthForSessionAge(now - session.createdAt),
        opportunity.depth,
      );
      if (provenDepth < def.minDepth) {
        return fail(`${def.title}只在深入 ${def.minDepth} 層後出現，請再深入一些。`);
      }
      const claimedKinds = (parseJson(session.claimedJson) as unknown as string[] | null) ?? [];
      if (!Array.isArray(claimedKinds) || claimedKinds.includes(args.eventKind)) {
        return fail("這趟歷練已把握過這樁機緣。");
      }
      const consumeClaim = async (): Promise<boolean> => {
        // Spend the opportunity token first (single-use CAS), then
        // the once-per-session kind claim; either failing spends
        // neither settlement nor reward.
        const spent = await ctx.db<typeof schema>()
          .update(schema.aptitudeOpportunities)
          .set({ status: "consumed", consumedAt: now })
          .where(and(
            eq(schema.aptitudeOpportunities.id, opportunity.id),
            eq(schema.aptitudeOpportunities.status, "issued"),
            gt(schema.aptitudeOpportunities.expiresAt, now),
          ))
          .returning({ id: schema.aptitudeOpportunities.id });
        if (spent.length === 0) return false;
        const rows = await ctx.db<typeof schema>()
          .update(schema.explorationSessions)
          .set({ claimedJson: JSON.stringify([...claimedKinds, args.eventKind]) })
          .where(and(
            eq(schema.explorationSessions.id, session.id),
            eq(schema.explorationSessions.status, "active"),
            eq(schema.explorationSessions.claimedJson, session.claimedJson),
          ))
          .returning({ id: schema.explorationSessions.id });
        if (rows.length === 0) {
          await ctx.db<typeof schema>()
            .update(schema.aptitudeOpportunities)
            .set({ status: "issued", consumedAt: 0 })
            .where(eq(schema.aptitudeOpportunities.id, opportunity.id));
          return false;
        }
        return true;
      };
      const releaseClaim = async () => {
        await ctx.db<typeof schema>()
          .update(schema.explorationSessions)
          .set({ claimedJson: session.claimedJson })
          .where(eq(schema.explorationSessions.id, session.id));
        await ctx.db<typeof schema>()
          .update(schema.aptitudeOpportunities)
          .set({ status: "issued", consumedAt: 0 })
          .where(eq(schema.aptitudeOpportunities.id, opportunity.id));
      };
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const cooldowns = { ...((clean.cooldowns ?? {}) as Record<string, number>) };
      const cdKey = `aptitude-${args.eventKind}`;
      if (num(cooldowns[cdKey]) > now) {
        const hours = Math.ceil((num(cooldowns[cdKey]) - now) / 3600000);
        return fail(`${def.title}的靈機尚未恢復，約 ${hours} 小時後才可能再遇。`);
      }
      if (args.target === "pill") {
        // 古修洗髓傳承的另一條路：不當場洗髓，取走遺留的洗髓丹。
        // Server-granted, same cooldown, so the pill cannot be farmed
        // by claiming the opportunity repeatedly.
        if (args.eventKind !== "ancient_legacy") {
          return fail("這樁機緣沒有洗髓丹可取。");
        }
        if (!(await consumeClaim())) return fail("這趟歷練已把握過這樁機緣。");
        cooldowns[cdKey] = now + def.cooldownHours * 3600 * 1000;
        clean.cooldowns = cooldowns;
        const items = { ...((clean.items ?? {}) as Record<string, number>) };
        items[XISUI_PILL_ID] = (items[XISUI_PILL_ID] ?? 0) + 1;
        clean.items = items;
        const message = "你在古修遺蛻旁的玉匣中尋得一枚洗髓丹，已入背包。服用前請在背包看清成功率、上限與風險。";
        const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
        log.unshift(message);
        clean.log = log.slice(0, 30);
        writeSrvMeta(clean, meta);
        const stateJson = JSON.stringify(clean);
        const claimed = await ctx.db<typeof schema>().update(schema.players)
          .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
          .returning({ id: schema.players.id });
        if (claimed.length === 0) {
          await releaseClaim();
          return fail("存檔狀態已變更，機緣未結算，請重新整理。");
        }
        const result = {
          ok: true, error: null, success: true, died: false,
          successChance: 100, deathChance: 0,
          currentName: "洗髓丹", nextName: "洗髓丹", remaining: 0,
          message, stateJson,
        };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      const danger = REGION_DANGER[args.locationId] ?? 1;
      const bonus = aptitudeEventBonus(args.eventKind, provenDepth, danger);
      const outlook = aptitudeOutlook(aptitudeLike(clean, now), args.target, "event", bonus);
      if (!outlook.eligible) return fail(outlook.reason);
      if (!(await consumeClaim())) return fail("這趟歷練已把握過這樁機緣。");
      cooldowns[cdKey] = now + def.cooldownHours * 3600 * 1000;
      clean.cooldowns = cooldowns;
      const settled = settleAptitudeAttempt(clean, args.target, "event", bonus, def.title, now);
      // settleAptitudeAttempt may rewrite cooldowns for injury; keep
      // the opportunity cooldown it must not lose.
      const afterCd = { ...((clean.cooldowns ?? {}) as Record<string, number>) };
      afterCd[cdKey] = cooldowns[cdKey] ?? now;
      clean.cooldowns = afterCd;
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) {
        await releaseClaim();
        return fail("存檔狀態已變更，機緣未結算，請重新整理。");
      }
      const result = {
        ok: true, error: null,
        success: settled.success, died: settled.died,
        successChance: settled.outlook.successChance,
        deathChance: settled.outlook.deathChance,
        currentName: settled.outlook.currentName,
        nextName: settled.outlook.nextName ?? "",
        remaining: Math.max(0, settled.outlook.remaining - (settled.success ? 1 : 0)),
        message: settled.message, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),


  rollFateManual: defineAction({
    description: "Server rarity roll for a 機緣秘籍 (fate manual) during exploration: at most one roll per exploration session per 10 seconds, deep exploration only, and only a hit issues a single-use expiring token that attemptFateManual settles against. Fate manuals are never sold and cannot be claimed by a client save.",
    request: z.object({
      sessionId: z.string().max(80).default(""),
      depth: z.number().int().min(0).max(200),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      opportunityId: z.string().nullable(),
      depth: z.number(), expiresAt: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const none = { ok: true, error: null, opportunityId: null, depth: 0, expiresAt: 0 };
      if (!canWrite) return { ...none, ok: false, error: "觀看權限無法歷練。" };
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return none;
      const now = Date.now();
      const session = await loadSession(ctx, args.sessionId, id, "explore");
      const life = Math.floor(num(stored.life, me.lives));
      if (!session || session.status !== "active" || session.expiresAt <= now
        || session.life !== life) {
        return none;
      }
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.fateManualOpportunities)
        .where(and(
          eq(schema.fateManualOpportunities.playerId, id),
          eq(schema.fateManualOpportunities.sessionId, session.id),
          eq(schema.fateManualOpportunities.status, "issued"),
          gt(schema.fateManualOpportunities.expiresAt, now),
        ))
        .orderBy(desc(schema.fateManualOpportunities.createdAt))
        .limit(1)
        .get();
      if (existing) {
        return {
          ok: true, error: null, opportunityId: existing.id,
          depth: existing.depth, expiresAt: existing.expiresAt,
        };
      }
      const provenDepth = Math.min(
        args.depth, maxDepthForSessionAge(now - session.createdAt),
      );
      if (provenDepth < 6) return none;
      const clean = sanitizeAbsolute(stored, now);
      const realmIdx = Math.floor(num(clean.realmIdx));
      const learnedTech = new Set((clean.techniques as string[]) ?? []);
      const learnedXinfa = new Set((clean.learnedXinfas as string[]) ?? []);
      const pool = [
        ...FATE_TECHNIQUES.filter((t) => t.realmReq <= realmIdx && !learnedTech.has(t.id)),
        ...FATE_XINFAS.filter((x) => x.realmReq <= realmIdx && !learnedXinfa.has(x.id)),
      ];
      if (pool.length === 0) return none;
      const claimedRoll = await db.update(schema.explorationSessions)
        .set({ fateRollAt: now })
        .where(and(
          eq(schema.explorationSessions.id, session.id),
          eq(schema.explorationSessions.status, "active"),
          sql`${schema.explorationSessions.fateRollAt} <= ${now - APTITUDE_ROLL_INTERVAL_MS}`,
        ))
        .returning({ id: schema.explorationSessions.id });
      if (claimedRoll.length === 0) return none;
      const attrs = (clean.attrs ?? {}) as Doc;
      const luck = Math.min(1.2, Math.max(0.7, 0.7 + num(attrs.yun) / 200))
        * sanitizedLegacy(clean.legacy).luckMul;
      const danger = REGION_DANGER[session.locationId] ?? 1;
      const chance = 0.014 * luck * (1 + Math.min(10, provenDepth - 6) * 0.04)
        * (0.8 + danger * 0.05);
      if (Math.random() >= chance) return none;
      const opportunityId = newSessionId("fate-manual");
      const expiresAt = now + APTITUDE_OPPORTUNITY_TTL_MS;
      await db.insert(schema.fateManualOpportunities).values({
        id: opportunityId, playerId: id, sessionId: session.id,
        locationId: session.locationId, life, depth: provenDepth,
        status: "issued", createdAt: now, expiresAt, consumedAt: 0,
      });
      return { ok: true, error: null, opportunityId, depth: provenDepth, expiresAt };
    },
  }),

  declineFateManual: defineAction({
    description: "Declines a presented 機緣秘籍 opportunity token (the safe choice): the token is spent without settlement and cannot be re-presented.",
    request: z.object({ opportunityId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, error: "觀看權限無法操作。" };
      await ctx.db<typeof schema>().update(schema.fateManualOpportunities)
        .set({ status: "declined", consumedAt: Date.now() })
        .where(and(
          eq(schema.fateManualOpportunities.id, args.opportunityId),
          eq(schema.fateManualOpportunities.playerId, id),
          eq(schema.fateManualOpportunities.status, "issued"),
        ));
      return { ok: true, error: null };
    },
  }),

  attemptFateManual: defineAction({
    description: "Settles a 機緣秘籍 comprehension attempt on the server against the single-use token rollFateManual issued: the server picks which unlearned fate technique/xinfa the manual holds and rolls comprehension (failure injures and raises heart-demon); success writes the learned art into the stored save directly, filling an empty skill slot or switching the active xinfa.",
    request: z.object({
      opId: z.string().min(8).max(64),
      opportunityId: z.string().max(80).default(""),
      sessionId: z.string().max(80).default(""),
      depth: z.number().int().min(0).max(200),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      success: z.boolean(), manualName: z.string(),
      manualKind: z.string(), message: z.string(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, success: false, manualName: "",
        manualKind: "", message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法把握機緣。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("此世已殞落，機緣已散。");
      const now = Date.now();
      const life = Math.floor(num(stored.life, me.lives));
      const session = await loadSession(ctx, args.sessionId, id, "explore");
      if (!session || session.status !== "active" || session.expiresAt <= now
        || session.life !== life) {
        return fail("歷練憑證已失效，這樁機緣無法結算；請終止歷練後重新進入再深入。");
      }
      const opportunity = args.opportunityId
        ? await ctx.db<typeof schema>().select()
          .from(schema.fateManualOpportunities)
          .where(eq(schema.fateManualOpportunities.id, args.opportunityId))
          .get()
        : undefined;
      if (!opportunity || opportunity.playerId !== id
        || opportunity.sessionId !== session.id
        || opportunity.life !== life
        || opportunity.status !== "issued"
        || opportunity.expiresAt <= now) {
        return fail("這樁機緣未經伺服器記錄或已消散，無法結算；繼續深入歷練，機緣自會再現。");
      }
      const spent = await ctx.db<typeof schema>()
        .update(schema.fateManualOpportunities)
        .set({ status: "consumed", consumedAt: now })
        .where(and(
          eq(schema.fateManualOpportunities.id, opportunity.id),
          eq(schema.fateManualOpportunities.status, "issued"),
          gt(schema.fateManualOpportunities.expiresAt, now),
        ))
        .returning({ id: schema.fateManualOpportunities.id });
      if (spent.length === 0) return fail("這樁機緣已被把握或已消散。");
      const release = async () => {
        await ctx.db<typeof schema>()
          .update(schema.fateManualOpportunities)
          .set({ status: "issued", consumedAt: 0 })
          .where(eq(schema.fateManualOpportunities.id, opportunity.id));
      };
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const realmIdx = Math.floor(num(clean.realmIdx));
      const techniques = [...((clean.techniques as string[]) ?? [])];
      const learnedXinfas = [...((clean.learnedXinfas as string[]) ?? [])];
      const pool: { kind: "technique" | "xinfa"; id: string; name: string; price: number }[] = [
        ...FATE_TECHNIQUES
          .filter((t) => t.realmReq <= realmIdx && !techniques.includes(t.id))
          .map((t) => ({ kind: "technique" as const, id: t.id, name: t.name, price: t.price })),
        ...FATE_XINFAS
          .filter((x) => x.realmReq <= realmIdx && !learnedXinfas.includes(x.id))
          .map((x) => ({ kind: "xinfa" as const, id: x.id, name: x.name, price: x.price })),
      ];
      if (pool.length === 0) {
        await release();
        return fail("秘籍所載你皆已學會，靈機散去。");
      }
      const provenDepth = Math.min(args.depth, opportunity.depth);
      const successChance = Math.min(0.85, 0.72 + Math.max(0, provenDepth - 6) * 0.01);
      const d = derivedServer(clean, now);
      let message: string;
      let manualName = "";
      let manualKind = "";
      const success = Math.random() < successChance;
      if (!success) {
        const hpLoss = Math.max(1, Math.round(d.maxHp * 0.18));
        clean.hp = Math.max(1, num(clean.hp, d.maxHp) - hpLoss);
        clean.heartDemon = Math.min(100, num(clean.heartDemon) + 8);
        message = `秘籍文字如活物般扭曲，你強行參悟，經脈逆亂，氣血-${hpLoss}、心魔+8，秘籍化作飛灰。機緣未至，強求不得。`;
      } else {
        const weights = pool.map((m) => 3000 / (m.price + 1000));
        const total = weights.reduce((a, b) => a + b, 0);
        let roll = Math.random() * total;
        let picked = pool[0]!;
        for (let i = 0; i < pool.length; i++) {
          roll -= weights[i]!;
          if (roll <= 0) { picked = pool[i]!; break; }
        }
        manualName = picked.name;
        manualKind = picked.kind;
        if (picked.kind === "technique") {
          techniques.push(picked.id);
          clean.techniques = techniques;
          const skills = [...((clean.skills as (string | null)[]) ?? [null, null, null, null])];
          const empty = skills.indexOf(null);
          if (empty >= 0) skills[empty] = picked.id;
          clean.skills = skills;
          message = empty >= 0
            ? `你參透秘籍，學得機緣功法《${picked.name}》，已配置到技能欄第${empty + 1}式。`
            : `你參透秘籍，學得機緣功法《${picked.name}》，可至修煉頁配置四格技能。`;
        } else {
          learnedXinfas.push(picked.id);
          clean.learnedXinfas = learnedXinfas;
          clean.xinfa = picked.id;
          message = `你參透秘籍，學得機緣心法《${picked.name}》，已開始運轉（已學心法可隨時免費切換）。`;
        }
        if (picked.id === "t_xuehe" || picked.id === "x_xuehai") {
          const demonGain = picked.id === "x_xuehai" ? 12 : 8;
          clean.heartDemon = Math.min(100, num(clean.heartDemon) + demonGain);
          message += `魔功入體，心魔+${demonGain}。`;
        }
      }
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(message);
      clean.log = log.slice(0, 30);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) {
        await release();
        return fail("存檔狀態已變更，機緣未結算，請重新整理。");
      }
      const result = {
        ok: true, error: null, success, manualName, manualKind, message, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  listSectTasks: defineAction({
    description: "Lists the current 任務堂 board: four tasks rotating every 15 minutes on server time (deterministic, refreshing never rerolls), each with requirement, reward, deadline and this player's status, plus any accepted hunt task still inside its grace window.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      nextRotateAt: z.number(),
      tasks: z.array(z.object({
        key: z.string(), kind: z.string(), title: z.string(), desc: z.string(),
        itemId: z.string(), itemName: z.string(), need: z.number(),
        have: z.number(), kills: z.number(), killProgress: z.number(),
        contrib: z.number(), stones: z.number(), reputation: z.number(),
        expiresAt: z.number(), status: z.string(),
      })),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const stored = parseJson(me.stateJson);
      const now = Date.now();
      const bucket = sectTaskBucket(now);
      const empty = { ok: false, error: "拜入宗門後，任務堂才會對你開放。", nextRotateAt: (bucket + 1) * 15 * 60 * 1000, tasks: [] };
      if (!stored || !str(stored.sectId)) return empty;
      if (!facilityUnlocked(stored, "tasks")) {
        return { ...empty, error: facilityGateMessage(stored, "tasks") };
      }
      const clean = sanitizeAbsolute(stored, now);
      const realmIdx = Math.floor(num(clean.realmIdx));
      const items = (clean.items ?? {}) as Record<string, number>;
      const killsNow = Math.floor(num((clean.stats as Doc | undefined)?.kills));
      const rows = await ctx.db<typeof schema>().select()
        .from(schema.sectTaskClaims)
        .where(eq(schema.sectTaskClaims.playerId, id));
      const byKey = new Map(rows.map((r) => [r.taskKey, r]));
      const board = sectTasksForBucket(bucket);
      // Accepted hunt tasks from the previous bucket stay claimable
      // through their grace window and stay on the board until then.
      for (const row of rows) {
        if (row.status !== "accepted") continue;
        const task = sectTaskByKey(row.taskKey);
        if (!task || board.some((t) => t.key === task.key)) continue;
        if (now <= task.expiresAt + SECT_TASK_HUNT_GRACE_MS) board.push(task);
      }
      return {
        ok: true, error: null,
        nextRotateAt: (bucket + 1) * 15 * 60 * 1000,
        tasks: board.map((task) => {
          const row = byKey.get(task.key);
          const reward = scaledTaskReward(task, realmIdx);
          return {
            key: task.key, kind: task.kind, title: task.title, desc: task.desc,
            itemId: task.itemId, itemName: task.itemName, need: task.need,
            have: task.itemId ? Math.floor(num(items[task.itemId])) : 0,
            kills: task.kills,
            killProgress: row && task.kind === "hunt"
              ? Math.max(0, Math.min(task.kills, killsNow - row.baselineKills))
              : 0,
            contrib: reward.contrib, stones: reward.stones,
            reputation: reward.reputation,
            expiresAt: task.kind === "hunt" && row?.status === "accepted"
              ? task.expiresAt + SECT_TASK_HUNT_GRACE_MS
              : task.expiresAt,
            status: row?.status ?? "open",
          };
        }),
      };
    },
  }),

  claimSectTask: defineAction({
    description: "Accepts or settles a 任務堂 task on the server: hunt tasks first lock a kill baseline, submit tasks deduct the items, mentor/patrol charge their costs, and rewards (contribution, stones, reputation) are paid exactly once per rotating task, with disciple-rank promotion checked on every contribution gain.",
    request: z.object({
      opId: z.string().min(8).max(64),
      taskKey: z.string().min(3).max(24),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      message: z.string(), status: z.string(),
      promoted: z.string().nullable(), stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, message: error, status: "open",
        promoted: null, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法接任務。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("尚無角色或此世已殞落。");
      if (!str(stored.sectId)) return fail("拜入宗門後，任務堂才會對你開放。");
      if (!facilityUnlocked(stored, "tasks")) return fail(facilityGateMessage(stored, "tasks"));
      const task = sectTaskByKey(args.taskKey);
      if (!task) return fail("沒有這件任務。");
      const now = Date.now();
      const life = Math.floor(num(stored.life, me.lives));
      const db = ctx.db<typeof schema>();
      const row = await db.select().from(schema.sectTaskClaims)
        .where(and(
          eq(schema.sectTaskClaims.playerId, id),
          eq(schema.sectTaskClaims.taskKey, task.key),
        ))
        .get();
      if (row?.status === "claimed") return fail("這件任務已經結算過了。");
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const realmIdx = Math.floor(num(clean.realmIdx));
      const killsNow = Math.floor(num((clean.stats as Doc | undefined)?.kills));
      // Hunt: first call accepts and locks the baseline server-side.
      if (task.kind === "hunt" && !row) {
        if (now > task.expiresAt) return fail("這件任務已過期，任務堂已換上新榜。");
        await db.insert(schema.sectTaskClaims).values({
          playerId: id, taskKey: task.key, status: "accepted",
          baselineKills: killsNow, life, createdAt: now, claimedAt: 0,
        }).onConflictDoNothing();
        const result = {
          ok: true, error: null,
          message: `已接取懸賞：前往歷練擊敗妖獸×${task.kills}，完成後回任務堂結算（期限內有效，敵不過就繞道）。`,
          status: "accepted", promoted: null, stateJson: null,
        };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      if (task.kind === "hunt") {
        if (now > task.expiresAt + SECT_TASK_HUNT_GRACE_MS) {
          return fail("懸賞已過期，任務堂已換上新榜。");
        }
        const progress = killsNow - (row?.baselineKills ?? killsNow);
        if (progress < task.kills) {
          return fail(`懸賞未完成：已擊敗妖獸 ${Math.max(0, progress)}/${task.kills}，繼續歷練後再回來結算。`);
        }
      } else if (now > task.expiresAt) {
        return fail("這件任務已過期，任務堂已換上新榜。");
      }
      // Lock the claim first (primary key): a second settle of the
      // same rotating task can never pay twice.
      if (row) {
        const locked = await db.update(schema.sectTaskClaims)
          .set({ status: "claimed", claimedAt: now })
          .where(and(
            eq(schema.sectTaskClaims.playerId, id),
            eq(schema.sectTaskClaims.taskKey, task.key),
            eq(schema.sectTaskClaims.status, "accepted"),
          ))
          .returning({ taskKey: schema.sectTaskClaims.taskKey });
        if (locked.length === 0) return fail("這件任務已經結算過了。");
      } else {
        const inserted = await db.insert(schema.sectTaskClaims).values({
          playerId: id, taskKey: task.key, status: "claimed",
          baselineKills: killsNow, life, createdAt: now, claimedAt: now,
        }).onConflictDoNothing()
          .returning({ taskKey: schema.sectTaskClaims.taskKey });
        if (inserted.length === 0) return fail("這件任務已經結算過了。");
      }
      const unlock = async () => {
        if (row) {
          await db.update(schema.sectTaskClaims)
            .set({ status: "accepted", claimedAt: 0 })
            .where(and(
              eq(schema.sectTaskClaims.playerId, id),
              eq(schema.sectTaskClaims.taskKey, task.key),
            ));
        } else {
          await db.delete(schema.sectTaskClaims).where(and(
            eq(schema.sectTaskClaims.playerId, id),
            eq(schema.sectTaskClaims.taskKey, task.key),
          ));
        }
      };
      const d = derivedServer(clean, now);
      const reward = scaledTaskReward(task, realmIdx);
      let extra = "";
      if (task.kind === "submit_material" || task.kind === "submit_pill") {
        const items = { ...((clean.items ?? {}) as Record<string, number>) };
        const have = Math.floor(num(items[task.itemId]));
        if (have < task.need) {
          await unlock();
          return fail(`${task.itemName}不足：需要 ${task.need}，持有 ${have}。`);
        }
        items[task.itemId] = have - task.need;
        if (items[task.itemId]! <= 0) delete items[task.itemId];
        clean.items = items;
        extra = `上繳${task.itemName}×${task.need}。`;
      } else if (task.kind === "mentor") {
        const mpCost = Math.round(d.maxMp * 0.25);
        if (num(clean.mp) < mpCost) {
          await unlock();
          return fail(`靈力不足：輔導弟子需靈力 ${mpCost}，現有 ${Math.floor(num(clean.mp))}。`);
        }
        clean.mp = num(clean.mp) - mpCost;
        const cultGain = Math.round(d.cultRate * 180);
        clean.cultivation = num(clean.cultivation) + cultGain;
        clean.heartDemon = Math.max(0, num(clean.heartDemon) - 2);
        extra = `指點同門修行，教學相長，修為+${cultGain}、心魔-2。`;
        if (Math.random() < 0.3) {
          const attrs = { ...((clean.attrs ?? {}) as Record<string, number>) };
          const key = Math.random() < 0.5 ? "wu" : "xin";
          attrs[key] = Math.min(100, num(attrs[key]) + 1);
          clean.attrs = attrs;
          extra += key === "wu" ? "悟性+1。" : "心性+1。";
        }
      } else if (task.kind === "patrol") {
        const hpCost = Math.round(d.maxHp * 0.1);
        if (num(clean.hp) <= hpCost) {
          await unlock();
          return fail("氣血太低，先療傷再巡山。");
        }
        clean.hp = num(clean.hp) - hpCost;
        if (Math.random() < 0.35) {
          const bonus = Math.round(reward.stones * 0.5);
          reward.stones += bonus;
          const items = { ...((clean.items ?? {}) as Record<string, number>) };
          items.mat_yaodan = Math.floor(num(items.mat_yaodan)) + 1;
          clean.items = items;
          extra = `巡山撞見闖山妖獸，擊退後得妖丹×1、額外靈石 ${bonus}（氣血-${hpCost}）。`;
        } else {
          extra = `山門大陣無恙（氣血-${hpCost}）。`;
        }
      } else {
        extra = `懸賞完成，擊敗妖獸×${task.kills}。`;
      }
      clean.stones = num(clean.stones) + reward.stones;
      clean.reputation = num(clean.reputation) + reward.reputation;
      const rankBefore = sectRankFor(num(clean.contribution));
      clean.contribution = num(clean.contribution) + reward.contrib;
      const rankAfter = sectRankFor(num(clean.contribution));
      let promoted: string | null = null;
      if (rankAfter !== rankBefore && str(clean.sectId) !== "founded") {
        clean.sectRank = rankAfter;
        promoted = rankAfter;
      }
      const message = `任務完成：${extra}貢獻+${reward.contrib}、靈石+${reward.stones}、聲望+${reward.reputation}。${promoted ? `恭喜晉升${promoted}！` : ""}`;
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(message);
      clean.log = log.slice(0, 30);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await db.update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) {
        await unlock();
        return fail("存檔狀態已變更，任務未結算，請重新整理。");
      }
      const result = {
        ok: true, error: null, message, status: "claimed", promoted, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  listSectDisciples: defineAction({
    description: "Lists who is in the 弟子堂 this 30-minute rotation (deterministic on server time, refreshing never rerolls): name, realm, personality, affinity tier and interaction cooldown. The closest relationships are pinned into every rotation so rotation never washes them away.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      nextRotateAt: z.number(),
      disciples: z.array(z.object({
        name: z.string(), realmIdx: z.number(), layer: z.number(),
        female: z.boolean(), trait: z.string(), aptitude: z.string(),
        note: z.string(),
        affinity: z.number(), tier: z.string(), talks: z.number(),
        cooldownLeftMs: z.number(), pinned: z.boolean(),
      })),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const stored = parseJson(me.stateJson);
      const now = Date.now();
      if (!stored || !str(stored.sectId)) {
        return { ok: false, error: "拜入宗門後，弟子堂才會對你開放。", nextRotateAt: 0, disciples: [] };
      }
      if (!facilityUnlocked(stored, "disciples")) {
        return { ok: false, error: facilityGateMessage(stored, "disciples"), nextRotateAt: 0, disciples: [] };
      }
      const sectId = str(stored.sectId);
      const life = Math.floor(num(stored.life, me.lives));
      const rows = await ctx.db<typeof schema>().select()
        .from(schema.discipleAffinity)
        .where(and(
          eq(schema.discipleAffinity.playerId, id),
          eq(schema.discipleAffinity.sectId, sectId),
          eq(schema.discipleAffinity.life, life),
        ));
      const byName = new Map(rows.map((r) => [r.name, r]));
      const pinned = rows
        .filter((r) => r.points >= 3)
        .sort((a, b) => b.points - a.points)
        .slice(0, 2)
        .map((r) => r.name);
      const rotation = rotatingDisciples(sectId, now, pinned);
      return {
        ok: true, error: null, nextRotateAt: rotation.nextRotateAt,
        disciples: rotation.disciples.map((dsc) => {
          const row = byName.get(dsc.name);
          return {
            name: dsc.name, realmIdx: dsc.realmIdx, layer: dsc.layer,
            female: dsc.female, trait: dsc.trait,
            aptitude: discipleAptitudeLabel(dsc), note: dsc.note,
            affinity: row?.points ?? 0,
            tier: affinityTier(row?.points ?? 0),
            talks: row?.talks ?? 0,
            cooldownLeftMs: row
              ? Math.max(0, row.lastAt + DISCIPLE_TALK_COOLDOWN_MS - now)
              : 0,
            pinned: pinned.includes(dsc.name),
          };
        }),
      };
    },
  }),

  discipleInteract: defineAction({
    description: "Settles one 弟子堂 interaction on the server (論道 / 切磋指點 / 談心 / 輔導師弟妹 — different costs and rewards, personality, aptitude and affinity modify the outcome): the disciple must be in the current rotation, affinity and the per-disciple cooldown are server-recorded, and contribution gains check disciple-rank promotion.",
    request: z.object({
      opId: z.string().min(8).max(64),
      name: z.string().min(1).max(16),
      mode: z.enum(["talk", "spar", "chat", "mentor"]),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      message: z.string(), affinity: z.number(), tier: z.string(),
      promoted: z.string().nullable(), stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, message: error, affinity: 0, tier: "初識",
        promoted: null, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法與同門互動。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("尚無角色或此世已殞落。");
      const sectId = str(stored.sectId);
      if (!sectId) return fail("拜入宗門後，弟子堂才會對你開放。");
      if (!facilityUnlocked(stored, "disciples")) return fail(facilityGateMessage(stored, "disciples"));
      const now = Date.now();
      const life = Math.floor(num(stored.life, me.lives));
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.discipleAffinity)
        .where(and(
          eq(schema.discipleAffinity.playerId, id),
          eq(schema.discipleAffinity.sectId, sectId),
          eq(schema.discipleAffinity.life, life),
        ));
      const pinned = rows
        .filter((r) => r.points >= 3)
        .sort((a, b) => b.points - a.points)
        .slice(0, 2)
        .map((r) => r.name);
      const rotation = rotatingDisciples(sectId, now, pinned);
      const dsc = rotation.disciples.find((x) => x.name === args.name)
        ?? (DISCIPLE_POOLS[sectId] ?? []).find((x) => x.name === args.name && pinned.includes(x.name));
      if (!dsc) return fail(`${args.name}此刻不在弟子堂，輪換後再來。`);
      const row = rows.find((r) => r.name === args.name);
      if (row && row.lastAt + DISCIPLE_TALK_COOLDOWN_MS > now) {
        const mins = Math.ceil((row.lastAt + DISCIPLE_TALK_COOLDOWN_MS - now) / 60000);
        return fail(`${args.name}正在閉關調息，約 ${mins} 分鐘後再來。`);
      }
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      const d = derivedServer(clean, now);
      const pointsBefore = row?.points ?? 0;
      const affinityMul = 1 + Math.min(0.3, pointsBefore * 0.01);
      let cultGain = 0;
      let contribGain = 0;
      let stonesGain = 0;
      let demonDelta = 0;
      let affinityGain = 1;
      let extra = "";
      if (args.mode === "talk") {
        cultGain = Math.round(d.cultRate * 150 * affinityMul);
        contribGain = 5;
        demonDelta = -2;
        extra = `與${args.name}論道，修為+${cultGain}、貢獻+5、心魔-2`;
      } else if (args.mode === "spar") {
        const hpCost = Math.round(d.maxHp * 0.08);
        const mpCost = Math.round(d.maxMp * 0.15);
        if (num(clean.hp) <= hpCost) return fail("氣血太低，先療傷再切磋。");
        if (num(clean.mp) < mpCost) return fail(`靈力不足：切磋需靈力 ${mpCost}。`);
        clean.hp = num(clean.hp) - hpCost;
        clean.mp = num(clean.mp) - mpCost;
        const seniorBonus = dsc.realmIdx > Math.floor(num(clean.realmIdx)) ? 1.3 : 1;
        cultGain = Math.round(d.cultRate * 260 * affinityMul * seniorBonus);
        contribGain = 8;
        extra = `與${args.name}切磋指點，修為+${cultGain}、貢獻+8（氣血-${hpCost}、靈力-${mpCost}）`;
      } else if (args.mode === "mentor") {
        // 輔導： only juniors can be mentored; their 資質 decides how
        // much they grow, and teaching cements loyalty/affinity.
        const senior = dsc.realmIdx * 10 + dsc.layer >=
          Math.floor(num(clean.realmIdx)) * 10 + Math.floor(num(clean.layer, 1));
        if (senior) return fail(`${args.name}境界不低於你，無需你輔導；論道或切磋更合適。`);
        const aptitude = discipleAptitudeLabel(dsc);
        const aptMul = aptitude === "天靈根" ? 1.6
          : aptitude === "雙靈根" ? 1.35
          : aptitude === "三靈根" ? 1.15
          : aptitude === "四靈根" ? 1
          : 0.85;
        cultGain = Math.round(d.cultRate * 90 * affinityMul);
        contribGain = 6;
        affinityGain = 2;
        demonDelta = -2;
        extra = `你輔導${args.name}（${aptitude}・${dsc.trait}）修煉，他進境明顯（成長×${aptMul.toFixed(2)}），修為+${cultGain}、貢獻+6、心魔-2`;
        if (Math.random() < 0.3 * aptMul) {
          clean.reputation = num(clean.reputation) + 2;
          extra += "，師弟妹在同門間傳頌你的指點，聲望+2";
        }
      } else {
        cultGain = Math.round(d.cultRate * 40);
        demonDelta = -6;
        affinityGain = 2;
        extra = `與${args.name}談心，修為+${cultGain}、心魔-6`;
        if (pointsBefore >= 8 && Math.random() < 0.25) {
          const items = { ...((clean.items ?? {}) as Record<string, number>) };
          items.herb_zhuguo = Math.floor(num(items.herb_zhuguo)) + 1;
          clean.items = items;
          extra += `，${args.name}贈你朱果×1，已入背包`;
        }
      }
      // Personality modifies the outcome — who you spend time with
      // is a real choice, not a reskin.
      if (dsc.trait === "悟道") {
        const bonus = Math.round(cultGain * 0.2);
        cultGain += bonus;
        extra += `；${args.name}悟性過人，額外修為+${bonus}`;
      } else if (dsc.trait === "豪爽") {
        stonesGain = 30 + Math.floor(num(clean.realmIdx)) * 20;
        extra += `；${args.name}豪爽請客，靈石+${stonesGain}`;
      } else if (dsc.trait === "沉穩") {
        demonDelta -= 2;
        extra += `；${args.name}沉穩開導，心魔再-2`;
      } else if (dsc.trait === "勤勉") {
        contribGain += 3;
        extra += `；${args.name}勤勉示範，貢獻再+3`;
      } else if (dsc.trait === "機敏") {
        clean.reputation = num(clean.reputation) + 1;
        extra += `；${args.name}消息靈通，聲望+1`;
      } else if (dsc.trait === "溫厚") {
        const heal = Math.round(d.maxHp * 0.05);
        clean.hp = Math.min(d.maxHp, num(clean.hp) + heal);
        extra += `；${args.name}溫厚照拂，氣血+${heal}`;
      }
      clean.cultivation = num(clean.cultivation) + cultGain;
      clean.stones = num(clean.stones) + stonesGain;
      clean.heartDemon = Math.max(0, Math.min(100, num(clean.heartDemon) + demonDelta));
      const rankBefore = sectRankFor(num(clean.contribution));
      clean.contribution = num(clean.contribution) + contribGain;
      const rankAfter = sectRankFor(num(clean.contribution));
      let promoted: string | null = null;
      if (rankAfter !== rankBefore && sectId !== "founded") {
        clean.sectRank = rankAfter;
        promoted = rankAfter;
      }
      const pointsAfter = pointsBefore + affinityGain;
      const message = `${extra}。好感+${affinityGain}（${affinityTier(pointsAfter)}）。${promoted ? `恭喜晉升${promoted}！` : ""}`;
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(message);
      clean.log = log.slice(0, 30);
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await db.update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，互動未結算，請重新整理。");
      await db.insert(schema.discipleAffinity).values({
        playerId: id, sectId, name: args.name, life,
        points: pointsAfter, talks: (row?.talks ?? 0) + 1, lastAt: now,
      }).onConflictDoUpdate({
        target: [
          schema.discipleAffinity.playerId,
          schema.discipleAffinity.sectId,
          schema.discipleAffinity.name,
        ],
        set: {
          life, points: pointsAfter,
          talks: (row?.talks ?? 0) + 1, lastAt: now,
        },
      });
      const result = {
        ok: true, error: null, message,
        affinity: pointsAfter, tier: affinityTier(pointsAfter),
        promoted, stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  voluntaryDeath: defineAction({
    description: "Voluntary 兵解 settled on the server: marks the character dead with the voluntary cause so jade pays 70% from 金丹 and 0 below.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(), stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法兵解。", stateJson: null };
      const stored = parseJson(me.stateJson);
      if (!stored) return { ok: false, error: "尚無角色。", stateJson: null };
      if (stored.dead === true) {
        return { ok: true, error: null, stateJson: me.stateJson };
      }
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      clean.dead = true;
      clean.hp = 0;
      clean.deathCause = "主動兵解";
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return { ok: false, error: "存檔狀態已變更，請重新整理。", stateJson: null };
      const result = { ok: true, error: null, stateJson };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  resolveBattleDefeat: defineAction({
    description: "Server roll when a lethal blow lands in battle: consumes the single-use battle session issued by beginBattle (full-value 身死道消 only with a verified session old enough for the rounds needed; otherwise the death is voluntary 兵解 at 70%); survivors crawl away injured.",
    request: z.object({
      opId: z.string().min(8).max(64),
      enemyName: z.string().min(1).max(24),
      enemyTier: z.number().int().min(0).max(9),
      top: z.boolean().default(false),
      hpFracBefore: z.number().min(0).max(1),
      fleeAttempts: z.number().int().min(0).max(20).default(0),
      sessionId: z.string().max(80).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      died: z.boolean(),
      deathChance: z.number(),
      message: z.string(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, died: false, deathChance: 0, message: error, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法結算戰鬥。");
      const stored = parseJson(me.stateJson);
      if (!stored) return fail("尚無角色。");
      if (stored.dead === true) {
        return {
          ok: true, error: null, died: true, deathChance: 100,
          message: "此世已殞落。", stateJson: me.stateJson,
        };
      }
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      const meta = readSrvMeta(stored, now);
      // Verify and consume the single-use battle session. Full-value
      // death requires a session this server issued for this life,
      // still active, whose enemy matches, and old enough for the
      // rounds the enemy needed to deal lethal damage from the HP
      // recorded at battle start. Anything else (direct call, stale
      // or replayed session, impossibly fast lethal claim) settles
      // as voluntary 兵解, so full death jade cannot be claimed
      // without a server-witnessed battle.
      const life = Math.floor(num(stored.life, me.lives));
      const battle = await loadSession(ctx, args.sessionId, id, "battle");
      let verified = false;
      let enemyName = args.enemyName;
      let enemyTier = args.enemyTier;
      let top = args.top;
      if (battle && battle.status === "active" && battle.expiresAt > now
        && battle.life === life) {
        const consumed = await ctx.db<typeof schema>()
          .update(schema.explorationSessions)
          .set({ status: "consumed", consumedAt: now })
          .where(and(
            eq(schema.explorationSessions.id, battle.id),
            eq(schema.explorationSessions.status, "active"),
          ))
          .returning({ id: schema.explorationSessions.id });
        if (consumed.length > 0) {
          enemyName = battle.enemyName || args.enemyName;
          enemyTier = battle.enemyTier;
          top = battle.top === 1;
          const topDef = top
            ? TOP_ENEMIES.find((t) => t.name === enemyName)
            : undefined;
          const foe = enemyStatsFor({
            tier: enemyTier,
            danger: REGION_DANGER[battle.locationId] ?? 1,
            depth: 0, scale: topDef?.scale ?? 1, top,
          });
          const roundsNeeded = Math.max(
            1, Math.ceil(Math.max(1, battle.hpAtStart) / Math.max(1, foe.atk * 1.15)),
          );
          const minAgeMs = Math.min(15000, Math.max(600, roundsNeeded * 600));
          verified = now - battle.createdAt >= minAgeMs;
        }
      }
      const items = (clean.items ?? {}) as Record<string, number>;
      const equipped = (clean.equipped ?? {}) as Record<string, string | null>;
      const deathChance = battleDefeatDeathChance({
        realmIdx: Math.floor(num(clean.realmIdx)),
        enemyTier,
        top,
        hpFracBefore: args.hpFracBefore,
        hasPill: (items.pill_huichun ?? 0) > 0,
        hasArtifact: !!equipped.artifact || !!equipped.accessory,
        fleeAttempts: Math.min(5, args.fleeAttempts),
      });
      const died = Math.random() * 100 < deathChance;
      if (died) {
        clean.dead = true;
        clean.hp = 0;
        clean.deathCause = verified
          ? (top
            ? `不敵頂尖敵人「${enemyName}」，身死道消`
            : `歷練不敵「${enemyName}」，身死道消`)
          : `主動兵解（未經伺服器戰鬥憑證，按兵解計）：不敵「${enemyName}」`;
      } else {
        const derived = derivedServer(clean, now);
        clean.hp = Math.max(1, Math.round(derived.maxHp * 0.05));
        clean.heartDemon = Math.min(100, num(clean.heartDemon) + 5);
        const cooldowns = { ...((clean.cooldowns ?? {}) as Record<string, number>) };
        cooldowns.injury = now + 3 * 60 * 1000;
        clean.cooldowns = cooldowns;
      }
      writeSrvMeta(clean, meta);
      const stateJson = JSON.stringify(clean);
      const claimed = await ctx.db<typeof schema>().update(schema.players)
        .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理。");
      const result = {
        ok: true, error: null, died, deathChance,
        message: died
          ? `不敵${enemyName}，身死道消。肉身殞落，靈魂尚存，可轉世。`
          : `重傷遁走，撿回一命：氣血只剩一成不到，負傷休養 3 分鐘，心魔 +5。`,
        stateJson,
      };
      await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
      ctx.invalidateQueries();
      return result;
    },
  }),

  setPlayerName: defineAction({
    description: "Sets the display player name shown on the 英靈榜 (character name, player name, realm only).",
    request: z.object({ opId: z.string().min(8).max(64), playerName: z.string().trim().max(16) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), playerName: z.string() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, error: "觀看權限無法設定玩家名稱。", playerName: "" };
      await ensureReincarnation(ctx, id, me, canWrite);
      await ctx.db<typeof schema>().update(schema.playerReincarnation)
        .set({ playerName: args.playerName, updatedAt: Date.now() })
        .where(eq(schema.playerReincarnation.playerId, id));
      ctx.invalidateQueries();
      return { ok: true, error: null, playerName: args.playerName };
    },
  }),

  resetSave: defineAction({
    description: "Resets only the viewer's character; jade, remaining free rolls, lives, and any pending fate are preserved (the per-life allowance marker is pinned to the upcoming life) so reset cannot replenish free rolls.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      jade: z.number(),
      freeRolls: z.number(),
      lives: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, jade: me.jade, freeRolls: me.freeRolls, lives: me.lives };
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.players)
        .set({
          stateJson: null,
          // 圖鑑 collection is player-level and survives the reset.
          codexJson: JSON.stringify(mergeCodex(
            sanitizedCodex(parseJson(me.codexJson)),
            sanitizedCodex(parseJson(me.stateJson)?.codex),
          )),
          // pendingFateJson, freeRolls count, jade and lives are
          // deliberately preserved, and the allowance marker is
          // pinned to the upcoming life: resetting must not restore
          // the per-life 3 free rolls, raise jade, or re-arm the
          // first-life birth grant. (With no fate and too little
          // jade, rollFate's guaranteed first roll still prevents
          // any rebirth deadlock.)
          freeRollsForLife: freeRollMarker(me.lives + 1),
          realmScore: 0,
          realmLabel: "",
          sectName: "",
          rootGrade: "",
          physiqueName: "",
          power: 0,
          displayName: "",
          lastSeenAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(eq(schema.players.id, id));
      const result = { ok: true, jade: me.jade, freeRolls: me.freeRolls, lives: me.lives };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  startNewLife: defineAction({
    description: "Abandons the current cycle and opens a brand-new life directly from the menu: the old life is NOT recorded in the 英靈榜, pays no death jade and clears legacy accumulation; jade and total lives are preserved and free fate rolls reset to 3 for the new life (once per born life, so it cannot be farmed without being born again).",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      jade: z.number(),
      freeRolls: z.number(),
      lives: z.number(),
      cycle: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, jade: me.jade, freeRolls: me.freeRolls,
        lives: me.lives, cycle: 0,
      });
      if (!canWrite) return fail("觀看權限無法開啟新人生。");
      if (!me.stateJson) return fail("尚無人生可放棄，請直接踏上仙途。");
      const reinc = await ensureReincarnation(ctx, id, me, canWrite);
      const now = Date.now();
      const db = ctx.db<typeof schema>();
      // Claim exactly the document we read: a concurrent save (or a
      // double-tap replay with a fresh op id) cannot clear a newer
      // life, and this abandonment executes at most once per life.
      const claimed = await db
        .update(schema.players)
        .set({
          stateJson: null,
          // 圖鑑 collection is player-level and survives the new cycle.
          codexJson: JSON.stringify(mergeCodex(
            sanitizedCodex(parseJson(me.codexJson)),
            sanitizedCodex(parseJson(me.stateJson)?.codex),
          )),
          pendingFateJson: null,
          // Jade / lives preserved; free rolls reset to this new
          // life's 3 free rerolls like every life. This cannot be farmed: it
          // requires a born life to abandon (stateJson claim above)
          // and sacrifices the whole cycle, and it cannot run again
          // until the next birth. It does not re-arm the birth
          // grant or pay this life's death jade.
          freeRolls: FREE_ROLLS_PER_LIFE,
          freeRollsForLife: freeRollMarker(me.lives + 1),
          realmScore: 0,
          realmLabel: "",
          sectName: "",
          rootGrade: "",
          physiqueName: "",
          power: 0,
          displayName: "",
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(schema.players.id, id),
          eq(schema.players.stateJson, me.stateJson),
        ))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("人生狀態已變更，請重新整理後再試。");
      const cycle = reinc.cycle + 1;
      // New cycle: whole soul, legacy and best-life records cleared.
      // No heroSpirits row is written — abandoning a life never enters
      // the 英靈榜 (only 魂飛魄散 does).
      await db.update(schema.playerReincarnation).set({
        cycle,
        cycleLives: 0,
        soulIntegrity: 100,
        bestName: "",
        bestRealmLabel: "",
        bestRealmScore: 0,
        bestLife: 0,
        legacyPoints: 0,
        legacyJson: JSON.stringify(EMPTY_LEGACY),
        deathId: "",
        deathStatus: "alive",
        deathReward: 0,
        deathOutcome: "",
        updatedAt: now,
      }).where(eq(schema.playerReincarnation.playerId, id));
      // Stale per-life server state must not leak into the new life:
      // sect invitations and pending tribulation sessions are voided.
      await db.delete(schema.sectOffers)
        .where(eq(schema.sectOffers.playerId, id));
      await db.update(schema.breakthroughSessions)
        .set({ status: "cancelled" })
        .where(and(
          eq(schema.breakthroughSessions.playerId, id),
          eq(schema.breakthroughSessions.status, "pending"),
        ));
      const result = {
        ok: true, error: null, jade: me.jade, freeRolls: FREE_ROLLS_PER_LIFE,
        lives: me.lives, cycle,
      };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  attemptFlee: defineAction({
    description: "Server-rolled escape attempt from an exploration beast (pre-battle 逃避 or in-battle 逃跑）: chance from realm gap, 根骨/氣運， danger and top-enemy status; failure only means the beast strikes first, never instant death.",
    request: z.object({
      opId: z.string().min(8).max(64),
      enemyTier: z.number().int().min(0).max(9),
      danger: z.number().int().min(0).max(10),
      top: z.boolean(),
      attempts: z.number().int().min(0).max(9),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      escaped: z.boolean(),
      chance: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      // Flee ops are namespaced so the server can rate-limit rolls:
      // replaying the same op returns the recorded roll, and fresh
      // rolls are at most one per 2 seconds per player.
      const opKey = `flee-${args.opId}`;
      const prev = await replayed(ctx, opKey, id);
      if (prev) return prev as never;
      if (!canWrite) {
        return { ok: false, error: "觀看權限無法逃跑。", escaped: false, chance: 0 };
      }
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) {
        return { ok: false, error: "此世已不在歷練中。", escaped: false, chance: 0 };
      }
      const db = ctx.db<typeof schema>();
      const last = await db.select().from(schema.ops)
        .where(and(
          eq(schema.ops.playerId, id),
          sql`${schema.ops.opId} LIKE ${"%:flee-%"}`,
        ))
        .orderBy(desc(schema.ops.createdAt))
        .limit(1)
        .get();
      if (last && Date.now() - last.createdAt < 2000) {
        return { ok: false, error: "逃跑判定冷卻中，稍等片刻。", escaped: false, chance: 0 };
      }
      const clean = sanitizeAbsolute(stored);
      const attrs = (clean.attrs ?? {}) as Record<string, unknown>;
      const chance = fleeChanceFor({
        realmIdx: Math.floor(num(clean.realmIdx)),
        gen: num(attrs.gen),
        yun: num(attrs.yun),
        enemyTier: args.enemyTier,
        danger: args.danger,
        top: args.top,
        attempts: args.attempts,
      });
      const result = {
        ok: true, error: null,
        escaped: Math.random() < chance,
        chance: Math.round(chance * 1000) / 1000,
      };
      await recordOp(ctx, opKey, id, result);
      return result;
    },
  }),

  getSectOffer: defineAction({
    description: "Returns any pending sect invitation and passively rolls for a new one （收徒大典/長老看重/散修聯盟引薦） when the player has no sect; there is no seek button — the opportunity finds the player.",
    request: z.object({}),
    response: z.object({
      offer: z.object({
        sectId: z.string(),
        sectName: z.string(),
        kind: z.string(),
        expiresAt: z.number(),
      }).nullable(),
      inCeremony: z.boolean(),
      nextCeremonyAt: z.number(),
      ceremonyEndsAt: z.number(),
      retriggerAt: z.number(),
      declineCooldownUntil: z.number(),
      serverNow: z.number(),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const now = Date.now();
      const cycle = 2 * 3600 * 1000;
      const windowMs = 30 * 60 * 1000;
      const cycleStart = Math.floor(now / cycle) * cycle;
      const inCeremony = now - cycleStart < windowMs;
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.sectOffers)
        .where(eq(schema.sectOffers.playerId, id)).get();
      const state = parseJson(me.stateJson);
      const clean = state ? sanitizeAbsolute(state, now) : null;
      const eligible = canWrite && !!clean && clean.dead !== true && !clean.sectId;
      let retriggerAt = 0;
      let declineCooldownUntil =
        row && row.declinedAt > 0 && row.declinedAt + SECT_DECLINE_COOLDOWN_MS > now
          ? row.declinedAt + SECT_DECLINE_COOLDOWN_MS
          : 0;

      if (row && row.sectId && row.expiresAt <= now) {
        // Expired invitation: the sect tab slot goes quiet again and a
        // fresh opportunity may trigger after a short interval.
        await db.update(schema.sectOffers)
          .set({ sectId: "", kind: "", expiresAt: 0, lastSeekAt: now })
          .where(and(eq(schema.sectOffers.playerId, id), eq(schema.sectOffers.sectId, row.sectId)));
        row = { ...row, sectId: "", kind: "", expiresAt: 0, lastSeekAt: now };
      }

      if (eligible && clean && !(row && row.sectId && row.expiresAt > now)) {
        const declinedAt = row?.declinedAt ?? 0;
        const quietUntil = declinedAt > 0 ? declinedAt + SECT_DECLINE_COOLDOWN_MS : 0;
        declineCooldownUntil = quietUntil > now ? quietUntil : 0;
        const lastCheck = row?.lastSeekAt ?? 0;
        const checkDue = inCeremony
          ? lastCheck < cycleStart
          : now - lastCheck >= 20 * 60 * 1000;
        retriggerAt = Math.max(quietUntil, inCeremony ? cycleStart + cycle : lastCheck + 20 * 60 * 1000);
        // 散修聯盟保底不被婉拒冷卻卡死：冷卻中若保底條件已足、且上次
        // 婉拒的不是聯盟本身，仍可觸發聯盟引薦（不刷其他宗門邀請）。
        const earlyKills = num((clean.stats as Doc | undefined)?.kills);
        const allianceBypass =
          now < quietUntil &&
          (row?.missCount ?? 0) >= 3 &&
          (num(clean.realmIdx) >= 1 || num(clean.reputation) >= 15 || earlyKills >= 8) &&
          (row?.declinedSectId ?? "") !== "alliance";
        if ((now >= quietUntil && checkDue) || allianceBypass) {
          // Atomically claim this check so concurrent polls cannot
          // roll twice for the same window.
          let claimed = false;
          if (!row) {
            const inserted = await db.insert(schema.sectOffers).values({
              playerId: id, sectId: "", kind: "", expiresAt: 0,
              lastSeekAt: now, createdAt: now, declinedAt: 0, missCount: 0, declinedSectId: "",
            }).onConflictDoNothing().returning({ playerId: schema.sectOffers.playerId });
            claimed = inserted.length > 0;
            if (claimed) {
              row = {
                playerId: id, sectId: "", kind: "", expiresAt: 0,
                lastSeekAt: now, createdAt: now, declinedAt: 0, missCount: 0, declinedSectId: "",
              };
            }
          } else {
            const updated = await db.update(schema.sectOffers)
              .set({ lastSeekAt: now })
              .where(and(
                eq(schema.sectOffers.playerId, id),
                eq(schema.sectOffers.lastSeekAt, lastCheck),
                eq(schema.sectOffers.sectId, ""),
              ))
              .returning({ playerId: schema.sectOffers.playerId });
            claimed = updated.length > 0;
          }
          if (claimed && row) {
            const attrs = (clean.attrs ?? {}) as Doc;
            const rootName = str((clean.root as Doc | undefined)?.name);
            const rootBonus = ["天靈根", "變異靈根", "混沌靈根"].includes(rootName)
              ? 10
              : rootName === "雙靈根" ? 5 : 0;
            const kills = num((clean.stats as Doc | undefined)?.kills);
            const reputation = num(clean.reputation);
            const clue = num(objCooldown(clean, "sect-clue")) > now;
            const elderChance = Math.min(
              55,
              6 + num(clean.realmIdx) * 3 + rootBonus + num(attrs.yun) / 10 +
                Math.min(10, kills / 4) + Math.min(10, reputation / 8) -
                Math.min(8, num(clean.karma) / 4) + (clue ? 18 : 0),
            );
            const chance = inCeremony ? Math.min(90, 45 + elderChance) : elderChance;
            const missCount = row.missCount ?? 0;
            const allianceReady =
              missCount >= 3 &&
              (num(clean.realmIdx) >= 1 || reputation >= 15 || kills >= 8);
            let sectId = "";
            let kind = "";
            if (allianceBypass) {
              sectId = "alliance";
              kind = "散修聯盟引薦";
            } else if (Math.random() * 100 < chance) {
              sectId = SECT_IDS[Math.floor(Math.random() * SECT_IDS.length)] ?? "qingyun";
              kind = inCeremony ? "收徒大典" : "長老看重";
            } else if (allianceReady) {
              sectId = "alliance";
              kind = "散修聯盟引薦";
            }
            if (sectId) {
              const expiresAt = now + 24 * 3600 * 1000;
              await db.update(schema.sectOffers)
                .set({ sectId, kind, expiresAt, missCount: 0, declinedAt: 0, declinedSectId: "" })
                .where(eq(schema.sectOffers.playerId, id));
              row = { ...row, sectId, kind, expiresAt, missCount: 0, declinedAt: 0, declinedSectId: "" };
              ctx.invalidateQueries();
            } else {
              await db.update(schema.sectOffers)
                .set({ missCount: missCount + 1 })
                .where(eq(schema.sectOffers.playerId, id));
              row = { ...row, missCount: missCount + 1 };
            }
          }
        }
      }

      const offer = row && row.sectId && row.expiresAt > now
        ? {
            sectId: row.sectId,
            sectName: SECT_NAMES[row.sectId] ?? row.sectId,
            kind: row.kind,
            expiresAt: row.expiresAt,
          }
        : null;
      return {
        offer,
        inCeremony,
        nextCeremonyAt: inCeremony ? cycleStart : cycleStart + cycle,
        ceremonyEndsAt: cycleStart + windowMs,
        retriggerAt,
        declineCooldownUntil,
        serverNow: now,
      };
    },
  }),

  joinSect: defineAction({
    description: "Accepts a pending server-rolled sect admission offer and joins that sect as an outer disciple.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      sectId: z.string().nullable(),
      sectName: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, sectId: null, sectName: null });
      if (!canWrite) return fail("觀看權限無法拜入宗門。");
      const db = ctx.db<typeof schema>();
      const offer = await db.select().from(schema.sectOffers)
        .where(eq(schema.sectOffers.playerId, id)).get();
      if (!offer || !offer.sectId || offer.expiresAt <= Date.now()) {
        return fail("入門邀約已過期或不存在，靜待下一次機緣。");
      }
      const state = parseJson(me.stateJson);
      if (!state || state.dead === true) return fail("先踏上仙途，再拜入宗門。");
      const clean = sanitizeAbsolute(state);
      if (clean.sectId) return fail("你已有宗門歸屬。");
      // Atomically claim the exact offer first: a concurrent decline
      // or join cannot also consume it.
      const claimedOffer = await db
        .update(schema.sectOffers)
        .set({ sectId: "", kind: "", expiresAt: 0 })
        .where(and(
          eq(schema.sectOffers.playerId, id),
          eq(schema.sectOffers.sectId, offer.sectId),
          eq(schema.sectOffers.expiresAt, offer.expiresAt),
        ))
        .returning({ playerId: schema.sectOffers.playerId });
      if (claimedOffer.length === 0) return fail("入門邀約已被使用或婉拒，靜待下一次機緣。");
      const restoreOffer = async () => {
        await db.update(schema.sectOffers)
          .set({ sectId: offer.sectId, kind: offer.kind, expiresAt: offer.expiresAt })
          .where(and(eq(schema.sectOffers.playerId, id), eq(schema.sectOffers.sectId, "")));
      };
      clean.sectId = offer.sectId;
      clean.sectName = SECT_NAMES[offer.sectId] ?? offer.sectId;
      clean.sectRank = "外門弟子";
      clean.contribution = num(clean.contribution) + 20;
      // The facilities are the sect's own, fixed per sect — not
      // rolled, not bought, and not rank-gated: outer and inner
      // disciples use them directly.
      const sectFacilities = [...(SECT_FACILITIES[offer.sectId] ?? [])];
      clean.sectFacilities = sectFacilities;
      const joinLog = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      joinLog.unshift(
        `拜入${clean.sectName}，自外門弟子做起。本宗原有設施：${sectFacilities.map((f) => FACILITY_NAMES[f] ?? f).join("、")}；宗門有的設施內外門弟子皆可直接使用，不必花靈石開啟。`,
      );
      clean.log = joinLog.slice(0, 30);
      if (state._srv) clean._srv = state._srv;
      const claimed = await db.update(schema.players)
        .set({ stateJson: JSON.stringify(clean), updatedAt: Date.now(), ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) {
        await restoreOffer();
        return fail("存檔狀態已變更，請重新整理後再試。");
      }
      const result = {
        ok: true, error: null, sectId: offer.sectId, sectName: SECT_NAMES[offer.sectId] ?? offer.sectId,
      };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  declineSectOffer: defineAction({
    description: "Declines the viewer's pending sect admission offer.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法操作。" };
      const db = ctx.db<typeof schema>();
      const offer = await db.select().from(schema.sectOffers)
        .where(eq(schema.sectOffers.playerId, id)).get();
      if (!offer || !offer.sectId || offer.expiresAt <= Date.now()) {
        return { ok: false, error: "沒有可婉拒的入門邀約。" };
      }
      const claimed = await db
        .update(schema.sectOffers)
        .set({ sectId: "", kind: "", expiresAt: 0, declinedAt: Date.now(), declinedSectId: offer.sectId })
        .where(and(
          eq(schema.sectOffers.playerId, id),
          eq(schema.sectOffers.sectId, offer.sectId),
          eq(schema.sectOffers.expiresAt, offer.expiresAt),
        ))
        .returning({ playerId: schema.sectOffers.playerId });
      if (claimed.length === 0) return { ok: false, error: "入門邀約已被使用。" };
      const result = { ok: true, error: null };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  foundSect: defineAction({
    description: "Founds your own sect when any three of realm (Golden Core), reputation, stone reserve, and follower willingness are met.",
    request: z.object({
      opId: z.string().min(8).max(64),
      name: z.string().trim().min(2).max(12),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      sectName: z.string().nullable(),
      stones: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, sectName: null, stones: 0 });
      if (!canWrite) return fail("觀看權限無法開宗立派。");
      const state = parseJson(me.stateJson);
      if (!state || state.dead === true) return fail("先踏上仙途，再談開宗立派。");
      const clean = sanitizeAbsolute(state);
      if (clean.sectId) return fail("你已有宗門歸屬，請先離開現有宗門。");
      const kills = num((clean.stats as Record<string, unknown>)?.kills);
      const followers = Math.floor(num(clean.reputation) / 10 + kills / 8);
      // 四擇三（與 client FOUNDING 同一判定）：境界金丹期／聲望 40／
      // 靈石儲備 2000／弟子意願 3，任三項達成即可，無暗藏必備。
      const realmNames = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"];
      const checks = [
        { ok: num(clean.realmIdx) >= 2, label: `境界金丹期（現${realmNames[Math.max(0, Math.min(9, Math.floor(num(clean.realmIdx))))] ?? "練氣"}期）` },
        { ok: num(clean.reputation) >= 40, label: `聲望 40（現有 ${Math.floor(num(clean.reputation))}）` },
        { ok: num(clean.stones) >= 2000, label: `靈石儲備 2000（現有 ${Math.floor(num(clean.stones))}）` },
        { ok: followers >= 3, label: `弟子意願 3 人（現有 ${followers}）` },
      ];
      const met = checks.filter((c) => c.ok).length;
      if (met < 3) {
        return fail(`開宗立派四擇三，目前達成 ${met}/4，還差 ${3 - met} 項。未達成：${checks.filter((c) => !c.ok).map((c) => c.label).join("、")}。`);
      }
      // 耗費至多 1500，儲備不足的部分由追隨者出資補足，
      // 靈石項未達成也不會被耗費卡住（無暗藏必備）。
      clean.stones = num(clean.stones) - Math.min(1500, Math.max(0, Math.floor(num(clean.stones))));
      clean.sectId = "founded";
      clean.sectName = args.name;
      clean.sectRank = "宗主";
      clean.contribution = 0;
      clean.sectDisciples = followers;
      clean.sectLevel = 1;
      // A freshly founded sect has no inherited facilities: 任務堂
      // and 弟子堂 stand with the gate, the rest the sect master
      // builds with stones (unlockFacility) — that part is the
      // founder's job, unlike joining an established sect.
      clean.sectFacilities = [...FOUNDED_INITIAL_FACILITIES];
      const foundLog = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      foundLog.unshift(
        `「${args.name}」開宗立派，你為宗主。山門初立已有任務堂、弟子堂；藏經閣、丹房、鐵匠鋪、藥園、演武場與秘境由你花靈石逐步興建。`,
      );
      clean.log = foundLog.slice(0, 30);
      if (state._srv) clean._srv = state._srv;
      const db = ctx.db<typeof schema>();
      const claimed = await db.update(schema.players)
        .set({ stateJson: JSON.stringify(clean), updatedAt: Date.now(), ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理後再試。");
      const result = { ok: true, error: null, sectName: args.name, stones: num(clean.stones) };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  unlockFacility: defineAction({
    description: "Builds one facility in your own founded sect for a stone cost (sect master only). Established sects own their original facilities; disciples never pay to open them and every disciple, outer or inner, uses them directly.",
    request: z.object({
      opId: z.string().min(8).max(64),
      facility: z.string().min(1).max(24),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      facility: z.string().nullable(),
      facilityName: z.string().nullable(),
      cost: z.number(),
      stones: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, facility: null, facilityName: null, cost: 0, stones: 0,
      });
      if (!canWrite) return fail("觀看權限無法興建設施。");
      const state = parseJson(me.stateJson);
      if (!state || state.dead === true) return fail("先踏上仙途，再談宗門設施。");
      const clean = sanitizeAbsolute(state);
      const sectId = str(clean.sectId);
      if (!sectId) return fail("尚未拜入宗門，沒有可興建的設施。");
      if (sectId !== "founded") {
        return fail(facilityGateMessage(clean, args.facility));
      }
      const pool = SECT_FACILITIES[sectId] ?? [];
      if (!pool.includes(args.facility)) return fail("自建宗門沒有這座設施可興建。");
      if (facilityUnlocked(clean, args.facility)) {
        return fail(`${FACILITY_NAMES[args.facility] ?? args.facility}已經興建好了。`);
      }
      const cost = FACILITY_UNLOCK_COST[args.facility] ?? 0;
      if (num(clean.stones) < cost) {
        return fail(`靈石不足：興建${FACILITY_NAMES[args.facility] ?? args.facility}需 ${cost}，現有 ${Math.floor(num(clean.stones))}。`);
      }
      clean.stones = num(clean.stones) - cost;
      const list = Array.isArray(clean.sectFacilities) ? [...clean.sectFacilities] : [];
      list.push(args.facility);
      clean.sectFacilities = list;
      const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
      log.unshift(`斥資 ${cost} 靈石，興建宗門設施「${FACILITY_NAMES[args.facility] ?? args.facility}」。`);
      clean.log = log.slice(0, 30);
      if (state._srv) clean._srv = state._srv;
      const db = ctx.db<typeof schema>();
      const claimed = await db.update(schema.players)
        .set({ stateJson: JSON.stringify(clean), updatedAt: Date.now(), ...summaryFromState(clean) })
        .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
        .returning({ id: schema.players.id });
      if (claimed.length === 0) return fail("存檔狀態已變更，請重新整理後再試。");
      const result = {
        ok: true, error: null, facility: args.facility,
        facilityName: FACILITY_NAMES[args.facility] ?? args.facility,
        cost, stones: num(clean.stones),
      };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  attemptBreakthrough: defineAction({
    description: "Small-realm breakthrough with no minigame: the client sends only the intent, the server rolls success/failure at the preparation chance and settles all consequences (cultivation lost, heart demon, injury rest; never death). Cross-realm tribulation still uses startBreakthrough/completeBreakthrough.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      success: z.boolean(),
      chance: z.number(),
      fromLabel: z.string(),
      toLabel: z.string(),
      factors: z.array(z.object({ label: z.string(), value: z.number() })),
      reasons: z.array(z.string()),
      advice: z.array(z.string()),
      cultivationLost: z.number(),
      heartDemonDelta: z.number(),
      karmaDelta: z.number(),
      hpLost: z.number(),
      recoveryUntil: z.number(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({
        ok: false, error, success: false, chance: 0, fromLabel: "", toLabel: "",
        factors: [], reasons: [], advice: [], cultivationLost: 0,
        heartDemonDelta: 0, karmaDelta: 0, hpLost: 0, recoveryUntil: 0,
        stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法突破。");
      // One press, one settlement: a replayed op id (double-tap retry /
      // lost response) returns the recorded result instead of rerolling.
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const db = ctx.db<typeof schema>();
      // Any pending small-realm 護體 session from before this change is
      // void: small breakthroughs no longer enter a minigame.
      await db.update(schema.breakthroughSessions)
        .set({ status: "expired" })
        .where(and(
          eq(schema.breakthroughSessions.playerId, id),
          eq(schema.breakthroughSessions.status, "pending"),
          eq(schema.breakthroughSessions.crossRealm, 0),
        ));
      const roll = Math.random();
      const realmNames = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"];
      const layerNames = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
      for (let attempt = 0; attempt < 4; attempt++) {
        const now = Date.now();
        const me = await db.select().from(schema.players)
          .where(eq(schema.players.id, id)).get();
        const stored = parseJson(me?.stateJson ?? null);
        if (!me || !stored || stored.dead === true) return fail("先踏上仙途，再談突破。");
        const clean = sanitizeAbsolute(stored, now);
        if (num(clean.realmIdx) >= 9) return fail("已臻真仙，無須再突破。");
        const base = breakthroughBase(clean);
        if (base.crossRealm) return fail("九層跨大境界需渡天劫護體，不能直接突破。");
        const recoveryUntil = num(objCooldown(clean, "breakthrough-recovery"));
        if (recoveryUntil > now) {
          const dRec = derivedServer(clean, now);
          if (num(clean.hp, dRec.maxHp) < dRec.maxHp * 0.9) {
            return fail(`負傷休養中，約 ${Math.ceil((recoveryUntil - now) / 60000)} 分鐘後可再突破；氣血回至九成（回春丹／宗門療傷／打坐回血）可提前再試。`);
          }
        }
        if (num(clean.cultivation) < base.req) return fail("修為尚未圓滿，先打坐積累修為。");
        const realmIdx = Math.floor(num(clean.realmIdx));
        const layer = Math.floor(num(clean.layer, 1));
        const fromLabel = `${realmNames[realmIdx]}${layerNames[layer - 1]}層`;
        const toLabel = `${realmNames[realmIdx]}${layerNames[layer]}層`;
        const settlement = applySettlement(clean, {
          baseChance: base.baseChance,
          crossRealm: false,
          req: base.req,
          schedule: [],
          presses: [],
          roll,
          deathRoll: 1, // small breakthroughs never kill
          now,
        });
        if (stored._srv) clean._srv = stored._srv;
        recordSettlementMeta(clean, now, !settlement.success);
        const stateJson = JSON.stringify(clean);
        const result = {
          ok: true,
          error: null,
          success: settlement.success,
          chance: settlement.finalChance,
          fromLabel,
          toLabel,
          factors: base.factors,
          reasons: settlement.reasons,
          advice: settlement.advice,
          cultivationLost: settlement.cultivationLost,
          heartDemonDelta: settlement.heartDemonDelta,
          karmaDelta: settlement.karmaDelta,
          hpLost: settlement.hpLost,
          recoveryUntil: settlement.recoveryUntil,
          stateJson,
        };
        // CAS on the stored document: concurrent presses settle once;
        // the loser re-reads and hits the cultivation/recovery gate.
        const claimed = await db.update(schema.players)
          .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
          .returning({ id: schema.players.id });
        if (claimed.length === 0) continue;
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      return fail("存檔狀態忙碌，請再按一次突破。");
    },
  }),

  startBreakthrough: defineAction({
    description: "Starts a server-issued cross-realm tribulation （渡劫護體小遊戲） session: base chance from preparation, bolt schedule and secret roll fixed on the server. Small breakthroughs use attemptBreakthrough instead.",
    request: z.object({ opId: z.string().min(8).max(64) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      sessionId: z.string().nullable(),
      baseChance: z.number(),
      maxModifier: z.number(),
      crossRealm: z.boolean(),
      fromLabel: z.string(),
      toLabel: z.string(),
      factors: z.array(z.object({ label: z.string(), value: z.number() })),
      deathChance: z.number(),
      // Locked shared-formula version + frozen HP base + per-bolt
      // damage, all server-issued so the live HP bar and settlement
      // run identical numbers (see server/src/tribulation.ts).
      formulaVersion: z.number(),
      hp: z.number(),
      maxHp: z.number(),
      schedule: z.array(z.object({
        warnAt: z.number(), strikeAt: z.number(), purple: z.boolean(),
        missedDamage: z.number(), partialDamage: z.number(), goodDamage: z.number().default(0),
      })),
      expiresAt: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({
        ok: false, error, sessionId: null, baseChance: 0, maxModifier: 0,
        crossRealm: false, fromLabel: "", toLabel: "", factors: [],
        deathChance: 0, formulaVersion: TRIBULATION_FORMULA_VERSION,
        hp: 0, maxHp: 0, schedule: [], expiresAt: 0,
      });
      if (!canWrite) return fail("觀看權限無法突破。");
      const stored = parseJson(me.stateJson);
      if (!stored || stored.dead === true) return fail("先踏上仙途，再談突破。");
      const now = Date.now();
      const clean = sanitizeAbsolute(stored, now);
      if (num(clean.realmIdx) >= 9) return fail("已臻真仙，無須再突破。");
      const recoveryUntil = num(objCooldown(clean, "breakthrough-recovery"));
      // Recovery is not a hard wait: once HP is back to 90%+ （回春丹 /
      // 宗門療傷 / 打坐回血） the player may challenge again early.
      if (recoveryUntil > now) {
        const dRec = derivedServer(clean, now);
        if (num(clean.hp, dRec.maxHp) < dRec.maxHp * 0.9) {
          return fail(`負傷休養中，約 ${Math.ceil((recoveryUntil - now) / 60000)} 分鐘後可再衝關；氣血回至九成（回春丹／宗門療傷／打坐回血）可提前再戰。`);
        }
      }
      const base = breakthroughBase(clean);
      if (!base.crossRealm) return fail("小境界突破不用進入小遊戲，請直接按「突破境界」。");
      if (num(clean.cultivation) < base.req) return fail("修為尚未圓滿，先打坐積累修為。");
      const db = ctx.db<typeof schema>();
      const progress = progressOf(clean);
      // Reuse a live pending session for the same bottleneck so a
      // refresh cannot reroll the schedule or the secret roll.
      let existing = await db.select().from(schema.breakthroughSessions)
        .where(and(
          eq(schema.breakthroughSessions.playerId, id),
          eq(schema.breakthroughSessions.status, "pending"),
          eq(schema.breakthroughSessions.fromProgress, progress),
          gt(schema.breakthroughSessions.expiresAt, now),
        ))
        .orderBy(desc(schema.breakthroughSessions.createdAt))
        .get();
      // A session whose bolts were already begun (server-stamped
      // startedAt) but never settled — modal closed mid-tribulation —
      // cannot be replayed once its schedule has run out: expire it
      // and issue a fresh schedule, carrying the secret roll over so
      // abandoning a run cannot reroll the outcome either.
      let carriedRoll: number | null = null;
      if (existing && existing.startedAt > 0) {
        const bolts = JSON.parse(existing.scheduleJson) as Bolt[];
        const scheduleEnd = bolts.reduce((m, b) => Math.max(m, b.strikeAt), 0);
        if (now > existing.startedAt + scheduleEnd + 2000) {
          await db.update(schema.breakthroughSessions)
            .set({ status: "expired" })
            .where(eq(schema.breakthroughSessions.id, existing.id));
          carriedRoll = existing.roll;
          existing = undefined;
        }
      }
      const realmNames = ["練氣", "築基", "金丹", "元嬰", "化神", "煉虛", "合體", "大乘", "渡劫", "真仙"];
      const layerNames = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
      const realmIdx = Math.floor(num(clean.realmIdx));
      const layer = Math.floor(num(clean.layer, 1));
      const fromLabel = `${realmNames[realmIdx]}${layerNames[layer - 1]}層`;
      const toLabel = base.crossRealm
        ? `${realmNames[realmIdx + 1]}期`
        : `${realmNames[realmIdx]}${layerNames[layer]}層`;
      // Freeze the HP base the live bar will show. Refreshed on every
      // start call (modal open, and again when the player actually
      // begins) so healing/regen before the first bolt counts, while
      // regen during the bolts cannot move settlement HP. The formula
      // version, schedule and secret roll stay locked from creation.
      const dStart = derivedServer(clean, now);
      const hpAtStart = Math.max(1, Math.round(num(clean.hp, dStart.maxHp)));
      const maxHpAtStart = Math.max(1, dStart.maxHp);
      const issueSchedule = (bolts: Bolt[], version: number) => bolts.map((bolt) => ({
        ...bolt,
        missedDamage: boltRawDamage(maxHpAtStart, bolt.purple, "missed", version),
        partialDamage: boltRawDamage(maxHpAtStart, bolt.purple, "partial", version),
        goodDamage: boltRawDamage(maxHpAtStart, bolt.purple, "good", version),
      }));
      if (existing) {
        const expiresAt = now + 5 * 60 * 1000;
        await db.update(schema.breakthroughSessions)
          .set({ hpAtStart, maxHpAtStart, expiresAt })
          .where(eq(schema.breakthroughSessions.id, existing.id));
        return {
          ok: true, error: null, sessionId: existing.id,
          baseChance: existing.baseChance,
          maxModifier: 20,
          crossRealm: existing.crossRealm === 1,
          fromLabel, toLabel, factors: base.factors,
          deathChance: base.deathChance,
          formulaVersion: existing.formulaVersion,
          hp: hpAtStart, maxHp: maxHpAtStart,
          schedule: issueSchedule(
            JSON.parse(existing.scheduleJson) as Bolt[], existing.formulaVersion,
          ),
          expiresAt,
        };
      }
      const schedule = rollSchedule(clean, base.crossRealm);
      const sessionId = `${id}:${args.opId}`;
      const expiresAt = now + 5 * 60 * 1000;
      await db.insert(schema.breakthroughSessions).values({
        id: sessionId,
        playerId: id,
        status: "pending",
        createdAt: now,
        expiresAt,
        baseChance: base.baseChance,
        crossRealm: base.crossRealm ? 1 : 0,
        fromProgress: progress,
        req: base.req,
        scheduleJson: JSON.stringify(schedule),
        roll: carriedRoll ?? Math.random(),
        resultJson: null,
        formulaVersion: TRIBULATION_FORMULA_VERSION,
        hpAtStart,
        maxHpAtStart,
      }).onConflictDoNothing();
      return {
        ok: true, error: null, sessionId,
        baseChance: base.baseChance,
        maxModifier: base.maxModifier,
        crossRealm: base.crossRealm,
        fromLabel, toLabel, factors: base.factors,
        deathChance: base.deathChance,
        formulaVersion: TRIBULATION_FORMULA_VERSION,
        hp: hpAtStart, maxHp: maxHpAtStart,
        schedule: issueSchedule(schedule, TRIBULATION_FORMULA_VERSION),
        expiresAt,
      };
    },
  }),

  beginTribulation: defineAction({
    description: "Begins the bolts of a server-issued tribulation session: stamps the start on the server clock (with a short lead-in) so shield presses can be witnessed by the server as they happen.",
    request: z.object({
      sessionId: z.string().min(8).max(160),
      // Client-measured round trip of the preceding start call; the
      // server stores half of it, capped, as the one-way latency
      // allowance subtracted from press arrival times at settlement.
      rttMs: z.number().min(0).max(5000),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      startedAt: z.number(),
      serverNow: z.number(),
      latencyMs: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({
        ok: false, error, startedAt: 0, serverNow: Date.now(), latencyMs: 0,
      });
      if (!canWrite) return fail("觀看權限無法突破。");
      const db = ctx.db<typeof schema>();
      const session = await db.select().from(schema.breakthroughSessions)
        .where(and(
          eq(schema.breakthroughSessions.id, args.sessionId),
          eq(schema.breakthroughSessions.playerId, id),
        ))
        .get();
      if (!session || session.status !== "pending") {
        return fail("突破場次不存在，請重新引動。");
      }
      const now = Date.now();
      if (session.startedAt > 0) {
        // One begin per session: the schedule is known to the client,
        // so re-beginning would let a player rehearse the exact bolt
        // timings. An abandoned run expires and is reissued with a
        // fresh schedule (same secret roll) by startBreakthrough.
        const bolts = JSON.parse(session.scheduleJson) as Bolt[];
        const scheduleEnd = bolts.reduce((m, b) => Math.max(m, b.strikeAt), 0);
        if (now <= session.startedAt + scheduleEnd + 2000) {
          return fail("天劫已引動，雷勢未散，稍候再重新引動。");
        }
        return fail("這一場天劫已散，關閉後重新引動即可（無懲罰）。");
      }
      // Lead-in gives the response time to reach the client before
      // the first warning, so the client's bolt clock and the
      // server's press-arrival clock share the same zero.
      const startedAt = now + 700;
      const latencyMs = Math.round(Math.min(250, Math.max(0, args.rttMs / 2)));
      const claimed = await db.update(schema.breakthroughSessions)
        .set({ startedAt, latencyMs, pressesJson: "[]" })
        .where(and(
          eq(schema.breakthroughSessions.id, session.id),
          eq(schema.breakthroughSessions.status, "pending"),
          eq(schema.breakthroughSessions.startedAt, 0),
        ))
        .returning({ id: schema.breakthroughSessions.id });
      if (claimed.length === 0) return fail("天劫已引動，稍候再重新引動。");
      return { ok: true, error: null, startedAt, serverNow: now, latencyMs };
    },
  }),

  reportShieldPress: defineAction({
    description: "Reports one shield press during a tribulation; the server records its own arrival time against the session start, and settlement scores only these server-witnessed presses.",
    request: z.object({ sessionId: z.string().min(8).max(160) }),
    response: z.object({ ok: z.boolean(), recorded: z.number() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      if (!canWrite) return { ok: false, recorded: 0 };
      const db = ctx.db<typeof schema>();
      const session = await db.select().from(schema.breakthroughSessions)
        .where(and(
          eq(schema.breakthroughSessions.id, args.sessionId),
          eq(schema.breakthroughSessions.playerId, id),
        ))
        .get();
      if (!session || session.status !== "pending" || session.startedAt <= 0) {
        return { ok: false, recorded: 0 };
      }
      const bolts = JSON.parse(session.scheduleJson) as Bolt[];
      const scheduleEnd = bolts.reduce((m, b) => Math.max(m, b.strikeAt), 0);
      // Arrival offset on the server clock, minus the bounded latency
      // allowance fixed at begin. Presses arriving before the start
      // or after the last bolt's partial window cannot score and are
      // not recorded; a minimum spacing mirrors the client's debounce
      // so a burst cannot claim several bolts at once.
      const offset = Date.now() - session.startedAt - session.latencyMs;
      if (offset < -1000 || offset > scheduleEnd + 1000) {
        return { ok: false, recorded: 0 };
      }
      let presses: number[] = [];
      try {
        const parsed = JSON.parse(session.pressesJson) as unknown;
        if (Array.isArray(parsed)) {
          presses = parsed.filter((p): p is number => typeof p === "number");
        }
      } catch { presses = []; }
      const last = presses[presses.length - 1];
      if (presses.length >= 80 || (last !== undefined && offset - last < 120)) {
        return { ok: false, recorded: presses.length };
      }
      presses.push(Math.round(offset));
      // CAS on the previous log so concurrent reports cannot drop or
      // duplicate a press.
      const claimed = await db.update(schema.breakthroughSessions)
        .set({ pressesJson: JSON.stringify(presses) })
        .where(and(
          eq(schema.breakthroughSessions.id, session.id),
          eq(schema.breakthroughSessions.pressesJson, session.pressesJson),
        ))
        .returning({ id: schema.breakthroughSessions.id });
      return { ok: claimed.length > 0, recorded: presses.length };
    },
  }),

  completeBreakthrough: defineAction({
    description: "Settles a cross-realm tribulation on the server from the shield presses the server itself witnessed during the run; the client submits no press log and never declares success.",
    request: z.object({
      opId: z.string().min(8).max(64),
      sessionId: z.string().min(8).max(160),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      success: z.boolean(),
      baseChance: z.number(),
      modifier: z.number(),
      finalChance: z.number(),
      perfect: z.number(),
      good: z.number(),
      partial: z.number(),
      missed: z.number(),
      reasons: z.array(z.string()),
      advice: z.array(z.string()),
      cultivationLost: z.number(),
      heartDemonDelta: z.number(),
      karmaDelta: z.number(),
      hpLost: z.number(),
      boltDamage: z.number(),
      formulaVersion: z.number(),
      died: z.boolean(),
      deathChance: z.number(),
      recoveryUntil: z.number(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({
        ok: false, error, success: false, baseChance: 0, modifier: 0,
        finalChance: 0, perfect: 0, good: 0, partial: 0, missed: 0,
        reasons: [], advice: [], cultivationLost: 0, heartDemonDelta: 0,
        karmaDelta: 0, hpLost: 0, boltDamage: 0,
        formulaVersion: TRIBULATION_FORMULA_VERSION,
        died: false, deathChance: 0, recoveryUntil: 0, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法突破。");
      const db = ctx.db<typeof schema>();
      const session = await db.select().from(schema.breakthroughSessions)
        .where(and(
          eq(schema.breakthroughSessions.id, args.sessionId),
          eq(schema.breakthroughSessions.playerId, id),
        ))
        .get();
      if (!session) return fail("突破場次不存在，請重新引動。");
      if (session.status === "completed" && session.resultJson) {
        // Sessions settled before consequence deltas were returned.
        return { heartDemonDelta: 0, karmaDelta: 0, boltDamage: 0, formulaVersion: 1, ...JSON.parse(session.resultJson) } as never;
      }
      const now = Date.now();
      if (session.startedAt <= 0) {
        // Never begun on the server clock: there are no witnessed
        // presses to score, and a client-submitted log is not
        // accepted as evidence. The session stays pending so the
        // player can still begin it properly.
        return fail("天劫尚未引動，先按「引動天劫」護體。");
      }
      if (session.expiresAt < now - 60 * 1000) {
        await db.update(schema.breakthroughSessions)
          .set({ status: "expired" })
          .where(eq(schema.breakthroughSessions.id, session.id));
        return fail("天劫雲氣已散，這一場作廢，重新引動即可（無懲罰）。");
      }
      // Claim the session first: concurrent submits settle once.
      const claimedSession = await db.update(schema.breakthroughSessions)
        .set({ status: "settling" })
        .where(and(
          eq(schema.breakthroughSessions.id, session.id),
          eq(schema.breakthroughSessions.status, "pending"),
        ))
        .returning({ id: schema.breakthroughSessions.id });
      if (claimedSession.length === 0) {
        const again = await db.select().from(schema.breakthroughSessions)
          .where(eq(schema.breakthroughSessions.id, session.id)).get();
        if (again?.status === "completed" && again.resultJson) {
          return { heartDemonDelta: 0, karmaDelta: 0, boltDamage: 0, formulaVersion: 1, ...JSON.parse(again.resultJson) } as never;
        }
        return fail("突破結算中，請稍候再看結果。");
      }
      const schedule = JSON.parse(session.scheduleJson) as Bolt[];
      // Only presses the server witnessed arriving during the run
      // (reportShieldPress) are scored — the client sends no log.
      let witnessedPresses: number[] = [];
      try {
        const parsed = JSON.parse(session.pressesJson) as unknown;
        if (Array.isArray(parsed)) {
          witnessedPresses = parsed.filter(
            (p): p is number => typeof p === "number" && Number.isFinite(p),
          );
        }
      } catch { witnessedPresses = []; }
      const deathRoll = Math.random();
      for (let attempt = 0; attempt < 4; attempt++) {
        const me = await db.select().from(schema.players)
          .where(eq(schema.players.id, id)).get();
        const stored = parseJson(me?.stateJson ?? null);
        if (!me || !stored || stored.dead === true) {
          await db.update(schema.breakthroughSessions)
            .set({ status: "expired" })
            .where(eq(schema.breakthroughSessions.id, session.id));
          return fail("角色狀態已變更，這一場作廢。");
        }
        const clean = sanitizeAbsolute(stored, now);
        if (progressOf(clean) !== session.fromProgress) {
          await db.update(schema.breakthroughSessions)
            .set({ status: "expired" })
            .where(eq(schema.breakthroughSessions.id, session.id));
          return fail("境界已變更，這一場作廢，重新引動即可。");
        }
        if (num(clean.cultivation) < session.req * 0.9) {
          await db.update(schema.breakthroughSessions)
            .set({ status: "expired" })
            .where(eq(schema.breakthroughSessions.id, session.id));
          return fail("修為不足以衝關，先積累修為。");
        }
        const settlement = applySettlement(clean, {
          baseChance: session.baseChance,
          crossRealm: session.crossRealm === 1,
          req: session.req,
          schedule,
          presses: witnessedPresses,
          roll: session.roll,
          deathRoll,
          now,
          // Locked at start: formula version + frozen HP base, so the
          // settlement is the live bar's numbers even if a deploy or
          // idle regen landed mid-tribulation.
          formulaVersion: session.formulaVersion,
          startHp: session.hpAtStart > 0 ? session.hpAtStart : undefined,
          maxHp: session.maxHpAtStart > 0 ? session.maxHpAtStart : undefined,
        });
        if (stored._srv) clean._srv = stored._srv;
        // Consequences are settled here, in one server write: realm,
        // cultivation lost, heart demon, karma, HP, recovery cooldown
        // and death. The meta anchor stops a later client save from
        // editing them back (see recordSettlementMeta).
        recordSettlementMeta(clean, now, !settlement.success);
        const stateJson = JSON.stringify(clean);
        const result = {
          ok: true,
          error: null,
          success: settlement.success,
          baseChance: session.baseChance,
          modifier: settlement.performance.modifier,
          finalChance: settlement.finalChance,
          perfect: settlement.performance.perfect,
          good: settlement.performance.good,
          partial: settlement.performance.partial,
          missed: settlement.performance.missed,
          reasons: settlement.reasons,
          advice: settlement.advice,
          cultivationLost: settlement.cultivationLost,
          heartDemonDelta: settlement.heartDemonDelta,
          karmaDelta: settlement.karmaDelta,
          hpLost: settlement.hpLost,
          boltDamage: settlement.boltDamage,
          formulaVersion: settlement.formulaVersion,
          died: settlement.died,
          deathChance: settlement.deathChance,
          recoveryUntil: settlement.recoveryUntil,
          stateJson,
        };
        const claimed = await db.update(schema.players)
          .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
          .returning({ id: schema.players.id });
        if (claimed.length === 0) continue;
        await db.update(schema.breakthroughSessions)
          .set({ status: "completed", resultJson: JSON.stringify(result) })
          .where(eq(schema.breakthroughSessions.id, session.id));
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      await db.update(schema.breakthroughSessions)
        .set({ status: "pending" })
        .where(eq(schema.breakthroughSessions.id, session.id));
      return fail("存檔狀態忙碌，請再送出一次結算。");
    },
  }),

  getMarket: defineAction({
    description: "Returns the current 15-minute rotating market batch (server time, same for every player, global stock), staple corner, countdown and wishlist hits; unlisted goods are never named.",
    request: z.object({}),
    response: z.object({
      serverNow: z.number(),
      bucketEndsAt: z.number(),
      regionNames: z.array(z.string()),
      staples: z.array(z.object({
        id: z.string(), refId: z.string(), name: z.string(), desc: z.string(),
        price: z.number(), owned: z.number(),
      })),
      listings: z.array(z.object({
        id: z.string(), kind: z.string(), refId: z.string(), name: z.string(),
        desc: z.string(), price: z.number(), stock: z.number(),
        regionName: z.string(), gate: z.string().nullable(),
        owned: z.number(), wished: z.boolean(), rarity: z.string(),
      })),
      wishes: z.array(z.string()),
      wishCategories: z.array(z.object({ key: z.string(), label: z.string(), wished: z.boolean() })),
      wishlistHits: z.number(),
      ceremonyText: z.string(),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const now = Date.now();
      const bucket = marketBucket(now);
      const db = ctx.db<typeof schema>();
      // Materialise this bucket's deterministic batch once; stock is
      // global, so later arrivals see what earlier buyers left.
      const seeds = generateBucketListings(bucket);
      for (const seed of seeds) {
        await db.insert(schema.marketListings).values({
          id: seed.id, bucket: seed.bucket, region: seed.region,
          kind: seed.kind, refId: seed.refId, name: seed.name,
          desc: seed.desc, price: seed.price, stock: seed.stock,
          initialStock: seed.stock, payloadJson: JSON.stringify(seed.payload),
          createdAt: now, expiresAt: (bucket + 1) * MARKET_BUCKET_MS,
        }).onConflictDoNothing();
      }
      const stored = parseJson(me.stateJson);
      const clean = stored ? sanitizeAbsolute(stored, now) : null;
      const markup = clean ? playerMarkup(clean) : 1.3;
      const items = clean ? ((clean.items ?? {}) as Doc) : {};
      const rows = await db.select().from(schema.marketListings)
        .where(eq(schema.marketListings.bucket, bucket));
      const wishRows = canWrite
        ? await db.select().from(schema.marketWishlist)
            .where(eq(schema.marketWishlist.playerId, id))
        : [];
      const wishes = wishRows.map((w) => w.wishKey);
      const wishSet = new Set(wishes);
      const visibilityState = clean ?? { explored: ["qingming", "bibo", "tianjing", "wanshoulin"] };
      const seedIds = new Set(seeds.map((seed) => seed.id));
      const listings = rows
        .filter((row) => seedIds.has(row.id) && listingVisible(visibilityState, row))
        .map((row) => {
          const payload = parseJson(row.payloadJson) ?? {};
          const wishKey = `${row.kind}:${row.refId}`;
          const wished = wishSet.has(wishKey) || wishSet.has(listingCategory(row));
          return {
            id: row.id,
            kind: row.kind,
            refId: row.refId,
            name: row.name,
            desc: row.desc,
            price: Math.max(1, Math.round(row.price * markup)),
            stock: row.stock,
            regionName: REGION_NAMES[row.region] ?? row.region,
            gate: clean ? gateFor(clean, { kind: row.kind, refId: row.refId, payload }) : null,
            owned: row.kind === "item" ? num(items[row.refId]) : 0,
            wished,
            rarity: typeof payload.rarity === "string" ? payload.rarity : "",
          };
        })
        .sort((a, b) => a.regionName.localeCompare(b.regionName) || a.price - b.price);
      const cycle = 2 * 3600 * 1000;
      const cycleStart = Math.floor(now / cycle) * cycle;
      const inCeremony = now - cycleStart < 30 * 60 * 1000;
      const ceremonyText = inCeremony
        ? "坊市傳聞：各大宗門收徒大典正在舉行，長老們四處物色弟子——表現出眾者，或有邀請信送上門。"
        : `坊市傳聞：各大宗門收徒大典約 ${Math.max(1, Math.round((cycleStart + cycle - now) / 60000))} 分鐘後舉行；平日也有長老看重江湖後輩，邀請信說來就來。`;
      return {
        serverNow: now,
        bucketEndsAt: (bucket + 1) * MARKET_BUCKET_MS,
        regionNames: localRegions(visibilityState).map((r) => REGION_NAMES[r] ?? r),
        staples: STAPLES.map((s) => ({
          id: `staple:${s.refId}`,
          refId: s.refId,
          name: ITEM_INFO[s.refId]?.name ?? s.refId,
          desc: ITEM_INFO[s.refId]?.desc ?? "",
          price: Math.max(1, Math.round(s.price * markup)),
          owned: num(items[s.refId]),
        })),
        listings,
        wishes,
        wishCategories: WISH_CATEGORIES.map((c) => ({ ...c, wished: wishSet.has(c.key) })),
        wishlistHits: listings.filter((l) => l.wished && l.stock > 0).length,
        ceremonyText,
      };
    },
  }),

  buyMarket: defineAction({
    description: "Buys one listed market good in a single server transaction: global stock, stones and the granted good move together; sold-out goods cannot be double-bought.",
    request: z.object({
      opId: z.string().min(8).max(64),
      listingId: z.string().min(3).max(80),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      message: z.string(),
      stockLeft: z.number(),
      stateJson: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({
        ok: false, error, message: "", stockLeft: -1, stateJson: null,
      });
      if (!canWrite) return fail("觀看權限無法購買。");
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const bucket = marketBucket(now);
      const isStaple = args.listingId.startsWith("staple:");
      let listing: typeof schema.marketListings.$inferSelect | null = null;
      let staplePrice = 0;
      let stapleRef = "";
      if (isStaple) {
        stapleRef = args.listingId.slice("staple:".length);
        const staple = STAPLES.find((s) => s.refId === stapleRef);
        if (!staple) return fail("常駐貨架沒有這件貨。");
        staplePrice = staple.price;
      } else {
        listing = await db.select().from(schema.marketListings)
          .where(eq(schema.marketListings.id, args.listingId)).get() ?? null;
        if (!listing || listing.bucket !== bucket) {
          return fail("這一披貨已經換過了，看看新上架的吧。");
        }
        // Only goods the server rolled for this batch can be bought;
        // stale rows from an older batch shape are not for sale.
        const listingId = listing.id;
        if (!generateBucketListings(bucket).some((seed) => seed.id === listingId)) {
          return fail("這一披貨已經換過了，看看新上架的吧。");
        }
        if (listing.stock <= 0) return fail("這件貨已被搶光，售罄了。");
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        const me = await db.select().from(schema.players)
          .where(eq(schema.players.id, id)).get();
        const stored = parseJson(me?.stateJson ?? null);
        if (!me || !stored || stored.dead === true) return fail("先踏上仙途，再逛坊市。");
        const clean = sanitizeAbsolute(stored, now);
        const markup = playerMarkup(clean);
        let price = 0;
        let message = "";
        if (isStaple) {
          price = Math.max(1, Math.round(staplePrice * markup));
        } else if (listing) {
          if (!listingVisible(clean, listing)) return fail("這件貨不在本地坊市販售。");
          const payload = parseJson(listing.payloadJson) ?? {};
          const gate = gateFor(clean, { kind: listing.kind, refId: listing.refId, payload });
          if (gate) return fail(gate);
          price = Math.max(1, Math.round(listing.price * markup));
        }
        if (num(clean.stones) < price) return fail(`靈石不足，需 ${price} 靈石。`);
        // Claim one unit of global stock atomically (staples are the
        // permanent corner and never sell out).
        let stockLeft = -1;
        if (listing) {
          const claimedStock = await db.update(schema.marketListings)
            .set({ stock: sql`${schema.marketListings.stock} - 1` })
            .where(and(
              eq(schema.marketListings.id, listing.id),
              gt(schema.marketListings.stock, 0),
            ))
            .returning({ stock: schema.marketListings.stock });
          if (claimedStock.length === 0) return fail("慢了一步，這件貨剛被搶光，售罄了。");
          stockLeft = claimedStock[0]?.stock ?? 0;
        }
        clean.stones = num(clean.stones) - price;
        if (isStaple) {
          const items = { ...((clean.items ?? {}) as Doc) };
          items[stapleRef] = num(items[stapleRef]) + 1;
          clean.items = items;
          message = `買下${ITEM_INFO[stapleRef]?.name ?? stapleRef}，花費 ${price} 靈石。`;
        } else if (listing) {
          const payload = parseJson(listing.payloadJson) ?? {};
          if (listing.kind === "item") {
            const items = { ...((clean.items ?? {}) as Doc) };
            items[listing.refId] = num(items[listing.refId]) + 1;
            clean.items = items;
            message = `買下${listing.name}，花費 ${price} 靈石。`;
          } else if (listing.kind === "technique") {
            const techniques = [...((clean.techniques as string[] | undefined) ?? [])];
            if (!techniques.includes(listing.refId)) techniques.push(listing.refId);
            clean.techniques = techniques;
            const skills = [...((clean.skills as (string | null)[] | undefined) ?? [])];
            const empty = skills.indexOf(null);
            if (empty >= 0) skills[empty] = listing.refId;
            clean.skills = skills;
            message = `購得${listing.name}並已參悟，花費 ${price} 靈石。`;
          } else if (listing.kind === "artifact") {
            const equipment = [...((clean.equipment as Doc[] | undefined) ?? [])];
            equipment.push({
              id: `market-${listing.id}-${args.opId}`.slice(0, 64),
              defId: str(payload.defId),
              name: listing.name,
              slot: str(payload.slot, "artifact"),
              grade: str(payload.grade, "凡器"),
              realmReq: Math.floor(num(payload.realmReq)),
              rarity: str(payload.equipRarity, "常見"),
              atk: num(payload.atk),
              hp: num(payload.hp),
              cultMul: num(payload.cultMul, 1),
              ...(payload.kind === "normal" || payload.kind === "skill" ? { kind: payload.kind } : {}),
              iconVariant: Math.floor(num(payload.iconVariant)),
              source: "坊市輪換購得",
              desc: listing.desc,
            });
            clean.equipment = equipment;
            message = `買下${listing.name}，花費 ${price} 靈石，已放入背包。`;
          } else {
            const explored = [...((clean.explored as string[] | undefined) ?? [])];
            if (!explored.includes(listing.refId)) explored.push(listing.refId);
            clean.explored = explored;
            const stale = [...((clean.intelStale as string[] | undefined) ?? [])];
            if (!stale.includes(listing.refId)) stale.push(listing.refId);
            clean.intelStale = stale;
            message = `購得舊情報：${REGION_NAMES[listing.refId] ?? listing.refId}一帶，記載可能已過時，親自歷練才能核實。花費 ${price} 靈石。`;
          }
          const log = Array.isArray(clean.log) ? [...(clean.log as string[])] : [];
          log.unshift(`坊市購物：${message}`);
          clean.log = log.slice(0, 30);
        }
        if (stored._srv) clean._srv = stored._srv;
        const stateJson = JSON.stringify(clean);
        const claimed = await db.update(schema.players)
          .set({ stateJson, updatedAt: now, ...summaryFromState(clean) })
          .where(and(eq(schema.players.id, id), eq(schema.players.stateJson, me.stateJson ?? "")))
          .returning({ id: schema.players.id });
        if (claimed.length === 0) {
          // Refund the claimed unit and retry against the fresh save.
          if (listing) {
            await db.update(schema.marketListings)
              .set({ stock: sql`${schema.marketListings.stock} + 1` })
              .where(eq(schema.marketListings.id, listing.id));
          }
          continue;
        }
        const result = { ok: true, error: null, message, stockLeft, stateJson };
        await recordOp(ctx, args.opId, id, result as unknown as Record<string, unknown>);
        ctx.invalidateQueries();
        return result;
      }
      return fail("存檔狀態忙碌，請再買一次。");
    },
  }),

  toggleMarketWish: defineAction({
    description: "Adds or removes a market wishlist entry (a seen good or a category) for restock reminders.",
    request: z.object({ wishKey: z.string().min(3).max(60) }),
    response: z.object({ ok: z.boolean(), wished: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, wished: false, error: "觀看權限無法加入願望清單。" };
      if (!validWishKey(args.wishKey)) return { ok: false, wished: false, error: "願望清單項目不合法。" };
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.marketWishlist)
        .where(and(
          eq(schema.marketWishlist.playerId, id),
          eq(schema.marketWishlist.wishKey, args.wishKey),
        ))
        .get();
      if (existing) {
        await db.delete(schema.marketWishlist)
          .where(and(
            eq(schema.marketWishlist.playerId, id),
            eq(schema.marketWishlist.wishKey, args.wishKey),
          ));
        return { ok: true, wished: false, error: null };
      }
      await db.insert(schema.marketWishlist).values({
        playerId: id, wishKey: args.wishKey, createdAt: Date.now(),
      }).onConflictDoNothing();
      return { ok: true, wished: true, error: null };
    },
  }),


  presentLimitedEvent: defineAction({
    description: "Server-timestamps presentation of a 歲末平安夜 limited event (2026-12-24 18:00 to 2026-12-26 23:59 Asia/Taipei): at most once per life and 3 per Taipei day across lives, so rebirth/relogin/phone-clock changes cannot farm it.",
    request: z.object({ eventId: z.string().min(3).max(40) }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      todayCount: z.number(), dailyCap: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string, todayCount = 0) => ({
        ok: false, error, todayCount, dailyCap: XMAS_DAILY_CAP,
      });
      if (!canWrite) return fail("觀看權限無法參加限定事件。");
      if (!(XMAS_EVENT_IDS as readonly string[]).includes(args.eventId)) {
        return fail("不是限定事件。");
      }
      const now = Date.now();
      if (!xmasWindowOpen(now)) return fail("歲末平安夜活動未開放或已結束。");
      if (args.eventId === "xmas_midnight_bell" &&
          (now < XMAS_BELL_START_MS || now > XMAS_BELL_END_MS)) {
        return fail("子時鐘聲只在平安夜子時響起。");
      }
      const state = parseJson(me.stateJson);
      if (!state || state.dead === true) return fail("先踏上仙途，再參加歲末活動。");
      if (args.eventId === "xmas_demon_gift" && num(state.heartDemon) < 40) {
        return fail("心魔未深，此事與你無緣。");
      }
      if (args.eventId === "xmas_auction" && num(state.realmIdx) < 1) {
        return fail("歲末拍賣需築基期以上。");
      }
      if ((args.eventId === "xmas_sect_banquet" || args.eventId === "xmas_gift_exchange") &&
          !state.sectId) {
        return fail("此事只在宗門之中發生。");
      }
      const life = Math.max(0, Math.floor(num(state.life)) || me.lives);
      const day = taipeiDay(now);
      const db = ctx.db<typeof schema>();
      const mine = await db.select().from(schema.limitedEventClaims)
        .where(eq(schema.limitedEventClaims.playerId, id));
      const todayCount = mine.filter((r) => r.day === day).length;
      if (mine.some((r) => r.life === life && r.eventId === args.eventId)) {
        return fail("這一世已經歷過此事。", todayCount);
      }
      if (todayCount >= XMAS_DAILY_CAP) {
        return fail("今日歲末機緣已滿（每日最多 3 個），明日再來。", todayCount);
      }
      const inserted = await db.insert(schema.limitedEventClaims).values({
        playerId: id, life, eventId: args.eventId, day,
        presentedAt: now, claimedAt: 0, createdAt: now,
      }).onConflictDoNothing()
        .returning({ eventId: schema.limitedEventClaims.eventId });
      if (inserted.length === 0) return fail("這一世已經歷過此事。", todayCount);
      return { ok: true, error: null, todayCount: todayCount + 1, dailyCap: XMAS_DAILY_CAP };
    },
  }),

  claimLimitedEvent: defineAction({
    description: "Marks a presented 歲末平安夜 event as claimed exactly once; presentation must have been server-timestamped inside the window, with a 24h grace to choose after it closes.",
    request: z.object({ eventId: z.string().min(3).max(40) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, error: "觀看權限無法參加限定事件。" };
      const state = parseJson(me.stateJson);
      const life = Math.max(0, Math.floor(num(state?.life)) || me.lives);
      const now = Date.now();
      const db = ctx.db<typeof schema>();
      const row = await db.select().from(schema.limitedEventClaims)
        .where(and(
          eq(schema.limitedEventClaims.playerId, id),
          eq(schema.limitedEventClaims.life, life),
          eq(schema.limitedEventClaims.eventId, args.eventId),
        )).get();
      if (!row || row.presentedAt < XMAS_START_MS) {
        return { ok: false, error: "此事未經伺服器記錄，無法領取。" };
      }
      if (row.claimedAt > 0) return { ok: false, error: "此事已結算過。" };
      if (now > XMAS_END_MS + XMAS_CLAIM_GRACE_MS) {
        return { ok: false, error: "歲末活動已結束，寬限期也已過。" };
      }
      const claimed = await db.update(schema.limitedEventClaims)
        .set({ claimedAt: now })
        .where(and(
          eq(schema.limitedEventClaims.playerId, id),
          eq(schema.limitedEventClaims.life, life),
          eq(schema.limitedEventClaims.eventId, args.eventId),
          eq(schema.limitedEventClaims.claimedAt, 0),
        ))
        .returning({ eventId: schema.limitedEventClaims.eventId });
      if (claimed.length === 0) return { ok: false, error: "此事已結算過。" };
      return { ok: true, error: null };
    },
  }),

  listRankings: defineAction({
    description: "Leaderboard filtered on the server: name and realm only, more fields as familiarity grows; 英靈榜 exposes character name, player name and realm only.",
    request: z.object({}),
    response: z.object({
      players: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          realmLabel: z.string(),
          isMe: z.boolean(),
          familiarity: z.number(),
          sectName: z.string().nullable(),
          rootGrade: z.string().nullable(),
          physiqueName: z.string().nullable(),
          power: z.number().nullable(),
          online: z.boolean(),
        }),
      ),
      heroes: z.array(
        z.object({
          name: z.string(),
          playerName: z.string(),
          realmLabel: z.string(),
          isMe: z.boolean(),
        }),
      ),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const db = ctx.db<typeof schema>();
      const allRows = await db.select().from(schema.players).limit(500);
      // Recompute every public field from the stored document on the
      // server; stale or fabricated summary columns never reach the board.
      const rows = allRows
        .map((r) => {
          const state = parseJson(r.stateJson);
          return state ? { row: r, summary: summaryFromState(sanitizeAbsolute(state)) } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null && x.summary.realmScore > 0)
        .sort(
          (a, b) =>
            b.summary.realmScore - a.summary.realmScore || b.summary.power - a.summary.power,
        )
        .slice(0, 100);
      const fams = await db
        .select()
        .from(schema.familiarity)
        .where(eq(schema.familiarity.fromId, id));
      const famMap = new Map(fams.map((f) => [f.toId, f.count]));
      const revealSet = new Set(
        fams.filter((f) => f.revealRootPhysique === 1).map((f) => f.toId),
      );
      const now = Date.now();
      // Opaque handles for every listed player (assigned lazily for
      // rows predating the column); raw ids stay on the server and
      // interact/inviteDuel resolve handles back.
      const handleById = new Map<string, string>();
      for (const { row: r } of rows) {
        handleById.set(r.id, await ensureHandle(ctx, r));
      }
      const heroRows = await db.select().from(schema.heroSpirits)
        .orderBy(desc(schema.heroSpirits.realmScore)).limit(100);
      return {
        // 英靈榜： only 名稱 / 玩家 / 境界 ever leave the server.
        heroes: heroRows.map((h) => ({
          name: h.characterName || "無名英靈",
          playerName: h.playerName || (h.playerId === id ? "你" : "一位道友"),
          realmLabel: h.realmLabel || "練氣一層",
          isMe: h.playerId === id,
        })),
        players: rows.map(({ row: r, summary }) => {
          const fam = r.id === id ? 999 : (famMap.get(r.id) ?? 0);
          return {
            id: handleById.get(r.id) ?? "",
            name: summary.displayName || "無名道友",
            realmLabel: summary.realmLabel || "練氣一層",
            isMe: r.id === id,
            familiarity: fam === 999 ? 0 : fam,
            sectName: fam >= 3 ? summary.sectName || "散修" : null,
            // 切磋勝者（必定）/五子棋勝者（機率）察看解鎖後，
            // 不受熟識度門檻限制即可看對方靈根與體質。
            rootGrade: fam >= 6 || revealSet.has(r.id) ? summary.rootGrade || null : null,
            physiqueName: fam >= 10 || revealSet.has(r.id) ? summary.physiqueName || null : null,
            power: fam >= 10 ? summary.power : null,
            online: now - r.lastSeenAt < 5 * 60 * 1000,
          };
        }),
      };
    },
  }),

  interact: defineAction({
    description: "Async 問道/討教: credits the actor, leaves a claimable message for the target, raises familiarity.",
    request: z.object({
      opId: z.string().min(8).max(64),
      targetId: z.string().min(1).max(120),
      type: z.enum(["wendao", "taojiao"]),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      cultivation: z.number(),
      stones: z.number(),
      familiarity: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, cultivation: 0, stones: 0, familiarity: 0 });
      if (!canWrite) return fail("觀看權限無法互動。");
      // targetId is the opaque ranking handle; resolve server-side.
      const targetId = await resolveHandle(ctx, args.targetId);
      if (!targetId) return fail("這位道友不在江湖中。");
      if (targetId === id) return fail("不能與自己論道。");
      if (!me.stateJson) return fail("先踏上仙途，再與道友論道。");
      const db = ctx.db<typeof schema>();
      const target = await db
        .select()
        .from(schema.players)
        .where(eq(schema.players.id, targetId))
        .get();
      if (!target || !target.stateJson) return fail("這位道友不在江湖中。");
      const recent = await db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.fromId, id),
            eq(schema.messages.toId, targetId),
            eq(schema.messages.type, args.type),
            gt(schema.messages.createdAt, Date.now() - INTERACT_COOLDOWN_MS),
          ),
        )
        .get();
      if (recent) return fail("剛與這位道友論過道，稍待片刻再來（約 10 分鐘）。");
      const targetScore = summaryFromState(sanitizeAbsolute(parseJson(target.stateJson) ?? {})).realmScore;
      const myScore = summaryFromState(sanitizeAbsolute(parseJson(me.stateJson) ?? {})).realmScore;
      const base = 40 + targetScore * 25;
      const cultivation = args.type === "wendao" ? Math.round(base * (0.8 + Math.random() * 0.6)) : Math.round(base * 0.5);
      const stones = args.type === "taojiao" ? Math.round(20 + targetScore * 6) : 0;
      const rewardStones = Math.round(15 + myScore * 5);
      const messageId = `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
      const inserted = await db.insert(schema.messages).values({
        id: messageId,
        fromId: id,
        toId: targetId,
        type: args.type,
        text:
          args.type === "wendao"
            ? `${me.displayName || "一位道友"} 與你問道論法，相談甚歡。`
            : `${me.displayName || "一位道友"} 向你討教修行心得，執禮甚恭。`,
        rewardJson: JSON.stringify({ stones: rewardStones, cultivation: Math.round(base * 0.3) }),
        claimed: 0,
        createdAt: Date.now(),
      }).onConflictDoNothing().returning({ id: schema.messages.id });
      if (inserted.length === 0) return fail("這次論道已送出。");
      // Concurrent duplicate interacts: if another message of the same
      // kind landed inside the cooldown window, withdraw ours before
      // any reward is credited.
      const duplicates = await db
        .select()
        .from(schema.messages)
        .where(and(
          eq(schema.messages.fromId, id),
          eq(schema.messages.toId, targetId),
          eq(schema.messages.type, args.type),
          gt(schema.messages.createdAt, Date.now() - INTERACT_COOLDOWN_MS),
        ));
      if (duplicates.some((m) => m.id !== messageId)) {
        await db.delete(schema.messages).where(eq(schema.messages.id, messageId));
        return fail("剛與這位道友論過道，稍待片刻再來（約 10 分鐘）。");
      }
      await creditState(ctx, id, stones, cultivation);
      await bumpFamiliarity(ctx, id, targetId);
      const famRow = await db
        .select()
        .from(schema.familiarity)
        .where(and(eq(schema.familiarity.fromId, id), eq(schema.familiarity.toId, targetId)))
        .get();
      const result = { ok: true, error: null, cultivation, stones, familiarity: famRow?.count ?? 1 };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  createChallenge: defineAction({
    description: "Legacy mailbox challenge creation, now closed: 切磋 and 五子棋 are realtime invites, 博弈 is removed. Pending legacy challenges can still be answered or declined.",
    request: z.object({
      opId: z.string().min(8).max(64),
      targetId: z.string().min(1).max(120),
      type: z.enum(["qiecuo", "boyi", "xiaqi"]),
      choice: z.string().min(1).max(20),
      wager: z.number().int().min(0).max(50).default(0),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), jade: z.number() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, jade: me.jade });
      if (!canWrite) return fail("觀看權限無法下戰帖。");
      return fail(
        args.type === "boyi"
          ? "博弈已移除，靈玉不再託管。"
          : args.type === "xiaqi"
            ? "下棋已改為即時五子棋，請從道友互動邀請對弈。"
            : "切磋已改為即時對戰，請從道友互動邀請切磋。",
      );
    },
  }),

  respondChallenge: defineAction({
    description: "Answers a challenge in your mailbox; the server resolves it and pays out escrowed rewards.",
    request: z.object({
      opId: z.string().min(8).max(64),
      challengeId: z.string().min(1).max(80),
      choice: z.string().min(1).max(20),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      resultText: z.string(),
      jade: z.number(),
    }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, resultText: "", jade: me.jade });
      if (!canWrite) return fail("觀看權限無法應戰。");
      const db = ctx.db<typeof schema>();
      const ch = await resolveInboxChallenge(ctx, args.challengeId, id);
      if (!ch || ch.toId !== id) return fail("找不到這封戰帖。");
      if (ch.status !== "pending") return fail("這封戰帖已結算。");
      const challenger = await db
        .select()
        .from(schema.players)
        .where(eq(schema.players.id, ch.fromId))
        .get();
      if (!challenger) return fail("挑戰者已離開江湖。");
      // Atomically claim the pending challenge: a concurrent respond /
      // decline on the same challenge loses here and cannot also pay out.
      const claimedCh = await db
        .update(schema.challenges)
        .set({ status: "resolved", resolvedAt: Date.now() })
        .where(and(eq(schema.challenges.id, ch.id), eq(schema.challenges.status, "pending")))
        .returning({ id: schema.challenges.id });
      if (claimedCh.length === 0) return fail("這封戰帖已結算。");
      const unclaim = async () => {
        await db
          .update(schema.challenges)
          .set({ status: "pending", resolvedAt: 0 })
          .where(and(eq(schema.challenges.id, ch.id), eq(schema.challenges.status, "resolved")));
      };

      let winnerId = "";
      let resultText = "";
      const counter: Record<string, string> = { "猛攻": "守勢", "守勢": "變招", "變招": "猛攻", "強攻": "穩守", "穩守": "佈局", "佈局": "強攻" };
      if (ch.type === "boyi") {
        if (ch.fromChoice !== "大" && ch.fromChoice !== "小") {
          await unclaim();
          return fail("這封博弈戰帖不合法。");
        }
        // Responder matches the escrow atomically before the dice:
        // insufficient jade unclaims the challenge instead of letting
        // a balance go negative or overwriting concurrent changes.
        const matched = await debitJade(ctx, id, ch.wager);
        if (matched === null) {
          await unclaim();
          return fail(`靈玉不足，應戰需跟注 ${ch.wager} 靈玉。`);
        }
        await recordJade(ctx, id, -ch.wager, matched, "boyi_escrow", args.opId);
        const dice = 1 + Math.floor(Math.random() * 6) + (1 + Math.floor(Math.random() * 6));
        // Symmetric odds: >7 is 大, <7 is 小, exactly 7 is a push and
        // both stakes are refunded, so neither side has a structural edge.
        if (dice === 7) {
          winnerId = "";
          resultText = `骰出 7 點，和局！雙方各退回託管的 ${ch.wager} 靈玉。`;
          const myBal = await creditJade(ctx, id, ch.wager);
          await recordJade(ctx, id, ch.wager, myBal, "boyi_refund", args.opId);
          const theirBal = await creditJade(ctx, ch.fromId, ch.wager);
          await recordJade(ctx, ch.fromId, ch.wager, theirBal, "boyi_refund", args.opId);
        } else {
          const outcome = dice > 7 ? "大" : "小";
          winnerId = ch.fromChoice === outcome ? ch.fromId : id;
          resultText = `骰出 ${dice} 點為「${outcome}」，${winnerId === id ? "你" : challenger.displayName || "對方"} 贏下 ${ch.wager * 2} 靈玉。`;
          const winBal = await creditJade(ctx, winnerId, ch.wager * 2);
          await recordJade(ctx, winnerId, ch.wager * 2, winBal, "boyi_settle", args.opId);
        }
      } else {
        const myState = sanitizeAbsolute(parseJson(me.stateJson) ?? {});
        const theirState = sanitizeAbsolute(parseJson(challenger.stateJson) ?? {});
        const myAttrs = (myState.attrs ?? {}) as Record<string, unknown>;
        const theirAttrs = (theirState.attrs ?? {}) as Record<string, unknown>;
        const myPower = derivedServer(myState).power;
        const theirPower = derivedServer(theirState).power;
        const myScore0 = summaryFromState(myState).realmScore;
        const theirScore0 = summaryFromState(theirState).realmScore;
        if (ch.type === "xiaqi") {
          // Three-move game: each side submits a sequence of three
          //棋路, resolved move by move (counter + 悟性), best of three.
          const theirMoves = ch.fromChoice.split(",").map((m) => m.trim()).filter(Boolean);
          const myMoves = args.choice.split(",").map((m) => m.trim()).filter(Boolean);
          const valid = ["佈局", "強攻", "穩守"];
          if (
            myMoves.length !== 3 ||
            myMoves.some((m) => !valid.includes(m)) ||
            theirMoves.length < 1 ||
            theirMoves.some((m) => !valid.includes(m))
          ) {
            await unclaim();
            return fail("棋局需依序下滿三手（佈局／強攻／穩守）。");
          }
          let myWins = 0;
          let theirWins = 0;
          const rounds: string[] = [];
          for (let i = 0; i < 3; i++) {
            const mine = myMoves[i]!;
            const theirs = theirMoves[i % theirMoves.length]!;
            const myMul = counter[mine] === theirs ? 1.3 : counter[theirs] === mine ? 0.75 : 1;
            const myRound = (100 + num(myAttrs.wu) * 3) * myMul * (0.9 + Math.random() * 0.2);
            const theirRound = (100 + num(theirAttrs.wu) * 3) * (2 - myMul) * (0.9 + Math.random() * 0.2);
            if (myRound >= theirRound) myWins += 1;
            else theirWins += 1;
            rounds.push(`第${i + 1}手 對方「${theirs}」你「${mine}」${myRound >= theirRound ? "你勝" : "對方勝"}`);
          }
          winnerId = myWins >= theirWins ? id : ch.fromId;
          resultText = `三手棋局：${rounds.join("；")}。${winnerId === id ? "你" : "對方"}以 ${Math.max(myWins, theirWins)}:${Math.min(myWins, theirWins)} 勝出。`;
        } else {
          const valid = ["猛攻", "守勢", "變招"];
          if (!valid.includes(args.choice) || !valid.includes(ch.fromChoice)) {
            await unclaim();
            return fail("切磋招式不合法。");
          }
          const baseMine = Math.max(10, myPower);
          const baseTheirs = Math.max(10, theirPower);
          const myMul = counter[args.choice] === ch.fromChoice ? 1.25 : counter[ch.fromChoice] === args.choice ? 0.8 : 1;
          const myScore = baseMine * myMul * (0.85 + Math.random() * 0.3);
          const theirScore = baseTheirs * (2 - myMul) * (0.85 + Math.random() * 0.3);
          winnerId = myScore >= theirScore ? id : ch.fromId;
          resultText = `切磋：對方出「${ch.fromChoice}」，你應「${args.choice}」。${winnerId === id ? "你技高一籌，勝出！" : "對方技高一籌，你惜敗。"}`;
        }
        const winStones = 30 + Math.max(myScore0, theirScore0) * 8;
        const winCult = 60 + Math.max(myScore0, theirScore0) * 30;
        await creditState(ctx, winnerId, winStones, winCult);
        await creditState(ctx, winnerId === id ? ch.fromId : id, 0, Math.round(winCult * 0.3));
        resultText += ` 勝者得靈石 ${winStones}、修為 ${winCult}。`;
      }
      await db
        .update(schema.challenges)
        .set({
          status: "resolved",
          resolvedAt: Date.now(),
          resultJson: JSON.stringify({ winnerId, text: resultText, toChoice: args.choice }),
        })
        .where(eq(schema.challenges.id, ch.id));
      await bumpFamiliarity(ctx, id, ch.fromId);
      const meAfter = await db.select().from(schema.players).where(eq(schema.players.id, id)).get();
      const result = { ok: true, error: null, resultText, jade: meAfter?.jade ?? me.jade };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  declineChallenge: defineAction({
    description: "Declines a challenge in your mailbox; any escrowed wager is refunded to the challenger.",
    request: z.object({ opId: z.string().min(8).max(64), challengeId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法操作。" };
      const db = ctx.db<typeof schema>();
      const ch = await resolveInboxChallenge(ctx, args.challengeId, id);
      if (!ch || ch.toId !== id || ch.status !== "pending") return { ok: false, error: "這封戰帖已結算。" };
      const claimedCh = await db
        .update(schema.challenges)
        .set({ status: "declined", resolvedAt: Date.now() })
        .where(and(eq(schema.challenges.id, ch.id), eq(schema.challenges.status, "pending")))
        .returning({ id: schema.challenges.id });
      if (claimedCh.length === 0) return { ok: false, error: "這封戰帖已結算。" };
      if (ch.wager > 0) {
        const bal = await creditJade(ctx, ch.fromId, ch.wager);
        await recordJade(ctx, ch.fromId, ch.wager, bal, "boyi_refund", args.opId);
      }
      const result = { ok: true, error: null };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  getInbox: defineAction({
    description: "Your challenge mailbox and async messages, plus results of challenges you sent.",
    request: z.object({}),
    response: z.object({
      challenges: z.array(
        z.object({
          id: z.string(),
          fromName: z.string(),
          fromRealm: z.string(),
          type: z.string(),
          wager: z.number(),
          createdAt: z.number(),
        }),
      ),
      messages: z.array(
        z.object({
          id: z.string(),
          type: z.string(),
          text: z.string(),
          stones: z.number(),
          cultivation: z.number(),
          claimed: z.boolean(),
          createdAt: z.number(),
        }),
      ),
      sentResults: z.array(
        z.object({
          id: z.string(),
          toName: z.string(),
          type: z.string(),
          status: z.string(),
          resultText: z.string(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const db = ctx.db<typeof schema>();
      const incoming = await db
        .select()
        .from(schema.challenges)
        .where(and(eq(schema.challenges.toId, id), eq(schema.challenges.status, "pending")))
        .orderBy(desc(schema.challenges.createdAt))
        .limit(30);
      const msgs = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.toId, id))
        .orderBy(desc(schema.messages.createdAt))
        .limit(30);
      const sent = await db
        .select()
        .from(schema.challenges)
        .where(eq(schema.challenges.fromId, id))
        .orderBy(desc(schema.challenges.createdAt))
        .limit(20);
      const nameOf = async (pid: string) => {
        const p = await db.select().from(schema.players).where(eq(schema.players.id, pid)).get();
        const st = parseJson(p?.stateJson ?? null);
        if (!st) return { name: p?.displayName || "無名道友", realm: p?.realmLabel || "" };
        const summary = summaryFromState(sanitizeAbsolute(st));
        return { name: summary.displayName, realm: summary.realmLabel };
      };
      const challenges = [];
      for (const c of incoming) {
        const from = await nameOf(c.fromId);
        challenges.push({
          id: inboxAlias(c.id),
          fromName: from.name,
          fromRealm: from.realm,
          type: c.type,
          wager: c.wager,
          createdAt: c.createdAt,
        });
      }
      const sentResults = [];
      for (const c of sent) {
        const to = await nameOf(c.toId);
        const res = parseJson(c.resultJson);
        sentResults.push({
          id: inboxAlias(c.id),
          toName: to.name,
          type: c.type,
          status: c.status,
          resultText: res ? str(res.text) : "",
          createdAt: c.createdAt,
        });
      }
      return {
        challenges,
        messages: msgs.map((m) => {
          const reward = parseJson(m.rewardJson) ?? {};
          return {
            id: inboxAlias(m.id),
            type: m.type,
            text: m.text,
            stones: Math.floor(num(reward.stones)),
            cultivation: Math.floor(num(reward.cultivation)),
            claimed: m.claimed === 1,
            createdAt: m.createdAt,
          };
        }),
        sentResults,
      };
    },
  }),

  inviteDuel: defineAction({
    description: "Invites another player to a realtime 切磋 duel or 五子棋 game; the invite waits in their mailbox for 10 minutes.",
    request: z.object({
      opId: z.string().min(8).max(64),
      targetId: z.string().min(1).max(120),
      kind: z.enum(["duel", "gomoku"]),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), duelId: z.string() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error, duelId: "" });
      if (!canWrite) return fail("觀看權限無法邀請對局。");
      // targetId is the opaque ranking handle; resolve server-side.
      const targetId = await resolveHandle(ctx, args.targetId);
      if (!targetId) return fail("這位道友不在江湖中，或角色已殞落。");
      if (targetId === id) return fail("不能邀請自己。");
      const myClean = await playerCleanState(ctx, id);
      if (!myClean) return fail("先踏上仙途（角色存活），再邀請對局。");
      const targetClean = await playerCleanState(ctx, targetId);
      if (!targetClean) return fail("這位道友不在江湖中，或角色已殞落。");
      const { primary, incoming } = await myDuels(ctx, id);
      if (primary && (primary.status === "active" || primary.status === "ready")) {
        return fail(`你已在${duelKindLabel(primary.kind)}對局中，先完成或棄權。`);
      }
      if (primary && primary.status === "invited") {
        return fail("已有一封對局邀請等對方回覆，先取消再邀請。");
      }
      if (incoming.length > 0) return fail("你有待回覆的對局邀請，先接受或婉拒。");
      const targetDuels = await myDuels(ctx, targetId);
      if (targetDuels.primary && (targetDuels.primary.status === "active" || targetDuels.primary.status === "ready")) {
        return fail(`對方正在${duelKindLabel(targetDuels.primary.kind)}對局中，稍後再邀請。`);
      }
      if (targetDuels.incoming.length >= 3) return fail("對方信箱邀請已滿，稍後再邀請。");
      const db = ctx.db<typeof schema>();
      // Anti-spam: after this opponent declines (10 min), you cancel
      // (2 min), or an invite to them expires unanswered (5 min),
      // the same pair cannot re-invite — switching 切磋/五子棋 does
      // not bypass it. Only the opponent ever sees an invite
      // (getDuel returns it solely to the accepter); there is no
      // broadcast. An unexpired invite survives offline time and
      // can still be accepted on return within its 10 minutes.
      {
        const recent = await db.select().from(schema.duels)
          .where(sql`${schema.duels.challengerId} = ${id} AND ${schema.duels.accepterId} = ${targetId} AND ${schema.duels.status} IN ('declined', 'cancelled', 'expired')`)
          .orderBy(desc(schema.duels.updatedAt))
          .limit(5);
        const cooldownMs: Record<string, number> = {
          declined: 10 * 60 * 1000, cancelled: 2 * 60 * 1000, expired: 5 * 60 * 1000,
        };
        for (const r of recent) {
          const wait = (cooldownMs[r.status] ?? 0) - (Date.now() - r.updatedAt);
          if (wait > 0) {
            const mins = Math.max(1, Math.ceil(wait / 60000));
            return fail(r.status === "declined"
              ? `對方剛婉拒邀請，約 ${mins} 分鐘後才能再邀請同一位道友。`
              : `剛才的邀請已${r.status === "cancelled" ? "取消" : "逾時"}，約 ${mins} 分鐘後才能再邀請同一位道友。`);
          }
        }
      }
      const duelId = `duel-${args.opId}`;
      const now = Date.now();
      const inserted = await db.insert(schema.duels).values({
        id: duelId, kind: args.kind, challengerId: id, accepterId: targetId,
        status: "invited", createdAt: now, expiresAt: now + DUEL_INVITE_TTL_MS,
        lastSeenA: now, updatedAt: now,
      }).onConflictDoNothing().returning({ id: schema.duels.id });
      if (inserted.length === 0) return fail("這封邀請已送出。");
      const result = { ok: true, error: null, duelId };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  respondDuelInvite: defineAction({
    description: "Accepts (enters the ready handshake) or declines a 切磋/五子棋 invite in your mailbox.",
    request: z.object({
      opId: z.string().min(8).max(64),
      duelId: z.string().min(1).max(80),
      accept: z.boolean(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      const fail = (error: string) => ({ ok: false, error });
      if (!canWrite) return fail("觀看權限無法回覆邀請。");
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || row.accepterId !== id) return fail("找不到這封對局邀請。");
      row = await advanceDuel(ctx, row);
      if (row.status !== "invited") return fail("這封邀請已過期或已處理。");
      if (args.accept) {
        const { primary } = await myDuels(ctx, id);
        if (primary && (primary.status === "active" || primary.status === "ready")) {
          return fail("你已在另一場對局中。");
        }
        const clean = await playerCleanState(ctx, id);
        if (!clean) return fail("角色已殞落，無法應戰。");
      }
      const now = Date.now();
      const claimed = await db.update(schema.duels)
        .set(args.accept
          ? {
              status: "ready", accepterReady: 1,
              readyDeadline: now + DUEL_READY_TTL_MS, lastSeenB: now, updatedAt: now,
            }
          : { status: "declined", resultText: "對方婉拒了邀請。", updatedAt: now })
        .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "invited")))
        .returning({ id: schema.duels.id });
      if (claimed.length === 0) return fail("這封邀請已處理。");
      const result = { ok: true, error: null };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  cancelDuel: defineAction({
    description: "Cancels your outgoing invite or leaves the ready room before the game starts (no penalty).",
    request: z.object({ opId: z.string().min(8).max(64), duelId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法操作。" };
      const db = ctx.db<typeof schema>();
      const row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || (row.challengerId !== id && row.accepterId !== id)) {
        return { ok: false, error: "找不到這場對局。" };
      }
      if (row.status !== "invited" && row.status !== "ready") {
        return { ok: false, error: "對局已開始，只能棄權。" };
      }
      if (row.status === "invited" && row.challengerId !== id) {
        return { ok: false, error: "邀請只能由邀請者取消，你可以婉拒。" };
      }
      const claimed = await db.update(schema.duels)
        .set({ status: "cancelled", resultText: "對局邀請已取消。", updatedAt: Date.now() })
        .where(and(
          eq(schema.duels.id, row.id),
          sql`${schema.duels.status} IN ('invited', 'ready')`,
        ))
        .returning({ id: schema.duels.id });
      if (claimed.length === 0) return { ok: false, error: "對局狀態已改變。" };
      const result = { ok: true, error: null };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),

  duelReady: defineAction({
    description: "Marks you present in the ready room; when both sides are present the server freezes snapshots and starts the game.",
    request: z.object({ opId: z.string().min(8).max(64), duelId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), duel: duelPayloadSchema.nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, duel: null });
      if (!canWrite) return fail("觀看權限無法進入對局。");
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || (row.challengerId !== id && row.accepterId !== id)) return fail("找不到這場對局。");
      row = await advanceDuel(ctx, row);
      if (row.status === "ready") {
        const isChallenger = row.challengerId === id;
        await db.update(schema.duels)
          .set(isChallenger
            ? { challengerReady: 1, lastSeenA: Date.now(), updatedAt: Date.now() }
            : { accepterReady: 1, lastSeenB: Date.now(), updatedAt: Date.now() })
          .where(and(eq(schema.duels.id, row.id), eq(schema.duels.status, "ready")));
        row = (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
        row = await startDuelIfReady(ctx, row);
      }
      return { ok: true, error: null, duel: await duelPayload(ctx, row, id) };
    },
  }),

  getDuel: defineAction({
    description: "Your current 切磋/五子棋 duel (with lazy timeout advancement and heartbeat), incoming invites, and win/loss record.",
    request: z.object({}),
    response: z.object({
      duel: duelPayloadSchema.nullable(),
      incoming: z.array(z.object({
        id: z.string(), kind: z.string(), fromName: z.string(),
        fromRealm: z.string(), expiresAt: z.number(), serverNow: z.number(),
      })),
      record: z.object({
        duelWins: z.number(), duelLosses: z.number(),
        gomokuWins: z.number(), gomokuLosses: z.number(),
      }),
    }),
    async handler(ctx) {
      const { id, canWrite } = identity(ctx);
      const me = await ensurePlayer(ctx, id, canWrite);
      const { primary, incoming } = await myDuels(ctx, id);
      if (primary) await touchDuelPresence(ctx, primary, id);
      // Keep the leaderboard online dot honest while polling in-game.
      if (canWrite && Date.now() - me.lastSeenAt > 60 * 1000) {
        await ctx.db<typeof schema>().update(schema.players)
          .set({ lastSeenAt: Date.now() })
          .where(eq(schema.players.id, id));
      }
      const db = ctx.db<typeof schema>();
      const finished = await db.select().from(schema.duels)
        .where(and(
          eq(schema.duels.status, "finished"),
          sql`${schema.duels.challengerId} = ${id} OR ${schema.duels.accepterId} = ${id}`,
        ))
        .limit(500);
      const record = { duelWins: 0, duelLosses: 0, gomokuWins: 0, gomokuLosses: 0 };
      for (const r of finished) {
        if (!r.winnerId) continue;
        const won = r.winnerId === id;
        if (r.kind === "gomoku") {
          if (won) record.gomokuWins += 1; else record.gomokuLosses += 1;
        } else {
          if (won) record.duelWins += 1; else record.duelLosses += 1;
        }
      }
      const incomingOut = [];
      for (const r of incoming) {
        const from = await db.select().from(schema.players)
          .where(eq(schema.players.id, r.challengerId)).get();
        const st = parseJson(from?.stateJson ?? null);
        const summary = st ? summaryFromState(sanitizeAbsolute(st)) : null;
        incomingOut.push({
          id: r.id, kind: r.kind,
          fromName: summary?.displayName ?? "無名道友",
          fromRealm: summary?.realmLabel ?? "",
          expiresAt: r.expiresAt, serverNow: Date.now(),
        });
      }
      return {
        duel: primary ? await duelPayload(ctx, primary, id) : null,
        incoming: incomingOut,
        record,
      };
    },
  }),

  submitDuelMove: defineAction({
    description: "Submits your lockstep 切磋 move for the current round (attack/skill/item); the server validates and settles when both sides have chosen.",
    request: z.object({
      opId: z.string().min(8).max(64),
      duelId: z.string().min(1).max(80),
      round: z.number().int().min(1).max(10000),
      moveKind: z.enum(["attack", "skill", "item"]),
      skillId: z.string().max(40).default(""),
      itemId: z.string().max(40).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), duel: duelPayloadSchema.nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, duel: null });
      if (!canWrite) return fail("觀看權限無法出招。");
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || row.kind !== "duel" || (row.challengerId !== id && row.accepterId !== id)) {
        return fail("找不到這場切磋。");
      }
      row = await advanceDuel(ctx, row);
      if (row.status !== "active") return fail("切磋已結束。");
      if (row.round !== args.round) return fail("回合已結算，請看最新戰況再選招。");
      const isChallenger = row.challengerId === id;
      const state = parseJson(row.stateJson) as unknown as DuelState | null;
      if (!state) return fail("切磋狀態異常。");
      const move: DuelMove = args.moveKind === "skill"
        ? { kind: "skill", skillId: args.skillId }
        : args.moveKind === "item"
          ? { kind: "item", itemId: args.itemId }
          : { kind: "attack" };
      const invalid = validateDuelMove(isChallenger ? state.a : state.b, move);
      if (invalid) return fail(invalid);
      // Claim this round's move slot exactly once (op id + round guard
      // make retries and double-taps harmless).
      const claimed = await db.update(schema.duels)
        .set(isChallenger
          ? { moveAJson: JSON.stringify(move), timeoutsA: 0, lastSeenA: Date.now(), updatedAt: Date.now() }
          : { moveBJson: JSON.stringify(move), timeoutsB: 0, lastSeenB: Date.now(), updatedAt: Date.now() })
        .where(and(
          eq(schema.duels.id, row.id), eq(schema.duels.status, "active"),
          eq(schema.duels.round, args.round),
          isChallenger ? sql`${schema.duels.moveAJson} IS NULL` : sql`${schema.duels.moveBJson} IS NULL`,
        ))
        .returning({ id: schema.duels.id });
      if (claimed.length === 0) return fail("本回合你已選招，等待對方。");
      row = (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
      const moveA = parseJson(row.moveAJson) as unknown as DuelMove | null;
      const moveB = parseJson(row.moveBJson) as unknown as DuelMove | null;
      if (moveA && moveB) {
        const resolved = await resolveDuelRoundClaim(ctx, row, moveA, moveB, row.timeoutsA, row.timeoutsB);
        if (resolved) row = resolved;
        else row = (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
      } else {
        ctx.invalidateQueries();
      }
      return { ok: true, error: null, duel: await duelPayload(ctx, row, id) };
    },
  }),

  submitGomokuMove: defineAction({
    description: "Places your 五子棋 stone; the server validates turn, occupancy and five-in-a-row.",
    request: z.object({
      opId: z.string().min(8).max(64),
      duelId: z.string().min(1).max(80),
      moveNo: z.number().int().min(0).max(225),
      index: z.number().int().min(0).max(224),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), duel: duelPayloadSchema.nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, duel: null });
      if (!canWrite) return fail("觀看權限無法落子。");
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || row.kind !== "gomoku" || (row.challengerId !== id && row.accepterId !== id)) {
        return fail("找不到這局五子棋。");
      }
      row = await advanceDuel(ctx, row);
      if (row.status !== "active") return fail("棋局已結束。");
      const isChallenger = row.challengerId === id;
      const st = parseJson(row.stateJson) as unknown as GomokuState | null;
      if (!st) return fail("棋局狀態異常。");
      if (st.moves !== args.moveNo || row.round !== args.moveNo) return fail("棋局已更新，請看最新棋盤。");
      if ((st.turn === "a") !== isChallenger) return fail("還沒輪到你落子。");
      if (st.board[args.index] !== 0) return fail("這格已有棋子。");
      const color = isChallenger ? 1 : 2;
      st.board[args.index] = color;
      st.moves += 1;
      st.lastMove = args.index;
      st.turn = isChallenger ? "b" : "a";
      const x = (args.index % GOMOKU_SIZE) + 1;
      const y = Math.floor(args.index / GOMOKU_SIZE) + 1;
      st.log = [`${isChallenger ? st.aName : st.bName}落${color === 1 ? "黑" : "白"}子（${x}, ${y}）。`, ...st.log].slice(0, 40);
      const stateJson = JSON.stringify(st);
      const won = gomokuWins(st.board, args.index, color);
      const full = st.moves >= GOMOKU_SIZE * GOMOKU_SIZE;
      const claimed = await db.update(schema.duels)
        .set({
          stateJson, round: st.moves,
          roundDeadline: Date.now() + GOMOKU_MOVE_MS,
          ...(isChallenger ? { lastSeenA: Date.now() } : { lastSeenB: Date.now() }),
          updatedAt: Date.now(),
        })
        .where(and(
          eq(schema.duels.id, row.id), eq(schema.duels.status, "active"),
          eq(schema.duels.round, args.moveNo),
        ))
        .returning({ id: schema.duels.id });
      if (claimed.length === 0) return fail("棋局已更新，請看最新棋盤。");
      row = { ...row, stateJson, round: st.moves };
      if (won || full) {
        const finished = await finishDuel(
          ctx, row, won ? id : "",
          won
            ? `${isChallenger ? st.aName : st.bName}連成五子，贏下棋局。`
            : "棋盤下滿未分勝負，五子棋平手。",
          stateJson,
        );
        if (finished) row = finished;
      } else {
        ctx.invalidateQueries();
      }
      return { ok: true, error: null, duel: await duelPayload(ctx, row, id) };
    },
  }),

  surrenderDuel: defineAction({
    description: "Surrenders the active 切磋/五子棋 game (counts as a loss; settled once by the server).",
    request: z.object({ opId: z.string().min(8).max(64), duelId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), duel: duelPayloadSchema.nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const fail = (error: string) => ({ ok: false, error, duel: null });
      if (!canWrite) return fail("觀看權限無法棄權。");
      const db = ctx.db<typeof schema>();
      let row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || (row.challengerId !== id && row.accepterId !== id)) return fail("找不到這場對局。");
      row = await advanceDuel(ctx, row);
      if (row.status !== "active") return fail("對局已結束。");
      const winnerId = row.challengerId === id ? row.accepterId : row.challengerId;
      const st = parseJson(row.stateJson) as unknown as (DuelState & GomokuState) | null;
      const myName = row.kind === "gomoku"
        ? (row.challengerId === id ? st?.aName : st?.bName) ?? "一方"
        : (row.challengerId === id ? st?.a?.name : st?.b?.name) ?? "一方";
      const finished = await finishDuel(
        ctx, row, winnerId,
        `${myName}棄權，${duelKindLabel(row.kind)}判負。`,
        row.stateJson,
      );
      row = finished ?? (await db.select().from(schema.duels).where(eq(schema.duels.id, row.id)).get()) ?? row;
      return { ok: true, error: null, duel: await duelPayload(ctx, row, id) };
    },
  }),

  duelSignal: defineAction({
    description: "Stores a WebRTC handshake blob (offer/answer) for the optional direct connection; failure falls back to server sync.",
    request: z.object({
      duelId: z.string().min(1).max(80),
      signalKind: z.enum(["offer", "answer"]),
      sdp: z.string().min(10).max(30000),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      if (!canWrite) return { ok: false, error: "觀看權限無法連線。" };
      const db = ctx.db<typeof schema>();
      const row = await db.select().from(schema.duels).where(eq(schema.duels.id, args.duelId)).get();
      if (!row || (row.challengerId !== id && row.accepterId !== id)) {
        return { ok: false, error: "找不到這場對局。" };
      }
      if (row.status !== "ready" && row.status !== "active") {
        return { ok: false, error: "對局尚未開始。" };
      }
      // Challenger offers, accepter answers — never the reverse.
      if (args.signalKind === "offer" && row.challengerId !== id) return { ok: false, error: "信令方向不符。" };
      if (args.signalKind === "answer" && row.accepterId !== id) return { ok: false, error: "信令方向不符。" };
      const signal = parseJson(row.signalJson) ?? {};
      signal[args.signalKind] = args.sdp;
      await db.update(schema.duels)
        .set({ signalJson: JSON.stringify(signal), updatedAt: Date.now() })
        .where(eq(schema.duels.id, row.id));
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  claimMessage: defineAction({
    description: "Claims the reward attached to an async 問道/討教 message in your mailbox.",
    request: z.object({ opId: z.string().min(8).max(64), messageId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable(), stones: z.number(), cultivation: z.number() }),
    async handler(ctx, args) {
      const { id, canWrite } = identity(ctx);
      await ensurePlayer(ctx, id, canWrite);
      const prev = await replayed(ctx, args.opId, id);
      if (prev) return prev as never;
      if (!canWrite) return { ok: false, error: "觀看權限無法領取。", stones: 0, cultivation: 0 };
      const db = ctx.db<typeof schema>();
      const msg = await resolveInboxMessage(ctx, args.messageId, id);
      if (!msg || msg.toId !== id) return { ok: false, error: "找不到這封留言。", stones: 0, cultivation: 0 };
      if (msg.claimed === 1) return { ok: false, error: "已領取過。", stones: 0, cultivation: 0 };
      const claimedMsg = await db
        .update(schema.messages)
        .set({ claimed: 1 })
        .where(and(eq(schema.messages.id, msg.id), eq(schema.messages.claimed, 0)))
        .returning({ id: schema.messages.id });
      if (claimedMsg.length === 0) return { ok: false, error: "已領取過。", stones: 0, cultivation: 0 };
      const reward = parseJson(msg.rewardJson) ?? {};
      const stones = Math.floor(num(reward.stones));
      const cultivation = Math.floor(num(reward.cultivation));
      await creditState(ctx, id, stones, cultivation);
      const result = { ok: true, error: null, stones, cultivation };
      await recordOp(ctx, args.opId, id, result);
      ctx.invalidateQueries();
      return result;
    },
  }),
} satisfies ActionsModule;
