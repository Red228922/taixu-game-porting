CREATE TABLE player_reincarnation (
  player_id TEXT PRIMARY KEY,
  player_name TEXT NOT NULL DEFAULT '',
  cycle INTEGER NOT NULL DEFAULT 1,
  cycle_lives INTEGER NOT NULL DEFAULT 0,
  soul_integrity INTEGER NOT NULL DEFAULT 100,
  best_name TEXT NOT NULL DEFAULT '',
  best_realm_label TEXT NOT NULL DEFAULT '',
  best_realm_score INTEGER NOT NULL DEFAULT 0,
  best_life INTEGER NOT NULL DEFAULT 0,
  legacy_points INTEGER NOT NULL DEFAULT 0,
  legacy_json TEXT NOT NULL DEFAULT '{}',
  death_id TEXT NOT NULL DEFAULT '',
  death_status TEXT NOT NULL DEFAULT 'alive',
  death_reward INTEGER NOT NULL DEFAULT 0,
  death_outcome TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE hero_spirits (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  character_name TEXT NOT NULL DEFAULT '',
  player_name TEXT NOT NULL DEFAULT '',
  realm_label TEXT NOT NULL DEFAULT '',
  realm_score INTEGER NOT NULL DEFAULT 0,
  cycle INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT 0
);
