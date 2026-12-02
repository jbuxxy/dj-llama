DROP INDEX "followed_artists_artist_idx";--> statement-breakpoint
ALTER TABLE "followed_artists" ALTER COLUMN "artist_mbid" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "followed_artists" ADD COLUMN "artist_key" text;--> statement-breakpoint
UPDATE "followed_artists" SET "artist_key" = "artist_mbid"::text;--> statement-breakpoint
ALTER TABLE "followed_artists" ALTER COLUMN "artist_key" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "followed_artists_key_idx" ON "followed_artists" USING btree ("artist_key");
