CREATE TABLE "duplicate_ignores" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"artist_name" text NOT NULL,
	"paths" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "library_trash" (
	"id" serial PRIMARY KEY NOT NULL,
	"original_path" text NOT NULL,
	"trash_path" text NOT NULL,
	"track" jsonb NOT NULL,
	"master_path" text NOT NULL,
	"size_bytes" bigint,
	"trashed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purge_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "library_trash_purge_idx" ON "library_trash" USING btree ("purge_at");