/**
 * Projects (data/projects/<name>.json) and settings (data/settings.json).
 * Paths are JSON arrays, so spaces and special characters are never a problem.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Cron } from 'croner';
import { z } from 'zod';
import type { Env } from './env.ts';

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const cron = z
  .string()
  .trim()
  .refine((p) => {
    try {
      new Cron(p, { paused: true }).stop();
      return true;
    } catch {
      return false;
    }
  }, 'not a valid cron expression (e.g. "0 3 * * *")');

const noDotDot = (p: string) => !p.split('/').includes('..');
const noControlChars = (p: string) => !/[\u0000-\u001f]/.test(p);

const absPath = z
  .string()
  .trim()
  .min(2)
  .refine((p) => p.startsWith('/'), 'must be an absolute path (start with /)')
  .refine(noDotDot, 'must not contain ..')
  .refine(noControlChars, 'contains control characters');

const relPattern = z
  .string()
  .trim()
  .min(1)
  .refine((p) => !p.startsWith('/'), 'must be relative to the project folder')
  .refine(noDotDot, 'must not contain ..')
  .refine(noControlChars, 'contains control characters');

export const ProjectSchema = z.object({
  name: z.string().regex(NAME_RE, 'lowercase letters, digits, - and _ only'),
  folder: absPath,
  include: z.array(relPattern).max(500).default([]),
  exclude: z.array(relPattern).max(500).default([]),
  extras: z.array(absPath).max(200).default([]),
  schedule: cron.nullable().default(null), // null = settings.schedule
  enabled: z.boolean().default(true),
});
export type Project = z.infer<typeof ProjectSchema>;

export const SettingsSchema = z.object({
  schedule: cron.default('0 3 * * *'),
  verifySchedule: cron.default('0 5 * * 0'),
  verifyPercent: z.number().min(0.1).max(100).default(10),
  retention: z
    .object({
      latest: z.number().int().min(1).max(1000),
      hourly: z.number().int().min(0).max(1000),
      daily: z.number().int().min(0).max(1000),
      weekly: z.number().int().min(0).max(1000),
      monthly: z.number().int().min(0).max(1000),
      annual: z.number().int().min(0).max(100),
    })
    .default({ latest: 3, hourly: 0, daily: 7, weekly: 4, monthly: 6, annual: 2 }),
  sizeDropAlertPercent: z.number().min(0).max(100).default(50),
});
export type Settings = z.infer<typeof SettingsSchema>;

export class ValidationError extends Error {
  constructor(err: z.ZodError) {
    super(err.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; '));
    this.name = 'ValidationError';
  }
}

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new ValidationError(r.error);
  return r.data;
}

async function writeJsonAtomic(file: string, value: unknown) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fsp.rename(tmp, file);
}

export class ConfigStore {
  private env: Env;
  constructor(env: Env) {
    this.env = env;
  }
  get projectsDir() {
    return path.join(this.env.DATA_DIR, 'projects');
  }
  get settingsFile() {
    return path.join(this.env.DATA_DIR, 'settings.json');
  }

  async listProjects(): Promise<{ projects: Project[]; errors: { file: string; error: string }[] }> {
    const files = await fsp.readdir(this.projectsDir).catch(() => [] as string[]);
    const projects: Project[] = [];
    const errors: { file: string; error: string }[] = [];
    for (const f of files.filter((f) => f.endsWith('.json')).sort()) {
      try {
        const p = parseOrThrow(ProjectSchema, JSON.parse(await fsp.readFile(path.join(this.projectsDir, f), 'utf8')));
        if (`${p.name}.json` !== f) throw new Error(`name "${p.name}" doesn't match file name`);
        projects.push(p);
      } catch (err) {
        errors.push({ file: f, error: (err as Error).message });
      }
    }
    return { projects, errors };
  }

  async getProject(name: string): Promise<Project | null> {
    if (!NAME_RE.test(name)) return null;
    try {
      return parseOrThrow(ProjectSchema, JSON.parse(await fsp.readFile(path.join(this.projectsDir, `${name}.json`), 'utf8')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async saveProject(input: unknown, opts: { create: boolean }): Promise<Project> {
    const p = parseOrThrow(ProjectSchema, input);
    const exists = (await this.getProject(p.name)) !== null;
    if (opts.create && exists) throw new Error(`a project named "${p.name}" already exists`);
    if (!opts.create && !exists) throw new Error(`project "${p.name}" not found`);
    await writeJsonAtomic(path.join(this.projectsDir, `${p.name}.json`), p);
    return p;
  }

  /** Removes the project config only. Its snapshots stay in the repository. */
  async deleteProject(name: string): Promise<void> {
    if (!NAME_RE.test(name)) throw new Error('bad project name');
    await fsp.rm(path.join(this.projectsDir, `${name}.json`));
  }

  async hasSettings(): Promise<boolean> {
    return fsp.access(this.settingsFile).then(() => true, () => false);
  }

  async getSettings(): Promise<Settings> {
    try {
      return parseOrThrow(SettingsSchema, JSON.parse(await fsp.readFile(this.settingsFile, 'utf8')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return SettingsSchema.parse({});
      throw err;
    }
  }

  async saveSettings(input: unknown): Promise<Settings> {
    const s = parseOrThrow(SettingsSchema, input);
    await writeJsonAtomic(this.settingsFile, s);
    return s;
  }
}
