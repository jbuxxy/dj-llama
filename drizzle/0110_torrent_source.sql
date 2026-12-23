ALTER TABLE "settings" ADD COLUMN "qbittorrent_url" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "qbittorrent_username" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "qbittorrent_password" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "qbittorrent_category" text DEFAULT 'djllama' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ALTER COLUMN "downloader_source_order" SET DEFAULT ARRAY['deezer','soulseek','usenet','torrent','youtube']::text[];
