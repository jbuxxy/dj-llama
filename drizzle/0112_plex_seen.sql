ALTER TABLE "library_tracks" ADD COLUMN "plex_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "plex_gone_at" timestamp with time zone;