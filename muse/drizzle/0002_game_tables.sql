DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE players (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  state_json TEXT,
  pending_fate_json TEXT,
  free_rolls INTEGER NOT NULL DEFAULT 3,
  jade INTEGER NOT NULL DEFAULT 30,
  lives INTEGER NOT NULL DEFAULT 0,
  realm_score INTEGER NOT NULL DEFAULT 0,
  realm_label TEXT NOT NULL DEFAULT '',
  sect_name TEXT NOT NULL DEFAULT '',
  root_grade TEXT NOT NULL DEFAULT '',
  physique_name TEXT NOT NULL DEFAULT '',
  power INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE familiarity (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (from_id, to_id)
);
--> statement-breakpoint
CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  from_choice TEXT NOT NULL DEFAULT '',
  wager INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  reward_json TEXT NOT NULL DEFAULT '{}',
  claimed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE ops (
  op_id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0
);
