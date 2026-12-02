ALTER TABLE "recommendations" ADD COLUMN "expired_at" timestamp with time zone;--> statement-breakpoint
UPDATE "recommendations" SET "expired_at" = now() WHERE "status" = 'expired' AND "expired_at" IS NULL;
