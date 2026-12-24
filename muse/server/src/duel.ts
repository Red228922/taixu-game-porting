// Player-vs-player 切磋 (lockstep duel) and 五子棋 (gomoku) engine.
//
// Both games are server-authoritative: clients only send operations
// (a move choice / a board coordinate), never results. The server
// validates every operation against the frozen fighter snapshot /
// board, rolls damage itself, and settles each round exactly once.
// The optional WebRTC direct connection only carries "I moved" pings
// so the opponent's screen refreshes sooner; if the handshake fails
// the game continues on server sync without ever blocking the room.

import { artifactKindOf, effectiveEquipStats } from "./equipment";
import { TECHNIQUE_BY_ID, effectivePower, type Technique } from "./manuals";
import { derivedServer, num, str, summaryFromState, type Doc } from "./validate";

export const DUEL_INVITE_TTL_MS = 10 * 60 * 1000;
export const DUEL_READY_TTL_MS = 90 * 1000;
export const DUEL_ROUND_MS = 30 * 1000;
export const GOMOKU_MOVE_MS = 60 * 1000;
export const GOMOKU_GRACE_MS = 30 * 1000;
/** Same-opponent reward cooldown (anti-farming), per game kind. */
export const PAIR_REWARD_COOLDOWN_MS = 15 * 60 * 1000;
export const DUEL_MAX_ITEM_USES = 2;
/** 五子棋勝者察看對方靈根/體質的機率（伺服器判定）；切磋勝者必定察看。 */
export const GOMOKU_REVEAL_CHANCE = 0.4;

export type TechniqueDef = Technique;

// The shared catalog (manuals.ts): every learnable art duels at the
// same stats and realm falloff as exploration battle.
export const DUEL_TECHNIQUES: Record<string, TechniqueDef> = TECHNIQUE_BY_ID;

/** Duel bag rules （演武點到為止）: items are brought in by owned count,
 *  capped per duel, and never actually consumed from the real bag. */
export const DUEL_ITEMS: Record<string, { name: string; hpFrac?: number; hpFlat?: number; mpFrac?: number; desc: string }> = {
  pill_huichun: { name: "回春丹", hpFrac: 1, desc: "氣血全復" },
  food_ganliang: { name: "乾糧", hpFlat: 40, desc: "氣血+40" },
  pill_juqi: { name: "聚氣丹", mpFrac: 0.35, desc: "靈力+35%上限（切磋演武效果）" },
  herb_zhuguo: { name: "朱果", mpFrac: 0.2, desc: "靈力+20%上限（切磋演武效果）" },
};

export interface Fighter {
  playerId: string;
  name: string;
  realmLabel: string;
  realmScore: number;
  realmIdx: number;
  /** Server-only until revealed to a winner; stripped from payloads. */
  rootGrade: string;
  physiqueName: string;
  maxHp: number;
  maxMp: number;
  hp: number;
  mp: number;
  atk: number;
  normalMul: number;
  skillMul: number;
  artifactName: string;
  critRate: number;
  skills: (string | null)[];
  cds: Record<string, number>;
  shield: number;
  dot: number;
  dotRounds: number;
  items: Record<string, number>;
  itemUses: number;
}

export interface DuelState {
  a: Fighter;
  b: Fighter;
  log: string[];
}

export type DuelMove =
  | { kind: "attack" }
  | { kind: "skill"; skillId: string }
  | { kind: "item"; itemId: string }
  | { kind: "surrender" };

/** Freeze a fighter from the player's sanitized save. Both sides start
 *  at full HP/MP; duel damage never writes back to the real save. */
export function fighterFromState(playerId: string, clean: Doc): Fighter {
  const d = derivedServer(clean);
  const summary = summaryFromState(clean);
  const equipment = (Array.isArray(clean.equipment) ? clean.equipment : []) as Doc[];
  const equipped = (clean.equipped ?? {}) as Record<string, unknown>;
  let normalMul = 1;
  let skillMul = 1;
  let artifactName = "";
  for (const slot of ["weapon", "armor", "accessory", "artifact"]) {
    const eq = equipment.find((e) => e.id === equipped[slot] && e.slot === slot);
    if (!eq) continue;
    const kind = artifactKindOf({
      slot: slot as never,
      grade: str(eq.grade),
      atk: num(eq.atk),
      hp: num(eq.hp),
      cultMul: num(eq.cultMul, 1),
      realmReq: num(eq.realmReq),
      defId: str(eq.defId),
      name: str(eq.name),
      kind: str(eq.kind) as never,
      id: str(eq.id),
    });
    if (!kind) continue;
    const eff = effectiveEquipStats(
      {
        slot: slot as never, grade: str(eq.grade), atk: num(eq.atk), hp: num(eq.hp),
        cultMul: num(eq.cultMul, 1), realmReq: num(eq.realmReq),
        defId: str(eq.defId), name: str(eq.name),
      },
      d.realmIdx,
    );
    if (kind === "normal") normalMul = eff.kindMul;
    else skillMul = eff.kindMul;
    artifactName = str(eq.name);
  }
  const attrs = (clean.attrs ?? {}) as Doc;
  const itemsRaw = (clean.items ?? {}) as Record<string, unknown>;
  const items: Record<string, number> = {};
  for (const id of Object.keys(DUEL_ITEMS)) {
    const n = Math.min(DUEL_MAX_ITEM_USES, Math.max(0, Math.floor(num(itemsRaw[id]))));
    if (n > 0) items[id] = n;
  }
  const skillsRaw = Array.isArray(clean.skills) ? clean.skills : [];
  return {
    playerId,
    name: summary.displayName,
    realmLabel: summary.realmLabel,
    realmScore: summary.realmScore,
    realmIdx: d.realmIdx,
    rootGrade: summary.rootGrade,
    physiqueName: summary.physiqueName,
    maxHp: d.maxHp,
    maxMp: d.maxMp,
    hp: d.maxHp,
    mp: d.maxMp,
    atk: d.atk,
    normalMul,
    skillMul,
    artifactName,
    critRate: 0.12 + Math.min(100, Math.max(0, num(attrs.yun))) / 600,
    skills: [0, 1, 2, 3].map((i) => {
      const t = skillsRaw[i];
      return typeof t === "string" && DUEL_TECHNIQUES[t] ? t : null;
    }),
    cds: {},
    shield: 0,
    dot: 0,
    dotRounds: 0,
    items,
    itemUses: 0,
  };
}

/** Validate a submitted move against the frozen snapshot. Returns an
 *  error message, or null when the move is legal right now. */
export function validateDuelMove(f: Fighter, move: DuelMove): string | null {
  if (move.kind === "attack" || move.kind === "surrender") return null;
  if (move.kind === "skill") {
    const tech = DUEL_TECHNIQUES[move.skillId];
    if (!tech || !f.skills.includes(move.skillId)) return "這門功法不在你的四格技能中。";
    if ((f.cds[move.skillId] ?? 0) > 0) return `「${tech.name}」冷卻中，還需 ${f.cds[move.skillId]} 回合。`;
    if (f.mp < tech.mp) return `靈力不足（需 ${tech.mp}，現有 ${Math.floor(f.mp)}）。`;
    return null;
  }
  const item = DUEL_ITEMS[move.itemId];
  if (!item) return "切磋中不能使用這件物品。";
  if ((f.items[move.itemId] ?? 0) <= 0) return `演武背包中沒有${item.name}了。`;
  if (f.itemUses >= DUEL_MAX_ITEM_USES) return `本場切磋最多使用 ${DUEL_MAX_ITEM_USES} 次物品。`;
  return null;
}

function fmtN(n: number): string {
  return String(Math.round(n));
}

/**
 * Resolve one lockstep round: both moves were chosen blind, then the
 * server settles them together. Damage is computed from the pre-round
 * snapshot so neither side gains an ordering advantage; heal/shield/
 * item effects apply to self. Returns the winner side ("a" | "b" |
 * "draw" | null when the duel continues).
 */
export function resolveDuelRound(
  state: DuelState,
  moveA: DuelMove,
  moveB: DuelMove,
  round: number,
  rand: () => number = Math.random,
): { winner: "a" | "b" | "draw" | null; lines: string[] } {
  const lines: string[] = [];
  const sides = [
    { f: state.a, foe: state.b, move: moveA, key: "a" as const },
    { f: state.b, foe: state.a, move: moveB, key: "b" as const },
  ];

  // Damage each side deals this round, from pre-round stats.
  const damageTo: Record<"a" | "b", number> = { a: 0, b: 0 };
  for (const { f, move, key } of sides) {
    const foeKey = key === "a" ? "b" : "a";
    if (move.kind === "attack") {
      const crit = rand() < f.critRate;
      const dmg = Math.round(f.atk * f.normalMul * (0.85 + rand() * 0.35) * (crit ? 1.8 : 1));
      damageTo[foeKey] += dmg;
      f.mp = Math.min(f.maxMp, f.mp + 6);
      lines.push(`${f.name}普通攻擊${crit ? "暴擊！" : ""}，造成 ${fmtN(dmg)} 傷害，靈力+6。`);
    } else if (move.kind === "skill") {
      const tech = DUEL_TECHNIQUES[move.skillId]!;
      f.mp = Math.max(0, f.mp - tech.mp);
      if (tech.cd > 0) f.cds[tech.id] = tech.cd;
      if (tech.effect === "heal") {
        const heal = Math.round(f.maxHp * effectivePower(tech, f.realmIdx ?? 0));
        f.hp = Math.min(f.maxHp, f.hp + heal);
        lines.push(`${f.name}施展${tech.name}，恢復氣血 ${fmtN(heal)}。`);
      } else if (tech.effect === "shield") {
        const gain = Math.round(f.maxHp * effectivePower(tech, f.realmIdx ?? 0));
        f.shield += gain;
        lines.push(`${f.name}施展${tech.name}，護罩 +${fmtN(gain)}。`);
      } else {
        const crit = rand() < f.critRate;
        const dmg = Math.round(f.atk * effectivePower(tech, f.realmIdx ?? 0) * f.skillMul * (0.85 + rand() * 0.35) * (crit ? 1.8 : 1));
        damageTo[foeKey] += dmg;
        lines.push(`${f.name}施展${tech.name}${crit ? "暴擊！" : ""}，造成 ${fmtN(dmg)} 傷害。`);
        if (tech.effect === "dot") {
          const foe = key === "a" ? state.b : state.a;
          foe.dot = Math.round(f.atk * 0.35 * effectivePower(tech, f.realmIdx ?? 0) * f.skillMul);
          foe.dotRounds = 3;
          lines.push(`${tech.name}的餘勁纏住${foe.name}，每回合受傷 ${fmtN(foe.dot)}（3 回合）。`);
        }
      }
    } else if (move.kind === "item") {
      const item = DUEL_ITEMS[move.itemId]!;
      f.items[move.itemId] = Math.max(0, (f.items[move.itemId] ?? 0) - 1);
      f.itemUses += 1;
      const parts: string[] = [];
      if (item.hpFrac) {
        const heal = Math.round(f.maxHp * item.hpFrac);
        f.hp = Math.min(f.maxHp, f.hp + heal);
        parts.push(`氣血+${fmtN(heal)}`);
      }
      if (item.hpFlat) {
        f.hp = Math.min(f.maxHp, f.hp + item.hpFlat);
        parts.push(`氣血+${item.hpFlat}`);
      }
      if (item.mpFrac) {
        const gain = Math.round(f.maxMp * item.mpFrac);
        f.mp = Math.min(f.maxMp, f.mp + gain);
        parts.push(`靈力+${fmtN(gain)}`);
      }
      lines.push(`${f.name}服用${item.name}，${parts.join("、")}。`);
    }
  }

  // Apply damage through shields, then dot ticks, then round regen —
  // the same recovery numbers as beast battles.
  for (const { f, key } of sides) {
    const raw = damageTo[key];
    if (raw > 0) {
      const absorbed = Math.min(f.shield, raw);
      f.shield = Math.max(0, f.shield - raw);
      f.hp -= raw - absorbed;
      if (absorbed > 0) lines.push(`${f.name}護罩抵擋 ${fmtN(absorbed)} 傷害。`);
    }
    if (f.dotRounds > 0 && f.dot > 0 && f.hp > 0) {
      f.hp -= f.dot;
      f.dotRounds -= 1;
      lines.push(`藤蔓持續纏繞，${f.name}受傷 ${fmtN(f.dot)}。`);
      if (f.dotRounds <= 0) f.dot = 0;
    }
  }

  const aDown = state.a.hp <= 0;
  const bDown = state.b.hp <= 0;
  state.a.hp = Math.max(0, state.a.hp);
  state.b.hp = Math.max(0, state.b.hp);

  // Cooldowns tick at round end (the skill just used keeps its full cd,
  // matching beast battles where it becomes ready after cd rounds).
  for (const { f, move } of sides) {
    for (const k of Object.keys(f.cds)) {
      if (move.kind === "skill" && move.skillId === k) continue;
      f.cds[k] = Math.max(0, (f.cds[k] ?? 0) - 1);
    }
  }

  let winner: "a" | "b" | "draw" | null = null;
  if (aDown && bDown) winner = "draw";
  else if (aDown) winner = "b";
  else if (bDown) winner = "a";

  if (!winner) {
    for (const { f } of sides) {
      f.hp = Math.min(f.maxHp, f.hp + f.maxHp * 0.005);
      f.mp = Math.min(f.maxMp, f.mp + f.maxMp * 0.015);
    }
    lines.push(`第 ${round} 回合結束調息：雙方氣血+0.5%上限、靈力+1.5%上限。`);
  }
  state.log = [...lines.reverse(), ...state.log].slice(0, 40);
  return { winner, lines };
}

// ---- 五子棋 (gomoku) ----

export const GOMOKU_SIZE = 15;

export interface GomokuState {
  /** 225 cells: 0 empty, 1 black (challenger), 2 white (accepter). */
  board: number[];
  turn: "a" | "b";
  moves: number;
  lastMove: number;
  graceUsedA: boolean;
  graceUsedB: boolean;
  aName: string;
  bName: string;
  aRealm: string;
  bRealm: string;
  aScore: number;
  bScore: number;
  aRoot: string;
  bRoot: string;
  aPhysique: string;
  bPhysique: string;
  log: string[];
}

export function newGomokuState(a: Fighter, b: Fighter): GomokuState {
  return {
    board: new Array(GOMOKU_SIZE * GOMOKU_SIZE).fill(0),
    turn: "a",
    moves: 0,
    lastMove: -1,
    graceUsedA: false,
    graceUsedB: false,
    aName: a.name,
    bName: b.name,
    aRealm: a.realmLabel,
    bRealm: b.realmLabel,
    aScore: a.realmScore,
    bScore: b.realmScore,
    aRoot: a.rootGrade,
    bRoot: b.rootGrade,
    aPhysique: a.physiqueName,
    bPhysique: b.physiqueName,
    log: [`${a.name}執黑先行，${b.name}執白。先連成五子者勝。`],
  };
}

/** True when the stone just placed at `idx` completes five in a row. */
export function gomokuWins(board: number[], idx: number, color: number): boolean {
  const x = idx % GOMOKU_SIZE;
  const y = Math.floor(idx / GOMOKU_SIZE);
  const dirs: [number, number][] = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (const [dx, dy] of dirs) {
    let count = 1;
    for (const sign of [1, -1]) {
      let cx = x + dx * sign;
      let cy = y + dy * sign;
      while (
        cx >= 0 && cx < GOMOKU_SIZE && cy >= 0 && cy < GOMOKU_SIZE &&
        board[cy * GOMOKU_SIZE + cx] === color
      ) {
        count += 1;
        cx += dx * sign;
        cy += dy * sign;
      }
    }
    if (count >= 5) return true;
  }
  return false;
}
