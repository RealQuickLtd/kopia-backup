/** Run history: data/runs/<project>/<startedAt>-<id>.json (verify runs use "_verify"). */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Env } from './env.ts';

export type RunStatus = 'running' | 'success' | 'warning' | 'failed';
export type Trigger = 'schedule' | 'manual' | 'catch-up' | 'cli';

export interface LogLine {
  t: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
}

export interface Run {
  id: string;
  kind: 'backup' | 'verify';
  project: string; // "_verify" for repository-wide verify
  trigger: Trigger;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  message: string;
  warnings: string[];
  snapshotId: string | null;
  stats: { files: number; bytes: number; linked: number; copied: number; uploadedFiles: number } | null;
  log: LogLine[];
}

export type RunSummary = Omit<Run, 'log'>;

const KEEP_PER_PROJECT = 300;
export const VERIFY_PROJECT = '_verify';

export class RunStore {
  private dir: string;
  constructor(env: Env) {
    this.dir = path.join(env.DATA_DIR, 'runs');
  }

  private file(project: string, run: Pick<Run, 'id' | 'startedAt'>) {
    return path.join(this.dir, project, `${run.startedAt.replace(/[:.]/g, '-')}-${run.id}.json`);
  }

  async save(run: Run): Promise<void> {
    const f = this.file(run.project, run);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(run));
    await fsp.rename(tmp, f);
  }

  /** Newest first. */
  async list(project: string, limit = 50): Promise<RunSummary[]> {
    const files = await this.files(project);
    const out: RunSummary[] = [];
    for (const f of files.slice(0, limit)) {
      try {
        const { log: _log, ...summary } = JSON.parse(await fsp.readFile(path.join(this.dir, project, f), 'utf8')) as Run;
        out.push(summary);
      } catch {
        // partially written or corrupt: skip
      }
    }
    return out;
  }

  async get(project: string, id: string): Promise<Run | null> {
    if (!/^[a-z0-9]+$/.test(id)) return null;
    const f = (await this.files(project)).find((x) => x.endsWith(`-${id}.json`));
    if (!f) return null;
    return JSON.parse(await fsp.readFile(path.join(this.dir, project, f), 'utf8')) as Run;
  }

  async trim(project: string): Promise<void> {
    for (const f of (await this.files(project)).slice(KEEP_PER_PROJECT)) {
      await fsp.rm(path.join(this.dir, project, f), { force: true });
    }
  }

  /** Marks runs left as "running" by a crash/restart as failed. */
  async markInterrupted(projects: string[]): Promise<void> {
    for (const p of projects) {
      for (const r of await this.list(p, 5)) {
        if (r.status !== 'running') continue;
        const full = await this.get(p, r.id);
        if (!full) continue;
        full.status = 'failed';
        full.message = 'interrupted (service stopped or crashed during the run)';
        full.finishedAt = new Date().toISOString();
        await this.save(full);
      }
    }
  }

  private async files(project: string): Promise<string[]> {
    if (!/^[a-z0-9_][a-z0-9_-]{0,62}$/.test(project)) return [];
    const files = await fsp.readdir(path.join(this.dir, project)).catch(() => [] as string[]);
    return files.filter((f) => f.endsWith('.json')).sort().reverse();
  }
}
