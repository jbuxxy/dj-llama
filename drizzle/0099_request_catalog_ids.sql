ALTER TABLE "requests" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "catalog_artist_id" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "catalog_album_id" text;