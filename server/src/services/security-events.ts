import { and, arrayContains, eq } from 'drizzle-orm';
import { channels, jobs, securityEvents, users, type SecurityEvent } from '../db/schema.js';
import { L, withLocale } from '../i18n/context.js';
import type { Tx } from './member-lock.js';

function description(event: SecurityEvent) {
  return {
    grant_added: L('已添加邮箱委派', 'Mailbox access granted'),
    grant_changed: L('已更改邮箱权限', 'Mailbox permissions changed'),
    grant_removed: L('已撤销邮箱委派', 'Mailbox access revoked'),
    transfer_out: L('邮箱转出', 'Mailbox transferred out'),
    transfer_in: L('邮箱转入', 'Mailbox transferred in'),
    password_reset: L('管理员重设了密码', 'Password reset by an administrator'),
    identity_bound: L('绑定登录身份', 'Sign-in identity linked'),
    identity_unbound: L('解绑登录身份', 'Sign-in identity unlinked'),
    disabled: L('账户已停用', 'Account disabled'),
    enabled: L('账户已启用', 'Account enabled'),
  }[event];
}

/** 与变更同时提交，保留操作者和邮箱快照。停用期间只记历史，不补发推送。 */
export async function recordSecurityEvent(tx: Tx, userId: number, actor: string, event: SecurityEvent, email?: string) {
  await tx.insert(securityEvents).values({ userId, actor, event, email });
  const user = await tx.query.users.findFirst({ where: eq(users.id, userId), columns: { locale: true, disabledAt: true } });
  if (!user || user.disabledAt) return;
  const subscribers = await tx.select({ id: channels.id }).from(channels).where(and(
    eq(channels.userId, userId), eq(channels.enabled, true), arrayContains(channels.events, ['security.account']),
  ));
  if (!subscribers.length) return;
  const notice = withLocale(user.locale === 'en' ? 'en' : 'zh-CN', () => ({
    event: 'security.account', title: L('账户安全变更', 'Account security change'),
    body: [description(event), actor, email].filter(Boolean).join(' · '), data: { actor, event, email },
  }));
  await tx.insert(jobs).values(subscribers.map(({ id }) => ({ type: 'notify', payload: { userId, channelId: id, notice } })));
}
