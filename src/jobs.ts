/** Backup and verify jobs. Safe to run from the service and the CLI at the same time (per-project lock). */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { sendAlert } from './alerts.ts';
import type { ConfigStore, Project } from './config.ts';
import type { Env } from './env.ts';
import type { Kopia, Snapshot } from './kopia.ts';
import { VERIFY_PROJECT, type Run, type RunStore, type RunSummary, type Trigger } from './runs.ts';
import { buildStage, removeStage } from './stage.ts';

export interface Deps {
  env: Env;
  kopia: Kopia;
  config: ConfigStore;
  runs: RunStore;
}

export function fmtBytes(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ------------------------------------------------------------------ locking

export class AlreadyRunningError extends Error {}

async function acquireLock(env: Env, name: string): Promise<() => Promise<void>> {
  const file = path.join(env.DATA_DIR, 'locks', `${name}.lock`);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fsp.writeFile(file, String(process.pid), { flag: 'wx' });
      return () => fsp.rm(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const pid = Number(await fsp.readFile(file, 'utf8').catch(() => ''));
      if (pid && pid !== process.pid && isAlive(pid)) throw new AlreadyRunningError(`"${name}" is already running (pid ${pid})`);
      if (pid === process.pid) throw new AlreadyRunningError(`"${name}" is already running`);
      await fsp.rm(file, { force: true }); // stale lock from a crashed process
    }
  }
  throw new AlreadyRunningError(`could not lock "${name}"`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ------------------------------------------------------------------ run recorder

class Recorder {
  readonly run: Run;
  readonly alertLines: string[] = [];
  private runs: RunStore;
  private lastSave = 0;

  constructor(runs: RunStore, kind: Run['kind'], project: string, trigger: Trigger) {
    this.runs = runs;
    this.run = {
      id: newId(),
      kind,
      project,
      trigger,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      message: '',
      warnings: [],
      snapshotId: null,
      stats: null,
      log: [],
    };
  }

  private push(level: 'info' | 'warn' | 'error', msg: string) {
    if (this.run.log.length < 2000) this.run.log.push({ t: new Date().toISOString(), level, msg });
    const line = `${level.padEnd(5)} [${this.run.project}] ${msg}`;
    if (level === 'info') console.log(line);
    else console.error(line);
    if (Date.now() - this.lastSave > 2000) void this.save();
  }
  info(msg: string) {
    this.push('info', msg);
  }
  warn(msg: string, alert = false) {
    this.run.warnings.push(msg);
    if (alert) this.alertLines.push(msg);
    this.push('warn', msg);
  }
  error(msg: string) {
    this.push('error', msg);
  }
  private chain: Promise<void> = Promise.resolve();
  /** Saves are queued so an older snapshot of the run can never overwrite a newer one. */
  save(): Promise<void> {
    this.lastSave = Date.now();
    const copy: Run = structuredClone(this.run);
    this.chain = this.chain.then(() =>
      this.runs.save(copy).catch((e) => console.error(`error could not save run: ${(e as Error).message}`)),
    );
    return this.chain;
  }
  async finish(status: Run['status'], message: string): Promise<RunSummary> {
    const now = Date.now();
    Object.assign(this.run, { status, message, finishedAt: new Date(now).toISOString(), durationMs: now - Date.parse(this.run.startedAt) });
    this.push(status === 'failed' ? 'error' : 'info', `${status}: ${message}`);
    await this.save();
    await this.runs.trim(this.run.project).catch(() => {});
    const { log: _log, ...summary } = this.run;
    return summary;
  }
}

// ------------------------------------------------------------------ backup

export async function backupProject(deps: Deps, project: Project, trigger: Trigger): Promise<RunSummary> {
  const { env, kopia, config, runs } = deps;
  const unlock = await acquireLock(env, project.name);
  const rec = new Recorder(runs, 'backup', project.name, trigger);
  await rec.save();
  try {
    rec.info(`backup started (${trigger})`);
    const settings = await config.getSettings();
    await kopia.ensureConnected();
    const previous = (await kopia.listSnapshots(project.name)).at(-1) ?? null;

    // 1. stage
    const t0 = Date.now();
    const stage = await buildStage(project, env);
    const c = stage.collection;
    rec.info(`staged ${c.entries.length} files, ${fmtBytes(c.totalBytes)} (${stage.linked} linked, ${stage.copied} copied) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    for (const s of stage.sqlite.filter((x) => x.ok)) rec.info(`SQLite: consistent copy of ${s.rel} in ${(s.ms / 1000).toFixed(1)}s`);
    for (const w of stage.warnings) rec.warn(w, w.startsWith('cannot read') || w.startsWith('extra not found') || w.startsWith('SQLite:'));

    // 2. git state
    if (c.git) {
      rec.info(`git ${c.git.branch || '(detached)'} @ ${c.git.hash.slice(0, 12) || '(no commits)'}`);
      if (c.git.dirty) rec.warn(`${c.git.dirty} changed file(s) not committed (backed up as they are, diff in meta/uncommitted.patch)`);
      if (c.git.untracked) rec.warn(`${c.git.untracked} new file(s) not added to git (backed up)`);
      if (c.git.hash && c.git.unpushed === null) rec.warn('branch has no upstream — commits may exist only on this server');
      else if (c.git.unpushed) rec.warn(`${c.git.unpushed} commit(s) not pushed`);
    }

    // 3. size anomalies
    const prevSize = previous ? totalSize(previous) : 0;
    const prevFiles = previous ? totalFiles(previous) : 0;
    if (prevSize > 1024 * 1024) {
      const drop = 1 - c.totalBytes / prevSize;
      if (settings.sizeDropAlertPercent > 0 && drop * 100 >= settings.sizeDropAlertPercent) {
        rec.warn(`size dropped ${Math.round(drop * 100)}% since last backup (${fmtBytes(prevSize)} → ${fmtBytes(c.totalBytes)})`, true);
      }
    }
    if (prevFiles >= 50 && c.entries.length < prevFiles * 0.5) {
      rec.warn(`file count dropped from ${prevFiles} to ${c.entries.length}`, true);
    }

    // 4. snapshot
    const tags: Record<string, string> = { project: project.name, git: c.git?.hash.slice(0, 12) || 'none' };
    const description = c.git ? `${c.git.branch}@${c.git.hash.slice(0, 7)}` : project.folder;
    const t1 = Date.now();
    const snap = await kopia.snapshotCreate(stage.dir, tags, description, (l) => rec.info(`kopia: ${l.trim()}`));
    rec.info(`snapshot ${snap.id} created in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
    rec.run.snapshotId = snap.id;
    rec.run.stats = {
      files: c.entries.length,
      bytes: c.totalBytes,
      linked: stage.linked,
      copied: stage.copied,
      uploadedFiles: snap.stats?.nonCachedFiles ?? 0,
    };
    if (snap.stats?.errorCount) rec.warn(`kopia reported ${snap.stats.errorCount} file error(s)`, true);

    const summary = await rec.finish(rec.run.warnings.length ? 'warning' : 'success', `${c.entries.length} files, ${fmtBytes(c.totalBytes)}`);
    if (rec.alertLines.length) await sendAlert(env, 'warning', `Backup of ${project.name} needs attention`, rec.alertLines);
    return summary;
  } catch (err) {
    const msg = (err as Error).message || String(err);
    rec.error(msg);
    await sendAlert(env, 'error', `Backup of ${project.name} FAILED`, [msg]);
    return rec.finish('failed', msg);
  } finally {
    await removeStage(env, project.name).catch((e) => rec.error(`could not remove stage: ${(e as Error).message}`));
    await unlock();
  }
}

// ------------------------------------------------------------------ verify

export async function verifyRepository(deps: Deps, percent: number, trigger: Trigger): Promise<RunSummary> {
  const { env, kopia, runs } = deps;
  const unlock = await acquireLock(env, VERIFY_PROJECT);
  const rec = new Recorder(runs, 'verify', VERIFY_PROJECT, trigger);
  await rec.save();
  try {
    rec.info(`verifying all snapshots, re-reading ${percent}% of files from storage`);
    await kopia.ensureConnected();
    let lastLines: string[] = [];
    await kopia.verify(percent, (l) => {
      lastLines = [...lastLines, l].slice(-3);
      if (/error|fail/i.test(l)) rec.error(`kopia: ${l.trim()}`);
      else rec.info(`kopia: ${l.trim()}`);
    });
    return await rec.finish('success', lastLines.at(-1)?.trim() || 'all checks passed');
  } catch (err) {
    const msg = (err as Error).message || String(err);
    rec.error(msg);
    await sendAlert(env, 'error', 'Backup verification FAILED', [msg]);
    return rec.finish('failed', msg);
  } finally {
    await unlock();
  }
}

// ------------------------------------------------------------------ retention sync

/**
 * Keeps settings.json and the repository's retention policy in agreement.
 * On a fresh machine (no settings.json) the repository's existing policy is adopted, so
 * recovering on a new server never shrinks retention and deletes old snapshots.
 */
export async function syncRetention(
  { kopia, config }: Pick<Deps, 'kopia' | 'config'>,
  opts: { newRepository?: boolean } = {},
): Promise<'applied' | 'adopted'> {
  // A repository we just created only has kopia's built-in defaults; never adopt those.
  if (!opts.newRepository && !(await config.hasSettings())) {
    const existing = await kopia.getRetention();
    const defaults = await config.getSettings();
    if (existing && existing.latest > 0) {
      await config.saveSettings({ ...defaults, retention: existing });
      return 'adopted'; // already in the repository: nothing to write
    }
    await config.saveSettings(defaults);
  }
  await kopia.setRetention((await config.getSettings()).retention);
  return 'applied';
}

// ------------------------------------------------------------------ helpers for UI/CLI

export const totalSize = (s: Snapshot) => s.rootEntry.summ?.size ?? s.stats?.totalSize ?? 0;
export const totalFiles = (s: Snapshot) => s.rootEntry.summ?.files ?? s.stats?.fileCount ?? 0;

export function snapshotSummary(s: Snapshot) {
  return {
    id: s.id,
    time: s.startTime,
    endTime: s.endTime,
    // rootEntry.summ holds the full totals; stats only counts what that run processed.
    size: totalSize(s),
    files: totalFiles(s),
    errors: s.stats?.errorCount ?? 0,
    git: s.tags?.['tag:git'] && s.tags['tag:git'] !== 'none' ? s.tags['tag:git'] : null,
    description: s.description,
    keep: s.retentionReason ?? [],
  };
}
