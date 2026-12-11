-- The managed service's waitlist (ee/server/src/waitlist): when an account was
-- let past it. Null holds nobody by itself: the managed build asks its flag
-- for an account with none, and sets this once the account is let in, after
-- which it is never held again. Every account made before this migration was
-- already using the service, so it is let in now. Unused on a self-hosted
-- install.
ALTER TABLE "users" ADD COLUMN "admitted_at" timestamp with time zone;--> statement-breakpoint
UPDATE "users" SET "admitted_at" = now() WHERE "admitted_at" IS NULL;
