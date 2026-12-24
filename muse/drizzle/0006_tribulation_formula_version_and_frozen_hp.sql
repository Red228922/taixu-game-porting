ALTER TABLE breakthrough_sessions ADD COLUMN formula_version INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE breakthrough_sessions ADD COLUMN hp_at_start INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE breakthrough_sessions ADD COLUMN max_hp_at_start INTEGER NOT NULL DEFAULT 0;
