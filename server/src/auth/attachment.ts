import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { apiKeys, mcpAuthorizations } from '../db/schema.js';
import { signAttachmentToken, verifyAttachmentToken } from '../lib/crypto.js';
import { currentSessionVersion, type AuthContext } from './index.js';

const id = z.int32().positive();
const attachment = z.object({ mid: z.int().positive(), idx: z.int().nonnegative(), exp: z.int(), uid: id });
const payload = z.discriminatedUnion('kind', [
  attachment.extend({ kind: z.literal('apiKey'), kid: id }),
  attachment.extend({ kind: z.literal('oauth'), oid: id }),
  attachment.extend({ kind: z.literal('session'), sv: z.string().min(1) }),
]);

export async function attachmentDownload(auth: AuthContext, baseUrl: string, mid: number, idx: number) {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const claims = { mid, idx, exp, uid: auth.userId, kind: auth.kind };
  let token: string;
  if (auth.kind === 'apiKey') token = signAttachmentToken({ ...claims, kid: auth.apiKeyId });
  else if (auth.kind === 'oauth') token = signAttachmentToken({ ...claims, oid: auth.oauth?.authorizationId });
  else {
    // 使用请求认证时的版本，避免并发退出后给旧请求签发新版本的链接。
    const sv = auth.sessionVersion ?? await currentSessionVersion(auth.userId);
    token = signAttachmentToken({ ...claims, sv });
  }
  return {
    downloadUrl: `${baseUrl.replace(/\/+$/, '')}/api/v1/attachments/download?token=${token}`,
    downloadExpiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** 只从签名中读取凭证标识，每次下载都按当前权限和邮箱范围授权。 */
export async function authorizeAttachment(token: string | undefined) {
  if (!token) return null;
  const parsed = payload.safeParse(verifyAttachmentToken(token));
  if (!parsed.success || parsed.data.exp <= Date.now() / 1000) return null;
  const p = parsed.data;
  const auth: AuthContext = { kind: p.kind, userId: p.uid, scopes: ['read'], scope: { accountIds: null } };
  if (p.kind === 'apiKey') {
    const key = await db.query.apiKeys.findFirst({
      columns: { scopes: true, accountIds: true },
      where: and(eq(apiKeys.id, p.kid), eq(apiKeys.userId, p.uid), isNull(apiKeys.revokedAt)),
    });
    if (!key?.scopes.includes('read')) return null;
    auth.apiKeyId = p.kid;
    auth.scope.accountIds = key.accountIds ?? null;
  } else if (p.kind === 'oauth') {
    const grant = await db.query.mcpAuthorizations.findFirst({
      columns: { scopes: true, accountIds: true, clientId: true },
      where: and(eq(mcpAuthorizations.id, p.oid), eq(mcpAuthorizations.userId, p.uid), isNull(mcpAuthorizations.revokedAt)),
    });
    if (!grant?.scopes.includes('mail:read')) return null;
    auth.oauth = { authorizationId: p.oid, clientId: grant.clientId, scopes: ['mail:read'] };
    auth.scope.accountIds = grant.accountIds ?? null;
  } else if (p.sv !== await currentSessionVersion(p.uid)) return null;
  return { auth, mid: p.mid, idx: p.idx };
}
