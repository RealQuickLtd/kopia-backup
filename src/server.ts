/** Dashboard HTTP API + static UI. Listens on localhost; reach it via Cloudflare Tunnel + Access. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Cron } from 'croner';
import { Hono, type Context } from 'hono';
import { stream } from 'hono/streaming';
import { Auth, type Identity } from './auth.ts';
import { NAME_RE, ProjectSchema, SettingsSchema, ValidationError, parseOrThrow } from './config.ts';
import { gitRoot } from './git.ts';
import { AlreadyRunningError, fmtBytes, newId, snapshotSummary } from './jobs.ts';
import { VERIFY_PROJECT } from './runs.ts';
import type { Service } from './service.ts';
import { collect } from './stage.ts';

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));
const VENDOR = fileURLToPath(new URL('../node_modules/htm/preact/standalone.module.js', import.meta.url));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429;
  constructor(status: HttpError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

type Vars = { Variables: { identity: Identity } };

export function createApp(service: Service, auth: Auth) {
  const { env, config, runs, kopia } = service.deps;
  const app = new Hono<Vars>();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...env.UI_ALLOWED_HOSTS]);

  // ---- security headers + DNS-rebinding protection
  app.use('*', async (c, next) => {
    const host = new URL(c.req.url).hostname.toLowerCase();
    if (!allowedHosts.has(host)) return c.text(`Host "${host}" is not allowed. Add it to UI_ALLOWED_HOSTS.`, 403);
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  });

  // ---- CSRF: every non-GET API call must carry a custom header (blocked cross-site by CORS)
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.header('x-requested-with') !== 'kopia-backup') return c.json({ error: 'missing X-Requested-With header' }, 403);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    if (err instanceof ValidationError) return c.json({ error: err.message }, 422);
    if (err instanceof AlreadyRunningError) return c.json({ error: err.message }, 409);
    console.error(`error API ${c.req.method} ${c.req.path}: ${err.stack ?? err.message}`);
    return c.json({ error: err.message }, 500);
  });

  // ---- auth endpoints (public)
  app.post('/api/auth/bypass', async (c) => {
    const { token } = await c.req.json<{ token?: string }>().catch(() => ({ token: undefined }));
    const r = auth.login(c, String(token ?? ''));
    if (r === 'ok') {
      console.log(`warn  emergency bypass login from ${c.req.header('cf-connecting-ip') ?? 'local'}`);
      return c.json({ ok: true });
    }
    if (r === 'rate-limited') throw new HttpError(429, 'too many attempts, wait 15 minutes');
    if (r === 'disabled') throw new HttpError(403, 'emergency access is disabled (ACCESS_BYPASS not set)');
    throw new HttpError(401, 'wrong token');
  });
  app.post('/api/auth/logout', (c) => {
    auth.logout(c);
    return c.json({ ok: true });
  });

  // ---- everything else under /api needs a signed-in user
  app.use('/api/*', async (c, next) => {
    const r = await auth.check(c);
    if (!r.ok) return c.json({ error: r.reason, bypass: auth.bypassEnabled }, 401);
    c.set('identity', r.identity);
    await next();
  });

  const nameParam = (c: Context) => {
    const n = c.req.param('name') ?? '';
    if (!NAME_RE.test(n)) throw new HttpError(400, 'bad project name');
    return n;
  };

  app.get('/api/me', (c) => c.json({ server: env.SERVER_NAME, identity: c.get('identity'), bypass: auth.bypassEnabled }));

  app.get('/api/overview', async (c) => {
    const { projects } = await config.listProjects();
    const settings = await config.getSettings();
    let snaps: Awaited<ReturnType<Service['snapshots']>> = [];
    try {
      snaps = await service.snapshots();
    } catch (err) {
      service.setRepoError((err as Error).message);
    }
    const since = Date.now() - 30 * 86_400_000;
    const rows = await Promise.all(
      projects.map(async (p) => {
        const mine = snaps.filter((s) => s.tags?.['tag:project'] === p.name);
        const recent = await runs.list(p.name, 120);
        const lastRun = recent.find((r) => r.status !== 'running') ?? null;
        const last = mine.at(-1);
        // Overdue = a scheduled run should have happened after the last snapshot, with an hour of slack.
        const dueAfterLast = last ? new Cron(p.schedule ?? settings.schedule, { timezone: env.TZ, paused: true }).nextRun(new Date(last.startTime)) : null;
        return {
          overdue: Boolean(p.enabled && dueAfterLast && dueAfterLast.getTime() < Date.now() - 3600_000),
          project: p,
          snapshotCount: mine.length,
          lastSnapshot: mine.length ? snapshotSummary(mine.at(-1)!) : null,
          lastRun,
          running: recent[0]?.status === 'running' ? recent[0] : null,
          days: dayStatuses(recent.filter((r) => r.kind === 'backup' && Date.parse(r.startedAt) >= since)),
        };
      }),
    );
    const lastVerify = (await runs.list(VERIFY_PROJECT, 5)).find((r) => r.status !== 'running') ?? null;
    return c.json({ server: env.SERVER_NAME, today: dayKey(new Date()), status: service.status(), projects: rows, lastVerify });
  });

  app.get('/api/projects/:name', async (c) => {
    const name = nameParam(c);
    const project = await config.getProject(name);
    if (!project) throw new HttpError(404, `project ${name} not found`);
    let snapshots: ReturnType<typeof snapshotSummary>[] = [];
    let repoError: string | null = null;
    try {
      snapshots = (await service.snapshots()).filter((s) => s.tags?.['tag:project'] === name).map(snapshotSummary).reverse();
    } catch (err) {
      repoError = (err as Error).message;
    }
    return c.json({
      project,
      snapshots,
      runs: await runs.list(name, 100),
      nextRun: service.status().nextRuns[name] ?? null,
      busy: service.isBusyWith(name),
      repoError,
    });
  });

  app.post('/api/projects', async (c) => {
    const p = await config.saveProject(await c.req.json(), { create: true });
    await service.reschedule();
    if (p.enabled) service.enqueue({ kind: 'backup', project: p.name, trigger: 'manual' });
    return c.json(p, 201);
  });

  app.put('/api/projects/:name', async (c) => {
    const name = nameParam(c);
    const body = await c.req.json<{ name?: string }>();
    if (body.name !== name) throw new HttpError(400, 'renaming a project is not supported (snapshots are tagged by name)');
    const p = await config.saveProject(body, { create: false });
    await service.reschedule();
    return c.json(p);
  });

  app.delete('/api/projects/:name', async (c) => {
    const name = nameParam(c);
    if (!(await config.getProject(name))) throw new HttpError(404, `project ${name} not found`);
    await config.deleteProject(name);
    await service.reschedule();
    return c.json({ ok: true, note: 'Config removed. Existing snapshots stay in the repository until retention removes them.' });
  });

  app.post('/api/projects/:name/run', async (c) => {
    const name = nameParam(c);
    if (!(await config.getProject(name))) throw new HttpError(404, `project ${name} not found`);
    return c.json({ result: service.enqueue({ kind: 'backup', project: name, trigger: 'manual' }) });
  });

  app.post('/api/verify', (c) => c.json({ result: service.enqueue({ kind: 'verify', project: VERIFY_PROJECT, trigger: 'manual' }) }));

  app.post('/api/preview', async (c) => {
    const draft = parseOrThrow(ProjectSchema, await c.req.json());
    const col = await collect(draft, env);
    const folders = new Map<string, { size: number; files: number }>();
    for (const e of col.entries) {
      const parts = e.rel.split('/');
      const key = parts[0] === 'extras' ? path.posix.dirname(e.rel) : parts.length > 2 ? parts.slice(0, 2).join('/') : 'project/';
      const cur = folders.get(key) ?? { size: 0, files: 0 };
      cur.size += e.size;
      cur.files++;
      folders.set(key, cur);
    }
    return c.json({
      git: col.git,
      files: col.entries.length,
      bytes: col.totalBytes,
      bytesHuman: fmtBytes(col.totalBytes),
      warnings: col.warnings,
      sqlite: col.entries.filter((e) => e.sqlite).map((e) => e.rel),
      folders: [...folders].map(([p, v]) => ({ path: p, ...v })).sort((a, b) => b.size - a.size).slice(0, 30),
      largest: [...col.entries].sort((a, b) => b.size - a.size).slice(0, 15).map((e) => ({ path: e.rel, size: e.size })),
    });
  });

  app.get('/api/check-path', async (c) => {
    const p = c.req.query('path') ?? '';
    if (!p.startsWith('/') || p.split('/').includes('..')) throw new HttpError(400, 'absolute path required');
    const st = await fsp.stat(p).catch(() => null);
    return c.json({ exists: Boolean(st), isDir: Boolean(st?.isDirectory()), isGit: st?.isDirectory() ? Boolean(await gitRoot(p)) : false });
  });

  app.get('/api/runs/:name/:id', async (c) => {
    const name = c.req.param('name');
    if (name !== VERIFY_PROJECT && !NAME_RE.test(name)) throw new HttpError(400, 'bad name');
    const run = await runs.get(name, c.req.param('id'));
    if (!run) throw new HttpError(404, 'run not found');
    return c.json(run);
  });

  app.get('/api/verify/runs', async (c) => c.json(await runs.list(VERIFY_PROJECT, 30)));

  app.get('/api/settings', async (c) => c.json(await config.getSettings()));

  app.put('/api/settings', async (c) => {
    const parsed = parseOrThrow(SettingsSchema, await c.req.json());
    await kopia.setRetention(parsed.retention); // apply to kopia first; only save if that worked
    const saved = await config.saveSettings(parsed);
    await service.reschedule();
    service.invalidateSnapshots();
    return c.json(saved);
  });

  // ---- download a snapshot as zip (whole snapshot, or just project/)
  let downloading = false;
  app.get('/api/snapshots/:id/download', async (c) => {
    const id = c.req.param('id');
    if (!/^[0-9a-f]{16,64}$/.test(id)) throw new HttpError(400, 'bad snapshot id');
    const part = c.req.query('part') === 'project' ? 'project' : 'all';
    const snap = (await service.snapshots(true)).find((s) => s.id === id);
    if (!snap) throw new HttpError(404, 'snapshot not found');
    if (downloading) throw new HttpError(409, 'another download is being prepared, try again in a moment');
    downloading = true;
    const project = snap.tags?.['tag:project'] ?? 'snapshot';
    const fileName = `${project}-${snap.startTime.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}${part === 'project' ? '-project' : ''}.zip`;
    const tmp = path.join(env.DATA_DIR, 'tmp', `${newId()}.zip`);
    try {
      await fsp.mkdir(path.dirname(tmp), { recursive: true, mode: 0o700 });
      await kopia.restore(part === 'project' ? `${id}/project` : id, tmp);
    } catch (err) {
      downloading = false;
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    const size = (await fsp.stat(tmp)).size;
    c.header('Content-Type', 'application/zip');
    c.header('Content-Length', String(size));
    c.header('Content-Disposition', `attachment; filename="${fileName}"`);
    return stream(c, async (s) => {
      try {
        for await (const chunk of fs.createReadStream(tmp)) await s.write(chunk as Uint8Array);
      } finally {
        downloading = false;
        await fsp.rm(tmp, { force: true });
      }
    });
  });

  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  // ---- static UI
  app.get('/vendor/preact-htm.js', async (c) => {
    c.header('Content-Type', MIME['.js']!);
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(await fsp.readFile(VENDOR));
  });
  app.get('*', async (c) => {
    const rel = c.req.path === '/' ? 'index.html' : decodeURIComponent(c.req.path.slice(1));
    const full = path.resolve(WEB_DIR, rel);
    const type = MIME[path.extname(full)];
    const target = full.startsWith(WEB_DIR) && type && fs.existsSync(full) ? full : path.join(WEB_DIR, 'index.html');
    c.header('Content-Type', MIME[path.extname(target)]!);
    c.header('Cache-Control', 'no-cache');
    return c.body(await fsp.readFile(target));
  });

  return app;
}

/** Worst status per day (YYYY-MM-DD, server local time) for the 30-day strip. */
function dayStatuses(list: { startedAt: string; status: string }[]): Record<string, string> {
  const rank: Record<string, number> = { success: 1, warning: 2, failed: 3 };
  const out: Record<string, string> = {};
  for (const r of list) {
    if (!rank[r.status]) continue;
    const key = dayKey(new Date(r.startedAt));
    if (!out[key] || rank[r.status]! > rank[out[key]!]!) out[key] = r.status;
  }
  return out;
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function startServer(service: Service, auth: Auth) {
  const app = createApp(service, auth);
  return serve({ fetch: app.fetch, hostname: service.deps.env.UI_HOST, port: service.deps.env.UI_PORT }, (info) => {
    console.log(`info  dashboard on http://${service.deps.env.UI_HOST}:${info.port}`);
  });
}
