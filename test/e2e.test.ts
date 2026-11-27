/**
 * End-to-end against the bundled kopia binary (bin/kopia, from `npm ci`) with a local-folder repository.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { ConfigStore, type Project } from '../src/config.ts';
import { loadEnv, type Env } from '../src/env.ts';
import { backupProject, verifyRepository, type Deps } from '../src/jobs.ts';
import { Kopia } from '../src/kopia.ts';
import { RunStore } from '../src/runs.ts';
import { createApp } from '../src/server.ts';
import { Service } from '../src/service.ts';
import { collect, removeStage, stagePath } from '../src/stage.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
let root: string;
let env: Env;
let deps: Deps;
let project: Project;
let rawEnv: Record<string, string>;
const BYPASS = 'emergency-token-0123456789abcdef';

const sh = (cwd: string, ...a: string[]) => execFileSync(a[0]!, a.slice(1), { cwd, stdio: 'pipe' }).toString();

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-test-'));
  const proj = path.join(root, 'srv', 'my app'); // space in path on purpose
  await fsp.mkdir(path.join(proj, 'src'), { recursive: true });
  await fsp.mkdir(path.join(proj, 'node_modules/x'), { recursive: true });
  await fsp.mkdir(path.join(proj, 'uploads/2026'), { recursive: true });
  await fsp.mkdir(path.join(proj, 'readonly-dir'), { recursive: true });
  await fsp.writeFile(path.join(proj, '.gitignore'), 'node_modules/\n.env*\nuploads/\n*.log\n');
  await fsp.writeFile(path.join(proj, 'src/index.js'), 'console.log(1)\n');
  await fsp.writeFile(path.join(proj, 'src/weird name [1] $x.js'), 'odd\n');
  await fsp.writeFile(path.join(proj, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await fsp.writeFile(path.join(proj, 'readonly-dir/a.txt'), 'ro\n');
  await fsp.writeFile(path.join(proj, 'node_modules/x/i.js'), '1');
  await fsp.writeFile(path.join(proj, '.env'), 'SECRET=abc\n');
  await fsp.writeFile(path.join(proj, '.env.local'), 'SECRET=local\n');
  await fsp.writeFile(path.join(proj, 'uploads/2026/cat.jpg'), Buffer.alloc(200_000, 7));
  await fsp.writeFile(path.join(proj, 'debug.log'), 'noise');
  await fsp.symlink('src/index.js', path.join(proj, 'link.js'));
  sh(proj, 'git', 'init', '-q', '-b', 'main');
  sh(proj, 'git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  sh(proj, 'git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first');
  sh(proj, 'git', 'stash', 'list'); // make sure git works
  await fsp.writeFile(path.join(proj, 'src/index.js'), 'console.log(2)\n'); // uncommitted
  await fsp.chmod(path.join(proj, 'readonly-dir'), 0o555);

  await fsp.mkdir(path.join(root, 'etc/nginx/sites-available'), { recursive: true });
  await fsp.writeFile(path.join(root, 'etc/nginx/sites-available/my app'), 'server {}\n');

  rawEnv = {
    SERVER_NAME: 'test-1',
    KOPIA_PASSWORD: 'test-password-0123456789',
    KOPIA_REPO_PATH: path.join(root, 'repo'),
    DATA_DIR: path.join(root, 'data'),
    ACCESS_BYPASS: BYPASS,
    PATH: process.env.PATH!,
    HOME: process.env.HOME!,
  };
  env = loadEnv(rawEnv);
  deps = { env, kopia: new Kopia(env), config: new ConfigStore(env), runs: new RunStore(env) };
});

after(async () => {
  execFileSync('chmod', ['-R', 'u+w', root]);
  await fsp.rm(root, { recursive: true, force: true });
});

function cli(...args: string[]) {
  return execFileSync(process.execPath, ['src/cli.ts', ...args], { cwd: ROOT_DIR, env: rawEnv, stdio: 'pipe' }).toString();
}

test('init creates the repository', () => {
  const out = cli('init');
  assert.match(out, /created a new repository/);
  // a new repository gets OUR retention, not kopia's built-in defaults (latest 10, hourly 48, ...)
  assert.match(out, /retention set: keep latest 3, hourly 0, daily 7, weekly 4, monthly 6, yearly 2/);
  assert.ok(fs.existsSync(path.join(root, 'repo', 'kopia.repository.f')));
});

test('project config: JSON arrays, validation', async () => {
  project = await deps.config.saveProject(
    {
      name: 'my-app',
      folder: path.join(root, 'srv', 'my app'),
      include: ['.env', 'uploads/'],
      exclude: ['*.jpg'],
      extras: [path.join(root, 'etc/nginx/sites-available/my app'), path.join(root, 'etc/missing.conf')],
    },
    { create: true },
  );
  assert.equal(project.enabled, true);
  await assert.rejects(deps.config.saveProject({ name: 'Bad Name', folder: '/x' }, { create: true }), /lowercase/);
  await assert.rejects(deps.config.saveProject({ name: 'x', folder: 'relative' }, { create: true }), /absolute/);
  await assert.rejects(deps.config.saveProject({ name: 'x', folder: '/a/../etc' }, { create: true }), /\.\./);
  await assert.rejects(deps.config.saveProject({ name: 'x', folder: '/a', schedule: 'nope' }, { create: true }), /cron/);
});

test('collect: gitignore, .git included, include beats gitignore and exclude', async () => {
  const c = await collect(project, env);
  const rels = c.entries.map((e) => e.rel);
  assert.ok(c.git && c.git.branch === 'main' && c.git.dirty === 1);
  assert.ok(rels.includes('project/src/index.js'));
  assert.ok(rels.includes('project/src/weird name [1] $x.js'));
  assert.ok(rels.includes('project/.env'), 'include beats .gitignore');
  assert.ok(rels.includes('project/uploads/2026/cat.jpg'), 'include beats exclude');
  assert.ok(rels.includes('project/.git/HEAD'), '.git is backed up');
  assert.ok(rels.some((r) => r.startsWith('project/.git/objects/')));
  assert.ok(!rels.some((r) => r.includes('node_modules')));
  assert.ok(!rels.includes('project/debug.log'));
  assert.ok(rels.includes(`extras${root}/etc/nginx/sites-available/my app`));
  assert.ok(c.warnings.some((w) => w.includes('missing.conf')));
  assert.ok(c.warnings.some((w) => w.startsWith('.env.local exists')));
});

let firstSnap = '';

test('backup creates a tagged snapshot and cleans the stage', async () => {
  const s = await backupProject(deps, project, 'manual');
  assert.equal(s.status, 'warning', s.message); // uncommitted change, no upstream, missing extra
  assert.ok(s.snapshotId);
  firstSnap = s.snapshotId!;
  assert.ok(s.stats!.linked > 0, 'hard links used');
  assert.ok(!fs.existsSync(stagePath(env, 'my-app')), 'stage removed');
  const snaps = await deps.kopia.listSnapshots('my-app');
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]!.tags?.['tag:project'], 'my-app');
  assert.match(snaps[0]!.tags?.['tag:git'] ?? '', /^[0-9a-f]{12}$/);
  assert.equal(snaps[0]!.source.host, 'test-1');
  // original files untouched by staging/cleanup
  assert.equal(await fsp.readFile(path.join(root, 'srv/my app/.env'), 'utf8'), 'SECRET=abc\n');
  assert.equal((await fsp.stat(path.join(root, 'srv/my app/run.sh'))).mode & 0o777, 0o755);
  const runs = await deps.runs.list('my-app');
  assert.equal(runs[0]!.status, 'warning');
});

test('second backup is incremental and never rewrites .git/index', async () => {
  const index = path.join(root, 'srv/my app/.git/index');
  sh(path.join(root, 'srv/my app'), 'git', 'status'); // settle the index after the first run's hard links
  const inode = (await fsp.stat(index)).ino;
  await fsp.writeFile(path.join(root, 'srv/my app/src/index.js'), 'console.log(3)\n');
  const s = await backupProject(deps, project, 'manual');
  assert.equal((await fsp.stat(index)).ino, inode, 'backup must not modify the repository');
  assert.notEqual(s.status, 'failed', s.message);
  assert.ok(s.stats!.uploadedFiles < 10, `uploaded ${s.stats!.uploadedFiles} files`);
});

test('CLI restore gives back project (with .git), extras and meta', async () => {
  const to = path.join(root, 'restored');
  const out = cli('restore', 'my-app', '--to', to);
  assert.match(out, /sudo install/);
  const src = path.join(root, 'srv/my app');
  for (const rel of ['src/index.js', 'src/weird name [1] $x.js', '.env', 'uploads/2026/cat.jpg', 'run.sh', '.gitignore']) {
    assert.deepEqual(await fsp.readFile(path.join(to, rel)), await fsp.readFile(path.join(src, rel)), rel);
  }
  assert.equal((await fsp.stat(path.join(to, 'run.sh'))).mode & 0o777, 0o755);
  assert.equal(await fsp.readlink(path.join(to, 'link.js')), 'src/index.js');
  assert.ok(!fs.existsSync(path.join(to, 'node_modules')));
  assert.ok(fs.statSync(path.join(to, '.git/refs/tags')).isDirectory(), 'empty .git dirs are restored');
  // git works in the restored copy, with full history
  assert.match(sh(to, 'git', 'log', '--oneline'), /first/);
  assert.equal(sh(to, 'git', 'status', '--porcelain').trim(), 'M src/index.js');
  assert.ok(fs.existsSync(path.join(`${to}.restore`, 'extras', root, 'etc/nginx/sites-available/my app')));
  const git = JSON.parse(await fsp.readFile(path.join(`${to}.restore`, 'meta/git.json'), 'utf8'));
  assert.equal(git.branch, 'main');
  assert.throws(() => cli('restore', 'my-app', '--to', to), /not empty/);
  // restore an older snapshot by id
  const old = path.join(root, 'restored-old');
  cli('restore', 'my-app', '--to', old, '--at', firstSnap);
  assert.equal(await fsp.readFile(path.join(old, 'src/index.js'), 'utf8'), 'console.log(2)\n');
});

test('verify passes on a healthy repository', async () => {
  const s = await verifyRepository(deps, 100, 'manual');
  assert.equal(s.status, 'success', s.message);
});

test('a missing folder fails loudly and leaves no stage behind', async () => {
  const s = await backupProject(deps, { ...project, folder: path.join(root, 'nope') }, 'manual');
  assert.equal(s.status, 'failed');
  assert.match(s.message, /does not exist/);
  assert.ok(!fs.existsSync(stagePath(env, 'my-app')));
});

test('stage removal never touches originals (read-only dirs)', async () => {
  await removeStage(env, 'my-app');
  assert.ok(fs.existsSync(path.join(root, 'srv/my app/readonly-dir/a.txt')));
});

test('dashboard API: auth, host check, CSRF, CRUD, download', async () => {
  const service = new Service(deps);
  const app = createApp(service, new Auth(env));
  const base = 'http://localhost';
  const H = { 'x-requested-with': 'kopia-backup', 'content-type': 'application/json' };

  assert.equal((await app.request('http://evil.example/api/me')).status, 403);
  assert.equal((await app.request(`${base}/api/me`)).status, 401);
  assert.equal((await app.request(`${base}/api/auth/bypass`, { method: 'POST', headers: H, body: JSON.stringify({ token: 'wrong' }) })).status, 401);
  const login = await app.request(`${base}/api/auth/bypass`, { method: 'POST', headers: H, body: JSON.stringify({ token: BYPASS }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const req = (p: string, init: RequestInit = {}) => app.request(`${base}${p}`, { ...init, headers: { ...H, cookie, ...(init.headers ?? {}) } });

  const me = await (await req('/api/me')).json();
  assert.equal(me.identity.via, 'bypass');
  assert.equal((await app.request(`${base}/api/verify`, { method: 'POST', headers: { cookie } })).status, 403, 'CSRF header required');

  const ov = await (await req('/api/overview')).json();
  assert.equal(ov.projects[0].project.name, 'my-app');
  assert.equal(ov.projects[0].snapshotCount, 2);

  const pv = await (await req('/api/preview', { method: 'POST', body: JSON.stringify(project) })).json();
  assert.ok(pv.files > 5);

  const bad = await req('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'x', folder: 'nope' }) });
  assert.equal(bad.status, 422);
  const upd = await req('/api/projects/my-app', { method: 'PUT', body: JSON.stringify({ ...project, schedule: '0 */6 * * *' }) });
  assert.equal(upd.status, 200);
  assert.ok((await (await req('/api/projects/my-app')).json()).nextRun);

  const settings = await (await req('/api/settings')).json();
  const put = await req('/api/settings', { method: 'PUT', body: JSON.stringify({ ...settings, retention: { ...settings.retention, daily: 10 } }) });
  assert.equal(put.status, 200);

  const detail = await (await req('/api/projects/my-app')).json();
  const dl = await req(`/api/snapshots/${detail.snapshots[0].id}/download?part=project`);
  assert.equal(dl.status, 200);
  const zip = path.join(root, 'dl.zip');
  await fsp.writeFile(zip, Buffer.from(await dl.arrayBuffer()));
  assert.match(sh(root, 'unzip', '-l', zip), /src\/index\.js/);
  assert.equal((await req('/api/snapshots/..%2F..%2Fetc/download')).status, 400);
  await service.stop();
});

test('disaster recovery: fresh machine with only .env + repository', async () => {
  // A brand-new server: empty data dir, same SERVER_NAME / password / repository.
  const fresh = { ...rawEnv, DATA_DIR: path.join(root, 'new-server-data') };
  const run = (...args: string[]) => execFileSync(process.execPath, ['src/cli.ts', ...args], { cwd: ROOT_DIR, env: fresh, stdio: 'pipe' }).toString();

  const init = run('init');
  assert.match(init, /connected to the existing repository/);
  // the dashboard test raised daily retention to 10: it must be adopted, not reset to 7
  assert.match(init, /using the retention already stored in the repository: .*daily 10/);

  assert.match(run('list'), /my-app .* \(backups only, not set up on this server\)/);

  const to = path.join(root, 'recovered');
  const out = run('restore', 'my-app', '--to', to);
  assert.match(out, /re-add its settings/);
  assert.match(sh(to, 'git', 'log', '--oneline'), /first/);
  assert.equal(await fsp.readFile(path.join(to, '.env'), 'utf8'), 'SECRET=abc\n');

  // re-adding the project config from the backup works as printed
  const cp = out.split('\n').find((l) => l.trim().startsWith('cp '))!.trim().split(' ');
  await fsp.mkdir(path.dirname(cp[2]!), { recursive: true });
  await fsp.copyFile(cp[1]!, cp[2]!);
  assert.match(run('list'), /● my-app/);
});

test('safety: refuses another kopia version and a repository that does not match .env', async () => {
  const fake = path.join(root, 'fake-kopia');
  await fsp.writeFile(fake, '#!/bin/sh\necho "0.99.0 build: fake"\n', { mode: 0o755 });
  await assert.rejects(new Kopia(loadEnv({ ...rawEnv, KOPIA_BIN: fake })).listSnapshots(), /pinned to 0\.23\.1/);

  const moved = loadEnv({ ...rawEnv, KOPIA_REPO_PATH: path.join(root, 'some-other-repo') });
  await assert.rejects(new Kopia(moved).listSnapshots(), /connected to filesystem:.* but \.env points to filesystem:.*some-other-repo/);
});
