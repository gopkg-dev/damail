import { and, eq, or, sql } from 'drizzle-orm';
import type { AuthContext } from '../auth/index.js';
import { drafts } from '../db/schema.js';
import type { Scope } from './mail.js';
import { threadAccountSql, forOperation } from './tenancy.js';

/** 持有人沿用原有草稿规则。受托人只看自己的草稿及提交给大家审阅的版本。
 * 外部凭证不能替成员审阅，也看不到其他凭证写的委派草稿。 */
export function visibleDrafts(scope: Scope, auth?: AuthContext) {
  if (!scope.delegated) return threadAccountSql(sql`${drafts.accountId}`, scope);
  const owned = threadAccountSql(sql`${drafts.accountId}`, forOperation(scope, 'owner'));
  if (!scope.userId || (auth && !auth.scopes.includes('draft'))) return owned;
  const shared = threadAccountSql(sql`${drafts.accountId}`, forOperation(scope, 'draft'));
  const mine = eq(drafts.createdByUserId, scope.userId);
  const allowed = auth?.kind === 'apiKey' ? and(mine, eq(drafts.createdByKeyId, auth.apiKeyId ?? -1))
    : auth?.kind === 'oauth' ? and(mine, eq(drafts.createdByOauthId, auth.oauth?.authorizationId ?? -1))
    : or(mine, eq(drafts.status, 'pending'));
  return or(owned, and(shared, allowed))!;
}
