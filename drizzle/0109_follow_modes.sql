-- A followed artist's new release: 'auto' downloads it, 'ask' waits for an
-- admin's OK, 'off' does nothing.
ALTER TABLE "followed_artists" ADD COLUMN "new_releases" text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
UPDATE "followed_artists" SET "new_releases" = 'ask' WHERE "auto_download" = false;--> statement-breakpoint
ALTER TABLE "followed_artists" DROP COLUMN "auto_download";
