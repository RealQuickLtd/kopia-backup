import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Auth } from '../src/auth.ts';
import { loadEnv } from '../src/env.ts';

const TEAM = 'myteam.cloudflareaccess.com';
const AUD = 'aud-tag-123';

test('Cloudflare Access JWT: allowed email passes, others and forgeries are rejected', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url instanceof Request ? url.url : url) === `https://${TEAM}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const env = loadEnv({
      SERVER_NAME: 's1',
      KOPIA_PASSWORD: 'x'.repeat(20),
      KOPIA_REPO_PATH: '/tmp/none',
      ACCESS_MAILS: 'Boss@Example.com, ops@example.com',
      CF_ACCESS_TEAM_DOMAIN: `https://${TEAM}/`,
      CF_ACCESS_AUD: AUD,
    });
    const auth = new Auth(env);
    const app = new Hono().get('/', async (c) => c.json(await auth.check(c)));
    const sign = (claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(opts.iss ?? `https://${TEAM}`)
        .setAudience(opts.aud ?? AUD)
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? '1h')
        .sign(opts.key ?? privateKey);
    const check = async (token: string) =>
      (await (await app.request('http://localhost/', { headers: { 'cf-access-jwt-assertion': token } })).json()) as { ok: boolean; reason?: string; identity?: { email: string } };

    const ok = await check(await sign({ email: 'boss@example.com' }));
    assert.equal(ok.ok, true);
    assert.equal(ok.identity?.email, 'boss@example.com');

    const notListed = await check(await sign({ email: 'intruder@example.com' }));
    assert.equal(notListed.ok, false);
    assert.match(notListed.reason!, /not in ACCESS_MAILS/);

    assert.equal((await check(await sign({ email: 'boss@example.com' }, { aud: 'other-app' }))).ok, false, 'wrong audience');
    assert.equal((await check(await sign({ email: 'boss@example.com' }, { iss: 'https://evil.cloudflareaccess.com' }))).ok, false, 'wrong issuer');
    assert.equal((await check(await sign({ email: 'boss@example.com' }, { exp: '-1m' }))).ok, false, 'expired');
    const other = await generateKeyPair('RS256');
    assert.equal((await check(await sign({ email: 'boss@example.com' }, { key: other.privateKey }))).ok, false, 'forged signature');
    assert.equal((await (await app.request('http://localhost/', { headers: { 'cf-access-authenticated-user-email': 'boss@example.com' } })).json()).ok, false, 'plain email header is not trusted');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('bypass: wrong tokens are rate limited, sessions are signed', async () => {
  const env = loadEnv({ SERVER_NAME: 's1', KOPIA_PASSWORD: 'x'.repeat(20), KOPIA_REPO_PATH: '/tmp/none', ACCESS_BYPASS: 'b'.repeat(32) });
  const auth = new Auth(env);
  const app = new Hono()
    .post('/login', async (c) => c.json({ r: auth.login(c, (await c.req.json()).token) }))
    .get('/', async (c) => c.json(await auth.check(c)));
  const login = (token: string) => app.request('http://localhost/login', { method: 'POST', body: JSON.stringify({ token }) });

  const good = await login('b'.repeat(32));
  const cookie = good.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const session = cookie.split(';')[0]!;
  assert.equal((await (await app.request('http://localhost/', { headers: { cookie: session } })).json()).ok, true);

  const [name, value] = session.split('=');
  const tampered = `${name}=${String(Date.now() + 1e9)}.${value!.split('.')[1]}`;
  assert.equal((await (await app.request('http://localhost/', { headers: { cookie: tampered } })).json()).ok, false, 'tampered expiry');

  for (let i = 0; i < 10; i++) assert.equal((await (await login('wrong')).json()).r, 'wrong');
  assert.equal((await (await login('b'.repeat(32))).json()).r, 'rate-limited');
});
