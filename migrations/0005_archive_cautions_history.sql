ALTER TABLE `clients` ADD `vet_name` text;--> statement-breakpoint
ALTER TABLE `clients` ADD `vet_phone` text;--> statement-breakpoint
ALTER TABLE `clients` ADD `emergency_contact_name` text;--> statement-breakpoint
ALTER TABLE `clients` ADD `emergency_contact_phone` text;--> statement-breakpoint
ALTER TABLE `clients` ADD `archived_at` text;--> statement-breakpoint
ALTER TABLE `dogs` ADD `cautions` text;--> statement-breakpoint
ALTER TABLE `dogs` ADD `archived_at` text;--> statement-breakpoint
ALTER TABLE `walks` ADD `client_ids` text;--> statement-breakpoint
-- The clients of the walks already booked, from the dogs still on record.
UPDATE `walks` SET `client_ids` = (
	SELECT json_group_array(DISTINCT `dogs`.`client_id`) FROM `dogs`
	WHERE `dogs`.`dog_id` IN (SELECT `value` FROM json_each(`walks`.`dog_ids`))
);
