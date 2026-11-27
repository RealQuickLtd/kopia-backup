/**
 * Builds the staging folder that kopia snapshots:
 *
 *   <STAGE_DIR>/<name>/
 *     project/   files git doesn't ignore (or .gitignore rules for non-git folders),
 *                the .git folder, minus `exclude`, plus `include` (include always wins)
 *     extras/    extra paths, full absolute path kept (extras/etc/nginx/...)
 *     meta/      backup.json, git.json, uncommitted.patch, project.json
 *
 * Files are hard-linked when possible (instant, no extra disk space) and copied otherwise
 * (different filesystem, or files owned by someone else). Modes and mtimes are preserved.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { glob, isDynamicPattern } from 'tinyglobby';
import type { Project } from './config.ts';
import type { Env } from './env.ts';
import { gitInfo, gitListFiles, gitRoot, uncommittedPatch, type GitInfo } from './git.ts';
import { COMPANIONS, isSqlite, maybeSqlite, snapshotSqlite } from './sqlite.ts';

export const TOOL_VERSION = '1.0.0';

export interface Entry {
  rel: string; // path inside the stage, e.g. project/src/a.js or extras/etc/x.conf
  abs: string;
  size: number;
  mode: number;
  mtime: Date;
  atime: Date;
  isSymlink: boolean;
  sqlite?: boolean; // live SQLite database: staged as a consistent copy, never linked
}

export interface Collection {
  git: GitInfo | null;
  entries: Entry[];
  dirs: { rel: string; abs: string }[]; // every directory to recreate (incl. empty ones), stage-relative
  totalBytes: number;
  warnings: string[];
}

const SAFE_ENV_NAMES = /^\.env\.(example|sample|template|dist|defaults)$/;

export async function collect(project: Pick<Project, 'folder' | 'include' | 'exclude' | 'extras'>, env: Pick<Env, 'DATA_DIR' | 'STAGE_DIR'>): Promise<Collection> {
  const warnings: string[] = [];
  const root = path.resolve(project.folder);
  const st = await fsp.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`Project folder does not exist or is not a directory: ${root}`);
  const ownDirs = [env.DATA_DIR, env.STAGE_DIR].map((d) => path.resolve(d));
  const isOwn = (abs: string) => ownDirs.some((d) => abs === d || abs.startsWith(d + path.sep));

  // 1. base list
  const repoRoot = await gitRoot(root);
  const empty: string[] = []; // stage-relative empty directories (e.g. .git/refs/tags)
  let rels: string[];
  if (repoRoot) {
    rels = [];
    for (const r of await gitListFiles(root)) {
      const s = await fsp.lstat(path.join(root, r)).catch(() => null);
      if (!s) continue; // tracked but deleted in working tree
      if (s.isDirectory()) rels.push(...(await walkAll(path.join(root, r))).map((x) => `${r}/${x}`)); // submodule
      else rels.push(r);
    }
    const dotGit = await fsp.lstat(path.join(root, '.git')).catch(() => null);
    if (dotGit?.isDirectory()) {
      const e: string[] = [];
      rels.push(...(await walkAll(path.join(root, '.git'), e)).map((x) => `.git/${x}`));
      empty.push(...e.map((x) => `project/.git/${x}`));
    }
    else if (dotGit) rels.push('.git');
  } else {
    rels = await walkWithGitignore(root);
  }

  // 2. excludes
  if (project.exclude.length) {
    const ex = ignore().add(project.exclude);
    rels = rels.filter((r) => !ex.ignores(r));
  }

  // 3. includes (always win)
  const files = new Map<string, string>(); // stage rel -> abs
  for (const r of rels) files.set(`project/${r}`, path.join(root, r));
  for (const pattern of project.include) {
    const matches = await expandPattern(root, pattern);
    if (!matches.length) warnings.push(`include "${pattern}" matched nothing`);
    for (const m of matches) files.set(`project/${m}`, path.join(root, m));
  }

  // 4. extras
  for (const extra of project.extras) {
    const abs = path.resolve(extra);
    const s = await fsp.lstat(abs).catch((e: NodeJS.ErrnoException) => e);
    if (s instanceof Error) {
      warnings.push(s.code === 'ENOENT' ? `extra not found: ${abs}` : `cannot read extra ${abs}: ${s.code}`);
      continue;
    }
    if (s.isDirectory()) {
      const e: string[] = [];
      for (const x of await walkAll(abs, e)) files.set(`extras${abs}/${x}`, path.join(abs, x));
      empty.push(...e.map((x) => `extras${abs}/${x}`));
    }
    else files.set(`extras${abs}`, abs);
  }

  // 5. stat
  let entries: Entry[] = [];
  await mapLimit([...files], 32, async ([rel, abs]) => {
    if (isOwn(abs)) return;
    try {
      const s = await fsp.lstat(abs);
      if (!s.isFile() && !s.isSymbolicLink()) return; // sockets, fifos, devices
      if (s.isFile()) await fsp.access(abs, fs.constants.R_OK);
      entries.push({ rel, abs, size: s.isFile() ? s.size : 0, mode: s.mode & 0o7777, mtime: s.mtime, atime: s.atime, isSymlink: s.isSymbolicLink() });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') warnings.push(`cannot read ${abs}: ${code}`);
    }
  });
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  // SQLite databases get a consistent copy at stage time; their -wal/-shm/-journal files are
  // folded into that copy, so they're left out (copying them separately is what corrupts backups).
  for (const e of entries) {
    if (!e.isSymlink && maybeSqlite(e.abs) && (await isSqlite(e.abs))) e.sqlite = true;
  }
  const companions = new Set(entries.filter((e) => e.sqlite).flatMap((e) => COMPANIONS.map((c) => e.rel + c)));
  if (companions.size) entries = entries.filter((e) => !companions.has(e.rel));

  // directories to recreate with original mode/mtime (parents of files + empty dirs)
  const absOf = (rel: string) => (rel.startsWith('project/') ? path.join(root, rel.slice('project/'.length)) : rel.slice('extras'.length));
  const dirs = new Map<string, string>();
  const leaves = [...entries.map((e) => ({ rel: path.posix.dirname(e.rel), abs: path.dirname(e.abs) })), ...empty.map((rel) => ({ rel, abs: absOf(rel) }))];
  for (const leaf of leaves) {
    let rel = leaf.rel;
    let abs = leaf.abs;
    while (rel !== 'project' && rel !== 'extras' && rel !== '.' && !dirs.has(rel)) {
      dirs.set(rel, abs);
      rel = path.posix.dirname(rel);
      abs = path.dirname(abs);
    }
  }

  // 6. secrets present but not backed up
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if ((name === '.env' || name.startsWith('.env.')) && !SAFE_ENV_NAMES.test(name) && !files.has(`project/${name}`)) {
      warnings.push(`${name} exists but isn't backed up — add it to "include" if you need it to restore`);
    }
  }

  const git = repoRoot ? await gitInfo(root, repoRoot) : null;
  return {
    git,
    entries,
    dirs: [...dirs].map(([rel, abs]) => ({ rel, abs })),
    totalBytes: entries.reduce((s, e) => s + e.size, 0),
    warnings,
  };
}

export interface StageResult {
  dir: string;
  collection: Collection;
  linked: number;
  copied: number;
  sqlite: { rel: string; ms: number; ok: boolean }[];
  warnings: string[];
}

export async function buildStage(project: Project, env: Env): Promise<StageResult> {
  const dir = stagePath(env, project.name);
  await removeStage(env, project.name);
  await fsp.mkdir(path.join(dir, 'meta'), { recursive: true, mode: 0o700 });
  await fsp.mkdir(path.join(dir, 'project'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'extras'), { recursive: true });

  const collection = await collect(project, env);
  const warnings = [...collection.warnings];
  let linked = 0;
  let copied = 0;
  const made = new Set<string>();
  const ensureDir = async (d: string) => {
    if (made.has(d)) return;
    await fsp.mkdir(d, { recursive: true });
    made.add(d);
  };

  // Live SQLite databases: one at a time, each as a consistent snapshot.
  const sqlite: StageResult['sqlite'] = [];
  for (const e of collection.entries.filter((x) => x.sqlite)) {
    const target = path.join(dir, e.rel);
    await ensureDir(path.dirname(target));
    const t0 = Date.now();
    try {
      await snapshotSqlite(e.abs, target);
      await fsp.chmod(target, e.mode);
      // mtime deliberately left as "now": in WAL mode the .db file's mtime can stay the same while
      // new data sits in the -wal, and kopia would then reuse the previous (stale) content.
      sqlite.push({ rel: e.rel, ms: Date.now() - t0, ok: true });
    } catch (err) {
      sqlite.push({ rel: e.rel, ms: Date.now() - t0, ok: false });
      warnings.push(`SQLite: could not take a consistent copy of ${e.abs} (${(err as Error).message}); backed up the raw files instead, which may be inconsistent`);
      await fsp.rm(target, { force: true });
      for (const suffix of ['', ...COMPANIONS]) {
        if (!fs.existsSync(e.abs + suffix)) continue;
        await fsp.copyFile(e.abs + suffix, target + suffix).catch((copyErr) => warnings.push(`cannot read ${e.abs + suffix}: ${(copyErr as NodeJS.ErrnoException).code}`));
      }
    }
  }

  await mapLimit(collection.entries.filter((x) => !x.sqlite), 32, async (e) => {
    const target = path.join(dir, e.rel);
    await ensureDir(path.dirname(target));
    try {
      if (e.isSymlink) {
        await fsp.symlink(await fsp.readlink(e.abs), target);
        return;
      }
      try {
        await fsp.link(e.abs, target);
        linked++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EMLINK') throw err;
        await fsp.copyFile(e.abs, target);
        await fsp.chmod(target, e.mode);
        await fsp.utimes(target, e.atime, e.mtime);
        copied++;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return; // deleted while we were working
      warnings.push(`cannot read ${e.abs}: ${code ?? (err as Error).message}`);
      await fsp.rm(target, { force: true });
    }
  });

  // Recreate directories with their modes/mtimes, deepest first so parents keep their mtime.
  const dirs = [...collection.dirs].sort((a, b) => b.rel.length - a.rel.length);
  for (const d of dirs) {
    const s = await fsp.stat(d.abs).catch(() => null);
    const target = path.join(dir, d.rel);
    if (!s) continue;
    await fsp.mkdir(target, { recursive: true });
    await fsp.chmod(target, s.mode & 0o7777).catch(() => {});
    await fsp.utimes(target, s.atime, s.mtime).catch(() => {});
  }

  // meta/
  const meta = path.join(dir, 'meta');
  await fsp.writeFile(path.join(meta, 'project.json'), JSON.stringify(project, null, 2));
  if (collection.git) {
    await fsp.writeFile(path.join(meta, 'git.json'), JSON.stringify(collection.git, null, 2));
    if (collection.git.dirty) {
      const patch = await uncommittedPatch(project.folder);
      if (patch) await fsp.writeFile(path.join(meta, 'uncommitted.patch'), patch);
    }
  }
  await fsp.writeFile(
    path.join(meta, 'backup.json'),
    JSON.stringify(
      {
        server: env.SERVER_NAME,
        hostname: os.hostname(),
        project: project.name,
        folder: project.folder,
        createdAt: new Date().toISOString(),
        toolVersion: TOOL_VERSION,
        files: collection.entries.length,
        bytes: collection.totalBytes,
        warnings,
      },
      null,
      2,
    ),
  );

  return { dir, collection, linked, copied, sqlite, warnings };
}

export function stagePath(env: Pick<Env, 'STAGE_DIR'>, name: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) throw new Error(`bad project name: ${name}`);
  return path.join(env.STAGE_DIR, name);
}

export async function removeStage(env: Pick<Env, 'STAGE_DIR'>, name: string): Promise<void> {
  const dir = stagePath(env, name);
  if (!fs.existsSync(dir)) return;
  // Directories copied with read-only modes (e.g. 0555) would block deletion.
  const unlock = async (d: string) => {
    await fsp.chmod(d, 0o700).catch(() => {});
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) await unlock(path.join(d, e.name));
    }
  };
  await unlock(dir);
  await fsp.rm(dir, { recursive: true, force: true });
}

// ------------------------------------------------------------------ helpers

async function expandPattern(root: string, pattern: string): Promise<string[]> {
  const clean = pattern.replace(/\/+$/, '');
  if (!isDynamicPattern(clean)) {
    const s = await fsp.lstat(path.join(root, clean)).catch(() => null);
    if (!s) return [];
    if (!s.isDirectory()) return [clean];
    return (await walkAll(path.join(root, clean))).map((x) => `${clean}/${x}`);
  }
  const matches = await glob(clean, { cwd: root, dot: true, onlyFiles: true, followSymbolicLinks: false, expandDirectories: false });
  return matches.filter((m) => !m.split('/').includes('..'));
}

/** Every file (and symlink) under dir, relative. Does not follow symlinks. Empty dirs go to `emptyDirs`. */
export async function walkAll(dir: string, emptyDirs?: string[]): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string) => {
    const entries = await fsp.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
    if (!entries.length && rel && emptyDirs) emptyDirs.push(rel);
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r);
      else out.push(r);
    }
  };
  await walk('');
  return out;
}

/** For folders that aren't git repos: honour .gitignore files at every level. */
async function walkWithGitignore(root: string): Promise<string[]> {
  const out: string[] = [];
  type Rule = { base: string; ig: Ignore };
  const ignored = (rel: string, isDir: boolean, rules: Rule[]) =>
    rules.some(({ base, ig }) => {
      const sub = base ? rel.slice(base.length + 1) : rel;
      return ig.ignores(isDir ? `${sub}/` : sub);
    });
  const walk = async (rel: string, rules: Rule[]) => {
    const abs = path.join(root, rel);
    const gi = await fsp.readFile(path.join(abs, '.gitignore'), 'utf8').catch(() => null);
    const here = gi ? [...rules, { base: rel, ig: ignore().add(gi) }] : rules;
    for (const e of await fsp.readdir(abs, { withFileTypes: true }).catch(() => [])) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const isDir = e.isDirectory();
      if (ignored(r, isDir, here)) continue;
      if (isDir) await walk(r, here);
      else out.push(r);
    }
  };
  await walk('', []);
  return out;
}

export async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
}
