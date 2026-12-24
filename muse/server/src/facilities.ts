// Sect facilities belong to the sect, not to the disciple.
//
// Established sects (青雲宗/丹霞谷/玄天門/萬獸山/天機閣/散修聯盟） each
// have their own original facilities — a different subset per sect,
// never all of them, and never rolled at random. A disciple does not
// open or buy them with stones: if the sect has a facility, every
// disciple may use it directly, outer or inner — no rank gate on
// facilities (玩家範例's rule). Contents inside a facility keep their
// own gates （藏經閣限定功法需內門/核心、秘境入場費貢獻）, so entering
// early spoils nothing. A facility the sect does not have is simply
// absent and cannot be built by a disciple.
//
// A founded sect is the exception: you are the sect master, the
// facilities do not exist yet, and building them with stones
// (unlockFacility) is your job. It starts with 任務堂+弟子堂 standing.
// Market and palace are not sect facilities and are never locked.

export const FACILITY_IDS = [
  "library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret",
] as const;

export const FACILITY_NAMES: Record<string, string> = {
  library: "藏經閣",
  alchemy: "丹房",
  smithy: "鐵匠鋪",
  garden: "藥園",
  arena: "演武場",
  disciples: "弟子堂",
  tasks: "任務堂",
  secret: "宗門秘境",
};

/** Stone cost for the sect master to BUILD a facility in a founded
 *  sect. Established sects never charge disciples for facilities. */
export const FACILITY_UNLOCK_COST: Record<string, number> = {
  library: 3000,
  alchemy: 2400,
  smithy: 2400,
  garden: 1200,
  arena: 1800,
  disciples: 1200,
  tasks: 1800,
  secret: 4500,
};

/** Each sect's original facilities (mirrors client SECTS pools,
 *  market excluded, secret included where the sect has one).
 *  Deliberately different per sect, none has everything: 青雲宗
 *  has no 丹房/藥園， 丹霞谷 no 鐵匠鋪/演武場， 玄天門 no
 *  演武場/藥園， 萬獸山 no 丹房/藥園， 天機閣 no
 *  鐵匠鋪/藥園/演武場， 散修聯盟 no 秘境 and little else. */
export const SECT_FACILITIES: Record<string, string[]> = {
  qingyun: ["library", "smithy", "arena", "disciples", "tasks", "secret"],
  danxia: ["library", "alchemy", "garden", "disciples", "tasks", "secret"],
  xuantian: ["library", "alchemy", "smithy", "disciples", "tasks", "secret"],
  wanshou: ["library", "smithy", "arena", "disciples", "tasks", "secret"],
  tianji: ["library", "alchemy", "disciples", "tasks", "secret"],
  alliance: ["library", "disciples", "tasks"],
  founded: ["library", "alchemy", "smithy", "garden", "arena", "disciples", "tasks", "secret"],
};

/** Legacy rank tiers, kept for old imports: facilities no longer
 *  gate on disciple rank (see header), so facilityTierFor is 0. */
export const FACILITY_RANK_TIER: Record<string, number> = {
  library: 0,
  garden: 0,
  arena: 0,
  disciples: 0,
  tasks: 0,
  alchemy: 1,
  smithy: 1,
  secret: 2,
};

/** Specialty facility each sect opens to its outer disciples. */
export const SECT_SPECIALTY: Record<string, string> = {
  qingyun: "arena",
  danxia: "alchemy",
  xuantian: "library",
  wanshou: "smithy",
  tianji: "library",
  alliance: "tasks",
};

/** Rank tier from contribution (mirrors sectRankFor thresholds). */
export function rankTierFor(contribution: number): number {
  if (contribution >= 1500) return 2;
  if (contribution >= 500) return 1;
  return 0;
}

/** Facilities have no rank tier any more: original = usable. */
export function facilityTierFor(_sectId: string, _facility: string): number {
  return 0;
}

/** Facilities standing when a player founds their own sect. */
export const FOUNDED_INITIAL_FACILITIES = ["tasks", "disciples"];

/** True when the facility is usable by this character right now.
 *  Established sect: the sect originally has it — that is enough,
 *  outer and inner disciples alike use it directly. Founded sect:
 *  the master built it (sectFacilities list; a legacy null list
 *  keeps everything they already had). */
export function facilityUnlocked(
  state: Record<string, unknown>,
  facility: string,
): boolean {
  const sectId = typeof state.sectId === "string" ? state.sectId : "";
  if (!sectId) return false;
  const pool = SECT_FACILITIES[sectId] ?? [];
  if (!pool.includes(facility)) return false;
  if (sectId === "founded") {
    const list = state.sectFacilities;
    if (!Array.isArray(list)) return true; // legacy founder, grandfathered
    return list.includes(facility);
  }
  return true;
}
