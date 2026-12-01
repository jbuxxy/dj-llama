ALTER TABLE "settings" ADD COLUMN "downloader_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "deezer_arl" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "slskd_url" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "slskd_api_key" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "slskd_downloads_path" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "youtube_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "downloader_source_order" text[] DEFAULT ARRAY['deezer','soulseek','youtube']::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "quality_minimum" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "quality_preferred" text DEFAULT 'high' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "quality_maximum" text DEFAULT 'lossless' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "music_root_path" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "plex_music_root_path" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "downloader_work_path" text;