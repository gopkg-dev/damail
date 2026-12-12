/** 旧单用户服务测试显式在 Alice 的上下文里执行；HTTP 中间件会覆盖为实际凭证的用户。 */
import * as runner from 'node:test';
import { withTenant } from '../src/services/tenant-context.js';
export { after, afterEach, describe, mock } from 'node:test';

function tenant<F extends (...args: any[]) => any>(fn: F): F {
  return new Proxy(fn, {
    apply(target, self, args) {
      const last = args.findLastIndex((a) => typeof a === 'function');
      if (last >= 0) {
        const callback = args[last];
        args[last] = (...params: unknown[]) => withTenant({ userId: 1, accountIds: [1, 2], allAccounts: true }, () => callback(...params));
      }
      return Reflect.apply(target, self, args);
    },
  });
}
export const test = tenant(runner.test);
export const before = tenant(runner.before);
export const beforeEach = tenant(runner.beforeEach);
export default test;
