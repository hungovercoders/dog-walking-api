CREATE TABLE `closed_accounts` (
	`walker_id` text PRIMARY KEY NOT NULL,
	`closed_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `walk_reopened_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`event_type` text NOT NULL,
	`event_source` text NOT NULL,
	`event_time` text NOT NULL,
	`walk_id` text NOT NULL,
	`walker_id` text NOT NULL,
	`scheduled_at` text NOT NULL,
	`reopened_at` text NOT NULL,
	`reversed_event_id` text NOT NULL,
	`reversed_status` text NOT NULL
);
