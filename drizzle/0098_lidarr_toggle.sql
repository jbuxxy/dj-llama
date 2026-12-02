ALTER TABLE "settings" ADD COLUMN "lidarr_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
UPDATE "settings" SET "lidarr_enabled" = NOT "downloader_enabled";
