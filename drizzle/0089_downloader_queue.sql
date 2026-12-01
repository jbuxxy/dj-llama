CREATE TABLE "downloads" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"request_id" integer,
	"playlist_id" integer,
	"artist_name" text NOT NULL,
	"title" text NOT NULL,
	"album_title" text,
	"wanted_track_title" text,
	"isrc" text,
	"upc" text,
	"duration_ms" integer,
	"release_date" text,
	"catalog" jsonb,
	"source" text,
	"candidate" jsonb,
	"quality_tier" text,
	"progress" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"error" text,
	"files" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "library_tracks" (
	"id" serial PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"artist_name" text NOT NULL,
	"album_artist" text,
	"album_title" text,
	"title" text NOT NULL,
	"match_key" text NOT NULL,
	"track_number" integer,
	"disc_number" integer,
	"duration_ms" integer,
	"isrc" text,
	"codec" text,
	"bitrate_kbps" integer,
	"bit_depth" integer,
	"quality_tier" text,
	"source" text,
	"download_id" integer,
	"file_mtime" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "track_title" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "isrc" text;--> statement-breakpoint
ALTER TABLE "downloads" ADD CONSTRAINT "downloads_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "downloads" ADD CONSTRAINT "downloads_playlist_id_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."playlists"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD CONSTRAINT "library_tracks_download_id_downloads_id_fk" FOREIGN KEY ("download_id") REFERENCES "public"."downloads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "downloads_status_next_idx" ON "downloads" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "downloads_isrc_idx" ON "downloads" USING btree ("isrc");--> statement-breakpoint
CREATE INDEX "downloads_upc_idx" ON "downloads" USING btree ("upc");--> statement-breakpoint
CREATE INDEX "downloads_request_idx" ON "downloads" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "library_tracks_path_idx" ON "library_tracks" USING btree ("path");--> statement-breakpoint
CREATE INDEX "library_tracks_isrc_idx" ON "library_tracks" USING btree ("isrc");--> statement-breakpoint
CREATE INDEX "library_tracks_match_key_idx" ON "library_tracks" USING btree ("match_key");