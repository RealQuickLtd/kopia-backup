/**
 * Who may use the dashboard:
 *  1. Cloudflare Access: the signed JWT (Cf-Access-Jwt-Assertion) is verified against your team's
 *     public keys and audience; its email must be in ACCESS_MAILS.
 *  2. ACCESS_BYPASS: emergency login with a secret token (e.g. via `ssh -L 8080:localhost:8080`)
 *     when Cloudflare is down. Gives a 12h session cookie.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Env } from './env.ts';

export type Identity = { email: string; via: 'access' } | { email: null; via: 'bypass' };
export type AuthResult = { ok: true; identity: Identity } | { ok: false; reason: string };

const SESSION_COOKIE = 'kb_session';
const SESSION_HOURS = 12;

export class Auth {
  private env: Env;
  private jwks: ReturnType<typeof createRemoteJWKSet> | null;
  private sessionKey: Buffer | null;
  private failures: number[] = [];

  constructor(env: Env) {
    this.env = env;
    this.jwks = env.CF_ACCESS_TEAM_DOMAIN ? createRemoteJWKSet(new URL(`https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`)) : null;
    this.sessionKey = env.ACCESS_BYPASS ? createHash('sha256').update(`kb-session:${env.ACCESS_BYPASS}`).digest() : null;
  }

  get configured(): boolean {
    return Boolean((this.jwks && this.env.ACCESS_MAILS.length) || this.sessionKey);
  }

  get bypassEnabled(): boolean {
    return Boolean(this.sessionKey);
  }

  async check(c: Context): Promise<AuthResult> {
    let reason = 'not signed in';
    const token = c.req.header('cf-access-jwt-assertion') ?? getCookie(c, 'CF_Authorization');
    if (token && this.jwks && this.env.CF_ACCESS_AUD) {
      try {
        const { payload } = await jwtVerify(token, this.jwks, {
          issuer: `https://${this.env.CF_ACCESS_TEAM_DOMAIN}`,
          audience: this.env.CF_ACCESS_AUD,
        });
        const email = String(payload.email ?? '').toLowerCase();
        if (email && this.env.ACCESS_MAILS.includes(email)) return { ok: true, identity: { email, via: 'access' } };
        reason = `${email || 'this account'} is not in ACCESS_MAILS`;
      } catch {
        reason = 'Cloudflare Access token is invalid or expired';
      }
    }
    if (this.sessionKey && this.validSession(getCookie(c, SESSION_COOKIE))) return { ok: true, identity: { email: null, via: 'bypass' } };
    return { ok: false, reason };
  }

  /** Returns false when the token is wrong or too many attempts were made. */
  login(c: Context, token: string): 'ok' | 'wrong' | 'rate-limited' | 'disabled' {
    if (!this.sessionKey || !this.env.ACCESS_BYPASS) return 'disabled';
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < 15 * 60_000);
    if (this.failures.length >= 10) return 'rate-limited';
    const a = createHash('sha256').update(token).digest();
    const b = createHash('sha256').update(this.env.ACCESS_BYPASS).digest();
    if (!timingSafeEqual(a, b)) {
      this.failures.push(now);
      return 'wrong';
    }
    const exp = now + SESSION_HOURS * 3600_000;
    setCookie(c, SESSION_COOKIE, `${exp}.${this.sign(String(exp))}`, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: isHttps(c),
      path: '/',
      maxAge: SESSION_HOURS * 3600,
    });
    return 'ok';
  }

  logout(c: Context) {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
  }

  private sign(v: string) {
    return createHmac('sha256', this.sessionKey!).update(v).digest('base64url');
  }

  private validSession(cookie: string | undefined): boolean {
    if (!cookie) return false;
    const [exp, sig] = cookie.split('.');
    if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
    const expected = Buffer.from(this.sign(exp));
    const got = Buffer.from(sig);
    return expected.length === got.length && timingSafeEqual(expected, got);
  }
}

function isHttps(c: Context): boolean {
  return c.req.header('x-forwarded-proto') === 'https' || (c.req.header('cf-visitor') ?? '').includes('https') || c.req.url.startsWith('https:');
}
