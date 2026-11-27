/**
 * Thin wrapper around the kopia CLI. All state (config, cache, logs) lives in DATA_DIR/kopia,
 * and the snapshot identity is fixed to backup@<SERVER_NAME> so it survives hostname changes
 * and can be restored from any machine.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Env } from './env.ts';
import { KOPIA_VERSION } from './kopia-pin.ts';

export interface Snapshot {
  id: string;
  source: { host: string; userName: string; path: string };
  description: string;
  startTime: string;
  endTime: string;
  stats: {
    totalSize: number;
    fileCount: number;
    dirCount: number;
    errorCount: number;
    ignoredErrorCount: number;
    cachedFiles: number;
    nonCachedFiles: number;
  };
  rootEntry: { summ?: { size: number; files: number; dirs: number; numFailed: number } };
  tags?: Record<string, string>;
  retentionReason?: string[];
}

export interface RetentionPolicy {
  latest: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
  annual: number;
}

export class KopiaError extends Error {
  readonly stderr: string;
  readonly code: number | null;
  constructor(args: string[], code: number | null, stderr: string) {
    const last = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
    const hint = /locked by the bucket policy|ObjectLocked/i.test(stderr)
      ? ' — an R2 bucket lock rule is blocking kopia. Kopia must be able to delete its temporary files: remove the lock rule (data written so far is safe).'
      : '';
    super(`kopia ${args[0]} ${args[1] ?? ''} failed (exit ${code})${hint}: ${last || 'no output'}`);
    this.name = 'KopiaError';
    this.stderr = stderr;
    this.code = code;
  }
}

export const IDENTITY_USER = 'backup';

export class Kopia {
  private env: Env;
  readonly dir: string;
  constructor(env: Env) {
    this.env = env;
    this.dir = path.join(env.DATA_DIR, 'kopia');
  }

  private versionOk: Promise<void> | null = null;

  /** Refuses to run any other kopia version than the pinned one: flags and JSON output can change between releases. */
  private checkVersion(): Promise<void> {
    this.versionOk ??= new Promise<void>((resolve, reject) => {
      const child = spawn(this.env.KOPIA_BIN, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', (e) =>
        reject(
          (e as NodeJS.ErrnoException).code === 'ENOENT'
            ? new Error(`kopia not found at "${this.env.KOPIA_BIN}". Run \`npm run kopia:install\`.`)
            : e,
        ),
      );
      child.on('close', () => {
        const v = out.trim().split(/\s+/)[0];
        if (v === KOPIA_VERSION) resolve();
        else reject(new Error(`kopia at "${this.env.KOPIA_BIN}" is version ${v || 'unknown'}, but this app is pinned to ${KOPIA_VERSION}. Run \`npm run kopia:install\`.`));
      });
    });
    this.versionOk.catch(() => (this.versionOk = null)); // allow a retry after fixing it
    return this.versionOk;
  }

  private get configFile() {
    return path.join(this.dir, 'repository.config');
  }

  /** Runs kopia; resolves with stdout or rejects with KopiaError. */
  async run(args: string[], opts: { onStderr?: (line: string) => void } = {}): Promise<string> {
    await this.checkVersion();
    // Every command (not just connect) must use the repository .env points to.
    if (args[0] !== 'repository' && this.isConnected()) this.checkConnectionMatchesEnv();
    return this.spawnKopia(args, opts);
  }

  private spawnKopia(args: string[], opts: { onStderr?: (line: string) => void }): Promise<string> {
    const full = [
      ...args,
      `--config-file=${this.configFile}`,
      `--log-dir=${path.join(this.dir, 'logs')}`,
      '--no-progress',
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(this.env.KOPIA_BIN, full, {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TZ: process.env.TZ,
          KOPIA_PASSWORD: this.env.KOPIA_PASSWORD,
          KOPIA_CHECK_FOR_UPDATES: 'false',
          KOPIA_CACHE_DIRECTORY: path.join(this.dir, 'cache'),
          // R2 keys go through the environment, never argv (argv is visible to every user via `ps`).
          ...(this.env.KOPIA_REPO_PATH
            ? {}
            : { AWS_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      let err = '';
      let partial = '';
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => {
        const s = d.toString();
        err = (err + s).slice(-200_000);
        if (opts.onStderr) {
          const lines = (partial + s).split('\n');
          partial = lines.pop() ?? '';
          for (const l of lines) if (l.trim()) opts.onStderr(l);
        }
      });
      child.on('error', (e) =>
        reject(
          (e as NodeJS.ErrnoException).code === 'ENOENT'
            ? new Error(`kopia not found ("${this.env.KOPIA_BIN}"). Install it or set KOPIA_BIN.`)
            : e,
        ),
      );
      child.on('close', (code) => {
        if (partial.trim() && opts.onStderr) opts.onStderr(partial);
        if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
        else reject(new KopiaError(args, code, err));
      });
    });
  }

  private storageArgs(): string[] {
    const e = this.env;
    if (e.KOPIA_REPO_PATH) return ['filesystem', `--path=${path.resolve(e.KOPIA_REPO_PATH)}`];
    return [
      's3',
      `--bucket=${e.R2_BUCKET}`,
      `--endpoint=${e.R2_ENDPOINT ?? `${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`}`,
      '--region=auto',
      `--prefix=${e.SERVER_NAME}/`,
    ];
  }

  private identityArgs(): string[] {
    return [
      `--override-hostname=${this.env.SERVER_NAME}`,
      `--override-username=${IDENTITY_USER}`,
      '--no-persist-credentials',
      '--no-use-keyring',
      `--cache-directory=${path.join(this.dir, 'cache')}`,
    ];
  }

  isConnected(): boolean {
    return fs.existsSync(this.configFile);
  }

  async create(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await this.run(['repository', 'create', ...this.storageArgs(), ...this.identityArgs(), `--description=${this.env.SERVER_NAME}`]);
  }

  async connect(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await this.run(['repository', 'connect', ...this.storageArgs(), ...this.identityArgs()]);
  }

  /** Connects if needed; never creates (creating is an explicit `init`). */
  async ensureConnected(): Promise<void> {
    if (!this.isConnected()) await this.connect();
  }

  /**
   * The saved connection (data/kopia/repository.config) keeps its own bucket/prefix. If .env was
   * changed afterwards, kopia would silently keep using the old location, so refuse instead.
   */
  checkConnectionMatchesEnv(): void {
    const e = this.env;
    const saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) as { storage?: { type?: string; config?: Record<string, string> } };
    const s = saved.storage ?? {};
    const c = s.config ?? {};
    const expected = e.KOPIA_REPO_PATH
      ? { type: 'filesystem', where: path.resolve(e.KOPIA_REPO_PATH) }
      : { type: 's3', where: `${e.R2_BUCKET}/${e.SERVER_NAME}/ @ ${e.R2_ENDPOINT ?? `${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`}` };
    const actual = s.type === 'filesystem' ? { type: s.type, where: c.path } : { type: s.type, where: `${c.bucket}/${c.prefix} @ ${c.endpoint}` };
    if (actual.type !== expected.type || actual.where !== expected.where) {
      throw new Error(
        `this folder is connected to ${actual.type}:${actual.where}, but .env points to ${expected.type}:${expected.where}. ` +
          `If you meant to switch, delete ${this.dir} and run \`npm run init\`.`,
      );
    }
  }

  async status(): Promise<unknown> {
    return JSON.parse(await this.run(['repository', 'status', '--json']));
  }

  async setRetention(r: RetentionPolicy): Promise<void> {
    await this.run([
      'policy',
      'set',
      '--global',
      `--keep-latest=${r.latest}`,
      `--keep-hourly=${r.hourly}`,
      `--keep-daily=${r.daily}`,
      `--keep-weekly=${r.weekly}`,
      `--keep-monthly=${r.monthly}`,
      `--keep-annual=${r.annual}`,
      '--compression=zstd',
    ]);
  }

  /** The retention currently stored in the repository's global policy, or null if none is set. */
  async getRetention(): Promise<RetentionPolicy | null> {
    const p = JSON.parse(await this.run(['policy', 'show', '--global', '--json'])) as { retention?: Record<string, number> };
    const r = p.retention;
    if (!r || r.keepDaily === undefined) return null;
    return {
      latest: r.keepLatest ?? 0,
      hourly: r.keepHourly ?? 0,
      daily: r.keepDaily ?? 0,
      weekly: r.keepWeekly ?? 0,
      monthly: r.keepMonthly ?? 0,
      annual: r.keepAnnual ?? 0,
    };
  }

  async snapshotCreate(
    dir: string,
    tags: Record<string, string>,
    description: string,
    onLog?: (line: string) => void,
  ): Promise<Snapshot> {
    const args = ['snapshot', 'create', dir, '--json', `--description=${description.slice(0, 200)}`];
    for (const [k, v] of Object.entries(tags)) args.push(`--tags=${k}:${v}`);
    const out = await this.run(args, { onStderr: onLog });
    const created = JSON.parse(out.trim().split('\n').filter(Boolean).at(-1)!) as Snapshot;
    // `create --json` lacks stats; read the stored manifest back.
    const all = await this.listSnapshots(tags.project);
    return all.find((s) => s.id === created.id) ?? created;
  }

  /** Snapshots for one project (by tag) or all, oldest first. */
  async listSnapshots(project?: string): Promise<Snapshot[]> {
    const args = ['snapshot', 'list', '--all', '--json'];
    if (project) args.push(`--tags=project:${project}`);
    const list = JSON.parse(await this.run(args)) as Snapshot[] | null;
    return (list ?? []).sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  }

  /** target may be a directory or a .zip/.tar/.tar.gz file; source may be "<id>" or "<id>/sub/path". */
  async restore(source: string, target: string, onLog?: (line: string) => void): Promise<void> {
    await this.run(['restore', source, target, '--no-skip-existing', '--overwrite-files', '--overwrite-directories'], { onStderr: onLog });
  }

  async verify(percent: number, onLog?: (line: string) => void): Promise<void> {
    // Drop cached file contents first so the drill really reads from R2.
    await this.run(['cache', 'clear', '--partial=contents']).catch(() => {});
    await this.run(['snapshot', 'verify', `--verify-files-percent=${percent}`, '--parallel=4', '--file-parallelism=4'], {
      onStderr: onLog,
    });
  }
}
