/** 使用旧版本迁移链造库，再通过生产迁移入口升级。 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

let database: typeof import('../src/db/index.js');
let crypto: typeof import('../src/lib/crypto.js');
let app: ReturnType<typeof import('../src/app.js').createApp>;
let oldFolder: string;
let scratch: string;
let journal: { entries: Array<{ idx: number; when: number }> };
const password = ['legacy', 'test', 'password'].join('-');
const testUrl = process.env.TEST_DATABASE_URL ?? 'postgres://damail:damail@127.0.0.1:55434/damail_test';

before(async () => {
  assert.match(new URL(testUrl).pathname, /test/);
  scratch = mkdtempSync(path.join(os.tmpdir(), 'damail-migration-'));
  const dataDir = path.join(scratch, 'data');
  mkdirSync(dataDir);
  Object.assign(process.env, {
    DATABASE_URL: testUrl, DATA_DIR: dataDir,
    MASTER_KEY: randomBytes(32).toString('hex'), SYNC_ENABLED: 'false', PUBLIC_URL: 'http://localhost',
    MCP_OAUTH_ENABLED: 'true', MCP_OAUTH_STATIC_CLIENTS: JSON.stringify([{ client_id: 'client', redirect_uris: ['http://localhost/callback'] }]),
  });
  const admin = new pg.Client({ connectionString: Object.assign(new URL(testUrl), { pathname: '/postgres' }).toString() });
  await admin.connect();
  const name = new URL(testUrl).pathname.slice(1);
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await admin.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
  await admin.end();
  database = await import('../src/db/index.js');
  crypto = await import('../src/lib/crypto.js');
  app = (await import('../src/app.js')).createApp();
  const source = path.resolve('drizzle');
  oldFolder = path.join(scratch, 'drizzle');
  cpSync(source, oldFolder, { recursive: true });
  journal = JSON.parse(readFileSync(path.join(oldFolder, 'meta/_journal.json'), 'utf8'));
});
after(async () => {
  await database?.pool.end();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function migrateToVersion(version: number) {
  writeFileSync(path.join(oldFolder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= version) }));
  await migrate(database.db, { migrationsFolder: oldFolder });
}

async function legacy(withUser: boolean, version = 29) {
  await database.pool.query('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public');
  await migrateToVersion(version);
  const passwordHash = await crypto.hashPassword(password);
  if (withUser) await database.pool.query('INSERT INTO users(username,password_hash,locale) VALUES ($1,$2,$3)', ['legacy', passwordHash, 'en']);
  await database.pool.query(`
    INSERT INTO accounts(name,email,imap_host,username,secret_enc,enabled) VALUES ('old work','work@legacy.test','localhost','work','x',false), ('old home','home@legacy.test','localhost','home','x',false);
    INSERT INTO folders(account_id,path,name,special_use,sync_enabled) VALUES (1,'INBOX','INBOX',E'\\\\Inbox',true),(2,'INBOX','INBOX',E'\\\\Inbox',true);
    INSERT INTO messages(account_id,folder_id,uid,thread_id,message_id,subject,date) VALUES (1,1,1,'old-thread','<old@legacy.test>','old mail',now()),(2,2,1,'home-thread','<home@legacy.test>','home mail',now());
    INSERT INTO rules(name,conditions,actions) VALUES ('old rule','[{"field":"subject","op":"contains","value":"mail"}]','[{"type":"star"}]');
    INSERT INTO labels(i18n,color,source) VALUES ('{"en":{"name":"old label","description":"old description"}}','blue','manual');
    INSERT INTO channels(name,type,config_enc) VALUES ('old channel','webhook','x');
    INSERT INTO contact_aliases(address,alias) VALUES ('sender@legacy.test','Old alias');
    INSERT INTO ignored_senders(pattern) VALUES ('@ignored.test');
    INSERT INTO settings(key,value) VALUES ('ai','{"enabled":false,"analysisEnabled":false,"accountIds":[2],"model":"old-model","translateLanguage":"ja"}'), ('reports','{"daily":{"enabled":false,"hour":7},"weekly":{"enabled":true,"hour":9},"aiSummary":false}'), ('security','{"mode":"hybrid","trustedSenders":["sender@legacy.test"]}');
    INSERT INTO reports(kind,period_start,period_end,title,data) VALUES ('daily','2026-01-01','2026-01-02','Old report','{}');
    INSERT INTO follow_ups(account_id,message_id,subject,status) VALUES (1,'<old@legacy.test>','old mail','due');
    INSERT INTO unsubscriptions(account_id,list_key,method,status,message_id) VALUES (2,'list@legacy.test','one-click','done',2);
    INSERT INTO drafts(account_id,source_message_id,thread_id,subject,body) VALUES (1,1,'old-thread','Old draft','Draft content');
    INSERT INTO jobs(type,payload) VALUES ('process_message','{"messageId":1}');
  `);
  const keys = [null, [2]].map((accountIds) => ({ token: crypto.generateApiKey(), accountIds }));
  if (withUser) for (const { token, accountIds } of keys) {
    await database.pool.query('INSERT INTO api_keys(user_id,name,prefix,key_hash,account_ids) VALUES (1,$1,$2,$3,$4)', ['legacy key', token.slice(0, 8), crypto.sha256(token), accountIds]);
  }
  const token = crypto.signSession({ uid: 1, exp: Math.floor(Date.now()/1000)+3600, pv: crypto.sha256(passwordHash).slice(0,16) });
  return { keys, token };
}

async function verifyOwnership() {
  for (const table of ['accounts', 'rules', 'labels', 'channels', 'reports', 'contact_aliases', 'ignored_senders']) {
    const result = await database.pool.query(`SELECT DISTINCT user_id FROM ${table}`);
    assert.deepEqual(result.rows, [{ user_id: 1 }], table);
  }
  const aliases = await database.pool.query('SELECT address,alias FROM contact_aliases');
  assert.deepEqual(aliases.rows, [{ address:'sender@legacy.test',alias:'Old alias' }]);
  assert.equal((await database.pool.query('SELECT count(*)::int n FROM messages')).rows[0].n, 2);
  assert.deepEqual((await database.pool.query('SELECT account_id, subject, status FROM follow_ups')).rows, [{ account_id: 1, subject: 'old mail', status: 'due' }]);
  assert.deepEqual((await database.pool.query('SELECT account_id, list_key, status FROM unsubscriptions')).rows, [{ account_id: 2, list_key: 'list@legacy.test', status: 'done' }]);
  assert.deepEqual((await database.pool.query('SELECT account_id, body FROM drafts')).rows, [{ account_id: 1, body: 'Draft content' }]);
  assert.deepEqual((await database.pool.query('SELECT payload FROM jobs')).rows[0].payload, { messageId: 1, userId: 1 });
}

async function verifySsoSessionMaxAgeColumn() {
  const { rows } = await database.pool.query(`
    SELECT data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'identity_providers' AND column_name = 'session_max_age_sec'
  `);
  assert.deepEqual(rows, [{ data_type: 'integer', is_nullable: 'YES', column_default: null }]);
}

test('0029 → 0035 单用户存量数据、凭证范围与设置升级后保持一致，重复启动幂等', async () => {
  const { keys, token } = await legacy(true);
  const { PgAdapter } = await import('../src/oauth/adapter.js');
  const grants = [{ id: 'old-grant', accountIds: null }, { id: 'old-grant-selected', accountIds: [2] }];
  const oauthTokens = [];
  for (const grant of grants) {
    await database.pool.query(`INSERT INTO mcp_authorizations(grant_id,user_id,client_id,resource,scopes,account_ids)
      VALUES ($1,1,'client','http://localhost/mcp',ARRAY['mail:read'],$2)`, [grant.id, grant.accountIds]);
    const accessToken = randomBytes(32).toString('hex');
    await new PgAdapter('AccessToken').upsert(accessToken, {
      kind: 'AccessToken', accountId: '1', grantId: grant.id, clientId: 'client',
      aud: 'http://localhost/mcp', scope: 'mail:read', exp: Math.floor(Date.now() / 1000) + 3600,
    }, 3600);
    oauthTokens.push({ token: accessToken, accountIds: grant.accountIds ?? [1, 2] });
  }
  await Promise.all([database.runMigrations(), database.runMigrations()]);
  const migrationCount = await database.pool.query('SELECT count(*) FROM drizzle.__drizzle_migrations');
  await database.runMigrations();
  assert.deepEqual((await database.pool.query('SELECT count(*) FROM drizzle.__drizzle_migrations')).rows, migrationCount.rows);
  assert.equal(Number(migrationCount.rows[0].count), journal.entries.length);
  await verifySsoSessionMaxAgeColumn();
  await verifyOwnership();
  const user = (await database.pool.query('SELECT role,session_epoch,must_change_password,break_glass FROM users')).rows[0];
  assert.deepEqual(user, { role:'admin', session_epoch:0, must_change_password:false, break_glass:false });
  assert.equal((await database.pool.query("SELECT revoked_at FROM mcp_authorizations WHERE grant_id='old-grant'")).rows[0].revoked_at, null);
  const { resolveOAuthToken } = await import('../src/oauth/resource.js');
  for (const grant of oauthTokens) {
    const oauth = await resolveOAuthToken(grant.token);
    assert.equal(oauth?.userId, 1);
    assert.deepEqual(oauth?.scope.accountIds?.toSorted(), grant.accountIds);
  }
  const status = await app.request('/api/auth/status', { headers: { cookie:`dm_session=${token}` } });
  const state = await status.json() as any;
  assert.equal(state.user.username,'legacy'); assert.equal(state.user.role,'admin'); assert.equal(state.multiUser,false);
  for (const key of keys) {
    const response = await app.request('/api/v1/accounts', { headers: { authorization: `Bearer ${key.token}` } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as Array<{ id: number }>).map((a) => a.id).sort(), key.accountIds ?? [1, 2]);
  }
  const headers = { cookie: `dm_session=${token}` };
  const thread = await app.request('/api/v1/threads/old-thread', { headers });
  assert.equal(thread.status, 200);
  const detail = await thread.json() as { messages: Array<{ subject: string; followUp: { status: string } }> };
  assert.equal(detail.messages[0]?.subject, 'old mail');
  assert.equal(detail.messages[0]?.followUp.status, 'due');
  const security = await app.request('/api/admin/security/settings', { headers });
  assert.equal(security.status, 200);
  const securityConfig = await security.json() as { settings: { mode: string; trustedSenders: string[] } };
  assert.equal(securityConfig.settings.mode, 'hybrid');
  assert.deepEqual(securityConfig.settings.trustedSenders, ['sender@legacy.test']);
  const { withUser } = await import('../src/services/tenancy.js');
  await withUser(1, async () => {
    const rules = await (await import('../src/services/rules.js')).listRules();
    assert.equal(rules[0]!.name,'old rule'); assert.equal(rules[0]!.accountIds,null);
    const ai = await (await import('../src/services/ai.js')).getAiSettings();
    assert.equal(ai.analysisEnabled,false); assert.deepEqual(ai.accountIds,[2]); assert.equal(ai.model,'old-model');
    assert.equal(ai.translateLanguage, 'ja');
    const settings = await (await import('../src/services/reports.js')).getReportSettings();
    assert.deepEqual(settings.daily,{ enabled:false,hour:7 }); assert.deepEqual(settings.weekly,{ enabled:true,hour:9 });
    const { searchMessages } = await import('../src/services/mail.js');
    const list = await searchMessages({ scope:{ userId:1,accountIds:[1,2] } });
    assert.equal(list.items.length,2);
  });
  const global = (await database.pool.query("SELECT value FROM settings WHERE key='ai'")).rows[0].value;
  assert.equal(global.analysisEnabled,undefined); assert.equal(global.model,'old-model');
});

test('0034 写入迁移记录失败时，0030 起的变更一起回滚，解除故障后可重试', async () => {
  await legacy(true);
  const cutoff = journal.entries.find((e) => e.idx === 34)!.when;
  await database.pool.query(`ALTER TABLE drizzle.__drizzle_migrations ADD CONSTRAINT stop_at_34 CHECK (created_at < ${cutoff})`);
  await assert.rejects(database.runMigrations(), (err: unknown) =>
    err instanceof Error && (err.cause as { constraint?: string })?.constraint === 'stop_at_34');
  const result = await database.pool.query(`
    SELECT to_regclass('public.user_settings') AS settings, to_regclass('public.identity_providers') AS providers,
      (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS migrations,
      (SELECT count(*)::int FROM settings WHERE key = 'reports') AS reports
  `);
  assert.deepEqual(result.rows, [{ settings: null, providers: null, migrations: 30, reports: 1 }]);
  await database.pool.query('ALTER TABLE drizzle.__drizzle_migrations DROP CONSTRAINT stop_at_34');
  await database.runMigrations();
  await verifySsoSessionMaxAgeColumn();
  await verifyOwnership();
});

test('0023 → 0035 直接升级到最新版，旧密码指纹会话仍有效', async () => {
  const { token } = await legacy(true, 23);
  await database.runMigrations();
  await verifyOwnership();
  assert.equal(Number((await database.pool.query('SELECT count(*) FROM drizzle.__drizzle_migrations')).rows[0].count), journal.entries.length);
  await verifySsoSessionMaxAgeColumn();
  assert.deepEqual((await database.pool.query('SELECT must_change_password,break_glass FROM users')).rows[0], { must_change_password: false, break_glass: false });
  const state = await app.request('/api/auth/status', { headers: { cookie: `dm_session=${token}` } });
  assert.deepEqual(await state.json(), { needsSetup: false, multiUser: false, user: { id: 1, username: 'legacy', locale: 'en', role: 'admin' } });
});

test('0033 → 0035 存量身份源沿用默认有效期，已有 SSO 会话原样保留', async () => {
  const { token } = await legacy(true);
  await migrateToVersion(33);
  const { rows: [provider] } = await database.pool.query(`
    INSERT INTO identity_providers (slug, name, issuer, client_id, enabled)
    VALUES ('company', 'Company', 'https://identity.example.com', 'client', true) RETURNING id
  `);
  const expiresAt = new Date(Date.now() + 3600_000);
  await database.pool.query(`
    INSERT INTO sso_sessions (id, user_id, provider_id, subject, expires_at)
    VALUES ('legacy-sso', 1, $1, 'test-member', $2)
  `, [provider.id, expiresAt]);
  await database.runMigrations();
  assert.deepEqual((await database.pool.query('SELECT session_max_age_sec FROM identity_providers')).rows, [{ session_max_age_sec: null }]);
  assert.deepEqual((await database.pool.query('SELECT expires_at FROM sso_sessions')).rows, [{ expires_at: expiresAt }]);
  const payload = crypto.verifySession<{ uid: number; exp: number; pv: string }>(token);
  assert.ok(payload);
  const ssoToken = crypto.signSession({ ...payload, ssoSessionId: 'legacy-sso' });
  const response = await app.request('/api/v1/accounts', { headers: { cookie: `dm_session=${ssoToken}` } });
  assert.equal(response.status, 200);
});

test('0034 → 0035 保留已有用户、个人偏好和会话，重复迁移不改变安全记录', async () => {
  const { token } = await legacy(true);
  await migrateToVersion(34);
  const before = await database.pool.query('SELECT * FROM user_settings ORDER BY key');
  await database.runMigrations();
  assert.equal((await database.pool.query('SELECT unclaimed FROM users')).rows[0].unclaimed, false);
  await database.pool.query("INSERT INTO security_events(user_id,actor,event) VALUES (1,'operator','enabled')");
  await database.runMigrations();
  assert.deepEqual((await database.pool.query('SELECT * FROM user_settings ORDER BY key')).rows, before.rows);
  const res = await app.request('/api/auth/security-events', { headers: { cookie: `dm_session=${token}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { items: unknown[] }).items.length, 1);
});

test('零用户但存在旧数据时迁移成功，setup 原样认领并收紧 NOT NULL', async () => {
  await legacy(false);
  await database.runMigrations();
  assert.equal((await database.pool.query('SELECT user_id FROM accounts LIMIT 1')).rows[0].user_id,null);
  const setup = await app.request('/api/auth/setup', { method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'first',password}) });
  assert.equal(setup.status,200,await setup.clone().text());
  await verifyOwnership();
  const nulls = await database.pool.query("SELECT table_name FROM information_schema.columns WHERE column_name='user_id' AND table_name IN ('accounts','rules','labels','channels','contact_aliases','ignored_senders') AND is_nullable='YES'");
  assert.equal(nulls.rowCount,0);
  assert.equal((await database.pool.query("SELECT value FROM user_settings WHERE user_id=1 AND key='ai'")).rows[0].value.analysisEnabled,false);
});

test('零用户旧库可直接通过 CLI 救援初始化管理员并认领数据', async () => {
  await legacy(false);
  const { runAdminCli } = await import('../src/admin/cli.js');
  const output: string[] = [];
  assert.equal(await runAdminCli(['recover', 'first-rescue'], { write: (line) => output.push(line), error: assert.fail }), 0);
  await verifyOwnership();
  assert.deepEqual((await database.pool.query('SELECT role,must_change_password,break_glass FROM users')).rows[0], {
    role: 'admin', must_change_password: true, break_glass: false,
  });
  const row = (await database.pool.query('SELECT password_hash FROM users')).rows[0];
  assert.ok(await crypto.verifyPassword(output[1]!, row.password_hash));
  assert.equal((await database.pool.query("SELECT actor FROM audit_logs WHERE action='admin.cli_recover'")).rows[0].actor, 'cli');
});

test('0029 全局邮箱顺序升级后保持不变，下次保存写入个人设置', async () => {
  const { token } = await legacy(true);
  await database.pool.query(`INSERT INTO settings(key,value) VALUES ('account-order:1','{"ids":[2,1]}')`);
  await database.runMigrations();
  const headers = { cookie: `dm_session=${token}`, 'x-damail': '1', 'content-type': 'application/json' };
  const personal = async () => (await database.pool.query(
    "SELECT value FROM user_settings WHERE user_id = 1 AND key = 'account-order'",
  )).rows[0]?.value;
  const order = async () => {
    const res = await app.request('/api/v1/accounts', { headers });
    assert.equal(res.status, 200);
    return (await res.json() as { id: number }[]).map(row => row.id);
  };
  assert.deepEqual(await order(), [2, 1]);
  assert.equal(await personal(), undefined);
  const res = await app.request('/api/admin/accounts/order', {
    method: 'PUT', headers, body: JSON.stringify({ ids: [1, 2] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await personal()).ids, [1, 2]);
  assert.deepEqual(await order(), [1, 2]);
  assert.deepEqual((await database.pool.query("SELECT value FROM settings WHERE key = 'account-order:1'")).rows[0].value.ids, [2, 1]);
});

test('0035 升级保留邮箱与草稿，默认无共享和外发审计，重复执行不扩大权限', async () => {
  await legacy(true);
  await migrateToVersion(35);
  await database.runMigrations();
  await database.runMigrations();
  const { rows } = await database.pool.query(`
    SELECT a.team_mailbox, a.user_id, d.body, d.delegated_sender_id, d.reviewed_by,
      (SELECT count(*)::int FROM account_grants) AS grants,
      (SELECT count(*)::int FROM outbound_audit) AS records
    FROM accounts a JOIN drafts d ON d.account_id = a.id WHERE d.subject = 'Old draft'`);
  assert.deepEqual(rows, [{ team_mailbox: false, user_id: 1, body: 'Draft content', delegated_sender_id: null, reviewed_by: null, grants: 0, records: 0 }]);
  assert.equal(await (await import('../src/services/outbound-audit.js')).outboundEnabled(), false);
});
