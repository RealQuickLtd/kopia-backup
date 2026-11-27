/** Consistent copies of live SQLite databases (no need to stop the app). */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./sqlite-snapshot-worker.ts', import.meta.url));
const HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const LIKELY_NAME = /\.(db|sqlite|sqlite3|db3)$/i;
export const COMPANIONS = ['-wal', '-shm', '-journal'];

/** Worth checking: has a database-like extension, or has a -wal/-journal file next to it. */
export function maybeSqlite(abs: string): boolean {
  return LIKELY_NAME.test(abs) || fs.existsSync(`${abs}-wal`) || fs.existsSync(`${abs}-journal`);
}

export async function isSqlite(abs: string): Promise<boolean> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(abs, 'r');
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(HEADER);
  } catch {
    return false;
  } finally {
    await fh?.close();
  }
}

/** Writes a transactionally consistent copy of `src` to `dest` (which must not exist). */
export function snapshotSqlite(src: string, dest: string): Promise<{ journalMode: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', WORKER, src, dest], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ journalMode: out.trim() });
      else reject(new Error(err.trim() || `sqlite snapshot exited with ${code}`));
    });
  });
}
