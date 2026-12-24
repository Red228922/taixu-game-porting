CREATE TABLE duels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'duel',
  challenger_id TEXT NOT NULL,
  accepter_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'invited',
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  ready_deadline INTEGER NOT NULL DEFAULT 0,
  challenger_ready INTEGER NOT NULL DEFAULT 0,
  accepter_ready INTEGER NOT NULL DEFAULT 0,
  round INTEGER NOT NULL DEFAULT 0,
  round_deadline INTEGER NOT NULL DEFAULT 0,
  state_json TEXT,
  move_a_json TEXT,
  move_b_json TEXT,
  winner_id TEXT NOT NULL DEFAULT '',
  result_text TEXT NOT NULL DEFAULT '',
  rewarded INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER NOT NULL DEFAULT 0,
  last_seen_a INTEGER NOT NULL DEFAULT 0,
  last_seen_b INTEGER NOT NULL DEFAULT 0,
  timeouts_a INTEGER NOT NULL DEFAULT 0,
  timeouts_b INTEGER NOT NULL DEFAULT 0,
  signal_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX duels_challenger_idx ON duels (challenger_id, status);
--> statement-breakpoint
CREATE INDEX duels_accepter_idx ON duels (accepter_id, status);
--> statement-breakpoint
ALTER TABLE sect_offers ADD COLUMN declined_sect_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE familiarity ADD COLUMN reveal_root_physique INTEGER NOT NULL DEFAULT 0;
