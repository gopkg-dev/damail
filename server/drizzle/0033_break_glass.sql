ALTER TABLE "users" ADD COLUMN "break_glass" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_break_glass_admin_check" CHECK (NOT "break_glass" OR "role" = 'admin');
