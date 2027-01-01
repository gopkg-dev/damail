import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { apiKeys } from '../db/schema.js';
import { signAttachmentLink, verifyAttachmentLink } from '../lib/crypto.js';
import { resolveOAuthGrant } from '../oauth/resource.js';
import { apiKeyContext, type AuthContext } from './index.js';

/**
 * 附件的限时下载链接：不用登录，拿到链接就能下载，所以有效期很短。
 * 链接里只有签发它的凭证的编号，每次下载都重新检查凭证，撤销凭证或缩小邮箱范围后立即失效。
 */
const TTL_SEC = 300;

const id = z.int().positive();
const claims = z.object({ mid: id, idx: z.int().nonnegative(), exp: z.int(), key: id.optional(), grant: id.optional() });
type Claims = z.infer<typeof claims>;

export function attachmentLink(auth: AuthContext, messageId: number, index: number): { downloadUrl: string; downloadExpiresAt?: string } {
  // 网页登录态本来就能用普通的下载地址，不签发免登录链接
  if (auth.kind === 'session') return { downloadUrl: `${config.publicUrl}/api/v1/messages/${messageId}/attachments/${index}` };
  const exp = Math.floor(Date.now() / 1000) + TTL_SEC;
  const token = signAttachmentLink({ mid: messageId, idx: index, exp, key: auth.apiKeyId, grant: auth.oauth?.authorizationId } satisfies Claims);
  return { downloadUrl: `${config.publicUrl}/api/v1/attachments/download?token=${token}`, downloadExpiresAt: new Date(exp * 1000).toISOString() };
}

export async function resolveAttachmentLink(token: string) {
  const { data } = claims.safeParse(verifyAttachmentLink(token));
  if (!data || data.exp <= Date.now() / 1000) return null;
  const auth = data.key ? await resolveApiKeyId(data.key) : data.grant ? await resolveOAuthGrant(data.grant) : null;
  return auth?.scopes.includes('read') ? { auth, messageId: data.mid, index: data.idx } : null;
}

async function resolveApiKeyId(keyId: number) {
  const key = await db.query.apiKeys.findFirst({ where: and(eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt)) });
  return key ? apiKeyContext(key) : null;
}
