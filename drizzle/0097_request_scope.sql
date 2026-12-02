ALTER TABLE "playlists" ADD COLUMN "missing_downloads_approved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "monitor_option" text;