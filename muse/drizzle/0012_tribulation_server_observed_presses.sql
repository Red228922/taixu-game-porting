ALTER TABLE breakthrough_sessions ADD COLUMN started_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE breakthrough_sessions ADD COLUMN presses_json text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE breakthrough_sessions ADD COLUMN latency_ms integer NOT NULL DEFAULT 0;
