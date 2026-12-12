-- 由启动迁移器在单个事务中执行；不修改 messages 等大表。
CREATE TABLE "user_settings" (
	"user_id" integer NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_settings_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "contact_aliases" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "ignored_senders" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "label_suggestions" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
UPDATE "accounts" SET user_id = (SELECT min(id) FROM users);
UPDATE "rules" SET user_id = (SELECT min(id) FROM users);
UPDATE "labels" SET user_id = (SELECT min(id) FROM users);
UPDATE "label_suggestions" SET user_id = (SELECT min(id) FROM users);
UPDATE "channels" SET user_id = (SELECT min(id) FROM users);
UPDATE "reports" SET user_id = (SELECT min(id) FROM users);
UPDATE "contact_aliases" SET user_id = (SELECT min(id) FROM users);
UPDATE "ignored_senders" SET user_id = (SELECT min(id) FROM users);
UPDATE "ai_requests" SET user_id = (SELECT min(id) FROM users);
UPDATE "audit_logs" SET user_id = (SELECT min(id) FROM users);
--> statement-breakpoint

-- 极端旧库（没有用户却有通讯录数据）暂存完整行，首次 setup 原样认领；复合主键不接受 NULL。
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM users) THEN
    INSERT INTO settings(key, value) VALUES ('multi_tenant_orphans', jsonb_build_object(
      'contact_aliases', (SELECT coalesce(jsonb_agg(to_jsonb(c) - 'user_id'), '[]'::jsonb) FROM contact_aliases c),
      'ignored_senders', (SELECT coalesce(jsonb_agg(to_jsonb(i) - 'user_id'), '[]'::jsonb) FROM ignored_senders i)
    )) ON CONFLICT (key) DO NOTHING;
    DELETE FROM contact_aliases;
    DELETE FROM ignored_senders;
  END IF;
END $$;
ALTER TABLE contact_aliases DROP CONSTRAINT contact_aliases_pkey;
ALTER TABLE ignored_senders DROP CONSTRAINT ignored_senders_pkey;
ALTER TABLE contact_aliases ADD CONSTRAINT contact_aliases_user_id_address_pk PRIMARY KEY(user_id, address);
ALTER TABLE ignored_senders ADD CONSTRAINT ignored_senders_user_id_pattern_pk PRIMARY KEY(user_id, pattern);
UPDATE users SET role = 'admin' WHERE id = (SELECT min(id) FROM users);
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'member'));
INSERT INTO user_settings(user_id, key, value, updated_at)
SELECT u.id, s.key, s.value, s.updated_at FROM settings s CROSS JOIN (SELECT min(id) id FROM users) u
WHERE s.key = 'reports' AND u.id IS NOT NULL;
INSERT INTO user_settings(user_id, key, value, updated_at)
SELECT u.id, 'ai', jsonb_strip_nulls(jsonb_build_object('analysisEnabled', s.value->'analysisEnabled', 'accountIds', s.value->'accountIds', 'translateLanguage', s.value->'translateLanguage')), s.updated_at
FROM settings s CROSS JOIN (SELECT min(id) id FROM users) u WHERE s.key = 'ai' AND u.id IS NOT NULL;
-- 无用户时保留旧设置供 setup 认领；正常升级只删除已复制的个人字段。
UPDATE settings SET value = value - 'analysisEnabled' - 'accountIds' - 'translateLanguage' WHERE key = 'ai' AND EXISTS (SELECT 1 FROM users);
DELETE FROM settings WHERE key = 'reports' AND EXISTS (SELECT 1 FROM users);
UPDATE jobs SET payload = payload || jsonb_build_object('userId', (SELECT min(id) FROM users)) WHERE EXISTS (SELECT 1 FROM users);
DROP INDEX reports_period;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "accounts" WHERE user_id IS NULL) THEN ALTER TABLE "accounts" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "rules" WHERE user_id IS NULL) THEN ALTER TABLE "rules" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "labels" WHERE user_id IS NULL) THEN ALTER TABLE "labels" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "label_suggestions" WHERE user_id IS NULL) THEN ALTER TABLE "label_suggestions" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "channels" WHERE user_id IS NULL) THEN ALTER TABLE "channels" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "reports" WHERE user_id IS NULL) THEN ALTER TABLE "reports" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "contact_aliases" WHERE user_id IS NULL) THEN ALTER TABLE "contact_aliases" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "ignored_senders" WHERE user_id IS NULL) THEN ALTER TABLE "ignored_senders" ALTER COLUMN user_id SET NOT NULL; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_aliases" ADD CONSTRAINT "contact_aliases_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ignored_senders" ADD CONSTRAINT "ignored_senders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label_suggestions" ADD CONSTRAINT "label_suggestions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_period" ON "reports" USING btree ("user_id","kind","period_start");
--> statement-breakpoint
CREATE INDEX "accounts_user" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ai_requests_user_created" ON "ai_requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_user_created" ON "audit_logs" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "channels_user" ON "channels" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "label_suggestions_user" ON "label_suggestions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "labels_user" ON "labels" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "rules_user" ON "rules" USING btree ("user_id");--> statement-breakpoint
