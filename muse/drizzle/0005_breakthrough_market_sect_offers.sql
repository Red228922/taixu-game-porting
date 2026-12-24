CREATE TABLE breakthrough_sessions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  base_chance INTEGER NOT NULL DEFAULT 0,
  cross_realm INTEGER NOT NULL DEFAULT 0,
  from_progress INTEGER NOT NULL DEFAULT 0,
  req INTEGER NOT NULL DEFAULT 0,
  schedule_json TEXT NOT NULL DEFAULT '[]',
  roll REAL NOT NULL DEFAULT 0,
  result_json TEXT
);
--> statement-breakpoint
CREATE INDEX breakthrough_sessions_player_idx ON breakthrough_sessions (player_id, status, created_at);
--> statement-breakpoint
CREATE TABLE market_listings (
  id TEXT PRIMARY KEY,
  bucket INTEGER NOT NULL DEFAULT 0,
  region TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  ref_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  desc TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT 0,
  initial_stock INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX market_listings_bucket_idx ON market_listings (bucket, region);
--> statement-breakpoint
CREATE TABLE market_wishlist (
  player_id TEXT NOT NULL,
  wish_key TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, wish_key)
);
--> statement-breakpoint
ALTER TABLE sect_offers ADD COLUMN declined_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sect_offers ADD COLUMN miss_count INTEGER NOT NULL DEFAULT 0;
