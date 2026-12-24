ALTER TABLE exploration_sessions ADD COLUMN fate_roll_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE fate_manual_opportunities (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  location_id TEXT NOT NULL DEFAULT '',
  life INTEGER NOT NULL DEFAULT 0,
  depth INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'issued',
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE sect_task_claims (
  player_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'accepted',
  baseline_kills INTEGER NOT NULL DEFAULT 0,
  life INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, task_key)
);
--> statement-breakpoint
CREATE TABLE disciple_affinity (
  player_id TEXT NOT NULL,
  sect_id TEXT NOT NULL,
  name TEXT NOT NULL,
  life INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  talks INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, sect_id, name)
);
