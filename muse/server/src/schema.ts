import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per player identity (owner / peer museId / guest share).
// The character save lives in state_json (versioned); jade and free rolls
// are server-counted columns so a refresh or stale client cannot reset them.
// Every life gets 3 free fate rolls (initial roll + rerolls combined);
// freeRollsForLife records which upcoming life number the remaining
// freeRolls allowance belongs to, so each reincarnation / new life is
// granted exactly once and refresh/reset cannot refill it.
export const players = sqliteTable("players", {
  id: text("id").primaryKey(),
  // Opaque per-Space handle shown to other players (rankings, duel
  // payloads) and resolved back to `id` only on the server, so raw
  // owner:/peer: platform ids never leave the server. '' until the
  // server assigns one (lazily, for rows predating the column).
  handle: text("handle").notNull().default(""),
  displayName: text("display_name").notNull().default(""),
  stateJson: text("state_json"),
  // 圖鑑 collection (events encountered / arts learned / gear and
  // items owned) as a CodexRecord JSON document. Lives outside the
  // per-life save so reincarnation, soul-scatter, direct new lives
  // and save resets never erase what the player has encountered;
  // mirrored into the save document for the client to read/record.
  codexJson: text("codex_json").notNull().default("{}"),
  pendingFateJson: text("pending_fate_json"),
  freeRolls: integer("free_rolls").notNull().default(3),
  freeRollsForLife: integer("free_rolls_for_life").notNull().default(0),
  jade: integer("jade").notNull().default(30),
  lives: integer("lives").notNull().default(0),
  realmScore: integer("realm_score").notNull().default(0),
  realmLabel: text("realm_label").notNull().default(""),
  sectName: text("sect_name").notNull().default(""),
  rootGrade: text("root_grade").notNull().default(""),
  physiqueName: text("physique_name").notNull().default(""),
  power: integer("power").notNull().default(0),
  lastSeenAt: integer("last_seen_at").notNull().default(0),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Directed familiarity: how much `fromId` has interacted with `toId`.
// The server only reveals extra leaderboard fields past thresholds.
export const familiarity = sqliteTable(
  "familiarity",
  {
    fromId: text("from_id").notNull(),
    toId: text("to_id").notNull(),
    count: integer("count").notNull().default(0),
    lastAt: integer("last_at").notNull().default(0),
    // Set when fromId wins a 切磋 against toId (always) or a 五子棋
    // game (server-rolled chance): unlocks seeing toId's 靈根/體質.
    revealRootPhysique: integer("reveal_root_physique").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.fromId, t.toId] })],
);

// Challenge mailbox for 切磋 / 博弈 / 下棋: challenger picks a move, the
// target answers later; the server resolves. 博弈 wagers are escrowed here.
export const challenges = sqliteTable("challenges", {
  id: text("id").primaryKey(),
  fromId: text("from_id").notNull(),
  toId: text("to_id").notNull(),
  type: text("type").notNull(),
  status: text("status").notNull().default("pending"),
  fromChoice: text("from_choice").notNull().default(""),
  wager: integer("wager").notNull().default(0),
  resultJson: text("result_json"),
  createdAt: integer("created_at").notNull().default(0),
  resolvedAt: integer("resolved_at").notNull().default(0),
});

// Async 問道 / 討教 messages with a claimable reward for the recipient.
export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  fromId: text("from_id").notNull(),
  toId: text("to_id").notNull(),
  type: text("type").notNull(),
  text: text("text").notNull().default(""),
  rewardJson: text("reward_json").notNull().default("{}"),
  claimed: integer("claimed").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
});

// Jade ledger: every server-side jade change (reroll cost, death
// settlement, birth grant, 博弈 escrow/payout/refund) is recorded with the
// resulting balance, so balances are auditable and grant cooldowns can be
// enforced from server records rather than client claims.
export const jadeLedger = sqliteTable("jade_ledger", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  delta: integer("delta").notNull().default(0),
  balance: integer("balance").notNull().default(0),
  reason: text("reason").notNull().default(""),
  opId: text("op_id").notNull().default(""),
  createdAt: integer("created_at").notNull().default(0),
});

// Sect admission offers: joining a sect requires a server-rolled
// opportunity （收徒大典 / 長老看重 / 散修聯盟保底）, never just stones.
export const sectOffers = sqliteTable("sect_offers", {
  playerId: text("player_id").primaryKey(),
  sectId: text("sect_id").notNull().default(""),
  kind: text("kind").notNull().default(""),
  expiresAt: integer("expires_at").notNull().default(0),
  lastSeekAt: integer("last_seek_at").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
  declinedAt: integer("declined_at").notNull().default(0),
  missCount: integer("miss_count").notNull().default(0),
  // Which sect was last declined: the 30-minute decline cooldown is
  // shared across sects, but the 散修聯盟 guarantee is only blocked
  // when the alliance itself was the one declined.
  declinedSectId: text("declined_sect_id").notNull().default(""),
});

// Idempotency ledger: every mutating op carries a client-generated op id;
// replays return the recorded result instead of applying twice.
export const ops = sqliteTable("ops", {
  opId: text("op_id").primaryKey(),
  playerId: text("player_id").notNull(),
  resultJson: text("result_json").notNull().default("{}"),
  createdAt: integer("created_at").notNull().default(0),
});

// Server-issued tribulation （渡劫護體小遊戲） sessions: the schedule, base
// chance and secret roll are fixed when the session is created; the
// client only reports shield-press offsets and the server settles.
// formulaVersion locks the shared tribulation formula version and
// hpAtStart/maxHpAtStart freeze the HP base the live bar displays, so
// a mid-tribulation deploy or idle regen cannot change the rules or
// the HP settlement lands on. Sessions created before these columns
// default to formula v1 (the numbers they started under) and 0 HP
// (settlement falls back to the stored state).
export const breakthroughSessions = sqliteTable("breakthrough_sessions", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  status: text("status").notNull().default("pending"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
  baseChance: integer("base_chance").notNull().default(0),
  crossRealm: integer("cross_realm").notNull().default(0),
  fromProgress: integer("from_progress").notNull().default(0),
  req: integer("req").notNull().default(0),
  scheduleJson: text("schedule_json").notNull().default("[]"),
  roll: real("roll").notNull().default(0),
  resultJson: text("result_json"),
  formulaVersion: integer("formula_version").notNull().default(1),
  hpAtStart: integer("hp_at_start").notNull().default(0),
  maxHpAtStart: integer("max_hp_at_start").notNull().default(0),
  // Server-observed shield presses: beginTribulation stamps startedAt
  // on the server clock and each reportShieldPress appends its server
  // arrival offset to pressesJson. Settlement scores only these
  // server-witnessed presses (minus a bounded latency allowance
  // measured at begin), never a client-submitted press log, so a
  // fabricated perfect log against the known schedule gains nothing.
  startedAt: integer("started_at").notNull().default(0),
  pressesJson: text("presses_json").notNull().default("[]"),
  latencyMs: integer("latency_ms").notNull().default(0),
});

// Rotating market listings: one deterministic batch per 15-minute server
// bucket and region, shared by every player; stock is global so a
// limited good can genuinely sell out.
export const marketListings = sqliteTable("market_listings", {
  id: text("id").primaryKey(),
  bucket: integer("bucket").notNull().default(0),
  region: text("region").notNull().default(""),
  kind: text("kind").notNull().default(""),
  refId: text("ref_id").notNull().default(""),
  name: text("name").notNull().default(""),
  desc: text("desc").notNull().default(""),
  price: integer("price").notNull().default(0),
  stock: integer("stock").notNull().default(0),
  initialStock: integer("initial_stock").notNull().default(0),
  payloadJson: text("payload_json").notNull().default("{}"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
});

// Market wishlist: specific goods the player has seen listed, plus
// category wishes. Unlisted goods are never named in the market UI.
export const marketWishlist = sqliteTable(
  "market_wishlist",
  {
    playerId: text("player_id").notNull(),
    wishKey: text("wish_key").notNull(),
    createdAt: integer("created_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.wishKey] })],
);

// Limited-time event claims （歲末平安夜）: the server records each claim
// so an event pays out at most once per life and at most 3 per
// Asia/Taipei day, regardless of what the client save claims.
export const limitedEventClaims = sqliteTable(
  "limited_event_claims",
  {
    playerId: text("player_id").notNull(),
    life: integer("life").notNull().default(0),
    eventId: text("event_id").notNull(),
    day: text("day").notNull().default(""),
    presentedAt: integer("presented_at").notNull().default(0),
    claimedAt: integer("claimed_at").notNull().default(0),
    createdAt: integer("created_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.life, t.eventId] })],
);

// Reincarnation state machine, one row per player: soul integrity,
// cycle （一輪人生） lives, best life of the cycle, legacy accumulation
// and the death settlement record. Server-owned; a client save can
// never reset the soul, replay a death, or forge legacy bonuses.
export const playerReincarnation = sqliteTable("player_reincarnation", {
  playerId: text("player_id").primaryKey(),
  playerName: text("player_name").notNull().default(""),
  cycle: integer("cycle").notNull().default(1),
  cycleLives: integer("cycle_lives").notNull().default(0),
  soulIntegrity: integer("soul_integrity").notNull().default(100),
  bestName: text("best_name").notNull().default(""),
  bestRealmLabel: text("best_realm_label").notNull().default(""),
  bestRealmScore: integer("best_realm_score").notNull().default(0),
  bestLife: integer("best_life").notNull().default(0),
  legacyPoints: integer("legacy_points").notNull().default(0),
  legacyJson: text("legacy_json").notNull().default("{}"),
  deathId: text("death_id").notNull().default(""),
  deathStatus: text("death_status").notNull().default("alive"),
  deathReward: integer("death_reward").notNull().default(0),
  deathOutcome: text("death_outcome").notNull().default(""),
  updatedAt: integer("updated_at").notNull().default(0),
});

// 英靈榜： when a soul scatters （魂飛魄散）, the best life of that cycle
// is recorded here. Only character name, player name and realm are
// ever exposed; no save data leaks through the board.
export const heroSpirits = sqliteTable("hero_spirits", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  characterName: text("character_name").notNull().default(""),
  playerName: text("player_name").notNull().default(""),
  realmLabel: text("realm_label").notNull().default(""),
  realmScore: integer("realm_score").notNull().default(0),
  cycle: integer("cycle").notNull().default(1),
  createdAt: integer("created_at").notNull().default(0),
});

// Player-vs-player 切磋 duels: invite -> both-ready handshake -> lockstep
// rounds. Fighter snapshots, moves and the battle log live in state_json /
// move_*_json; the server validates every move and settles each round, so
// clients only ever send operations, never results. signal_json carries
// the optional WebRTC handshake (offer/answer); when direct connection
// fails the duel simply continues on server sync.
export const duels = sqliteTable("duels", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull().default("duel"),
  challengerId: text("challenger_id").notNull(),
  accepterId: text("accepter_id").notNull(),
  status: text("status").notNull().default("invited"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
  readyDeadline: integer("ready_deadline").notNull().default(0),
  challengerReady: integer("challenger_ready").notNull().default(0),
  accepterReady: integer("accepter_ready").notNull().default(0),
  round: integer("round").notNull().default(0),
  roundDeadline: integer("round_deadline").notNull().default(0),
  stateJson: text("state_json"),
  moveAJson: text("move_a_json"),
  moveBJson: text("move_b_json"),
  winnerId: text("winner_id").notNull().default(""),
  resultText: text("result_text").notNull().default(""),
  rewarded: integer("rewarded").notNull().default(0),
  finishedAt: integer("finished_at").notNull().default(0),
  lastSeenA: integer("last_seen_a").notNull().default(0),
  lastSeenB: integer("last_seen_b").notNull().default(0),
  timeoutsA: integer("timeouts_a").notNull().default(0),
  timeoutsB: integer("timeouts_b").notNull().default(0),
  signalJson: text("signal_json").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Server-issued exploration / battle sessions. Exploration gameplay
// runs on the client, but rewards that need proof of place and depth
// （改資質機緣） and full-value battle death must present a session the
// server issued: location and life are fixed at issuance, depth is
// bounded by server elapsed time since issuance, each aptitude kind
// can be claimed once per session, and a battle session (issued only
// inside an active exploration session, enemy tier validated against
// the location / top-enemy roster) is single-use — resolving a lethal
// defeat consumes it, and without one the death is voluntary 兵解.
export const explorationSessions = sqliteTable("exploration_sessions", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  life: integer("life").notNull().default(0),
  locationId: text("location_id").notNull().default(""),
  kind: text("kind").notNull().default("explore"),
  enemyName: text("enemy_name").notNull().default(""),
  enemyTier: integer("enemy_tier").notNull().default(0),
  top: integer("top").notNull().default(0),
  hpAtStart: integer("hp_at_start").notNull().default(0),
  maxHpAtStart: integer("max_hp_at_start").notNull().default(0),
  claimedJson: text("claimed_json").notNull().default("[]"),
  status: text("status").notNull().default("active"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
  consumedAt: integer("consumed_at").notNull().default(0),
  // Last server aptitude-opportunity roll for this session: rolls are
  // rate-limited server-side so a direct caller cannot farm the
  // rarity roll faster than honest exploration presents it.
  aptitudeRollAt: integer("aptitude_roll_at").notNull().default(0),
  // Same rate-limit slot for 機緣秘籍 rolls (rollFateManual).
  fateRollAt: integer("fate_roll_at").notNull().default(0),
});

// Server-issued 改資質機緣 opportunities: the server rolls encounter
// rarity itself during exploration and issues a single-use, expiring
// token bound to player/kind/location/life/session/depth.
// attemptAptitudeEvent settles only against a presented token, so a
// caller-chosen kind can no longer guarantee a rare attempt.
export const aptitudeOpportunities = sqliteTable("aptitude_opportunities", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  sessionId: text("session_id").notNull(),
  kind: text("kind").notNull().default(""),
  locationId: text("location_id").notNull().default(""),
  life: integer("life").notNull().default(0),
  depth: integer("depth").notNull().default(0),
  status: text("status").notNull().default("issued"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
  consumedAt: integer("consumed_at").notNull().default(0),
});

// Server-issued 機緣秘籍 opportunities: rolled during exploration
// (rate-limited per session via exploration_sessions.fate_roll_at),
// single-use and expiring, bound to player/session/location/life/
// depth. attemptFateManual settles comprehension against the token
// and writes the learned art into the stored save itself, so a
// client save can never claim a fate manual (validate strips them).
export const fateManualOpportunities = sqliteTable("fate_manual_opportunities", {
  id: text("id").primaryKey(),
  playerId: text("player_id").notNull(),
  sessionId: text("session_id").notNull(),
  locationId: text("location_id").notNull().default(""),
  life: integer("life").notNull().default(0),
  depth: integer("depth").notNull().default(0),
  status: text("status").notNull().default("issued"),
  createdAt: integer("created_at").notNull().default(0),
  expiresAt: integer("expires_at").notNull().default(0),
  consumedAt: integer("consumed_at").notNull().default(0),
});

// Sect task hall claims: one row per player per rotating task key.
// Hunt tasks are first accepted (kill baseline locked here), then
// claimed; every other kind is claimed in one step. The primary
// key makes double-claiming impossible regardless of client state.
export const sectTaskClaims = sqliteTable(
  "sect_task_claims",
  {
    playerId: text("player_id").notNull(),
    taskKey: text("task_key").notNull(),
    status: text("status").notNull().default("accepted"),
    baselineKills: integer("baseline_kills").notNull().default(0),
    life: integer("life").notNull().default(0),
    createdAt: integer("created_at").notNull().default(0),
    claimedAt: integer("claimed_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.taskKey] })],
);

// Disciple affinity （弟子堂好感/熟識）: server-recorded per life, so
// rotation cannot wash established relationships away (the closest
// disciples are pinned into every rotation) and interaction
// cooldowns cannot be reset by a client save. Rows from a previous
// life are ignored — reincarnation starts relationships fresh,
// while leaving and rejoining a sect within a life keeps them.
export const discipleAffinity = sqliteTable(
  "disciple_affinity",
  {
    playerId: text("player_id").notNull(),
    sectId: text("sect_id").notNull(),
    name: text("name").notNull(),
    life: integer("life").notNull().default(0),
    points: integer("points").notNull().default(0),
    talks: integer("talks").notNull().default(0),
    lastAt: integer("last_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.sectId, t.name] })],
);
