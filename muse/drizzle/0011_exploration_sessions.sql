CREATE TABLE exploration_sessions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  life INTEGER NOT NULL DEFAULT 0,
  location_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'explore',
  enemy_name TEXT NOT NULL DEFAULT '',
  enemy_tier INTEGER NOT NULL DEFAULT 0,
  top INTEGER NOT NULL DEFAULT 0,
  hp_at_start INTEGER NOT NULL DEFAULT 0,
  max_hp_at_start INTEGER NOT NULL DEFAULT 0,
  claimed_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX exploration_sessions_player_idx ON exploration_sessions (player_id, kind, status);
