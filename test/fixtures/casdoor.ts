import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import type { MembershipConfig } from '../../src/cloud/membership-config.js';
import type { Subscription } from '../../src/cloud/casdoor.js';

/** 使用 Casdoor 官方字段与端点的本机夹具，模拟授权、付款状态和账号禁用；不连接外部 Cloud。 */
export async function casdoorFixture() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };
  const subscriptions = new Map<string, Subscription[]>();
  const disabled = new Set<string>();
  const approvals = new Map<string, string | null>();
  const refreshTokens = new Map<string, string>();
  const passwords = new Map([['alice', 'FixturePassword8!'], ['bob', 'FixturePassword8!']]);
  let issuer = '';
  let unavailable = false;
  const token = async (username: string, overrides: Record<string, unknown> = {}) => new SignJWT({ owner: 'endless', name: username,
    displayName: username, tokenType: 'access-token', ...overrides }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setSubject(`user-${username}`).setIssuer(issuer).setAudience('terminal-cloud').setIssuedAt().setExpirationTime(typeof overrides.exp === 'number' ? overrides.exp : '1h').sign(privateKey);
  const tokens = async (username: string) => {
    const refresh = randomUUID(); refreshTokens.set(refresh, username);
    return { access_token: await token(username), refresh_token: refresh, expires_in: 3600 };
  };
  const server = http.createServer((request, response) => {
    const run = async () => {
      const url = new URL(request.url!, issuer);
      const send = (data: unknown, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(data)); };
      if (unavailable) { send({ error: 'unavailable' }, 503); return; }
      if (url.pathname === '/.well-known/terminal-cloud/jwks') { send({ keys: [jwk] }); return; }
      if (url.pathname === '/api/signup') {
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const form = JSON.parse(Buffer.concat(chunks).toString());
        if (form.application !== 'terminal-cloud' || form.organization !== 'endless' || form.type !== 'signup' || form.password !== form.confirm) throw new Error('Invalid signup request');
        if (passwords.has(form.username)) { send({ status: 'error', msg: 'The user already exists' }); return; }
        passwords.set(form.username, form.password); send({ status: 'ok', data: `endless/${form.username}` }); return;
      }
      if (url.pathname === '/api/device-auth') {
        const code = randomUUID(); approvals.set(code, null);
        send({ device_code: code, user_code: code, verification_uri: `${issuer}/verify`, verification_uri_complete: `${issuer}/verify?user_code=${code}`, expires_in: 300, interval: 1 }); return;
      }
      if (url.pathname === '/verify') {
        const code = url.searchParams.get('user_code')!;
        if (approvals.has(code)) approvals.set(code, 'alice');
        response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>Fixture authorization</title><p>Authorization approved. Return to Terminal.</p>'); return;
      }
      if (url.pathname === '/pricing/endless/membership') {
        response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>Fixture checkout</title><p>Monthly and annual checkout fixture.</p>'); return;
      }
      if (url.pathname === '/api/login/oauth/access_token') {
        if (request.headers.authorization !== `Basic ${Buffer.from('terminal-cloud:fixture-secret').toString('base64')}`) { send({ error: 'invalid_client' }, 401); return; }
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const params = new URLSearchParams(Buffer.concat(chunks).toString());
        if (params.get('grant_type') === 'password') {
          const username = params.get('username')!;
          if (passwords.get(username) !== params.get('password') || disabled.has(username)) { send({ error: 'invalid_grant' }, 401); return; }
          send(await tokens(username)); return;
        }
        if (params.get('grant_type') === 'refresh_token') {
          const username = refreshTokens.get(params.get('refresh_token')!);
          if (!username) { send({ error: 'invalid_grant' }, 401); return; }
          refreshTokens.delete(params.get('refresh_token')!);
          send(await tokens(username)); return;
        }
        const code = params.get('device_code')!;
        if (!approvals.has(code)) { send({ error: 'expired_token' }, 401); return; }
        const username = approvals.get(code);
        if (!username) { send({ error: 'authorization_pending' }, 400); return; }
        approvals.delete(code); send(await tokens(username)); return;
      }
      if (url.pathname === '/api/get-user') {
        if (request.headers.authorization !== `Basic ${Buffer.from('terminal-cloud:fixture-secret').toString('base64')}`) { send({ status: 'error' }); return; }
        const id = url.searchParams.get('userId') ?? '', name = id.replace(/^user-/, '');
        if (url.searchParams.get('owner') !== 'endless' || !passwords.has(name) || id !== `user-${name}`) { send({ status: 'ok', data: null }); return; }
        send({ status: 'ok', data: { id, owner: 'endless', name, displayName: name, isForbidden: disabled.has(name), isDeleted: false } }); return;
      }
      if (url.pathname === '/api/get-subscriptions') {
        if (request.headers.authorization !== `Basic ${Buffer.from('terminal-cloud:fixture-secret').toString('base64')}`) { send({ status: 'error', msg: 'Unauthorized operation' }); return; }
        const username = url.searchParams.get('value');
        if (url.searchParams.get('owner') !== 'endless' || url.searchParams.get('field') !== 'user' || !username) throw new Error('Invalid subscription query');
        send({ status: 'ok', data: subscriptions.get(username) ?? [] }); return;
      }
      const auth = request.headers.authorization;
      if (!auth?.startsWith('Bearer ')) { send({ error: 'unauthorized' }, 401); return; }
      const { payload } = await jwtVerify(auth.slice(7), publicKey, { issuer, audience: 'terminal-cloud' });
      const username = String(payload.name);
      if (disabled.has(username)) { send({ error: 'unauthorized' }, 401); return; }
      if (url.pathname === '/api/userinfo') { send({ sub: payload.sub, name: username }); return; }
      send({ error: 'not_found' }, 404);
    };
    void run().catch(() => { response.writeHead(500); response.end('{}'); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: MembershipConfig = { origin: 'http://127.0.0.1', issuer, application: 'terminal-cloud', clientId: 'terminal-cloud', clientSecretEnv: 'ENDLESST_CASDOOR_TEST_SECRET', organization: 'endless', paymentsEnabled: true,
    free: { relayMonthlyBytes: 1024 * 1024 * 1024 }, plans: [
      { id: 'monthly', label: 'Monthly', casdoorPlan: 'monthly', priority: 1, checkoutUrl: `${issuer}/pricing/endless/membership`, relayMonthlyBytes: null },
      { id: 'annual', label: 'Annual', casdoorPlan: 'annual', priority: 2, checkoutUrl: `${issuer}/pricing/endless/membership`, relayMonthlyBytes: null },
    ] };
  const subscribe = (username: string, changes: Partial<Subscription> = {}) => {
    subscriptions.set(username, [{ owner: 'endless', user: username, plan: 'monthly', state: 'Active', startTime: new Date(Date.now() - 1000).toISOString(), endTime: new Date(Date.now() + 3600_000).toISOString(), ...changes }]);
  };
  return { issuer, config, token, tokens, subscriptions, disabled, subscribe, passwords,
    unavailable(value: boolean) { unavailable = value; },
    approveAll(username = 'alice') { for (const id of approvals.keys()) approvals.set(id, username); },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
