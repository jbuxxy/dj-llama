CREATE TABLE "catalog_cache" (
	"key" text PRIMARY KEY NOT NULL,
	"body" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "catalog_cache_expires_idx" ON "catalog_cache" USING btree ("expires_at");