ALTER TABLE "followed_artists" ADD COLUMN "auto_download" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "followed_artists" ADD COLUMN "catalog_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recommendations" ADD COLUMN "catalog_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "catalog_checked_at" timestamp with time zone;