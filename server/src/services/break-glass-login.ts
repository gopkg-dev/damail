import { isIP } from 'node:net';
import type { Context } from 'hono';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { audit, requestIp } from '../lib/audit.js';
import { emitBreakGlassLogin } from './notify.js';

/** 覆盖网页和 OAuth 密码入口，也捕获校验期间刚被标记的账户。 */
export async function recordBreakGlassLogin(user: { id: number; breakGlass: boolean; username: string } | null | undefined,
  c: Context, success: boolean, reason?: string) {
  if (!user) return;
  const current = user.breakGlass ? user : await db.query.users.findFirst({ where: eq(users.id, user.id) });
  if (!current?.breakGlass) return;
  audit(success ? `user:${user.id}` : 'anonymous', 'auth.break_glass_login', {
    target: `user:${user.id}`, detail: { success, reason, method: c.req.path.startsWith('/oauth/') ? 'oauth' : 'password' },
  });
  if (success) {
    const ip = requestIp(c);
    await emitBreakGlassLogin({ id: user.id, username: current.username }, isIP(ip) ? ip : undefined)
      .catch((err) => console.warn('[notify] 应急管理员登录通知入队失败', err));
  }
}
