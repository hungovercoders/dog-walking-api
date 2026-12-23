CREATE TABLE `failed_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`envelope` text NOT NULL,
	`failed_at` text NOT NULL,
	`error` text,
	`alerted_at` text,
	`replay_requested_at` text
);
--> statement-breakpoint
ALTER TABLE `outbox` ADD `alerted_at` text;