ALTER TABLE "users" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE "sso_revoked_subjects" (
  "provider_id" integer NOT NULL REFERENCES "identity_providers"("id") ON DELETE CASCADE,
  "subject_hash" text NOT NULL,
  PRIMARY KEY ("provider_id", "subject_hash")
);
--> statement-breakpoint
ALTER TABLE "sso_sessions" DROP COLUMN "id_token_enc";
--> statement-breakpoint
CREATE INDEX "scim_tokens_prefix" ON "scim_tokens" ("prefix");
