/**
 * Long-running service: schedules backups/verifies from settings + project configs
 * (editable in the UI), runs them one at a time, and catches up after downtime.
 */
import { Cron } from 'croner';
import type { Project } from './config.ts';
import { AlreadyRunningError, backupProject, syncRetention, verifyRepository, type Deps } from './jobs.ts';
import type { Snapshot } from './kopia.ts';
import type { Trigger } from './runs.ts';

interface Job {
  kind: 'backup' | 'verify';
  project: string; // "_verify" for verify
  trigger: Trigger;
}

export interface ServiceStatus {
  running: (Job & { startedAt: string }) | null;
  queue: Job[];
  nextRuns: Record<string, string | null>;
  nextVerify: string | null;
  repoError: string | null;
  invalidProjects: { file: string; error: string }[];
}

const SNAPSHOT_CACHE_MS = 60_000;

export class Service {
  readonly deps: Deps;
  private queue: Job[] = [];
  private running: (Job & { startedAt: string }) | null = null;
  private crons = new Map<string, Cron>();
  private verifyCron: Cron | null = null;
  private repoError: string | null = null;
  private invalidProjects: { file: string; error: string }[] = [];
  private stopping = false;
  private idle: Promise<void> = Promise.resolve();
  private snapCache: { at: number; list: Snapshot[] } | null = null;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async start() {
    const { kopia, config, runs } = this.deps;
    try {
      await kopia.ensureConnected();
      await syncRetention(this.deps);
    } catch (err) {
      this.repoError = (err as Error).message;
      console.error(`error repository: ${this.repoError}`);
    }
    const { projects } = await config.listProjects();
    await runs.markInterrupted([...projects.map((p) => p.name), '_verify']);
    await this.reschedule();
    if (!this.repoError) await this.catchUp();
  }

  async stop() {
    this.stopping = true;
    for (const c of this.crons.values()) c.stop();
    this.verifyCron?.stop();
    this.queue = [];
    await this.idle;
  }

  // ---------------------------------------------------------------- scheduling

  async reschedule() {
    for (const c of this.crons.values()) c.stop();
    this.crons.clear();
    this.verifyCron?.stop();
    const settings = await this.deps.config.getSettings();
    const { projects, errors } = await this.deps.config.listProjects();
    this.invalidProjects = errors;
    const tz = this.deps.env.TZ;
    for (const p of projects.filter((p) => p.enabled)) {
      this.crons.set(p.name, new Cron(p.schedule ?? settings.schedule, { timezone: tz, protect: true }, () => void this.enqueue({ kind: 'backup', project: p.name, trigger: 'schedule' })));
    }
    this.verifyCron = new Cron(settings.verifySchedule, { timezone: tz, protect: true }, () => {
      this.enqueue({ kind: 'verify', project: '_verify', trigger: 'schedule' });
    });
  }

  /** Back up projects whose last scheduled run was missed (server was off, service crashed…). */
  private async catchUp() {
    const settings = await this.deps.config.getSettings();
    const { projects } = await this.deps.config.listProjects();
    const snaps = await this.snapshots().catch(() => []);
    for (const p of projects.filter((p) => p.enabled)) {
      const last = snaps.filter((s) => s.tags?.['tag:project'] === p.name).at(-1);
      if (!last) {
        this.enqueue({ kind: 'backup', project: p.name, trigger: 'catch-up' });
        continue;
      }
      const due = new Cron(p.schedule ?? settings.schedule, { timezone: this.deps.env.TZ, paused: true }).nextRun(new Date(last.startTime));
      if (due && due.getTime() < Date.now() - 5 * 60_000) {
        console.log(`info  [${p.name}] missed run at ${due.toISOString()}, catching up`);
        this.enqueue({ kind: 'backup', project: p.name, trigger: 'catch-up' });
      }
    }
  }

  // ---------------------------------------------------------------- queue

  enqueue(job: Job): 'queued' | 'duplicate' | 'stopping' {
    if (this.stopping) return 'stopping';
    const same = (j: Job) => j.kind === job.kind && j.project === job.project;
    if (this.queue.some(same) || (this.running && same(this.running))) return 'duplicate';
    this.queue.push(job);
    if (!this.running) this.idle = this.drain();
    return 'queued';
  }

  private async drain() {
    while (this.queue.length && !this.stopping) {
      const job = this.queue.shift()!;
      this.running = { ...job, startedAt: new Date().toISOString() };
      try {
        if (job.kind === 'verify') {
          await verifyRepository(this.deps, (await this.deps.config.getSettings()).verifyPercent, job.trigger);
        } else {
          const project = await this.deps.config.getProject(job.project);
          if (!project) throw new Error(`project ${job.project} no longer exists`);
          await backupProject(this.deps, project, job.trigger);
        }
      } catch (err) {
        if (err instanceof AlreadyRunningError) console.log(`info  [${job.project}] skipped: ${err.message}`);
        else console.error(`error [${job.project}] job crashed: ${(err as Error).stack ?? err}`);
      } finally {
        this.running = null;
        this.snapCache = null;
      }
    }
  }

  // ---------------------------------------------------------------- data for the UI

  async snapshots(force = false): Promise<Snapshot[]> {
    if (!force && this.snapCache && Date.now() - this.snapCache.at < SNAPSHOT_CACHE_MS) return this.snapCache.list;
    await this.deps.kopia.ensureConnected();
    const list = await this.deps.kopia.listSnapshots();
    this.snapCache = { at: Date.now(), list };
    this.repoError = null;
    return list;
  }

  invalidateSnapshots() {
    this.snapCache = null;
  }

  setRepoError(msg: string | null) {
    this.repoError = msg;
  }

  status(): ServiceStatus {
    const nextRuns: Record<string, string | null> = {};
    for (const [name, c] of this.crons) nextRuns[name] = c.nextRun()?.toISOString() ?? null;
    return {
      running: this.running,
      queue: [...this.queue],
      nextRuns,
      nextVerify: this.verifyCron?.nextRun()?.toISOString() ?? null,
      repoError: this.repoError,
      invalidProjects: this.invalidProjects,
    };
  }

  isBusyWith(project: Project['name']): boolean {
    return this.running?.project === project || this.queue.some((j) => j.project === project);
  }
}
