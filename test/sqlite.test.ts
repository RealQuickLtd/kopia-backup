/**
 * Live SQLite databases under heavy write load must be backed up consistently.
 * Writers move money between accounts in transactions, so any consistent copy satisfies:
 *   sum(balance) == 1_000_000  and  count(log) == meta.txns
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { ConfigStore, type Project } from '../src/config.ts';
import { loadEnv, type Env } from '../src/env.ts';
import { backupProject, type Deps } from '../src/jobs.ts';
import { Kopia } from '../src/kopia.ts';
import { RunStore } from '../src/runs.ts';
import { buildStage, collect, removeStage } from '../src/stage.ts';

const WRITER = `
import { DatabaseSync } from 'node:sqlite';
const [file, mode] = process.argv.slice(1);
const db = new DatabaseSync(file, { timeout: 10000 });
db.exec('PRAGMA journal_mode=' + mode + '; PRAGMA synchronous=NORMAL;');
db.exec('CREATE TABLE IF NOT EXISTS acct(id INTEGER PRIMARY KEY, bal INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY, amount INTEGER, pad BLOB);' +
        'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER)');
if (!db.prepare('SELECT count(*) n FROM acct').get().n) {
  db.exec('BEGIN');
  for (let i = 1; i <= 100; i++) db.prepare('INSERT INTO acct VALUES (?, 10000)').run(i);
  db.exec("INSERT INTO meta VALUES ('txns', 0)");
  db.exec('COMMIT');
}
const move = db.prepare('UPDATE acct SET bal = bal + ? WHERE id = ?');
const log = db.prepare('INSERT INTO log(amount, pad) VALUES (?, randomblob(1500))');
const bump = db.prepare("UPDATE meta SET v = v + 1 WHERE k = 'txns'");
const prune = db.prepare('DELETE FROM log WHERE id IN (SELECT id FROM log ORDER BY random() LIMIT 1)');
const unbump = db.prepare("UPDATE meta SET v = v - 1 WHERE k = 'txns'");
console.log('ready');
const tick = () => {
  for (let i = 0; i < 50; i++) {
    const a = 1 + Math.floor(Math.random() * 100), b = 1 + Math.floor(Math.random() * 100), amt = Math.floor(Math.random() * 500);
    db.exec('BEGIN IMMEDIATE');
    move.run(-amt, a); move.run(amt, b); log.run(amt); bump.run();
    if (Math.random() < 0.2) { prune.run(); unbump.run(); }
    db.exec('COMMIT');
  }
  setImmediate(tick);
};
tick();
`;

let root: string;
let env: Env;
let project: Project;
const writers: ChildProcess[] = [];

function startWriter(file: string, mode: 'wal' | 'delete'): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', WRITER, file, mode], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  writers.push(child);
  return new Promise((resolve, reject) => {
    child.stdout!.once('data', () => resolve(child));
    child.once('exit', (code) => reject(new Error(`writer exited early (${code})`)));
  });
}

function checkConsistent(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    const sum = (db.prepare('SELECT sum(bal) s FROM acct').get() as { s: number }).s;
    const logs = (db.prepare('SELECT count(*) n FROM log').get() as { n: number }).n;
    const txns = (db.prepare("SELECT v FROM meta WHERE k = 'txns'").get() as { v: number }).v;
    const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    return { integrity, sum, logs, txns, mode };
  } finally {
    db.close();
  }
}

const sha = (f: string) => (fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex') : 'missing');

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-sqlite-'));
  await fsp.mkdir(path.join(root, 'app/data'), { recursive: true });
  await fsp.writeFile(path.join(root, 'app/server.js'), 'console.log(1)\n');
  env = loadEnv({
    SERVER_NAME: 'sqlite-test',
    KOPIA_PASSWORD: 'test-password-0123456789',
    KOPIA_REPO_PATH: path.join(root, 'repo'),
    DATA_DIR: path.join(root, 'data'),
    ACCESS_BYPASS: 'x'.repeat(30),
  });
  project = { name: 'app', folder: path.join(root, 'app'), include: [], exclude: [], extras: [], schedule: null, enabled: true };
  await startWriter(path.join(root, 'app/data/wal.db'), 'wal');
  await startWriter(path.join(root, 'app/data/classic.sqlite'), 'delete');
  await new Promise((r) => setTimeout(r, 500)); // let them get going (and the WAL grow)
});

after(async () => {
  for (const w of writers) w.kill('SIGKILL');
  await fsp.rm(root, { recursive: true, force: true });
});

test('detects SQLite databases and leaves out their -wal/-shm/-journal files', async () => {
  const c = await collect(project, env);
  const rels = c.entries.map((e) => e.rel);
  assert.deepEqual(c.entries.filter((e) => e.sqlite).map((e) => e.rel).sort(), ['project/data/classic.sqlite', 'project/data/wal.db']);
  assert.ok(!rels.some((r) => /-(wal|shm|journal)$/.test(r)), rels.join(', '));
  assert.ok(!c.entries.find((e) => e.rel === 'project/server.js')!.sqlite);
});

test('every staged copy is consistent while writers are running flat out', async () => {
  const seen = { wal: [] as number[], classic: [] as number[] };
  for (let i = 0; i < 12; i++) {
    const stage = await buildStage(project, env);
    assert.ok(stage.sqlite.every((s) => s.ok), JSON.stringify(stage.sqlite));
    // listed before anything opens the copies (opening a WAL database creates -wal/-shm)
    assert.deepEqual((await fsp.readdir(path.join(stage.dir, 'project/data'))).sort(), ['classic.sqlite', 'wal.db'], 'no companion or temp files in the stage');
    for (const [name, file, mode] of [['wal', 'wal.db', 'wal'], ['classic', 'classic.sqlite', 'delete']] as const) {
      const staged = path.join(stage.dir, 'project/data', file);
      const r = checkConsistent(staged);
      assert.equal(r.integrity, 'ok', `${name} run ${i}`);
      assert.equal(r.sum, 1_000_000, `${name} run ${i}: balances must add up`);
      assert.equal(r.logs, r.txns, `${name} run ${i}: log rows must match the transaction counter`);
      assert.equal(r.mode, mode, `${name}: journal mode preserved`);
      seen[name].push(r.txns);
    }
    await removeStage(env, project.name);
  }
  // the copies captured a moving target, not one stale state
  assert.ok(new Set(seen.wal).size > 6, `wal txns: ${seen.wal}`);
  assert.ok(new Set(seen.classic).size > 6, `classic txns: ${seen.classic}`);
});

test('a crashed app with data still in the -wal: nothing lost, originals untouched', async () => {
  const w = writers[0]!;
  w.kill('SIGKILL');
  await new Promise((r) => w.once('exit', r));
  const db = path.join(root, 'app/data/wal.db');
  assert.ok(fs.statSync(`${db}-wal`).size > 0, 'there is un-checkpointed data in the WAL');
  const truth = checkConsistent(db);
  const before = [sha(db), sha(`${db}-wal`)];

  const stage = await buildStage(project, env);
  const copy = checkConsistent(path.join(stage.dir, 'project/data/wal.db'));
  assert.equal(copy.txns, truth.txns, 'every committed transaction, including those only in the WAL');
  assert.equal(copy.sum, 1_000_000);
  assert.deepEqual([sha(db), sha(`${db}-wal`)], before, 'backup must not modify the live database files');
  await removeStage(env, project.name);
});

test('full round trip through kopia while a writer is still running', async () => {
  const kopia = new Kopia(env);
  await kopia.create();
  const deps: Deps = { env, kopia, config: new ConfigStore(env), runs: new RunStore(env) };
  const run = await backupProject(deps, project, 'manual');
  assert.notEqual(run.status, 'failed', run.message);

  const out = path.join(root, 'restored');
  await kopia.restore(`${run.snapshotId}/project`, out);
  assert.deepEqual((await fsp.readdir(path.join(out, 'data'))).sort(), ['classic.sqlite', 'wal.db'], 'only the databases, no -wal/-shm');
  for (const file of ['wal.db', 'classic.sqlite']) {
    const r = checkConsistent(path.join(out, 'data', file));
    assert.equal(r.integrity, 'ok');
    assert.equal(r.sum, 1_000_000);
    assert.equal(r.logs, r.txns);
  }
});

test('an idle WAL database (app stopped cleanly): no files appear next to it', async () => {
  const dir = path.join(root, 'idle');
  await fsp.mkdir(path.join(dir, 'db'), { recursive: true });
  const file = path.join(dir, 'db/idle.db');
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('kept')");
  db.close(); // last connection: checkpoints and removes -wal/-shm
  assert.deepEqual(await fsp.readdir(path.join(dir, 'db')), ['idle.db']);
  const before = sha(file);

  const idle = { ...project, name: 'idle', folder: dir };
  const stage = await buildStage(idle, env);
  assert.deepEqual(await fsp.readdir(path.join(dir, 'db')), ['idle.db'], 'backup must not create -wal/-shm in the project');
  assert.equal(sha(file), before);
  assert.deepEqual(await fsp.readdir(path.join(stage.dir, 'project/db')), ['idle.db'], 'no temp files left in the stage');
  const copy = new DatabaseSync(path.join(stage.dir, 'project/db/idle.db'), { readOnly: true });
  assert.equal((copy.prepare('SELECT x FROM t').get() as { x: string }).x, 'kept');
  copy.close();
  await removeStage(env, 'idle');
});
