ALTER TABLE "playlists" ADD COLUMN "source_gone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "playlists" ADD COLUMN "source_retry_at" timestamp with time zone;