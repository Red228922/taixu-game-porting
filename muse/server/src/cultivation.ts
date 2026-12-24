// Shared cultivation / flee formulas (pure module, no imports): the
// client display, the auto-cultivation ticker and the server token
// bucket must all agree, so they import from this one file.
//
// Click gain is deliberately weak in the early realms and grows with
// realm: at 築基 a click is ~2.2x the per-second idle rate (auto
// cultivation at 2.5 clicks/s ≈ 5.8x idle per minute — active play is
// rewarded but no longer crushes idle), while late realms approach
// the old flat 9x so the endgame curve is not flattened.

/** Click multiplier on the idle rate, by realmIdx （練氣…真仙）. */
export const CLICK_MULTIPLIERS = [1.8, 2.2, 3.2, 4.2, 5.2, 6.2, 7.2, 8.0, 8.6, 9.0];

export function clickMultiplier(realmIdx: number): number {
  const idx = Math.max(0, Math.min(9, Math.floor(realmIdx) || 0));
  return CLICK_MULTIPLIERS[idx] ?? 1.8;
}

/** Cultivation gained per 打坐 click (manual tap and auto tick alike). */
export function clickGainFor(cultRate: number, realmIdx: number): number {
  return cultRate * clickMultiplier(realmIdx) + 2 + Math.min(4, Math.max(0, realmIdx));
}

/**
 * Server token-bucket refill for cultivation gains, per second, as a
 * multiple of the idle rate: enough for auto cultivation (2.5
 * clicks/s at the realm multiplier) plus event/arena headroom, but
 * manual click-spam or a clicker cannot sustainably outrun it.
 */
export function cultBucketRefillMul(realmIdx: number): number {
  return clickMultiplier(realmIdx) * 2.5 + 4;
}

/** Server token-bucket capacity for cultivation gains (burst bank). */
export function cultBucketCap(cultRate: number, realmIdx: number): number {
  // Floor keeps one-off event/arena gains （論道 cultRate*240, age
  // events) creditable in the early realms.
  return Math.max(1200, cultRate * clickMultiplier(realmIdx) * 140);
}

/**
 * Escape chance when fleeing an exploration beast — shown to the
 * player before choosing, rolled on the server. 根骨 (body/agility)
 * and 氣運 help; a higher-realm or top enemy is harder to shake;
 * repeated attempts in one encounter get easier. Failure means the
 * beast strikes first in battle, never instant death.
 */
/**
 * Exploration enemy stats, calibrated against a standard cultivator
 * of the enemy's own realm (player maxHp grows 2.15x/realm, atk
 * 2.05x/realm — enemy atk follows the HP curve and enemy HP follows
 * the atk curve, so the fight feels the same at every realm instead
 * of low realms being harmless and high realms relatively tougher):
 *
 * - Same realm, layer 1, light gear: one hit ≈ 13–15% of max HP
 *   (never a one-shot; the hit roll is 0.85–1.15x the shown atk),
 *   ~6 skill rounds or ~9 normal-attack rounds to win, losing
 *   roughly half to two-thirds of HP on skills alone — threatening
 *   but beatable, and the 0.5%/round HP regen cannot offset it.
 *   Normal attacks are the MP-sustaining option, skills end the
 *   fight sooner at MP cost; artifact kind （普攻類/技能類） shifts
 *   which side of that trade a build favours.
 * - Same realm, layer 5–9: hits drop to ~7–10%, a win costs
 *   ~20–35% HP. Still a real cost, not a free farm.
 * - One realm below (e.g. 築基一層 vs 約金丹期）: one hit ≈ 29–32%
 *   of max HP and ~12 skill rounds to kill — clearly dangerous,
 *   the correct play is to flee/detour; a layer-9 cultivator of the
 *   lower realm can attempt it with pills/healing at high cost.
 * - One realm above: hits ≈ 6% and ~3 skill rounds — progress is
 *   rewarded, but the beast is not one-shot and still chips HP.
 * - 練氣/築基 tiers are ramped softer (0.72x/0.88x) so a fresh
 *   character's home region is survivable while learning.
 * - Top enemies (scale 1.7–2.3) take the full HP scale but only
 *   ~55% of the atk scale: a realm-peak (layer 9) cultivator of
 *   the top enemy's tier wins a hard boss fight; anyone a realm
 *   below faces ~40% hits and should detour, as warned.
 *
 * `danger` only varies strength within a tier (regions of the same
 * tier differ by ~6% per danger point); depth adds a capped
 * +1.2% HP / +0.8% atk per layer. Displayed 攻擊/戰力 come from
 * these exact numbers (see enemyPowerFor), so what is shown is
 * what hits.
 */
export function enemyStatsFor(args: {
  tier: number;
  danger: number;
  depth: number;
  scale?: number;
  top?: boolean;
  atkMul?: number;
}): { maxHp: number; atk: number } {
  const tier = Math.max(0, Math.min(9, Math.floor(args.tier) || 0));
  const ramp = tier === 0 ? 0.72 : tier === 1 ? 0.88 : 1;
  const expectedDanger = [1, 2.5, 4, 5, 6, 7, 8, 8, 8, 8][tier] ?? 8;
  const dangerFactor = 1 + (Math.max(1, Math.min(10, args.danger)) - expectedDanger) * 0.06;
  const depth = Math.max(0, Math.min(12, args.depth));
  const scale = Math.max(0.5, Math.min(3, args.scale ?? 1));
  const atkScale = args.top ? 1 + (scale - 1) * 0.55 : scale;
  const maxHp = Math.round(
    240 * Math.pow(2.05, tier) * ramp * dangerFactor * (1 + depth * 0.012) * scale,
  );
  const atk = Math.round(
    25.5 * Math.pow(2.15, tier) * ramp * dangerFactor *
      (1 + depth * 0.008) * atkScale * (args.atkMul ?? 1),
  );
  return { maxHp: Math.max(1, maxHp), atk: Math.max(1, atk) };
}

/** Enemy 戰力 on the same formula as a layer-1 player of that realm
 *  (atk*6 + maxHp*1.2 + realm*500 + layer*40), so the number shown
 *  next to a beast is directly comparable to the player's own. */
export function enemyPowerFor(tier: number, maxHp: number, atk: number): number {
  return Math.round(atk * 6 + maxHp * 1.2 + Math.max(0, Math.min(9, tier)) * 500 + 40);
}

export function fleeChanceFor(args: {
  realmIdx: number;
  gen: number;
  yun: number;
  enemyTier: number;
  danger: number;
  top?: boolean;
  attempts?: number;
}): number {
  const gap = Math.max(-3, Math.min(3, args.realmIdx - args.enemyTier));
  const chance =
    0.62 +
    gap * 0.09 +
    Math.max(0, Math.min(100, args.gen)) / 500 +
    Math.max(0, Math.min(100, args.yun)) / 600 -
    Math.max(0, Math.min(10, args.danger)) * 0.02 -
    (args.top ? 0.12 : 0) +
    Math.min(4, Math.max(0, args.attempts ?? 0)) * 0.06;
  return Math.max(0.15, Math.min(0.92, chance));
}
