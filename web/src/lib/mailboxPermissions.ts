import type { AccountSummary, GrantScope } from '../api';

type Mailbox = Pick<AccountSummary, 'id' | 'permissions'>;

export function permits(account: Mailbox | undefined, action: GrantScope) {
  return !!account && (!account.permissions || account.permissions.includes(action));
}

export function permitsAll(accounts: Mailbox[] | undefined, ids: number[], action: GrantScope) {
  return ids.length > 0 && ids.every(id => permits(accounts?.find(a => a.id === id), action));
}

/** 邮件和会话右键菜单共用的写操作权限。 */
export function menuActionAllowed(key: string, accounts: Mailbox[] | undefined, ids: number[]) {
  if (['reply', 'replyAll', 'forward'].includes(key)) return permitsAll(accounts, ids, 'draft');
  if (['read', 'unread', 'star', 'unstar', 'archive', 'inbox', 'trash', 'delete', 'followUp', 'labels',
    'dismiss_needs_reply', 'restore_needs_reply'].includes(key)) return permitsAll(accounts, ids, 'organize');
  return true;
}
