CREATE TABLE "account_grants" (
	"account_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"granted_by" integer NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_grants_account_id_user_id_pk" PRIMARY KEY("account_id","user_id"),
	CONSTRAINT "grant_not_self" CHECK ("account_grants"."user_id" <> "account_grants"."granted_by"),
	CONSTRAINT "grant_permissions" CHECK ("account_grants"."scopes" @> ARRAY['read'] AND "account_grants"."scopes" <@ ARRAY['read','organize','draft','send']
    AND (NOT "account_grants"."scopes" @> ARRAY['send'] OR "account_grants"."scopes" @> ARRAY['draft']))
);
--> statement-breakpoint
CREATE TABLE "outbound_audit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "outbound_audit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"account_id" integer NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"sender" text NOT NULL,
	"recipients" text[] NOT NULL,
	"subject" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reply_claims" (
	"message_id" bigint PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "team_mailbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "created_by_user_id" integer;--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "delegated_sender_id" integer;--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "reviewed_by" integer;--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "reviewed_revision" integer;--> statement-breakpoint
ALTER TABLE "account_grants" ADD CONSTRAINT "account_grants_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_grants" ADD CONSTRAINT "account_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_grants" ADD CONSTRAINT "account_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_claims" ADD CONSTRAINT "reply_claims_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_claims" ADD CONSTRAINT "reply_claims_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "grants_user" ON "account_grants" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "outbound_audit_sent" ON "outbound_audit" USING btree ("sent_at");--> statement-breakpoint
CREATE INDEX "reply_claims_user" ON "reply_claims" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;