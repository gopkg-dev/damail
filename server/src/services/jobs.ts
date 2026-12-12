import { and, eq, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, channels, jobs, messages, users } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { lockGrantedAccounts, type MailboxGrant } from './mailbox-access.js';
import { maybeUserId, tenantScope, withTenant, withUser } from './tenancy.js';

type Handler = (payload: Record<string, unknown>, ctx: { attempt: number; lastAttempt: boolean }) => Promise<Record<string, unknown> | void>;

const handlers = new Map<string, { run: Handler; maxAttempts: number }>();
const TICK_MS = 1000;
const CONCURRENCY = 4;
const KEEP_DAYS = 14;

export function registerJob(type: string, run: Handler, maxAttempts = 3) {
  handlers.set(type, { run, maxAttempts });
}

export async function enqueue(type: string, payload: Record<string, unknown>, delayMs = 0) {
  // 手动分析固定发起者和当时的具体范围，不能像自动同步任务一样随邮箱移交。
  if (type === 'process_message' && payload.analyzeOnly && !payload.grant && maybeUserId()) {
    payload = { ...payload, grant: { userId: maybeUserId(), accountIds: tenantScope().accountIds ?? [] } };
  }
  const userId = await jobOwner(payload) ?? maybeUserId();
  await db.insert(jobs).values({ type, payload: { ...payload, ...(userId ? { userId } : {}) }, runAt: new Date(Date.now() + delayMs) });
  wake();
}

/** 可重试的错误（网络、限流），其余错误直接失败 */
export class RetryableError extends Error {}

/** 暂时没有处理能力（例如 AI 排队已满）：稍后重新排队，不消耗重试次数 */
export class DeferredError extends RetryableError {
  readonly delayMs: number = 30_000;
}

let timer: NodeJS.Timeout | null = null;
let running = 0;
let woken = false;

function wake() {
  woken = true;
  if (timer) void tick();
}

async function runOne(job: typeof jobs.$inferSelect) {
  const handler = handlers.get(job.type);
  try {
    if (!handler) throw new Error(L(`未知任务类型 ${job.type}`, `Unknown job type ${job.type}`));
    const userId = await jobOwner(job.payload);
    const executed = userId ? await withUser(userId, async () => {
      const run = () => handler.run(job.payload, { attempt: job.attempts, lastAttempt: job.attempts >= handler.maxAttempts });
      const grant = job.payload.grant as MailboxGrant | undefined;
      if (!grant) return { result: await run() };
      const accountIds = await db.transaction((tx) => lockGrantedAccounts(tx, grant, tenantScope().accountIds ?? [], 'organize'));
      return { result: await withTenant({ userId, accountIds }, run) };
    }) : undefined;
    if (!executed && userId && await db.query.users.findFirst({ where: eq(users.id, userId), columns: { id: true } }))
      throw new DeferredError('user_disabled');
    const result = executed ? executed.result ?? null : { skipped: 'owner_deleted' };
    await db
      .update(jobs)
      .set({ status: 'done', result, error: null, finishedAt: new Date() })
      .where(eq(jobs.id, job.id));
  } catch (err) {
    const message = (err as Error).message || String(err);
    if (err instanceof DeferredError) {
      // 推迟后重新排队，领取时加上的那次尝试退回去；加一点随机，避免同时堆回来
      await db
        .update(jobs)
        .set({ status: 'queued', error: message, attempts: sql`${jobs.attempts} - 1`, runAt: new Date(Date.now() + err.delayMs + Math.random() * 10_000) })
        .where(eq(jobs.id, job.id));
      return;
    }
    const retry = err instanceof RetryableError && job.attempts < (handler?.maxAttempts ?? 1);
    await db
      .update(jobs)
      .set(
        retry
          ? { status: 'queued', error: message, runAt: new Date(Date.now() + 30_000 * 2 ** (job.attempts - 1)) }
          : { status: 'failed', error: message, finishedAt: new Date() },
      )
      .where(eq(jobs.id, job.id));
    if (!retry) console.warn(`[jobs] ${job.type}#${job.id} 失败：${message}`);
  }
}

async function tick() {
  woken = false;
  const slots = CONCURRENCY - running;
  if (slots <= 0) return;
  const due = await db
    .update(jobs)
    .set({ status: 'running', attempts: sql`${jobs.attempts} + 1` })
    .where(sql`${jobs.id} IN (SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now() ORDER BY run_at, id LIMIT ${slots} FOR UPDATE SKIP LOCKED)`)
    .returning()
    .catch((err) => (console.warn('[jobs] 领取任务失败', err), []));
  for (const job of due) {
    running++;
    void runOne(job).finally(() => {
      running--;
      if (woken || due.length === slots) void tick();
    });
  }
}

export async function startJobs() {
  // 上次退出时还在运行的任务重新排队（任务本身是幂等的）
  await db.update(jobs).set({ status: 'queued' }).where(eq(jobs.status, 'running'));
  await db.delete(jobs).where(and(sql`${jobs.status} IN ('done', 'failed')`, lt(jobs.createdAt, new Date(Date.now() - KEEP_DAYS * 86400_000))));
  timer = setInterval(() => void tick(), TICK_MS);
}

export function stopJobs() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** 关联资源是最终依据，不能信任旧任务里可能已过期的用户或邮箱范围。 */
async function jobOwner(payload: Record<string, unknown>): Promise<number | undefined> {
  if (payload.grant) return (payload.grant as MailboxGrant).userId;
  if (payload.messageId) {
    const m = await db.query.messages.findFirst({ where: eq(messages.id, Number(payload.messageId)), columns: { accountId: true } });
    if (!m) return undefined;
    return (await db.query.accounts.findFirst({ where: eq(accounts.id, m.accountId), columns: { userId: true } }))?.userId;
  }
  if (payload.accountId) return (await db.query.accounts.findFirst({ where: eq(accounts.id, Number(payload.accountId)), columns: { userId: true } }))?.userId;
  if (payload.channelId) return (await db.query.channels.findFirst({ where: eq(channels.id, Number(payload.channelId)), columns: { userId: true } }))?.userId;
  return Number(payload.userId) || undefined;
}
