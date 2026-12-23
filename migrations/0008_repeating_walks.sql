CREATE TABLE `series` (
	`series_id` text PRIMARY KEY NOT NULL,
	`walker_id` text NOT NULL,
	`weekdays` text NOT NULL,
	`start_time` text NOT NULL,
	`time_zone` text NOT NULL,
	`duration_minutes` integer NOT NULL,
	`dog_ids` text NOT NULL,
	`notes` text,
	`start_date` text NOT NULL,
	`end_date` text,
	`ends_at` text,
	`pauses` text NOT NULL,
	`made_through` text NOT NULL,
	`revision` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `series_walker` ON `series` (`walker_id`);--> statement-breakpoint
CREATE INDEX `series_made_through` ON `series` (`made_through`);--> statement-breakpoint
ALTER TABLE `walks` ADD `series_id` text;--> statement-breakpoint
ALTER TABLE `walks` ADD `occurrence_date` text;--> statement-breakpoint
ALTER TABLE `walks` ADD `changed_alone` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `walks_series_day` ON `walks` (`series_id`,`occurrence_date`);