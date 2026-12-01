ALTER TABLE "downloads" ADD COLUMN "blocklist" jsonb;--> statement-breakpoint
ALTER TABLE "downloads" ADD COLUMN "parent_id" integer;--> statement-breakpoint
ALTER TABLE "downloads" ADD CONSTRAINT "downloads_parent_id_downloads_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."downloads"("id") ON DELETE set null ON UPDATE no action;