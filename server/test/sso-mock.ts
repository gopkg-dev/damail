import { constants, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 真正的本机 IdP：授权码一次性消费，token 端点验证 PKCE，测试不访问外部服务。 */
export async function mockIdp() {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let issuer = '';
  const state = { alg: 'RS256', kid: 'rsa', key: rsa.privateKey, jwksRequests: 0, userinfoRequests: 0, jwksRotated: false, corruptPkce: false,
    claims: {} as Record<string, unknown>, userinfo: {} as Record<string, unknown>, omitClaims: [] as string[], forge: false, beforeTokenResponse: undefined as (() => Promise<void>) | undefined,
    expectedBasic: 'damail:secret',
    tokenAuthMethods: undefined as string[] | undefined, tokenAuthMethod: 'client_secret_basic' as 'client_secret_basic' | 'client_secret_post' | 'none' };
  const codes = new Map<string, URLSearchParams>();
  const jwt = (claims: Record<string, unknown>, options: { alg?: string; kid?: string; key?: KeyObject } = {}) => {
    const alg = options.alg ?? state.alg;
    const header = Buffer.from(JSON.stringify({ alg, kid: options.kid ?? state.kid })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const text = `${header}.${payload}`;
    const signature = alg === 'none' ? '' : sign('sha256', Buffer.from(text), { key: options.key ?? state.key, ...(alg === 'ES256' ? { dsaEncoding: 'ieee-p1363' as const } : {}), ...(alg === 'PS256' ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : {}) }).toString('base64url');
    return `${text}.${signature}`;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/.well-known/openid-configuration') return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, userinfo_endpoint: `${issuer}/userinfo`, end_session_endpoint: `${issuer}/logout`, token_endpoint_auth_methods_supported: state.tokenAuthMethods });
    if (url.pathname === '/jwks') {
      state.jwksRequests++;
      return json({ keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa', use: 'sig' }, { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec', use: 'sig' }, ...(state.jwksRotated ? [{ ...rotated.publicKey.export({ format: 'jwk' }), kid: 'rotated', use: 'sig' }] : [])] });
    }
    if (url.pathname === '/authorize') {
      const code = randomBytes(20).toString('hex');
      codes.set(code, url.searchParams);
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.searchParams.set('code', code); callback.searchParams.set('state', url.searchParams.get('state')!);
      res.writeHead(302, { location: callback.toString() }); return res.end();
    }
    if (url.pathname === '/token') {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const authorization = req.headers.authorization;
      if (/^Basic\s/i.test(authorization ?? '') && (form.has('client_id') || form.has('client_secret'))) return json({ error: 'invalid_request' }, 400);
      const validClient = state.tokenAuthMethod === 'client_secret_basic'
        ? authorization === `Basic ${Buffer.from(state.expectedBasic).toString('base64')}`
        : authorization === undefined && form.get('client_id') === 'damail' &&
          (state.tokenAuthMethod === 'client_secret_post' ? form.get('client_secret') === 'secret' : !form.has('client_secret'));
      if (!validClient) return json({ error: 'invalid_client' }, 401);
      const params = codes.get(form.get('code')!); codes.delete(form.get('code')!);
      if (!params || params.get('code_challenge_method') !== 'S256' || state.corruptPkce || params.get('code_challenge') !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') || form.get('redirect_uri') !== params.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
      await state.beforeTokenResponse?.();
      const now = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = { iss: issuer, aud: 'damail', sub: 'employee-1', iat: now, exp: now + 300, nonce: params.get('nonce'), preferred_username: 'employee', email: 'employee@example.com', email_verified: true, name: 'Employee', groups: [], sid: 'sid-1', ...state.claims };
      for (const key of state.omitClaims) delete claims[key];
      const token = jwt(claims, state.forge ? { key: rotated.privateKey } : {});
      return json({ id_token: token, access_token: 'mock-access', token_type: 'Bearer' });
    }
    if (url.pathname === '/userinfo') { state.userinfoRequests++; return json({ sub: state.claims.sub ?? 'employee-1', preferred_username: 'employee', email: 'employee@example.com', name: 'Employee', email_verified: true, ...state.userinfo }); }
    json({ error: 'not_found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { issuer, state, jwt, rsa, ec, rotated, reset() { Object.assign(state, { alg: 'RS256', kid: 'rsa', key: rsa.privateKey, claims: {}, userinfo: {}, omitClaims: [], corruptPkce: false, forge: false, beforeTokenResponse: undefined, expectedBasic: 'damail:secret', tokenAuthMethods: undefined, tokenAuthMethod: 'client_secret_basic' }); }, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}
