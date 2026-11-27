#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { sendAlert } from './alerts.ts';
import { Auth } from './auth.ts';
import { ConfigStore } from './config.ts';
import { loadEnv } from './env.ts';
import { backupProject, fmtBytes, snapshotSummary, syncRetention, verifyRepository, type Deps } from './jobs.ts';
import { Kopia, type Snapshot } from './kopia.ts';
import { RunStore } from './runs.ts';
import { startServer } from './server.ts';
import { Service } from './service.ts';
import { collect, walkAll } from './stage.ts';

const HELP = `kopia-backup — project backups to Cloudflare R2 on top of kopia

  init                          create (or connect to) this server's repository in R2
  serve                         run the scheduler + dashboard
  run <name> | run-all          back up now
  verify [--percent 10]         re-read stored data and check it's intact
  preview <name>                show what would be backed up
  list [name]                   list projects, or a project's snapshots
  restore <name> --to <dir> [--at latest|YYYY-MM-DD|<snapshot-id>] [--force]
  test-alert                    send a test message to Telegram
  gen-password                  print a random password (for KOPIA_PASSWORD / ACCESS_BYPASS)
`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      to: { type: 'string' },
      at: { type: 'string', default: 'latest' },
      force: { type: 'boolean', default: false },
      percent: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, arg] = positionals;
  if (!cmd || values.help) return void console.log(HELP);
  if (cmd === 'gen-password') return void console.log(randomBytes(32).toString('base64url'));

  const env = loadEnv();
  const deps: Deps = { env, kopia: new Kopia(env), config: new ConfigStore(env), runs: new RunStore(env) };

  switch (cmd) {
    case 'init':
      return init(deps);
    case 'serve':
      return serveCmd(deps);
    case 'run': {
      const s = await backupProject(deps, await requireProject(deps, arg), 'cli');
      process.exitCode = s.status === 'failed' ? 1 : 0;
      return;
    }
    case 'run-all': {
      const { projects } = await deps.config.listProjects();
      let failed = 0;
      for (const p of projects.filter((p) => p.enabled)) {
        const s = await backupProject(deps, p, 'cli').catch((e: Error) => ({ status: 'failed', message: e.message }));
        if (s.status === 'failed') failed++;
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case 'verify': {
      const percent = Number(values.percent ?? (await deps.config.getSettings()).verifyPercent);
      const s = await verifyRepository(deps, percent, 'cli');
      process.exitCode = s.status === 'failed' ? 1 : 0;
      return;
    }
    case 'preview': {
      const p = await requireProject(deps, arg);
      const c = await collect(p, env);
      console.log(`${c.entries.length} files, ${fmtBytes(c.totalBytes)}${c.git ? ` — git ${c.git.branch} @ ${c.git.hash.slice(0, 7)}` : ''}`);
      const dbs = c.entries.filter((e) => e.sqlite);
      if (dbs.length) console.log(`\nSQLite databases (copied consistently while running): ${dbs.map((e) => e.rel.replace(/^project\//, '')).join(', ')}`);
      console.log('\nLargest files:');
      for (const e of [...c.entries].sort((a, b) => b.size - a.size).slice(0, 15)) console.log(`  ${fmtBytes(e.size).padStart(9)}  ${e.rel}`);
      if (c.warnings.length) console.log('\nWarnings:\n' + c.warnings.map((w) => `  ! ${w}`).join('\n'));
      return;
    }
    case 'list':
      return listCmd(deps, arg);
    case 'test-alert': {
      const ok = await sendAlert(env, 'warning', 'Test alert', ['If you can read this, Telegram alerts work.']);
      if (ok === null) throw new Error('Telegram is not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
      if (!ok) throw new Error('Telegram rejected the message (see the warning above). Check the bot token, and that you sent the bot a message first.');
      console.log('sent. check Telegram.');
      return;
    }
    case 'restore':
      return restoreCmd(deps, arg, values);
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

async function init({ kopia, config }: Deps) {
  let created = false;
  if (kopia.isConnected()) {
    kopia.checkConnectionMatchesEnv();
    console.log('already connected to the repository');
  } else {
    try {
      await kopia.connect();
      console.log('connected to the existing repository');
    } catch (connectErr) {
      try {
        await kopia.create();
        created = true;
        console.log('created a new repository');
      } catch (createErr) {
        throw new Error(`could not connect (${(connectErr as Error).message})\nnor create (${(createErr as Error).message})`);
      }
    }
  }
  const how = await syncRetention({ kopia, config }, { newRepository: created });
  const r = (await config.getSettings()).retention;
  console.log(`${how === 'adopted' ? 'using the retention already stored in the repository' : 'retention set'}: keep latest ${r.latest}, hourly ${r.hourly}, daily ${r.daily}, weekly ${r.weekly}, monthly ${r.monthly}, yearly ${r.annual}`);
  await fsp.mkdir(config.projectsDir, { recursive: true });
  console.log(`ready. add projects in the dashboard or as JSON files in ${config.projectsDir}`);
}

async function serveCmd(deps: Deps) {
  const auth = new Auth(deps.env);
  if (!auth.configured) {
    throw new Error('no way to log in: set ACCESS_MAILS + CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD, and/or ACCESS_BYPASS');
  }
  const service = new Service(deps);
  await service.start();
  const server = startServer(service, auth);
  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`info  ${sig}: finishing the current job, then exiting`);
    server.close();
    await service.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

async function requireProject({ config }: Deps, name: string | undefined) {
  if (!name) throw new Error('project name required');
  const p = await config.getProject(name);
  if (!p) {
    const { projects } = await config.listProjects();
    throw new Error(`no project "${name}". known: ${projects.map((p) => p.name).join(', ') || '(none)'}`);
  }
  return p;
}

async function listCmd({ kopia, config }: Deps, name?: string) {
  const snaps = await kopia.listSnapshots(name);
  if (name) {
    for (const s of [...snaps].reverse().map(snapshotSummary)) {
      console.log(`${s.id}  ${s.time.slice(0, 19).replace('T', ' ')}  ${fmtBytes(s.size).padStart(9)}  ${String(s.files).padStart(7)} files  git:${s.git ?? '-'}  ${s.keep.join(',')}`);
    }
    if (!snaps.length) console.log('(no snapshots)');
    return;
  }
  const { projects } = await config.listProjects();
  const configured = new Set(projects.map((p) => p.name));
  const names = [...new Set([...configured, ...snaps.map((s) => s.tags?.['tag:project']).filter((n): n is string => Boolean(n))])].sort();
  for (const name of names) {
    const mine = snaps.filter((s) => s.tags?.['tag:project'] === name);
    const last = mine.at(-1);
    const p = projects.find((x) => x.name === name);
    const mark = !p ? '?' : p.enabled ? '●' : '○';
    console.log(`${mark} ${name.padEnd(24)} ${String(mine.length).padStart(3)} snapshots  last: ${last ? last.startTime.slice(0, 16).replace('T', ' ') : 'never'}${p ? '' : '   (backups only, not set up on this server)'}`);
  }
  if (!names.length) console.log('(no projects and no snapshots)');
}

function pickSnapshot(snaps: Snapshot[], at: string): Snapshot {
  if (!snaps.length) throw new Error('no snapshots found for this project');
  if (at === 'latest') return snaps.at(-1)!;
  const byId = snaps.find((s) => s.id === at || s.id.startsWith(at));
  if (byId) return byId;
  if (/^\d{4}-\d{2}-\d{2}$/.test(at)) {
    const end = new Date(`${at}T23:59:59.999`).getTime();
    const found = snaps.filter((s) => Date.parse(s.startTime) <= end).at(-1);
    if (!found) throw new Error(`no snapshot on or before ${at}; the oldest is ${snaps[0]!.startTime}`);
    return found;
  }
  throw new Error('--at must be latest, a date (YYYY-MM-DD) or a snapshot id');
}

async function restoreCmd(deps: Deps, name: string | undefined, opts: { to?: string; at?: string; force?: boolean }) {
  if (!name) throw new Error('project name required');
  if (!opts.to) throw new Error('--to <dir> is required');
  const to = path.resolve(opts.to);
  const info = `${to}.restore`;
  for (const d of [to, info]) {
    const existing = await fsp.readdir(d).catch(() => []);
    if (existing.length && !opts.force) throw new Error(`${d} is not empty (use --force to restore over it)`);
  }
  const { kopia } = deps;
  // Works on a brand-new machine too: only needs .env + `init` (which connects to the existing repository).
  const snap = pickSnapshot(await kopia.listSnapshots(name), opts.at ?? 'latest');
  console.log(`restoring snapshot ${snap.id} from ${snap.startTime} (${snap.description})`);
  await kopia.restore(`${snap.id}/project`, to);
  console.log(`  project → ${to}`);
  await kopia.restore(`${snap.id}/meta`, path.join(info, 'meta'));
  await kopia.restore(`${snap.id}/extras`, path.join(info, 'extras'));
  console.log(`  meta + extras → ${info}`);

  const extras = (await walkAll(path.join(info, 'extras'))).map((x) => `/${x}`);
  if (extras.length) {
    console.log('\nPut the extra files back with:');
    for (const e of extras) console.log(`  sudo install -D -m 644 ${path.join(info, 'extras', e)} ${e}`);
    if (extras.some((e) => e.includes('/systemd/'))) console.log('  sudo systemctl daemon-reload');
    if (extras.some((e) => e.includes('/nginx/'))) console.log('  sudo nginx -t && sudo systemctl reload nginx');
  }
  if (!(await deps.config.getProject(name))) {
    console.log(`\nTo keep backing up "${name}" on this server, re-add its settings (check the folder path first):`);
    console.log(`  cp ${path.join(info, 'meta', 'project.json')} ${path.join(deps.config.projectsDir, `${name}.json`)}`);
  }
  const git = JSON.parse(await fsp.readFile(path.join(info, 'meta', 'git.json'), 'utf8').catch(() => 'null'));
  if (git) console.log(`\ngit: ${git.branch} @ ${git.hash}${git.dirty ? ` (${git.dirty} uncommitted changes were included as-is)` : ''}`);
}

main().catch((err) => {
  console.error(`error: ${(err as Error).message}`);
  process.exit(1);
});
