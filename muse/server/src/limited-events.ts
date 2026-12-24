// 歲末平安夜限定事件 window (pure module, no imports): the client
// decides what to present and the server decides what may be claimed,
// both from these same constants so they cannot drift.
//
// Open 2026-12-24 18:00 to 2026-12-26 23:59 Asia/Taipei (UTC+8, no
// DST), i.e. 2026-12-24T10:00Z to 2026-12-26T15:59:59Z. After the
// window the events are gone; keepsakes already earned stay in the bag.

export const XMAS_EVENT_IDS = [
  "xmas_knock", "xmas_sleigh", "xmas_apple_tree", "xmas_sect_banquet",
  "xmas_footprints", "xmas_lantern_fair", "xmas_cold_demon", "xmas_demon_gift",
  "xmas_ice_sword", "xmas_gift_exchange", "xmas_auction", "xmas_midnight_bell",
] as const;

export const XMAS_START_MS = Date.UTC(2026, 11, 24, 10, 0, 0);
export const XMAS_END_MS = Date.UTC(2026, 11, 26, 15, 59, 59);
/** 子時鐘聲 only: 2026-12-24 23:00 to 2026-12-25 01:00 Taipei. */
export const XMAS_BELL_START_MS = Date.UTC(2026, 11, 24, 15, 0, 0);
export const XMAS_BELL_END_MS = Date.UTC(2026, 11, 24, 17, 0, 0);
export const XMAS_DAILY_CAP = 3;
/** An event presented before the window closes may still be claimed
 *  (chosen) up to 24h after the end, so it never vanishes unhandled;
 *  presentation itself is server-timestamped inside the window. */
export const XMAS_CLAIM_GRACE_MS = 24 * 3600 * 1000;

export function xmasWindowOpen(now: number): boolean {
  return now >= XMAS_START_MS && now <= XMAS_END_MS;
}

/** Asia/Taipei calendar day (YYYY-MM-DD) for the daily cap. */
export function taipeiDay(now: number): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
