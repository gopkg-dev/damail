import pg from 'pg';
import { disconnectAllUserStreams, disconnectUserStreams } from '../auth/index.js';
import { config } from '../config.js';
import { reconcileMemberSync } from '../sso/lifecycle.js';
import { syncEngine } from '../sync/engine.js';
import { refreshTransferredAccount } from './account-transfer.js';
import { setAccountCacheEnabled } from './tenancy.js';
import { MEMBER_EVENTS, transferOrigin } from './member-events.js';

export async function listenForMemberEvents() {
  let current: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let reconnecting = false;

  async function connect() {
    const client = new pg.Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true });
    current = client;
    let listening = false;

    function disconnected() {
      if (current !== client) return;
      current = undefined;
      clearInterval(heartbeat);
      setAccountCacheEnabled(false);
      if (listening) disconnectAllUserStreams();
      void client.end().catch(() => {});
      console.warn('[db] 成员变更监听中断，正在重连');
      reconnecting = true;
      retry = setTimeout(() => void connect(), 1000).unref();
    }
    client.on('error', disconnected);
    client.on('end', disconnected);
    client.on('notification', ({ channel, payload }) => {
      if (current !== client || channel !== MEMBER_EVENTS) return;
      const transfer = /^transfer:([a-f0-9-]{36}):([1-9]\d{0,9}):([1-9]\d{0,9}):([1-9]\d{0,9})$/.exec(payload ?? '');
      if (transfer) {
        if (transfer[1] === transferOrigin) return;
        const [id, from, to] = transfer.slice(2).map(Number);
        if (!id || !from || !to || Math.max(id, from, to) > 2_147_483_647) return;
        void refreshTransferredAccount(id, from, to).catch((err) => console.warn('[sync] 刷新过户邮箱失败', err));
        return;
      }
      const match = /^(recover|protect):([1-9]\d{0,9})$/.exec(payload ?? '');
      if (!match) return;
      const userId = Number(match[2]);
      if (userId > 2_147_483_647) return;
      disconnectUserStreams(userId, match[1] === 'protect' ? 'sessions' : undefined);
      if (match[1] === 'recover') {
        void reconcileMemberSync(userId).catch((err) => {
          console.warn('[sync] 救援后恢复同步失败', err);
          disconnected();
        });
      }
    });

    try {
      await client.connect();
      await client.query(`LISTEN ${MEMBER_EVENTS}`);
      if (current !== client) return;
      listening = true;
      setAccountCacheEnabled(true);
      // LISTEN 生效后重扫，补上连接中断期间的恢复操作。
      if (reconnecting) {
        disconnectAllUserStreams();
        await syncEngine.start();
      }
      if (current === client) heartbeat = setInterval(() => void client.query('SELECT 1').catch(disconnected), 10_000).unref();
    } catch {
      disconnected();
    }
  }

  await connect();
  return async () => {
    clearTimeout(retry);
    clearInterval(heartbeat);
    const client = current;
    current = undefined;
    await client?.end();
  };
}
