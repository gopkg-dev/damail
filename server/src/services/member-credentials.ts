import { and, eq, isNull, sql } from 'drizzle-orm';
import { apiKeys, mcpAuthorizations, oauthPayloads } from '../db/schema.js';
import { ssoSessions } from '../sso/schema.js';
import type { Tx } from './member-lock.js';

export async function deleteOAuthPayloads(tx: Tx, id: number) {
  await tx.delete(oauthPayloads).where(sql`${oauthPayloads.grantId} IN (SELECT ${mcpAuthorizations.grantId} FROM ${mcpAuthorizations} WHERE ${mcpAuthorizations.userId} = ${id})
    OR ${oauthPayloads.payload}->>'accountId' = ${String(id)} OR ${oauthPayloads.payload}#>>'{session,accountId}' = ${String(id)}
    OR ${oauthPayloads.payload}#>>'{result,login,accountId}' = ${String(id)}`);
}

export async function revokeMemberCredentials(tx: Tx, id: number, reason: 'password_reset' | 'user_disabled') {
  if (reason === 'password_reset') {
    await tx.update(apiKeys).set({ revokedAt: new Date(), keyEnc: null }).where(and(eq(apiKeys.userId, id), isNull(apiKeys.revokedAt)));
  }
  await tx.update(mcpAuthorizations).set({ revokedAt: new Date(), revokeReason: reason })
    .where(and(eq(mcpAuthorizations.userId, id), isNull(mcpAuthorizations.revokedAt)));
  await deleteOAuthPayloads(tx, id);
  await tx.delete(ssoSessions).where(eq(ssoSessions.userId, id));
}
