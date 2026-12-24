// Shared aging formula — one source for client tick and server checks.
//
// Rates (player-specified): in the game 1 year per 30 seconds; away
// from the game page 1 year per 1 minute. `ageSec` in the save
// document is progress toward the next year measured in
// online-equivalent seconds (0..29.x): online time adds 1 per second,
// offline time adds 1/2 per
// second, so switching between the two never double-counts or drops
// the partial year. The server settles offline aging from its own
// lastSeenAt timestamp on return (getMe) and bounds client-claimed
// online aging by real elapsed server time in save validation, so
// changing the phone clock cannot age (or un-age) a character.
// Pure module (no imports): the client imports it directly, like
// ./tribulation.

export const ONLINE_SEC_PER_YEAR = 30;
export const OFFLINE_SEC_PER_YEAR = 60;
/** ageSec unit: online-equivalent seconds of progress per year. */
export const AGE_PROGRESS_PER_YEAR = ONLINE_SEC_PER_YEAR;
/** Offline progress credited per offline second. */
export const OFFLINE_PROGRESS_PER_SEC =
  AGE_PROGRESS_PER_YEAR / OFFLINE_SEC_PER_YEAR; // 0.5

/**
 * Legacy saves counted ageSec on a 240-second year (1 year / 4 min
 * online). Convert that progress onto the current 30-second scale so
 * the partial year is preserved proportionally, not rounded up to a
 * year. Saves already on the intermediate 60-second scale (ageV2)
 * convert by halving in validate.ts (ageV3 stamp).
 */
export function legacyAgeSecToProgress(ageSec: number): number {
  const v = Number.isFinite(ageSec) ? ageSec : 0;
  return Math.max(0, Math.min(239, v)) / 8;
}

export interface AgeAdvance {
  age: number;
  ageSec: number;
  yearsGained: number;
}

/** Advance age by `progressSec` online-equivalent seconds of progress. */
export function advanceAge(
  age: number,
  ageSec: number,
  progressSec: number,
  lifespan: number,
): AgeAdvance {
  const progress = Math.max(0, ageSec) + Math.max(0, progressSec);
  const years = Math.floor(progress / AGE_PROGRESS_PER_YEAR);
  const nextAge = Math.min(lifespan, age + years);
  return {
    age: nextAge,
    // At the lifespan cap the remaining progress is moot.
    ageSec: nextAge >= lifespan ? 0 : progress - years * AGE_PROGRESS_PER_YEAR,
    yearsGained: Math.max(0, nextAge - age),
  };
}

/**
 * Upper bound (years) a client save may claim for `elapsedSec` of real
 * server time since the previous save. Frequent saves are the online
 * heartbeat (1 year/30s); a long gap means the page was away, so past
 * the first three minutes only the offline rate (1 year/1 min) is
 * credited. Continuous at the boundary: 180s -> 6 years either way.
 * Server time only — the phone clock never enters this bound.
 */
export function ageAllowanceYears(elapsedSec: number): number {
  const e = Math.max(0, elapsedSec);
  if (e <= 180) return e / ONLINE_SEC_PER_YEAR;
  return 180 / ONLINE_SEC_PER_YEAR + (e - 180) / OFFLINE_SEC_PER_YEAR;
}

/**
 * Offline lifespan guard: time away (page closed, hidden, or on the
 * menu) never ages a character to death. Offline aging stops with
 * this many years of lifespan left, so the player returns to a
 * 壽元將盡 warning with time to break through or take a longevity
 * pill instead of finding a corpse. Online (in-game, visible) aging
 * has no such guard — lifespan death still lands while playing.
 */
export const OFFLINE_LIFESPAN_RESERVE_YEARS = 5;

/** Highest age offline aging may reach for the given lifespan. */
export function offlineAgeCap(lifespan: number): number {
  return Math.max(0, lifespan - OFFLINE_LIFESPAN_RESERVE_YEARS);
}
