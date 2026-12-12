import { sql } from 'drizzle-orm';
import type { db } from '../db/index.js';

/** 首次初始化时认领无用户旧库的数据，与创建管理员处于同一事务。 */
export async function claimLegacy(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: number) {
  for (const table of ['accounts', 'rules', 'labels', 'label_suggestions', 'channels', 'reports']) {
    await tx.execute(sql`UPDATE ${sql.identifier(table)} SET user_id = ${userId} WHERE user_id IS NULL`);
    await tx.execute(sql`ALTER TABLE ${sql.identifier(table)} ALTER COLUMN user_id SET NOT NULL`);
  }
  await tx.execute(sql`INSERT INTO contact_aliases(user_id, address, alias, updated_at)
    SELECT ${userId}, r.address, r.alias, r.updated_at FROM settings s,
    jsonb_to_recordset(s.value->'contact_aliases') AS r(address text, alias text, updated_at timestamptz)
    WHERE s.key = 'multi_tenant_orphans' ON CONFLICT DO NOTHING`);
  await tx.execute(sql`INSERT INTO ignored_senders(user_id, pattern, created_at)
    SELECT ${userId}, r.pattern, r.created_at FROM settings s,
    jsonb_to_recordset(s.value->'ignored_senders') AS r(pattern text, created_at timestamptz)
    WHERE s.key = 'multi_tenant_orphans' ON CONFLICT DO NOTHING`);
  await tx.execute(sql`INSERT INTO user_settings(user_id, key, value, updated_at)
    SELECT ${userId}, key, CASE WHEN key = 'ai' THEN
      jsonb_strip_nulls(jsonb_build_object('analysisEnabled', value->'analysisEnabled', 'accountIds', value->'accountIds', 'translateLanguage', value->'translateLanguage')) ELSE value END, updated_at
    FROM settings WHERE key IN ('reports', 'ai') ON CONFLICT DO NOTHING`);
  await tx.execute(sql`DELETE FROM settings WHERE key IN ('reports', 'multi_tenant_orphans')`);
  await tx.execute(sql`UPDATE settings SET value = value - 'analysisEnabled' - 'accountIds' - 'translateLanguage' WHERE key = 'ai'`);
  await tx.execute(sql`UPDATE jobs SET payload = payload || jsonb_build_object('userId', ${userId}::int) WHERE payload->>'userId' IS NULL`);
}
