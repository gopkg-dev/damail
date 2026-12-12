import { userSettings } from '../db/schema.js';
import type { Tx } from './member-lock.js';

/** 仅用于新增成员，首次初始化和旧库认领沿用原设置。 */
export async function initializeMember(tx: Tx, userId: number) {
  await tx.insert(userSettings).values({ userId, key: 'ai', value: { analysisEnabled: false } });
}
