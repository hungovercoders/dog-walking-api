CREATE TABLE `walk_rescheduled_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`event_type` text NOT NULL,
	`event_source` text NOT NULL,
	`event_time` text NOT NULL,
	`walk_id` text NOT NULL,
	`walker_id` text NOT NULL,
	`scheduled_at` text NOT NULL,
	`previous_scheduled_at` text NOT NULL,
	`duration_minutes` integer NOT NULL,
	`dog_ids` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `walks` ADD `completion_notes` text;