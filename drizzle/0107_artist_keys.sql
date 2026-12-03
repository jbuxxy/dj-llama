-- Artists get DJ Llama's own key; a MusicBrainz id becomes an optional extra.
-- Existing keys keep their value (older ones were MusicBrainz ids, which are
-- copied into musicbrainz_id; DJ Llama's own ids are UUID version 5).
ALTER TABLE "artists" RENAME COLUMN "mbid" TO "artist_key";--> statement-breakpoint
ALTER TABLE "artists" RENAME CONSTRAINT "artists_mbid_unique" TO "artists_artist_key_unique";--> statement-breakpoint
ALTER TABLE "artists" ADD COLUMN "musicbrainz_id" uuid;--> statement-breakpoint
ALTER TABLE "artists" ADD COLUMN "catalog_artist_id" text;--> statement-breakpoint
ALTER TABLE "artists" ADD COLUMN "catalog_checked_at" timestamp with time zone;--> statement-breakpoint
UPDATE "artists" SET "musicbrainz_id" = "artist_key" WHERE "artist_key"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';--> statement-breakpoint
CREATE INDEX "artists_musicbrainz_id_idx" ON "artists" USING btree ("musicbrainz_id");--> statement-breakpoint
CREATE INDEX "artists_catalog_artist_id_idx" ON "artists" USING btree ("catalog_artist_id");--> statement-breakpoint
ALTER TABLE "artist_genre_aliases" RENAME COLUMN "mbid" TO "artist_key";--> statement-breakpoint
ALTER TABLE "artist_genre_aliases" RENAME CONSTRAINT "artist_genre_aliases_mbid_artists_mbid_fk" TO "artist_genre_aliases_artist_key_artists_artist_key_fk";--> statement-breakpoint
ALTER INDEX "artist_genre_aliases_mbid_idx" RENAME TO "artist_genre_aliases_artist_key_idx";
