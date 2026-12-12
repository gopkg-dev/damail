import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { config } from '../config.js';
import * as schema from './schema.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
export const db = drizzle(pool, { schema, casing: 'snake_case' });

export async function runMigrations() {
  // 开发时位于 src/db/../../drizzle，打包后位于 dist/drizzle
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'drizzle'), path.join(here, '../../drizzle')];
  const migrationsFolder = candidates.find((p) => existsSync(p));
  if (!migrationsFolder) throw new Error('找不到 drizzle 迁移目录');
  // CLI 和 HTTP 可能同时启动，迁移器读取版本和执行 DDL 之间需要串行化。
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('damail:migrations'))");
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    // 销毁专用连接，释放会话级咨询锁，即使迁移失败也不会把锁留在连接池。
    client.release(true);
  }
}
