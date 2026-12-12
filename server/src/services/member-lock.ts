import { sql } from 'drizzle-orm';
import type { db } from '../db/index.js';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const userLock = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:users'))`);
