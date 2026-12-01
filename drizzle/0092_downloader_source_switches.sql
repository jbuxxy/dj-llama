ALTER TABLE "settings" ADD COLUMN "downloader_disabled_sources" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
UPDATE "settings" SET "downloader_disabled_sources" = ARRAY['youtube']::text[] WHERE "youtube_enabled" = false;
