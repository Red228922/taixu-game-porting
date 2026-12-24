ALTER TABLE players ADD COLUMN handle text NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE UNIQUE INDEX players_handle_unique ON players (handle) WHERE handle <> '';
--> statement-breakpoint
ALTER TABLE exploration_sessions ADD COLUMN aptitude_roll_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE aptitude_opportunities (
  id text PRIMARY KEY,
  player_id text NOT NULL,
  session_id text NOT NULL,
  kind text NOT NULL DEFAULT '',
  location_id text NOT NULL DEFAULT '',
  life integer NOT NULL DEFAULT 0,
  depth integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'issued',
  created_at integer NOT NULL DEFAULT 0,
  expires_at integer NOT NULL DEFAULT 0,
  consumed_at integer NOT NULL DEFAULT 0
);
