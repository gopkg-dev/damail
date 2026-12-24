ALTER TABLE "accounts" ADD COLUMN "analysis_model" jsonb;--> statement-breakpoint
ALTER TABLE "message_insights" ADD COLUMN "used_mailbox_model" boolean DEFAULT false NOT NULL;