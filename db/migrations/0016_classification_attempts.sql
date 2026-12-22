ALTER TABLE "emails" ADD COLUMN "classification_attempted_at" timestamp;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "classification_outcome" text;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "classification_reason" text;