/**
 * 同一封邮件收到多个邮箱（issue #9）：AI 分析结果跨邮箱复用、重新分析同步到副本、推送只发一次、日报周报只算一次。
 * AI 用本机的假 OpenAI 兼容接口，只统计分类调用次数；推送只统计排进队列的 notify 任务，不真正投递。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { after, before, beforeEach, describe, test } from './tenant-test.js';
import { Browser, PASSWORD, setup, obtainTokens, type Env } from './helpers.js';

let env: Env;
let jobsMod: typeof import('../src/services/jobs.js');
let reportsMod: typeof import('../src/services/reports.js');
let aiServer: http.Server;
let channelId: number;
const folderIds: Record<'work' | 'home', number> = { work: 0, home: 0 };

// ---- 假 AI：每次分类调用返回不同的摘要，便于分辨是复用的还是重新调用的 ----
const ai = { calls: 0, priority: 'high', needsReply: true };
let beforeResponse: (() => Promise<void>) | undefined;
let selectedLabels: string[] = [];
function startFakeAi() {
  aiServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      ai.calls++;
      await beforeResponse?.();
      const out = {
        category: 'work',
        priority: ai.priority,
        summary: `摘要 #${ai.calls}`,
        needs_reply: ai.needsReply,
        verification_codes: [],
        amounts: [],
        due_date: null,
        tracking_numbers: [],
        action_items: [`待办 #${ai.calls}`],
        labels: selectedLabels,
      };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    });
  });
  return new Promise<number>((r) => aiServer.listen(0, '127.0.0.1', () => r((aiServer.address() as AddressInfo).port)));
}

let uid = 1000;
async function addCopy(account: 'work' | 'home', o: { messageId: string; from?: string; subject?: string; date?: Date; threadId?: string }) {
  const [m] = await env.db
    .insert(env.schema.messages)
    .values({
      accountId: env.accounts[account].id,
      folderId: folderIds[account],
      uid: uid++,
      threadId: o.threadId ?? `t-${uid}`,
      messageId: o.messageId,
      subject: o.subject ?? '季度预算评审',
      fromAddress: o.from ?? 'boss@corp.example',
      fromName: 'Boss',
      textBody: '请周五前回复',
      date: o.date ?? new Date(Date.now() - 3600_000),
    })
    .returning();
  return m!;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`等待超时：${what}`);
}

/** 排一个 process_message 任务，等它跑完，返回任务结果 */
async function processMessage(id: number, payload: Record<string, unknown> = {}) {
  const before = await env.db.select({ id: env.schema.jobs.id }).from(env.schema.jobs);
  const seen = new Set(before.map((j) => j.id));
  await jobsMod.enqueue('process_message', { messageId: id, ...payload });
  return waitFor(async () => {
    const rows = await env.db
      .select()
      .from(env.schema.jobs)
      .where(and(eq(env.schema.jobs.type, 'process_message'), eq(env.schema.jobs.status, 'done')));
    const job = rows.find((j) => !seen.has(j.id) && Number(j.payload.messageId) === id);
    return job && (job.result as Record<string, unknown>);
  }, `邮件 ${id} 处理完成`);
}

const insightOf = (id: number) => env.db.query.messageInsights.findFirst({ where: (i, { eq }) => eq(i.messageId, id) });
const notifyJobs = async () =>
  (await env.db.select().from(env.schema.jobs).where(eq(env.schema.jobs.type, 'notify'))).filter((j) => Number(j.payload.channelId) === channelId);

before(async () => {
  env = await setup();
  const port = await startFakeAi();
  const aiMod = await import('../src/services/ai.js');
  jobsMod = await import('../src/services/jobs.js');
  reportsMod = await import('../src/services/reports.js');
  await import('../src/services/pipeline.js');
  await aiMod.saveAiSettings({
    enabled: true,
    channels: [
      {
        id: 't',
        name: 'fake',
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'x',
        models: ['fake'],
        modelsSyncedAt: null,
        prices: {},
        priceRate: 1,
      },
    ],
    channelId: 't',
    model: 'fake',
    effort: 'low',
    assistantChannelId: null,
    assistantModel: null,
    assistantEffort: null,
    translateChannelId: null,
    translateModel: null,
    translateLanguage: '',
    analysisEnabled: true,
    accountIds: null,
  });
  const { encryptChannelConfig } = await import('../src/services/notify.js');
  const [ch] = await env.db
    .insert(env.schema.channels)
    .values({ userId: env.users.alice.id,
      name: 'test',
      type: 'dingtalk',
      configEnc: encryptChannelConfig({ webhook: 'http://127.0.0.1:9/robot' }),
      events: ['message.important', 'message.received'],
    })
    .returning();
  channelId = ch!.id;
  for (const k of ['work', 'home'] as const) {
    const f = await env.db.query.folders.findFirst({ where: (f, { eq }) => eq(f.accountId, env.accounts[k].id) });
    folderIds[k] = f!.id;
  }
  await jobsMod.startJobs();
});

after(async () => {
  jobsMod?.stopJobs();
  aiServer?.close();
  await env?.close();
});

beforeEach(() => {
  ai.calls = 0;
  ai.priority = 'high';
  ai.needsReply = true;
});

describe('AI 分析跨邮箱复用', () => {
  test('另一个邮箱的副本已分析过：复用结果，不再调用 AI，推送只发一次', async () => {
    const a = await addCopy('work', { messageId: '<same-1@corp.example>' });
    const b = await addCopy('home', { messageId: '<same-1@corp.example>' });
    const notifyBefore = (await notifyJobs()).length;

    const ra = await processMessage(a.id);
    assert.equal(ai.calls, 1);
    assert.deepEqual(ra.notified, [channelId]);

    const rb = await processMessage(b.id);
    assert.equal(ai.calls, 1, '第二份不调用 AI');
    assert.equal(rb.copiedFrom, a.id);
    assert.equal(rb.notified, undefined, '已经为第一份推送过，不再推送');
    assert.deepEqual(rb.notifiedByCopy, [channelId]);

    const [ia, ib] = [await insightOf(a.id), await insightOf(b.id)];
    assert.equal(ib?.summary, ia?.summary);
    assert.deepEqual(ib?.extracted.actionItems, ia?.extracted.actionItems);
    assert.equal((await notifyJobs()).length, notifyBefore + 1);
  });

  test('两份同时到达：串行处理，只调用一次 AI、推送一次', async () => {
    const a = await addCopy('work', { messageId: '<same-2@corp.example>' });
    const b = await addCopy('home', { messageId: '<same-2@corp.example>' });
    const notifyBefore = (await notifyJobs()).length;
    await Promise.all([processMessage(a.id), processMessage(b.id)]);
    assert.equal(ai.calls, 1);
    assert.equal((await notifyJobs()).length, notifyBefore + 1);
  });

  test('Message-ID 相同但发件人或主题不同：不复用', async () => {
    const a = await addCopy('work', { messageId: '<forged@corp.example>' });
    const b = await addCopy('home', { messageId: '<forged@corp.example>', from: 'attacker@evil.example' });
    const c = await addCopy('home', { messageId: '<forged@corp.example>', subject: '别的主题' });
    await processMessage(a.id);
    const rb = await processMessage(b.id);
    const rc = await processMessage(c.id);
    assert.equal(ai.calls, 3);
    assert.equal(rb.copiedFrom, undefined);
    assert.equal(rc.copiedFrom, undefined);
    assert.notEqual((await insightOf(b.id))?.summary, (await insightOf(a.id))?.summary);
  });

  test('发件人地址大小写不同仍算同一封', async () => {
    const a = await addCopy('work', { messageId: '<case@corp.example>', from: 'Boss@Corp.Example' });
    const b = await addCopy('home', { messageId: '<case@corp.example>', from: 'boss@corp.example' });
    await processMessage(a.id, { analyzeOnly: true });
    const rb = await processMessage(b.id, { analyzeOnly: true });
    assert.equal(ai.calls, 1);
    assert.equal(rb.copiedFrom, a.id);
  });

  test('重新分析同步更新已分析过的副本', async () => {
    const a = await addCopy('work', { messageId: '<re@corp.example>' });
    const b = await addCopy('home', { messageId: '<re@corp.example>' });
    await processMessage(a.id, { analyzeOnly: true });
    await processMessage(b.id, { analyzeOnly: true });
    assert.equal(ai.calls, 1);

    const r = await processMessage(a.id, { analyzeOnly: true, reanalyze: true });
    assert.equal(ai.calls, 2);
    assert.deepEqual(r.syncedCopies, [b.id]);
    const [ia, ib] = [await insightOf(a.id), await insightOf(b.id)];
    assert.equal(ia?.summary, '摘要 #2');
    assert.equal(ib?.summary, '摘要 #2');
  });
});

describe('日报周报跨邮箱去重', () => {
  test('同一封邮件只算一次，按邮箱的统计各算各的；任何一份回复过就不算待回复', async () => {
    const day = new Date(Date.now() - 400 * 86400_000);
    const start = reportsMod.startOfDay(day);
    const until = reportsMod.addDays(start, 1);
    const at = new Date(start.getTime() + 10 * 3600_000);

    const a = await addCopy('work', { messageId: '<report@corp.example>', date: at });
    const b = await addCopy('home', { messageId: '<report@corp.example>', date: at });
    // 伪造的 Message-ID（发件人不同）单独算
    await addCopy('home', { messageId: '<report@corp.example>', date: at, from: 'other@else.example' });
    await processMessage(a.id, { analyzeOnly: true });
    await processMessage(b.id, { analyzeOnly: true });

    let data = await reportsMod.collectReportData(start, until, reportsMod.addDays(start, -1));
    assert.equal(data.received, 2);
    assert.equal(data.important.filter((i) => i.subject === '季度预算评审' && i.from === 'Boss').length, 1);
    assert.equal(data.needsReply.filter((i) => i.subject === '季度预算评审' && i.from === 'Boss').length, 1);
    const byAccount = Object.fromEntries(data.byAccount.map((r) => [r.accountId, r.received]));
    assert.equal(byAccount[env.accounts.work.id], 1);
    assert.equal(byAccount[env.accounts.home.id], 2);

    // 从另一个邮箱回复过
    await env.db.update(env.schema.messages).set({ answered: true }).where(eq(env.schema.messages.id, b.id));
    data = await reportsMod.collectReportData(start, until, reportsMod.addDays(start, -1));
    assert.equal(data.needsReply.filter((i) => i.subject === '季度预算评审' && i.from === 'Boss').length, 0);
  });
});

describe('全部邮箱视图合并副本', () => {
  const ALL = { system: true as const };

  test('同一封邮件在全部邮箱视图里合成一条，单个邮箱里各显示各的', async () => {
    const mail = await import('../src/services/mail.js');
    const subject = '合并视图测试';
    const a = await addCopy('work', { messageId: '<merge@corp.example>', subject, date: new Date() });
    const b = await addCopy('home', { messageId: '<merge@corp.example>', subject, date: new Date() });
    // 伪造的 Message-ID（发件人不同）不合并
    const c = await addCopy('home', { messageId: '<merge@corp.example>', subject, date: new Date(), from: 'other@else.example' });
    await env.db.update(env.schema.messages).set({ seen: true }).where(eq(env.schema.messages.id, a.id));

    const all = (await mail.listThreads({ scope: ALL, view: 'inbox', limit: 100 })).items.filter((t) => t.subject === subject);
    assert.equal(all.length, 2);
    const row = all.find((t) => t.threadId !== c.threadId)!;
    const other = row.threadId === a.threadId ? b.threadId : a.threadId;
    assert.deepEqual(row.copyThreadIds, [other]);
    assert.deepEqual([...row.accountIds].sort(), [env.accounts.work.id, env.accounts.home.id].sort());
    assert.equal(row.unread, true, '副本未读也算未读');
    assert.equal(all.find((t) => t.threadId === c.threadId)!.copyThreadIds, undefined);

    const work = (await mail.listThreads({ scope: ALL, view: 'inbox', accountId: env.accounts.work.id, limit: 100 })).items.filter(
      (t) => t.subject === subject,
    );
    assert.equal(work.length, 1);
    assert.equal(work[0]!.copyThreadIds, undefined);
    assert.equal(work[0]!.unread, false);

    // 打开会话时能拿到副本会话；API Key 只能看一个邮箱时看不到另一个邮箱的副本
    assert.deepEqual((await mail.getThread(ALL, a.threadId))?.copyThreadIds, [b.threadId]);
    assert.deepEqual((await mail.getThread({ accountIds: [env.accounts.work.id] }, a.threadId))?.copyThreadIds, []);
    const scoped = (await mail.listThreads({ scope: { accountIds: [env.accounts.home.id] }, view: 'inbox', limit: 100 })).items.filter(
      (t) => t.subject === subject,
    );
    assert.equal(scoped.length, 2);
    assert.ok(scoped.every((t) => !t.copyThreadIds));
  });

  test('一个邮箱的会话后来多了一封回复：另一个邮箱的会话并进去', async () => {
    const mail = await import('../src/services/mail.js');
    const subject = '包含合并测试';
    const t0 = Date.now() - 60_000;
    const workThread = `work-${uid}`;
    const homeThread = `home-${uid}`;
    // 两个邮箱都有原邮件和第一封回复，home 那边后来又多了一封回复
    for (const [account, threadId] of [
      ['work', workThread],
      ['home', homeThread],
    ] as const) {
      await addCopy(account, { messageId: '<contain-1@corp.example>', subject, threadId, date: new Date(t0) });
      await addCopy(account, {
        messageId: '<contain-2@corp.example>',
        subject: `Re: ${subject}`,
        from: 'alice@corp.example',
        threadId,
        date: new Date(t0 + 1000),
      });
    }
    await addCopy('home', { messageId: '<contain-3@corp.example>', subject: `Re: ${subject}`, threadId: homeThread, date: new Date(t0 + 2000) });

    const rows = (await mail.listThreads({ scope: ALL, view: 'all', q: `subject:"${subject}"`, limit: 100 })).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.threadId, homeThread);
    assert.deepEqual(rows[0]!.copyThreadIds, [workThread]);
    assert.deepEqual((await mail.getThread(ALL, homeThread))?.copyThreadIds, [workThread]);
    assert.equal((await mail.getThread(ALL, homeThread))?.copiesFlagged, false);

    // 只有另一个邮箱的副本带星标：打开的会话也要显示为已加星标，只能看 home 时看不到
    await env.db
      .update(env.schema.messages)
      .set({ flagged: true })
      .where(and(eq(env.schema.messages.threadId, workThread), eq(env.schema.messages.messageId, '<contain-1@corp.example>')));
    assert.equal((await mail.getThread(ALL, homeThread))?.copiesFlagged, true);
    assert.equal((await mail.getThread({ accountIds: [env.accounts.home.id] }, homeThread))?.copiesFlagged, false);

    // 单个邮箱里各显示各的
    const work = (await mail.listThreads({ scope: ALL, view: 'all', accountId: env.accounts.work.id, q: `subject:"${subject}"`, limit: 100 })).items;
    assert.deepEqual(
      work.map((t) => t.threadId),
      [workThread],
    );
  });
});

test('模型返回前过户，丢弃分析结果、旧标签和规则动作', async () => {
  const { db, schema: s, accounts: { work }, users: { alice, bob } } = env;
  const m = await addCopy('work', { messageId: '<moved@example.test>' });
  const [label] = await db.insert(s.labels).values({ userId: alice.id, i18n: { en: { name: 'Private', description: 'Private' } }, color: 'blue', source: 'manual' }).returning();
  const [rule] = await db.insert(s.rules).values({ userId: alice.id, name: 'private', conditions: [{ field: 'subject', op: 'contains', value: m.subject }], actions: [{ type: 'notify', channelId }] }).returning();
  const notices = (await notifyJobs()).length;
  selectedLabels = [`L${label!.id}`];
  beforeResponse = async () => {
    await db.update(s.accounts).set({ userId: bob.id }).where(eq(s.accounts.id, work.id));
  };
  try {
    assert.ok((await processMessage(m.id)).skipped);
    assert.equal(ai.calls, 1);
    assert.equal(await insightOf(m.id), undefined);
    assert.equal(await db.$count(s.messageLabels, eq(s.messageLabels.messageId, m.id)), 0);
    assert.equal((await db.query.rules.findFirst({ where: eq(s.rules.id, rule!.id) }))?.matchCount, 0);
    assert.equal((await notifyJobs()).length, notices);
    const labels = await import('../src/services/labels.js');
    await assert.rejects(labels.setMessageLabels({ accountIds: [work.id] }, m.id, { add: [label!.id] }), { status: 404 });
    await db.insert(s.messageLabels).values({ messageId: m.id, labelId: label!.id, source: 'ai' });
    assert.equal((await labels.labelsForMessages([m.id])).size, 0);
    assert.deepEqual(await labels.messageLabelIds(m.id), []);
  } finally {
    beforeResponse = undefined;
    selectedLabels = [];
    await db.update(s.accounts).set({ userId: alice.id }).where(eq(s.accounts.id, work.id));
    await db.delete(s.rules).where(eq(s.rules.id, rule!.id));
    await db.delete(s.labels).where(eq(s.labels.id, label!.id));
  }
});

test('受限密钥重新分析只同步原始与当前范围的交集，模型返回前吊销则不写入', async () => {
  const { db, schema: s, apiKey, accounts: { work, home } } = env;
  const a = await addCopy('work', { messageId: '<scoped@example.test>' });
  const b = await addCopy('home', { messageId: a.messageId! });
  await processMessage(b.id, { analyzeOnly: true });
  const original = await insightOf(b.id);
  assert.ok(original);
  const key = eq(s.apiKeys.id, apiKey.row.id);
  const { sha256 } = await import('../src/lib/crypto.js');
  for (const { initial, revoke, rotate } of [
    { initial: [work.id], revoke: false },
    { initial: [work.id, home.id], revoke: false },
    { initial: [work.id], revoke: true },
    { initial: [work.id], rotate: true },
  ]) {
    await db.update(s.apiKeys).set({ scopes: ['read', 'organize'], accountIds: initial, revokedAt: null }).where(key);
    const previous = await insightOf(a.id);
    const before = ai.calls;
    beforeResponse = async () => {
      if (rotate) {
        await db.update(s.apiKeys).set({ keyHash: sha256('rotated') }).where(key);
        return;
      }
      await db.update(s.apiKeys).set(revoke ? { revokedAt: new Date() } : { accountIds: initial.length === 1 ? null : [work.id] }).where(key);
    };
    try {
      const response = await fetch(env.base + `/api/v1/messages/${a.id}/reanalyze`, {
        method: 'POST', headers: { authorization: `Bearer ${apiKey.value}` },
      });
      assert.equal(response.status, 202);
      const job = await waitFor(async () => {
        const rows = await db.select().from(s.jobs).where(eq(s.jobs.type, 'process_message')).orderBy(s.jobs.id);
        const latest = rows.at(-1);
        return latest?.status === 'done' && latest;
      }, '受限分析任务完成');
      assert.deepEqual(job.payload.grant, { userId: env.users.alice.id, accountIds: initial, apiKeyId: apiKey.row.id, apiKeyVersion: sha256(apiKey.row.keyHash) });
      assert.equal(ai.calls, before + 1);
      assert.deepEqual(await insightOf(b.id), original);
      if (revoke || rotate) assert.deepEqual(await insightOf(a.id), previous);
      else assert.notEqual((await insightOf(a.id))?.summary, previous?.summary);
    } finally { beforeResponse = undefined; }
  }
});

test('OAuth 授权在任务入队后收窄或吊销，执行时不恢复原范围', async () => {
  const { mailboxGrant } = await import('../src/services/mailbox-access.js');
  const { resolveOAuthToken } = await import('../src/oauth/resource.js');
  const { access_token } = await obtainTokens(env, { scope: 'mail:read mail:organize' });
  const grant = mailboxGrant((await resolveOAuthToken(access_token!))!);
  const { db, schema: s } = env;
  const row = eq(s.mcpAuthorizations.id, grant.authorizationId!);
  const m = await addCopy('home', { messageId: '<denied@example.test>' });
  await db.update(s.mcpAuthorizations).set({ accountIds: [env.accounts.work.id] }).where(row);
  assert.ok((await processMessage(m.id, { grant, analyzeOnly: true, reanalyze: true })).skipped);
  await db.update(s.mcpAuthorizations).set({ accountIds: null, revokedAt: new Date() }).where(row);
  assert.ok((await processMessage(m.id, { grant, analyzeOnly: true, reanalyze: true })).skipped);
  assert.equal(ai.calls, 0);
  assert.equal(await insightOf(m.id), undefined);
});

test('个人分析页仅返回渠道、服务商和接口主机名，不暴露接口路径或密钥', async () => {
  const browser = new Browser(env.base);
  await browser.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'bob', password: PASSWORD }) });
  const { ai } = await (await browser.request('/api/admin/ai/analysis')).json();
  assert.deepEqual(ai, { enabled: true, hasApiKey: true, model: 'fake', channelName: 'fake', provider: 'openai', hostname: (aiServer.address() as AddressInfo).address });
});
