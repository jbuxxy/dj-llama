CREATE TABLE "unmonitored_songs" (
	"id" serial PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"artist_name" text NOT NULL,
	"album_artist" text,
	"album_title" text,
	"title" text NOT NULL,
	"match_key" text NOT NULL,
	"isrc" text,
	"duration_ms" integer,
	"track_number" integer,
	"disc_number" integer,
	"release_year" integer,
	"release_type" text,
	"release_group_mbid" uuid,
	"album_artist_mbid" uuid,
	"reason" text NOT NULL,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "missing_since" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "unmonitored_songs_path_idx" ON "unmonitored_songs" USING btree ("path");--> statement-breakpoint
CREATE INDEX "unmonitored_songs_match_key_idx" ON "unmonitored_songs" USING btree ("match_key");--> statement-breakpoint
CREATE INDEX "unmonitored_songs_isrc_idx" ON "unmonitored_songs" USING btree ("isrc");