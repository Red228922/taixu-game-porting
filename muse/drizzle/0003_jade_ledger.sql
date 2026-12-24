CREATE TABLE jade_ledger (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  delta INTEGER NOT NULL DEFAULT 0,
  balance INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  op_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX jade_ledger_player_reason_idx ON jade_ledger (player_id, reason, created_at);
