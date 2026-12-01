CREATE TABLE "followed_artists" (
	"id" serial PRIMARY KEY NOT NULL,
	"artist_mbid" uuid NOT NULL,
	"artist_name" text NOT NULL,
	"user_id" integer,
	"followed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_checked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "downloads" ADD COLUMN "requested_by_user_id" integer;--> statement-breakpoint
ALTER TABLE "downloads" ADD COLUMN "replaces_path" text;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "artist_mbid" uuid;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "album_artist_mbid" uuid;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "release_group_mbid" uuid;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "release_year" integer;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "suspect_transcode" boolean;--> statement-breakpoint
ALTER TABLE "library_tracks" ADD COLUMN "upgrade_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "prowlarr_url" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "prowlarr_api_key" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "sabnzbd_url" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "sabnzbd_api_key" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "sabnzbd_category" text DEFAULT 'djllama' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "usenet_downloads_path" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "upgrades_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "followed_artists" ADD CONSTRAINT "followed_artists_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "followed_artists_artist_idx" ON "followed_artists" USING btree ("artist_mbid");--> statement-breakpoint
ALTER TABLE "downloads" ADD CONSTRAINT "downloads_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_tracks_release_group_idx" ON "library_tracks" USING btree ("release_group_mbid");