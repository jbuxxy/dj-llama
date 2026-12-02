-- Lidarr-local image paths ("/config/MediaCover/...") only ever loaded inside
-- Lidarr. Clearing them lets the missing-image backfill find real photos.
UPDATE "artists" SET "image_url" = NULL, "image_failed_at" = NULL WHERE "image_url" NOT LIKE 'http%';--> statement-breakpoint
UPDATE "artists" SET "logo_url" = NULL WHERE "logo_url" NOT LIKE 'http%';
