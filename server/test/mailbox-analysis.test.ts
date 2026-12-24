/** 两个本地模型接口。通过管理 API 配置，走真实任务队列，核对请求、分析结果和标签。 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { and, desc, eq, sql } from 'drizzle-orm';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let browser: Browser;
let jobs: typeof import('../src/services/jobs.js');
let work: number;
let home: number;
let labelId: number;
const servers: http.Server[] = [];
const calls: Array<{ channel: string; model: string; effort?: string }> = [];
let active = 0;
let peak = 0;

async function endpoint(channel: string) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, output_config } = JSON.parse(body);
    calls.push({ channel, model, effort: output_config?.effort });
    peak = Math.max(peak, ++active);
    await delay(40);
    active--;
    const text = JSON.stringify({
      category: 'work', priority: 'normal', summary: `${model} #${calls.length}`, needs_reply: false,
      verification_codes: [], amounts: [], due_date: null, tracking_numbers: [], action_items: [],
      labels: channel === 'y' ? [`L${labelId}`] : [],
    });
    res.setHeader('content-type', 'application/json');
    if (model === 'retired') {
      res.writeHead(404).end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'retired model' } }));
    } else if (req.url?.startsWith('/v1/messages')) {
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
        content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 },
      }));
    } else if (req.url === '/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    } else res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const x = { id: 'x', name: 'X', provider: 'openai', models: ['default', 'small'], baseUrl: '' };
const y = {
  id: 'y', name: 'Y', provider: 'anthropic', models: ['large'], baseUrl: '', apiKey: 'fake', concurrency: 1,
  prices: { large: { input: 1000, output: 2000 } }, priceRate: 2,
};
const main = { enabled: true, channels: [x, y], channelId: 'x', model: 'default', effort: 'low' };
const small = { channelId: 'x', model: 'small', effort: 'low' };
const large = { channelId: 'y', model: 'large', effort: 'high' };
const analysis = '/api/admin/ai/analysis';

async function request(path: string, body?: unknown, status = 200, method = 'PUT') {
  const res = await browser.request(path, {
    method: body === undefined ? 'GET' : method,
    headers: { 'content-type': 'application/json', 'x-damail': '1' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text);
}

const setModel = (id: number, override: unknown, status = 200) => request(`${analysis}/${id}`, { override }, status);
const insight = (id: number) => env.db.query.messageInsights.findFirst({ where: eq(env.schema.messageInsights.messageId, id) });
const labels = (id: number) => env.db.query.messageLabels.findMany({ where: eq(env.schema.messageLabels.messageId, id) });

async function processMail(id: number, trigger = () => jobs.enqueue('process_message', { messageId: id })) {
  const { jobs: table } = env.schema;
  const last = await env.db.query.jobs.findFirst({ orderBy: desc(table.id) });
  await trigger();
  for (let i = 0; i < 400; i++) {
    const rows = await env.db.select().from(table).where(and(eq(table.type, 'process_message'), eq(table.status, 'done')));
    const done = rows.find((j) => j.id > (last?.id ?? 0) && j.payload.messageId === id);
    if (done) return done.result!;
    await delay(25);
  }
  assert.fail(`邮件 ${id} 处理超时`);
}

const reanalyze = (id: number) => processMail(id, () => request(`/api/v1/messages/${id}/reanalyze`, {}, 202, 'POST'));

before(async () => {
  env = await setup();
  browser = new Browser(env.base);
  await request('/api/auth/login', { username: 'alice', password: PASSWORD }, 200, 'POST');
  work = env.accounts.work.id;
  home = env.accounts.home.id;
  x.baseUrl = await endpoint('x');
  y.baseUrl = await endpoint('y');
  const [label] = await env.db.insert(env.schema.labels).values({
    i18n: { en: { name: 'Review', description: 'Needs review' } }, color: 'blue', source: 'manual',
  }).returning();
  labelId = label.id;
  jobs = await import('../src/services/jobs.js');
  await jobs.startJobs();
});

beforeEach(async () => {
  calls.length = peak = 0;
  const { settings, aiRequests, messageInsights, messageLabels, messages } = env.schema;
  await env.db.delete(settings).where(eq(settings.key, 'ai_budget'));
  await env.db.delete(aiRequests);
  await env.db.delete(messageInsights);
  await env.db.delete(messageLabels);
  await env.db.update(messages).set({ subject: 'Same mail', messageId: '<same@local.test>' });
  await request('/api/admin/ai', main);
  await request(analysis, { enabled: true, accountIds: null });
  await setModel(work, null);
  await setModel(home, null);
});

after(async () => {
  jobs?.stopJobs();
  for (const server of servers) server.close();
  await env?.close();
});

test('相同邮件按邮箱调用不同渠道，重新分析不改另一个邮箱的结果和标签', async () => {
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await setModel(work, small);
  await setModel(home, large);
  await processMail(a);
  await processMail(b);
  const original = await insight(b);
  assert.equal(original?.model, 'large');
  assert.equal((await labels(b))[0]?.labelId, labelId);
  assert.deepEqual(await labels(a), []);
  await reanalyze(a);
  assert.deepEqual(await insight(b), original);
  assert.equal((await labels(b))[0]?.labelId, labelId);
  await reanalyze(b);
  assert.deepEqual(calls, [
    { channel: 'x', model: 'small', effort: undefined }, { channel: 'y', model: 'large', effort: 'high' },
    { channel: 'x', model: 'small', effort: undefined }, { channel: 'y', model: 'large', effort: 'high' },
  ]);
  const usage = await env.db.select().from(env.schema.aiRequests).where(eq(env.schema.aiRequests.channelId, 'y'));
  assert.deepEqual(usage.map((r) => [r.purpose, r.model, r.cost]), [['classify', 'large', 0.04], ['classify', 'large', 0.04]]);
});

test('跟随默认的邮箱仍一起复用结果和 AI 标签', async () => {
  await request('/api/admin/ai', { ...main, channelId: 'y', model: 'large' });
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await processMail(a);
  assert.equal((await processMail(b)).copiedFrom, a);
  assert.equal((await labels(b))[0]?.labelId, labelId);
  assert.equal(calls.length, 1);
});

test('恢复默认不分享旧的独立结果，重新分析后才恢复默认副本复用', async () => {
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await setModel(work, large);
  await processMail(a);
  await setModel(work, null);
  assert.equal((await processMail(b)).copiedFrom, undefined);
  assert.deepEqual(await labels(b), []);
  assert.equal((await insight(b))?.model, 'default');
  await reanalyze(b);
  assert.equal((await insight(a))?.model, 'large');
  assert.equal((await labels(a))[0]?.labelId, labelId);
  assert.deepEqual((await reanalyze(a)).syncedCopies, [b]);
  assert.equal((await insight(a))?.usedMailboxModel, false);
  assert.deepEqual(await labels(a), []);
  assert.deepEqual(calls.map((c) => c.model), ['large', 'default', 'default', 'default']);
});

test('恢复默认后标签更新失败，分析结果和来源一起回滚，旧标签不会复制到其他邮箱', async () => {
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await setModel(work, large);
  await processMail(a);
  const old = await insight(a);
  assert.equal(old?.usedMailboxModel, true);
  await setModel(work, null);
  await env.db.execute(sql`
    CREATE FUNCTION fail_label_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'simulated label failure'; END $$;
    CREATE TRIGGER fail_label_delete BEFORE DELETE ON message_labels FOR EACH ROW EXECUTE FUNCTION fail_label_delete();
  `);
  try {
    assert.ok((await reanalyze(a)).aiError);
    assert.deepEqual(await insight(a), old);
    assert.equal((await labels(a))[0]?.labelId, labelId);
  } finally {
    await env.db.execute(sql`DROP FUNCTION fail_label_delete() CASCADE`);
  }
  assert.equal((await processMail(b)).copiedFrom, undefined);
  assert.deepEqual(await labels(b), []);
});

test('已有默认结果后改用独立配置，不再被默认副本同步，也不自动重跑历史邮件', async () => {
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await processMail(a);
  assert.equal((await processMail(b)).copiedFrom, a);
  const old = await insight(b);
  await setModel(home, large);
  await request('/api/admin/ai', main);
  assert.deepEqual((await request(analysis)).overrides, [{ accountId: home, ...large, error: null }]);
  assert.equal((await reanalyze(a)).syncedCopies, undefined);
  assert.deepEqual(await insight(b), old);
  assert.equal(calls.length, 2);
  await reanalyze(b);
  assert.equal((await insight(b))?.model, 'large');
  assert.equal((await insight(a))?.model, 'default');
});

test('自动范围、关闭开关和手动补做互相独立，默认渠道没有 Key 也可按邮箱补做', async () => {
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await setModel(home, large);
  await request(analysis, { enabled: true, accountIds: [work] });
  await processMail(a);
  await processMail(b);
  assert.equal(await insight(b), undefined);
  await request(analysis, { enabled: false, accountIds: null });
  await processMail(b);
  assert.equal(await insight(b), undefined);
  await processMail(b, () => request('/api/admin/ai/backfill', { accountIds: [home], limit: 1 }, 200, 'POST'));
  assert.deepEqual(calls.map((c) => c.model), ['default', 'large']);
  assert.equal((await insight(b))?.model, 'large');
});

test('拒绝无效邮箱、跨渠道模型和非法强度，删除模型或渠道后不改用默认服务', async () => {
  const b = env.messages.home.id;
  await setModel(999999, large, 404);
  await setModel(home, { ...small, model: 'large' }, 400);
  await setModel(home, { ...large, effort: 'unknown' }, 400);
  await setModel(home, large);
  await processMail(env.messages.work.id);
  for (const channels of [[x, { ...y, models: [] }], [x]]) {
    await request('/api/admin/ai', { ...main, channels });
    const { overrides } = await request(analysis);
    assert.match(overrides[0].error, /模型|渠道|model|channel/i);
    assert.match(String((await processMail(b)).aiError), /模型|渠道|model|channel/i);
    await request(`/api/v1/messages/${b}/reanalyze`, {}, 400, 'POST');
    await request('/api/admin/ai/backfill', { accountIds: [home] }, 400, 'POST');
    assert.equal(await insight(b), undefined);
  }
  assert.deepEqual(calls.map((c) => c.model), ['default']);
});

test('混合补做在排队前提示失效邮箱，不会部分提交', async () => {
  await setModel(home, large);
  await request('/api/admin/ai', { ...main, channels: [x] });
  const count = await env.db.$count(env.schema.jobs);
  const { error } = await request('/api/admin/ai/backfill', { limit: 2 }, 400, 'POST');
  assert.match(error, /未加入队列|No messages were queued/);
  assert.ok(error.includes(env.accounts.home.name));
  assert.equal(await env.db.$count(env.schema.jobs), count);
});

test('上游拒绝已保存的模型，保留失败记录，不换渠道重试', async () => {
  await request('/api/admin/ai', { ...main, channels: [x, { ...y, models: ['retired'] }] });
  await setModel(home, { ...large, model: 'retired' });
  const result = await processMail(env.messages.home.id);
  assert.match(String(result.aiError), /retired/);
  assert.deepEqual(calls, [{ channel: 'y', model: 'retired', effort: 'high' }]);
  const entry = await env.db.query.aiRequests.findFirst();
  assert.equal(entry?.ok, false);
  assert.equal(entry?.channelId, 'y');
  assert.equal(await insight(env.messages.home.id), undefined);
});

test('标签补打按邮箱解析，同名模型也不能跨渠道复用', async () => {
  await request('/api/admin/ai', { ...main, channels: [x, { ...y, models: ['default'] }] });
  await setModel(home, { ...large, model: 'default' });
  const a = env.messages.work.id;
  const b = env.messages.home.id;
  await processMail(a);
  await processMail(b);
  assert.deepEqual(calls.map((c) => c.channel), ['x', 'y']);
  await env.db.delete(env.schema.messageLabels);
  await env.db.insert(env.schema.messageLabels).values({ messageId: a, labelId, source: 'manual' });
  await processMail(b, () => request(`/api/admin/labels/${labelId}/backfill`, { days: 30 }, 200, 'POST'));
  assert.deepEqual(calls.map((c) => c.channel), ['x', 'y', 'y']);
  assert.equal((await labels(a))[0]?.source, 'manual');
  assert.equal((await labels(b))[0]?.source, 'ai');
});

test('独立渠道并发上限与全局预算仍生效', async () => {
  await env.db.update(env.schema.messages).set({ messageId: null });
  await setModel(work, large);
  await setModel(home, large);
  const budget = await import('../src/services/ai-budget.js');
  await budget.saveAiBudget({ daily: 0.08, monthly: null, warningPercent: 80 });
  await Promise.all([processMail(env.messages.work.id), processMail(env.messages.home.id)]);
  assert.equal(peak, 1);
  assert.equal((await budget.getAiBudget()).daily.spent, 0.08);
  await setModel(home, null);
  await request(`/api/v1/messages/${env.messages.home.id}/reanalyze`, {}, 409, 'POST');
  assert.equal(calls.length, 2);
});
