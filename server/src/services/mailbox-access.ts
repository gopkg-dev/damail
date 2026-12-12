import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AuthContext } from '../auth/index.js';
import { accounts, apiKeys, mcpAuthorizations, users } from '../db/schema.js';
import { sha256 } from '../lib/crypto.js';
import type { Tx } from './member-lock.js';

export type MailboxGrant = {
  userId: number;
  accountIds: number[];
  apiKeyId?: number;
  apiKeyVersion?: string;
  authorizationId?: number;
};

export function mailboxGrant(auth: AuthContext): MailboxGrant {
  return {
    userId: auth.userId, accountIds: auth.scope.accountIds ?? [],
    ...(auth.kind === 'apiKey' ? { apiKeyId: auth.apiKeyId ?? 0, apiKeyVersion: auth.apiKeyVersion } : {}),
    ...(auth.kind === 'oauth' ? { authorizationId: auth.oauth?.authorizationId ?? 0 } : {}),
  };
}

/** 按固定顺序锁住目标邮箱，再与发起时的范围、当前凭证和当前归属取交集。 */
export async function lockGrantedAccounts(tx: Tx, grant: MailboxGrant, ids: number[], permission?: 'draft' | 'send' | 'organize') {
  const requested = new Set(grant.accountIds);
  const targets = [...new Set(ids)].filter((id) => requested.has(id));
  if (!targets.length) return [];
  const rows = await tx.select({ id: accounts.id }).from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(and(eq(accounts.userId, grant.userId), isNull(users.disabledAt), inArray(accounts.id, targets)))
    .orderBy(accounts.id).for('share', { of: accounts });
  const owned = rows.map((r) => r.id);
  let restricted: number[] | null = null;
  if (grant.apiKeyId !== undefined) {
    const [key] = await tx.select({ accountIds: apiKeys.accountIds, scopes: apiKeys.scopes, keyHash: apiKeys.keyHash })
      .from(apiKeys).where(and(eq(apiKeys.id, grant.apiKeyId), eq(apiKeys.userId, grant.userId), isNull(apiKeys.revokedAt))).for('share');
    // 轮转会保留记录 ID。任务只保存版本指纹，不保存原密钥或认证用的哈希。
    if (!key || sha256(key.keyHash) !== grant.apiKeyVersion || (permission && !key.scopes.includes(permission))) return [];
    restricted = key.accountIds;
  } else if (grant.authorizationId !== undefined) {
    const [access] = await tx.select({ accountIds: mcpAuthorizations.accountIds, scopes: mcpAuthorizations.scopes })
      .from(mcpAuthorizations).where(and(eq(mcpAuthorizations.id, grant.authorizationId),
        eq(mcpAuthorizations.userId, grant.userId), isNull(mcpAuthorizations.revokedAt))).for('share');
    if (!access || (permission && !access.scopes.includes(`mail:${permission}`))) return [];
    restricted = access.accountIds;
  }
  return owned.filter((id) => restricted === null || restricted.includes(id));
}
