-- Lidarr is gone: DJ Llama's built-in downloader is the only download engine.
ALTER TABLE "recommendations" RENAME COLUMN "lidarr_error" TO "dispatch_error";--> statement-breakpoint
ALTER TABLE "recommendations" DROP COLUMN "lidarr_artist_id";--> statement-breakpoint
UPDATE "recommendations" SET "status" = 'added' WHERE "status" = 'added_to_lidarr';--> statement-breakpoint
DROP TABLE "targets" CASCADE;--> statement-breakpoint
ALTER TABLE "settings" ALTER COLUMN "downloader_enabled" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "settings" DROP COLUMN "lidarr_url";--> statement-breakpoint
ALTER TABLE "settings" DROP COLUMN "lidarr_api_key";--> statement-breakpoint
ALTER TABLE "settings" DROP COLUMN "skip_tls_verify";--> statement-breakpoint
ALTER TABLE "settings" DROP COLUMN "lidarr_enabled";--> statement-breakpoint
UPDATE "settings" SET "preferences" = "preferences" - 'lidarrPublicUrl' - 'qualityProfileId' - 'metadataProfileId' - 'rootFolderId' WHERE "preferences" IS NOT NULL;--> statement-breakpoint
UPDATE "users" SET "preferences" = "preferences" - 'lidarrPublicUrl' - 'qualityProfileId' - 'metadataProfileId' - 'rootFolderId' WHERE "preferences" IS NOT NULL;--> statement-breakpoint
DELETE FROM "library_sync_state" WHERE "source" = 'lidarr';
