CREATE TABLE limited_event_claims (
  player_id TEXT NOT NULL,
  life INTEGER NOT NULL DEFAULT 0,
  event_id TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  presented_at INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, life, event_id)
);
