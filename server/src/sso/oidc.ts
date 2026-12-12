import { constants, createHash, createPublicKey, verify } from 'node:crypto';
import { config } from '../config.js';
import { decryptSecret } from '../lib/crypto.js';
import { isPrivateAddress, safeRequest, type SafeRequest } from '../lib/safe-fetch.js';
import { isIP } from 'node:net';
import type { IdentityProvider } from './schema.js';

export class SsoError extends Error {
  constructor(readonly code: string, readonly status: 400 | 401 | 403 | 404 | 409 | 502 = 400) { super(code); }
}
export type Claims = Record<string, unknown> & { sub: string; iss: string; aud: string | string[]; iat: number; exp: number; sid?: string };
export type Discovery = {
  issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string;
  userinfo_endpoint?: string; end_session_endpoint?: string; token_endpoint_auth_methods_supported?: string[];
};
type Jwk = { kty?: string; crv?: string; n?: string; e?: string; x?: string; y?: string; d?: string } & { kid?: string; alg?: string; use?: string; key_ops?: string[] };
type CacheEntry<T> = { expires: number; refreshAfter: number; retryAfter: number; value?: T; pending?: Promise<T> };
const discoveryCache = new Map<string, CacheEntry<Discovery>>();
const jwksCache = new Map<string, CacheEntry<Jwk[]>>();
const TTL = 5 * 60_000;
const REFRESH_INTERVAL = 30_000;
const CLOCK = 60;
export const MAX_LOGOUT_AGE = 300;

function cachedRequest<T>(cache: Map<string, CacheEntry<T>>, key: string, refresh: boolean, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  let entry = cache.get(key);
  if (!entry) {
    for (const [name, cached] of cache) {
      if (!cached.pending && cached.expires <= now && cached.retryAfter <= now) cache.delete(name);
    }
    entry = { expires: 0, refreshAfter: 0, retryAfter: 0 };
    cache.set(key, entry);
  }
  const current = entry;
  if (current.value !== undefined && current.expires > now && (!refresh || current.refreshAfter > now || current.retryAfter > now)) return Promise.resolve(current.value);
  if (current.pending) return current.pending;
  if (current.retryAfter > now) return Promise.reject(new SsoError('idp_request_failed', 502));
  if (refresh && current.value !== undefined) current.refreshAfter = now + REFRESH_INTERVAL;
  current.pending = load().then((value) => {
    current.value = value;
    current.expires = Date.now() + TTL;
    return value;
  }).catch((error) => {
    current.retryAfter = Date.now() + REFRESH_INTERVAL;
    throw error;
  }).finally(() => { current.pending = undefined; });
  return current.pending;
}

export function assertIdpUrl(value: string) {
  if (!URL.canParse(value)) throw new SsoError('invalid_idp_url');
  const u = new URL(value);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  // 管理员配置的企业 IdP 可以在内网；公网必须 HTTPS，禁止凭证、fragment 与非 HTTP 协议。
  const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (!isIP(host) && !host.includes('.')) || (isIP(host) && isPrivateAddress(host));
  if (u.username || u.password || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))) throw new SsoError('invalid_idp_url');
  return u;
}
export function redirectPath(value?: string) {
  if (!value) return '/';
  if (value.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(value)) throw new SsoError('invalid_redirect');
  let pathname = value.split(/[?#]/, 1)[0]!;
  // 检查多层编码的斜线、反斜线和控制字符，保留站内查询参数的原始编码。
  for (let depth = 0; depth < 5; depth++) {
    if (!pathname.startsWith('/') || pathname.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(pathname)) throw new SsoError('invalid_redirect');
    if (!/%[\da-f]{2}/i.test(pathname)) return value;
    try { pathname = decodeURIComponent(pathname); } catch { throw new SsoError('invalid_redirect'); }
  }
  throw new SsoError('invalid_redirect');
}
export const callbackUrl = (p: Pick<IdentityProvider, 'slug'>) => `${config.publicUrl}/api/auth/sso/${p.slug}/callback`;
export const backchannelUrl = (p: Pick<IdentityProvider, 'slug'>) => `${config.publicUrl}/api/auth/sso/${p.slug}/backchannel-logout`;

async function jsonRequest(url: string, options: Partial<SafeRequest> = {}) {
  assertIdpUrl(url);
  // 信任边界是仅管理员可写的 IdP 配置及其 discovery；明确允许企业内网，无重定向、限时、限响应大小。
  const res = await safeRequest({ ...options, url, allowPrivate: true, timeoutMs: 10_000, maxBytes: 512 * 1024 })
    .catch(() => { throw new SsoError('idp_request_failed', 502); });
  if (res.status !== 200) throw new SsoError('idp_request_failed', 502);
  try {
    const parsed: unknown = JSON.parse(res.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new SsoError('invalid_idp_response', 502); }
}
export function clearOidcCache() { discoveryCache.clear(); jwksCache.clear(); }
export async function discovery(p: Pick<IdentityProvider, 'issuer'>, refresh = false): Promise<Discovery> {
  return cachedRequest(discoveryCache, p.issuer, refresh, async () => {
    const raw = await jsonRequest(`${p.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    if (raw.issuer !== p.issuer) throw new SsoError('issuer_mismatch');
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint', 'end_session_endpoint']) {
      const value = raw[field];
      if (value === undefined && ['userinfo_endpoint', 'end_session_endpoint'].includes(field)) continue;
      if (typeof value !== 'string') throw new SsoError('invalid_discovery');
      assertIdpUrl(value);
    }
    if (raw.token_endpoint_auth_methods_supported !== undefined &&
      (!Array.isArray(raw.token_endpoint_auth_methods_supported) || !raw.token_endpoint_auth_methods_supported.every((method) => typeof method === 'string'))) {
      throw new SsoError('invalid_discovery');
    }
    return raw as Discovery;
  });
}
export async function jwks(url: string, refresh = false) {
  return cachedRequest(jwksCache, url, refresh, async () => {
    const raw = await jsonRequest(url);
    if (!Array.isArray(raw.keys) || !raw.keys.length || raw.keys.length > 100) throw new SsoError('invalid_jwks');
    return raw.keys.filter((k): k is Jwk => Boolean(k && typeof k === 'object' && !Array.isArray(k)));
  });
}
function decode(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new SsoError('invalid_token');
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new SsoError('invalid_token'); }
}
export async function verifyIdpToken(p: Pick<IdentityProvider, 'issuer' | 'clientId'>, token: string, opts: { nonce?: string; logout?: boolean } = {}): Promise<Claims> {
  if (token.length > 64 * 1024) throw new SsoError('invalid_token');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[2]) throw new SsoError('invalid_token');
  const header = decode(parts[0]!);
  const claims = decode(parts[1]!);
  const alg = header.alg;
  if ((alg !== 'RS256' && alg !== 'ES256' && alg !== 'PS256') || header.crit !== undefined || header.b64 !== undefined) throw new SsoError('unsupported_algorithm');
  if ((header.kid !== undefined && (typeof header.kid !== 'string' || !header.kid || header.kid.length > 512)) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[2])) throw new SsoError('invalid_token');
  // 先拒绝不匹配的协议声明，所有数据仍需经过下方签名验证。
  const now = Date.now() / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== p.issuer) throw new SsoError('issuer_mismatch');
  if (aud.length !== 1 || aud[0] !== p.clientId) throw new SsoError('audience_mismatch');
  if (claims.azp !== undefined && claims.azp !== p.clientId) throw new SsoError('authorized_party_mismatch');
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat < 0 || claims.iat > now + CLOCK) throw new SsoError('invalid_issued_at');
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now - CLOCK || claims.exp <= claims.iat) throw new SsoError('expired_token');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf < 0 || claims.nbf > now + CLOCK || claims.nbf >= claims.exp)) throw new SsoError('invalid_not_before');
  const isIdentifier = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 512;
  if (opts.logout) {
    const events = claims.events;
    const event = events && typeof events === 'object' && !Array.isArray(events) ? (events as Record<string, unknown>)['http://schemas.openid.net/event/backchannel-logout'] : undefined;
    if (!event || typeof event !== 'object' || Array.isArray(event) || 'nonce' in claims ||
      (claims.sub !== undefined && !isIdentifier(claims.sub)) ||
      (claims.sid !== undefined && !isIdentifier(claims.sid)) ||
      !isIdentifier(claims.jti) || claims.iat < now - MAX_LOGOUT_AGE ||
      (claims.sub === undefined && claims.sid === undefined)) throw new SsoError('invalid_logout_token');
  } else {
    if (!isIdentifier(claims.sub) || (claims.sid !== undefined && !isIdentifier(claims.sid)) || 'events' in claims || header.typ === 'logout+jwt') throw new SsoError('invalid_subject');
    if (!opts.nonce || claims.nonce !== opts.nonce) throw new SsoError('nonce_mismatch');
  }
  const d = await discovery(p);
  const select = (keys: Jwk[]) => keys.filter((k) =>
    (header.kid === undefined || k.kid === header.kid) && (!k.alg || k.alg === alg) && (!k.use || k.use === 'sig') &&
    (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes('verify'))) && !k.d &&
    (alg === 'ES256' ? k.kty === 'EC' && k.crv === 'P-256' : k.kty === 'RSA'));
  let keys = select(await jwks(d.jwks_uri));
  // 密钥轮换时刷新 JWKS；绝不使用 JWT header 中的 jku/x5u 或内嵌 key。
  if (!keys.length) keys = select(await jwks(d.jwks_uri, true));
  if (keys.length !== 1) throw new SsoError('unknown_signing_key');
  try {
    const key = createPublicKey({ key: keys[0]!, format: 'jwk' });
    if (alg !== 'ES256' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
    const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), {
      key,
      ...(alg === 'ES256' ? { dsaEncoding: 'ieee-p1363' as const } : {}),
      ...(alg === 'PS256' ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : {}),
    }, Buffer.from(parts[2]!, 'base64url'));
    if (!ok) throw new Error();
  } catch { throw new SsoError('invalid_signature'); }
  return claims as Claims;
}
export async function exchangeCode(p: IdentityProvider, code: string, verifier: string, nonce: string) {
  const d = await discovery(p);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(p), code_verifier: verifier });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (p.clientSecretEnc) {
    const secret = decryptSecret(p.clientSecretEnc);
    const methods = d.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (methods.includes('client_secret_basic')) {
      const encode = (s: string) => new URLSearchParams({ v: s }).toString().slice(2);
      headers.authorization = `Basic ${Buffer.from(`${encode(p.clientId)}:${encode(secret)}`).toString('base64')}`;
    } else if (methods.includes('client_secret_post')) {
      form.set('client_id', p.clientId);
      form.set('client_secret', secret);
    } else throw new SsoError('unsupported_client_auth');
  } else form.set('client_id', p.clientId);
  const result = await jsonRequest(d.token_endpoint, { method: 'POST', headers, body: form.toString() });
  if (typeof result.id_token !== 'string') throw new SsoError('missing_id_token');
  const idClaims = await verifyIdpToken(p, result.id_token, { nonce });
  let claims: Record<string, unknown> = { ...idClaims };
  const verifyEmail = p.requireEmailVerified || p.allowedEmailDomains.length > 0;
  const needInfo = [p.claims.username, p.claims.email, p.claims.name, ...(p.adminGroups.length ? [p.claims.groups] : []), ...(verifyEmail ? ['email', 'email_verified'] : [])].some((name) => claimAt(claims, name) === undefined);
  if (needInfo && d.userinfo_endpoint && typeof result.access_token === 'string') {
    const info = await jsonRequest(d.userinfo_endpoint, { headers: { authorization: `Bearer ${result.access_token}`, accept: 'application/json' } });
    if (info.sub !== idClaims.sub) throw new SsoError('userinfo_subject_mismatch');
    claims = { ...info, ...idClaims };
    // email_verified 只证明同一来源的 email，不能给另一个来源或自定义邮箱背书。
    claims.email_verified = (idClaims.email_verified === true && idClaims.email === claims.email)
      || (info.email_verified === true && info.email === claims.email && idClaims.email_verified !== false);
  }
  return { claims, idClaims };
}
export function claimAt(claims: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(claims, name)) return claims[name];
  return name.split('.').reduce<unknown>((value, part) => value && typeof value === 'object' && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined, claims);
}
export const pkceChallenge = (value: string) => createHash('sha256').update(value).digest('base64url');
