import { AsyncLocalStorage } from 'node:async_hooks';
import type { Scope } from './mail.js';

/** 只保存上下文，不依赖配置和数据库，便于同步任务与请求共用。 */
const context = new AsyncLocalStorage<Scope>();
export const withTenant = <T>(scope: Scope, run: () => T): T => context.run(scope, run);
export const tenantScope = (): Scope => context.getStore() ?? { accountIds: [] };
export const maybeUserId = () => context.getStore()?.userId;
export function currentUserId(): number {
  const id = maybeUserId();
  if (!id) throw new Error('tenant_context_required');
  return id;
}
