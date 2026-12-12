import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { apiKeys, ssoSessions, users } from '../db/schema.js';
import { sha256, signSession, verifySession } from '../lib/crypto.js';
import { adoptUserLocale, t } from '../i18n/index.js';
import { challenge401, challenge403, resolveOAuthToken } from '../oauth/resource.js';
import { OAUTH_SCOPES, type OAuthScope } from '../oauth/scopes.js';
import { activeUser, forOperation, resolveScope, withTenant } from '../services/tenancy.js';
import type { Scope } from '../services/mail.js';

export type AuthContext = {
  kind: 'session' | 'apiKey' | 'oauth';
  userId: number;
  role?: 'admin' | 'member';
  // 内部权限：read / organize / draft / send / automation / admin
  scopes: string[];
  scope: Scope;
  apiKeyId?: number;
  apiKeyVersion?: string;
  // MCP OAuth 授权（kind === 'oauth'）：scopes 为 mail:* 形式
  oauth?: { authorizationId: number; clientId: string; scopes: OAuthScope[] };
  // 规则等系统内部发起的操作，用于审计日志
  actor?: string;
};

export type AppEnv = { Variables: { auth: AuthContext } };

const sessionUsers = new WeakMap<Context, NonNullable<Awaited<ReturnType<typeof activeUser>>>>();
const verifiedSso = new WeakMap<Context, { id: string; expiresAt: number }>();
const COOKIE = 'dm_session';
const SESSION_SCOPES = ['read', 'organize', 'draft', 'send', 'automation', 'admin'];
export const SESSION_TTL = 30 * 24 * 3600;
export const passwordChangeRequired = (c: Context) => c.json({ error: 'password_change_required' }, 403);

/** 由认证状态变更立即唤醒或中断本进程里的流。 */
type StreamRegistration = { close: () => void; session: boolean; ssoId?: string };
const streams = new Map<number, Set<StreamRegistration>>();
export function onSessionRevoked(c: Context<AppEnv>, close: () => void) {
  const { userId, kind } = c.var.auth;
  let current = streams.get(userId);
  if (!current) streams.set(userId, current = new Set());
  const session = kind === 'session';
  const sso = session ? verifiedSso.get(c) : undefined;
  let timer: NodeJS.Timeout | undefined;
  const entry = { close: () => { unwatch(); close(); }, session, ssoId: sso?.id };
  current.add(entry);
  const unwatch = () => {
    clearTimeout(timer);
    current.delete(entry);
    if (current.size === 0 && streams.get(userId) === current) streams.delete(userId);
  };
  if (sso) {
    // 空闲事件流和持续输出的助手都要按时断开。30 天超过 Node 单次定时器上限。
    const expire = () => {
      const remaining = sso.expiresAt - Date.now();
      if (remaining <= 0) entry.close();
      else timer = setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref();
    };
    expire();
  }
  return unwatch;
}
export function disconnectUserStreams(userId: number, only: 'sessions' | ReadonlySet<string> | undefined = undefined) {
  const current = streams.get(userId);
  for (const entry of current ?? []) {
    if (only === 'sessions' && !entry.session) continue;
    if (only && only !== 'sessions' && (!entry.ssoId || !only.has(entry.ssoId))) continue;
    entry.close();
  }
}

/** 监听连接中断时关闭存量流，避免接收不到吊销通知的流继续保持打开。 */
export function disconnectAllUserStreams() {
  for (const userId of streams.keys()) disconnectUserStreams(userId);
}

// pv 是密码哈希和会话纪元的指纹：改密码或退出登录后，旧会话（包括其他设备上、被复制走的）全部失效
type SessionPayload = { uid: number; exp: number; pv: string; ssoSessionId?: string };
// 改密码和退出登录都会让纪元加一，所以纪元相同就意味着密码哈希也相同
type SessionState = { passwordHash: string; sessionEpoch: number };

// 纪元为 0 时保持旧算法，升级后已登录的会话不受影响
const sessionVersion = (u: SessionState) => sha256(u.sessionEpoch ? `${u.passwordHash}:${u.sessionEpoch}` : u.passwordHash).slice(0, 16);
export const forgetSessions = (userId: number) => { versions.delete(userId); };
const versions = new Map<number, { epoch: number; v: string }>();

/**
 * 更新缓存的会话指纹，只允许往前走：纪元不小于缓存里的才覆盖。
 * 读数据库和写缓存之间可能插进一次退出登录，晚到的旧数据不能把撤销后的状态改回去。
 */
export function remember(userId: number, u: SessionState) {
  const cur = versions.get(userId);
  if (!cur || u.sessionEpoch >= cur.epoch) versions.set(userId, { epoch: u.sessionEpoch, v: sessionVersion(u) });
  return versions.get(userId)!.v;
}

const loadSessionState = (userId: number) =>
  db.query.users.findFirst({ where: eq(users.id, userId), columns: { passwordHash: true, sessionEpoch: true, disabledAt: true, breakGlass: true, unclaimed: true } });

/**
 * 签发前重读会话状态。刚验证过本地密码时可用最新纪元签发，前提是密码哈希仍相同。
 * SSO 和解绑等来源必须沿用验证时的纪元，避免旧身份在保护启用后得到新会话。
 */
export async function issueSession(c: Context, verified: { id: number; passwordHash: string; sessionEpoch: number }, proof?: 'password' | { ssoSessionId: string }): Promise<boolean> {
  const ssoSessionId = typeof proof === 'object' ? proof.ssoSessionId : undefined;
  const userId = verified.id;
  const user = await loadSessionState(userId);
  if (!user || user.disabledAt || (ssoSessionId && user.breakGlass) || user.passwordHash !== verified.passwordHash) return false;
  if (proof !== 'password' && user.sessionEpoch !== verified.sessionEpoch) return false;
  const session = ssoSessionId ? await db.query.ssoSessions.findFirst({
    where: and(eq(ssoSessions.id, ssoSessionId), eq(ssoSessions.userId, userId)),
    columns: { expiresAt: true },
  }) : undefined;
  if (ssoSessionId && !session) return false;
  const now = Date.now();
  const localExpiry = now + SESSION_TTL * 1000;
  const expiresAt = Math.min(localExpiry, session?.expiresAt.getTime() ?? localExpiry);
  const maxAge = Math.floor((expiresAt - now) / 1000);
  if (maxAge <= 0) return false;
  if (user.unclaimed) {
    const [claimed] = await db.update(users).set({ unclaimed: false }).where(and(
      eq(users.id, userId), eq(users.sessionEpoch, user.sessionEpoch), isNull(users.disabledAt),
    )).returning({ id: users.id });
    if (!claimed) return false;
  }
  remember(userId, user);
  const token = signSession({ uid: userId, exp: Math.floor(expiresAt / 1000), pv: sessionVersion(user), ...(ssoSessionId ? { ssoSessionId } : {}) } satisfies SessionPayload);
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge,
  });
  return true;
}

/** 改密和解绑只更新会话指纹，不能把 SSO 换成独立的本地会话。 */
export async function reissueSession(c: Context, user: SessionState & { id: number }) {
  const sso = verifiedSso.get(c);
  const issued = await issueSession(c, user, sso ? { ssoSessionId: sso.id } : undefined);
  if (!issued) clearSession(c);
  return issued;
}

export function clearSession(c: Context) {
  deleteCookie(c, COOKIE, { path: '/' });
}

/** 让这个用户已签发的所有会话失效（退出登录时调用），只删 cookie 挡不住被复制走的会话 */
export async function revokeSessions(c: Context, userId: number) {
  const user = await db.transaction(async (tx) => {
    if (!(await lockVerifiedSession(c, tx, { allowTemporary: true }))) return null;
    const [updated] = await tx.update(users)
      .set({ sessionEpoch: sql`${users.sessionEpoch} + 1` }).where(eq(users.id, userId))
      .returning({ passwordHash: users.passwordHash, sessionEpoch: users.sessionEpoch });
    return updated;
  });
  if (!user) return false;
  remember(userId, user);
  disconnectUserStreams(userId, 'sessions');
  return true;
}

function sessionPayload(c: Context) {
  const token = getCookie(c, COOKIE);
  return token ? verifySession<SessionPayload>(token) : null;
}

export async function readSession(c: Context, fresh = false): Promise<number | null> {
  const payload = sessionPayload(c);
  if (!payload || payload.exp <= Date.now() / 1000) return null;
  const cached = fresh ? undefined : sessionUsers.get(c);
  const user = cached ?? await activeUser(payload.uid);
  if (!user || (payload.ssoSessionId && user.breakGlass) || !payload.pv || payload.pv !== remember(payload.uid, user)) return null;
  if (payload.ssoSessionId) {
    if (!cached) {
      const session = await db.query.ssoSessions.findFirst({
        where: and(eq(ssoSessions.id, payload.ssoSessionId), eq(ssoSessions.userId, payload.uid)),
        columns: { id: true, expiresAt: true },
      });
      if (!session) return null;
      verifiedSso.set(c, { id: session.id, expiresAt: Math.min(payload.exp * 1000, session.expiresAt.getTime()) });
    }
    if (verifiedSso.get(c)!.expiresAt <= Date.now()) return null;
  }
  sessionUsers.set(c, user);
  return payload.uid;
}

export const verifiedSessionUser = (c: Context) => sessionUsers.get(c);

/** 在签发凭证的事务里锁定用户行，确保重设密码前通过的认证无法创建新凭证。 */
export async function lockVerifiedSession(c: Context, tx: Parameters<Parameters<typeof db.transaction>[0]>[0], options?: { allowTemporary?: boolean }) {
  const verified = sessionUsers.get(c);
  if (!verified) return false;
  await tx.execute(sql`SELECT 1 FROM users WHERE id = ${verified.id} FOR UPDATE`);
  const current = await tx.query.users.findFirst({ where: eq(users.id, verified.id) });
  if (!current || current.disabledAt || (current.mustChangePassword && !options?.allowTemporary) || current.sessionEpoch !== verified.sessionEpoch) return false;
  const payload = sessionPayload(c);
  if (!payload || payload.exp <= Date.now() / 1000) return false;
  const ssoId = payload.ssoSessionId;
  return !ssoId || (!current.breakGlass && Boolean(await tx.query.ssoSessions.findFirst({
    where: and(eq(ssoSessions.id, ssoId), eq(ssoSessions.userId, verified.id), gt(ssoSessions.expiresAt, new Date())),
    columns: { id: true },
  })));
}

export function restrictTemporarySessions(): MiddlewareHandler {
  return async (c, next) => {
    const { path, method } = c.req;
    if (/^\/(api|mcp|oauth|scim|\.well-known)(\/|$)/.test(path)
      && !(((method === 'GET' || method === 'HEAD') && path === '/api/auth/status')
        || (method === 'PUT' && path === '/api/auth/account')
        || (method === 'POST' && path === '/api/auth/logout'))
      && await readSession(c) && sessionUsers.get(c)?.mustChangePassword) return passwordChangeRequired(c);
    await next();
  };
}

async function resolveApiKey(token: string, shared = false): Promise<AuthContext | null> {
  const key = await db.query.apiKeys.findFirst({
    where: and(eq(apiKeys.keyHash, sha256(token)), isNull(apiKeys.revokedAt)),
  });
  if (!key) return null;
  const user = await activeUser(key.userId);
  if (!user || user.mustChangePassword) return null;
  // 每分钟最多更新一次最后使用时间
  void db
    .update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(and(eq(apiKeys.id, key.id), sql`(${apiKeys.lastUsedAt} IS NULL OR ${apiKeys.lastUsedAt} < now() - interval '1 minute')`))
    .catch(() => {});
  return {
    kind: 'apiKey',
    userId: key.userId,
    role: user.role,
    scopes: key.scopes,
    scope: await resolveScope(key.userId, key.accountIds, shared && key.accountIds !== null),
    apiKeyId: key.id,
    apiKeyVersion: sha256(key.keyHash),
  };
}

const oauthScopeFor = (internal: string) =>
  (Object.keys(OAUTH_SCOPES) as OAuthScope[]).find((s) => OAUTH_SCOPES[s].internal === internal);
const bearerToken = (header: string) => /^Bearer +([A-Za-z0-9\-._~+/]+=*) *$/i.exec(header)?.[1];

/** SSE 连接握手后仍会存活，推送前重新校验原始凭证及邮箱范围。 */
export async function revalidateEventScope(c: Context<AppEnv>): Promise<Scope | null> {
  const auth = c.var.auth;
  if (auth.kind === 'session') return await readSession(c, true) === auth.userId && !sessionUsers.get(c)?.mustChangePassword ? resolveScope(auth.userId) : null;
  const token = bearerToken(c.req.header('authorization') ?? '');
  if (auth.kind !== 'apiKey' || !token) return null;
  const current = await resolveApiKey(token, true);
  return current?.userId === auth.userId && current.apiKeyId === auth.apiKeyId && current.scopes.includes('read') ? current.scope : null;
}

/**
 * 会话 Cookie 或 Bearer 令牌。凭证选择规则：
 * - 只要带了 Authorization 头，就只按 Bearer 令牌认证；格式不对或令牌无效直接 401，不回退到 Cookie
 * - dm_ 开头是 API Key；其他令牌只有 opts.oauth（/mcp）且启用了 MCP OAuth 时才按 OAuth access token 校验
 * - 没有 Authorization 头时才使用网页会话；不同凭证不会合并权限
 */
export function requireAuth(scope?: string, opts: { oauth?: boolean; shared?: boolean } = {}): MiddlewareHandler<AppEnv> {
  const oauthEnabled = () => Boolean(opts.oauth && config.mcpOAuth.enabled);
  const deny = (c: Parameters<MiddlewareHandler<AppEnv>>[0], error?: { code: 'invalid_token' | 'invalid_request'; description: string }) => {
    if (oauthEnabled()) c.header('WWW-Authenticate', challenge401(error));
    return c.json({ error: error ? error.code : 'unauthorized' }, 401);
  };
  return async (c, next) => {
    const header = c.req.header('authorization');
    let auth: AuthContext | null = null;
    if (header !== undefined) {
      const token = bearerToken(header);
      if (!token) return deny(c, { code: 'invalid_request', description: 'Authorization header must use the Bearer scheme' });
      if (token.startsWith('dm_')) auth = await resolveApiKey(token, opts.shared);
      else if (oauthEnabled()) auth = await resolveOAuthToken(token);
      if (!auth) return deny(c, { code: 'invalid_token', description: 'The access token is invalid, expired or revoked' });
    } else {
      const uid = await readSession(c);
      if (uid) auth = { kind: 'session', userId: uid, role: sessionUsers.get(c)!.role, scopes: SESSION_SCOPES, scope: await resolveScope(uid, null, opts.shared === true) };
    }
    if (!auth) return deny(c);
    await adoptUserLocale(auth.userId);
    if (scope && !auth.scopes.includes(scope)) {
      if (auth.kind === 'oauth') {
        const need = oauthScopeFor(scope);
        if (need && oauthEnabled()) c.header('WWW-Authenticate', challenge403([need], `This request requires the ${need} scope`));
        return c.json({ error: 'insufficient_scope', scope: need }, 403);
      }
      return c.json({ error: t().common.apiKeyMissingScope(scope) }, 403);
    }
    // 会话请求的写操作要求自定义请求头，防 CSRF
    if (auth.kind === 'session' && c.req.method !== 'GET' && c.req.header('x-damail') !== '1') {
      return c.json({ error: 'missing x-damail header' }, 403);
    }
    c.set('auth', auth);
    await withTenant(auth.scope, next);
  };
}

/** 仅允许网页登录态（账户管理、API Key 管理） */
export function requireSession(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    // 同一次请求经过多个路由模块的中间件时复用已解析的身份与邮箱范围。
    const existing = c.get('auth');
    if (existing?.kind === 'session') return withTenant(existing.scope, next);
    const uid = await readSession(c);
    if (!uid) return c.json({ error: 'unauthorized' }, 401);
    await adoptUserLocale(uid);
    if (c.req.method !== 'GET' && c.req.header('x-damail') !== '1') {
      return c.json({ error: 'missing x-damail header' }, 403);
    }
    const user = sessionUsers.get(c)!;
    const auth: AuthContext = { kind: 'session', userId: uid, role: user.role, scopes: SESSION_SCOPES, scope: await resolveScope(uid, null, false) };
    c.set('auth', auth);
    await withTenant(auth.scope, next);
  };
}

/** 在 requireAuth 之后使用，要求额外的权限 */
export function requireScope(scope: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.var.auth.scopes.includes(scope)) return c.json({ error: t().common.missingScope(scope) }, 403);
    const auth = c.var.auth;
    const narrowed = forOperation(auth.scope, scope);
    c.set('auth', { ...auth, scope: narrowed });
    await withTenant(narrowed, next);
  };
}

export function actorOf(auth: AuthContext) {
  if (auth.actor) return auth.actor;
  if (auth.kind === 'apiKey') return `key:${auth.apiKeyId}`;
  if (auth.kind === 'oauth') return `oauth:${auth.oauth?.authorizationId}`;
  return `user:${auth.userId}`;
}

/** 实例管理权限与邮箱访问范围独立，管理员也需经持有人委派。 */
export function requireAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.var.auth?.role !== 'admin') return c.json({ error: 'admin_required' }, 403);
    await next();
  };
}

/** 仅从有效签名会话读取 SSO 来源，密码登录签发的新会话不会继承。 */
export async function readSsoSessionId(c: Context) {
  if (!(await readSession(c))) return undefined;
  return sessionPayload(c)?.ssoSessionId;
}
